import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020.js'
import { ModelError, type ChatMessage, type Completion, type ToolCall, type ToolDefinition } from '../model/adapter'
import { normalizeToolInputJson } from '../model/json-normalization'
import { ContractError } from '../../shared/validation'
import defaults from '../../shared/contracts/development-defaults.json'
import type { WaitKey } from './kernel'

type ToolInput = Readonly<Record<string, unknown>>
export type ReviewRequest = (messages: ChatMessage[], signal: AbortSignal, onText: (text: string) => void, valid: () => void,
  onRequest: (link: import('../model/request-evidence').RequestLink) => void) => Promise<Completion>
export type ToolScope = {
  valid(): void
  waitingValid(): void
  wait<T>(key: WaitKey, work: () => Promise<T>): Promise<T>
  readonly operationKey: string
  readonly attemptId?: string
  review(lease: import('../model/service').ModelLease, ...args: Parameters<ReviewRequest>): Promise<Completion>
}
export type HarnessTool = Readonly<{
  definition: ToolDefinition
  leaseMs?: number
  interruptibleRead?: boolean
  refreshResult?: boolean
  replayIdentity?(input: ToolInput): ToolInput
  validateReplay?(input: ToolInput, previous?: unknown): void
  refreshReplay?(input: ToolInput, previous: unknown): unknown
  reconcile?(key: string): { confirmed: false } | { confirmed: true; result: unknown }
  run(input: ToolInput, signal: AbortSignal, scope: ToolScope): unknown | Promise<unknown>
}>
export type CallReceipt = Readonly<{ callId: string; tool: string; status: 'ok' | 'invalid' | 'reused' | 'blocked' | 'failed'; code?: string }>
type ModelTurnHost = {
  complete(messages: ChatMessage[], tools: ToolDefinition[] | undefined, signal: AbortSignal): Promise<Completion>
  allowedToolNames?(): readonly string[] | undefined
  unavailableToolCorrection?(): string | undefined
  acceptText?(text: string): { text: string } | { code: string; correction: string } | { blocked: string }
  deliveryComplete?(): boolean
  retainToolPreamble?: boolean
  singletonTools?: readonly string[]
  guard(): void
  settle(receipt: CallReceipt, round: number, ordinal: number, state: ModelCheckpoint): void
  checkpoint?(state: ModelCheckpoint): void
  prepare?(state: ModelCheckpoint, operationKey: string, tool: string): void
  execute?(tool: HarnessTool, input: ToolInput, signal: AbortSignal, operationKey: string): Promise<unknown>
  reconcile?(operationKey: string, tool: string): { confirmed: false } | { confirmed: true; result: unknown }
}
export type ModelCheckpoint = {
  nextRound: number
  finishRetryUsed?: true
  textRetryUsed?: true // Preserve the consumed allowance in older checkpoints.
  corrections?: string[]
  noProgressRounds?: number
  history: ChatMessage[]
  unsuccessful: [string, number][]
  results: [string, { index: number; hits: number }][]
  group?: { calls: ToolCall[]; toolNames?: string[]; failures?: string[]; newDiagnostic?: true; blockedCause?: string; next: number; started: boolean; advanced: boolean; reachedLimit: boolean; unknownWrite: boolean }
}
export type ModelWorkOutcome = { state: 'completed'; text?: string } | { state: 'blocked'; reason: string; cause?: string }
const ajv = new Ajv2020({ allErrors: true, strict: false })
const validatorLimit = 64
const validators = new Map<string, { schema: object; validate: ValidateFunction }>()
const object = (value: unknown): value is ToolInput => !!value && typeof value === 'object' && !Array.isArray(value)
const pointer = (value: string) => value.replaceAll('~', '~0').replaceAll('/', '~1')
// Exact positions are useful in the reply, but moving the same failure to a
// different array item does not give the loop new information.
const fieldPattern = (path: string) => path.replace(/\/\d+(?=\/|$)/g, '/*')
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (object(value)) return '{' + Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',') + '}'
  return JSON.stringify(value)
}
function checkGroup(calls: ToolCall[]): void {
  if (calls.length > defaults.model.tool_calls || new Set(calls.map(call => call.id)).size !== calls.length || calls.some(call =>
    typeof call.id !== 'string' || !call.id || call.id.length > 200 || call.type !== 'function' || typeof call.function?.name !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(call.function.name) || typeof call.function.arguments !== 'string'))
    throw new ContractError('HARNESS_TOOL_GROUP_INVALID', 'Cannot correlate this tool call group')
}

function validateToolShape(schema: object): ValidateFunction {
  // Variant factories recreate schema objects on every run. Ajv keys by object
  // identity and otherwise keeps every compiled validator for the process lifetime.
  const key = JSON.stringify(schema)
  const existing = validators.get(key)
  if (existing) {
    validators.delete(key)
    validators.set(key, existing)
    return existing.validate
  }
  if (validators.size === validatorLimit) {
    const oldest = validators.keys().next().value!
    ajv.removeSchema(validators.get(oldest)!.schema)
    validators.delete(oldest)
  }
  const validate = ajv.compile(schema)
  validators.set(key, { schema, validate })
  return validate
}

// The host owns effects. The model may choose calls, but always receives one
// response per correlatable call before another model request is made.
export async function runModelWork(initial: readonly ChatMessage[], provided: readonly HarnessTool[], host: ModelTurnHost, signal: AbortSignal,
  limits: { repetitions: number }, checkpoint?: ModelCheckpoint): Promise<ModelWorkOutcome> {
  const tools = new Map(provided.map(tool => [tool.definition.function.name, { ...tool, validate: validateToolShape(tool.definition.function.parameters as object) }]))
  if (tools.size !== provided.length) throw new ContractError('HARNESS_TOOL_INVALID', 'Tool names must be distinct')
  const definitions = provided.length ? provided.map(tool => tool.definition) : undefined
  const history = checkpoint?.history ?? [], unsuccessful = new Map(checkpoint?.unsuccessful), results = new Map(checkpoint?.results)
  let group = checkpoint?.group, finishRetryUsed = checkpoint?.finishRetryUsed
  const corrections = new Set(checkpoint?.corrections), previousTextRetry = checkpoint?.textRetryUsed
  let noProgressRounds = checkpoint?.noProgressRounds ?? 0
  const state = (nextRound: number): ModelCheckpoint => ({ nextRound, history, unsuccessful: [...unsuccessful], results: [...results],
    ...(finishRetryUsed ? { finishRetryUsed } : {}), ...(previousTextRetry ? { textRetryUsed: true } : {}),
    ...(corrections.size ? { corrections: [...corrections] } : {}), ...(noProgressRounds ? { noProgressRounds } : {}), ...(group ? { group } : {}) })
  for (let round = checkpoint?.nextRound ?? 1; ; round++) {
    signal.throwIfAborted(); host.guard()
    if (!group) {
      if (host.deliveryComplete?.()) return { state: 'completed' }
      const allowed = host.allowedToolNames?.()
      const offered = allowed ? definitions?.filter(tool => allowed.includes(tool.function.name)) : definitions
      let response: Completion
      try { response = await host.complete([...initial, ...history], offered?.length ? offered : undefined, signal) }
      catch (error) {
        // A fully drained inference can be requested once more. No tool from
        // the rejected stream was authorized. Save the consumed allowance
        // before another provider dispatch, so reopening cannot renew it.
        if (!(error instanceof ModelError) || error.code !== 'MODEL_STREAM_MISSING_FINISH' || !error.usage || finishRetryUsed) throw error
        signal.throwIfAborted(); host.guard()
        finishRetryUsed = true
        host.checkpoint?.(state(round + 1))
        continue
      }
      signal.throwIfAborted(); host.guard()
      if (!response.calls.length && response.finish === 'stop') {
        if (!response.text.trim()) return { state: 'blocked', reason: 'HARNESS_EMPTY_ANSWER' }
        const accepted = host.acceptText?.(response.text) ?? { text: response.text }
        if ('text' in accepted) return { state: 'completed', text: accepted.text }
        if ('blocked' in accepted) return { state: 'blocked', reason: accepted.blocked }
        if (previousTextRetry || corrections.has(accepted.code)) return { state: 'blocked', reason: accepted.code }
        corrections.add(accepted.code)
        history.push({ role: 'user', content: accepted.correction })
        host.checkpoint?.(state(round + 1))
        continue
      }
      if (response.finish !== 'tool_calls' || !response.calls.length) throw new ContractError('HARNESS_TURN_INVALID', 'Incomplete model turn')
      checkGroup(response.calls)
      history.push({ role: 'assistant', content: host.retainToolPreamble === false ? null : response.text || null, tool_calls: response.calls })
      group = { calls: response.calls, ...(allowed ? { toolNames: offered?.map(tool => tool.function.name) ?? [] } : {}),
        next: 0, started: false, advanced: false, reachedLimit: false, unknownWrite: false }
      host.checkpoint?.(state(round))
    }
    for (let ordinal = group.next; ordinal < group.calls.length; ordinal++) {
      const call = group.calls[ordinal]!, wasDispatched = group.started
      let status: CallReceipt['status'] = 'invalid', code: string | undefined, fields: { path: string; fix: string }[] = []
      let failureShape: string[] | undefined
      let content: string | undefined
      const name = call.function.name, tool = !group.toolNames || group.toolNames.includes(name) ? tools.get(name) : undefined
      const input = normalizeToolInputJson(call.function.arguments, false, false)
      if (group.unknownWrite) {
        status = 'blocked'; code = 'HARNESS_OPERATION_PENDING'; fields = [{ path: '/name', fix: 'Wait for the previous operation to be reconciled.' }]
      } else if (group.calls.length > 1 && host.singletonTools?.includes(name)) {
        code = 'HARNESS_TOOL_REQUIRES_SINGLE_CALL'; fields = [{ path: '/name', fix: 'Submit exactly one call to this tool, by itself.' }]
      } else if (!tool) {
        code = 'HARNESS_TOOL_UNAVAILABLE'; fields = [{ path: '/name', fix: 'Choose a tool from this request, or answer directly.' }]
      } else if (input.kind !== 'parsed' || !object(input.value)) {
        code = 'HARNESS_TOOL_ARGUMENTS'; fields = [{ path: '/arguments', fix: 'Provide one valid JSON parameter object.' }]
      } else if (!tool.validate(input.value)) {
        const errors = tool.validate.errors ?? []
        failureShape = errors.map(error => `${error.schemaPath}:${fieldPattern(error.instancePath)}${error.keyword === 'required' ? '/' + pointer(error.params.missingProperty) : ''}`)
        code = 'HARNESS_TOOL_ARGUMENTS'; fields = errors.slice(0, 8).map(error => ({
          path: '/arguments' + error.instancePath + (error.keyword === 'required' ? '/' + pointer(error.params.missingProperty) :
            error.keyword === 'additionalProperties' ? '/' + pointer(error.params.additionalProperty) : ''),
          fix: error.message ?? 'Use the declared tool parameter type.',
        }))
      } else {
        signal.throwIfAborted(); host.guard()
        try {
          const key = JSON.stringify([name, canonical(tool.replayIdentity?.(input.value) ?? input.value)])
          const previous = results.get(key)
          if (previous && !tool.refreshResult) {
            const previousResult = JSON.parse(history[previous.index]!.content!).data
            tool.validateReplay?.(input.value, previousResult)
            previous.hits++
            const updated = tool.refreshReplay && JSON.stringify({ status: 'ok', data: tool.refreshReplay(input.value, previousResult) })
            if (updated && updated !== history[previous.index]!.content) {
              content = updated; status = 'ok'; group.advanced = true
              results.set(key, { index: history.length, hits: 0 })
            } else if (previous.hits >= limits.repetitions) { status = 'blocked'; code = 'HARNESS_TOOL_NO_PROGRESS'; fields = [{ path: '/arguments', fix: 'Use the existing result, a different cursor, or finish.' }] }
            else { status = 'reused'; content = history[previous.index]!.content! }
          } else {
            group.started = true
            const operationKey = `${round}:${ordinal}`
            if (host.prepare) host.prepare(state(round), operationKey, name)
            else host.checkpoint?.(state(round))
            if (wasDispatched) tool.validateReplay?.(input.value)
            const recovered = wasDispatched && !tool.interruptibleRead ? host.reconcile?.(operationKey, name) : undefined
            if (wasDispatched && !tool.interruptibleRead && !recovered) throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'This interrupted tool must be reconciled by its original identity')
            const result = recovered?.confirmed ? recovered.result : await (host.execute ? host.execute(tool, input.value, signal, operationKey)
              : tool.run(input.value, signal, { operationKey, valid: host.guard, waitingValid: host.guard, wait: (_key, work) => work(), review: () => { throw new ContractError('HARNESS_APPROVAL_UNAVAILABLE', 'Approval review requires a host approval segment') } }))
            content = JSON.stringify({ status: 'ok', data: result })
            if (Buffer.byteLength(content) > defaults.read.content_response_bytes) { content = undefined; throw new ContractError('HARNESS_TOOL_RESULT_LIMIT', 'Read a smaller result page') }
            if (!previous || history[previous.index]?.content !== content) group.advanced = true
            results.set(key, { index: history.length, hits: 0 }); status = 'ok'
          }
        } catch (error) {
          status = 'failed'; code = error instanceof ContractError ? error.code : 'HARNESS_TOOL_FAILED'
          fields = error instanceof ContractError && error.diagnostic?.issues.length ? error.diagnostic.issues.slice(0, 8).map(issue => ({ path: `/arguments${issue.path}`, fix: issue.fix }))
            : [{ path: '/arguments', fix: tool.interruptibleRead && error instanceof ContractError ? error.message : 'Choose an accessible input or finish with the evidence already available.' }]
          if (code === 'HARNESS_OPERATION_UNKNOWN') { group.unknownWrite = true; status = 'blocked' }
        }
      }
      signal.throwIfAborted(); host.guard()
      if (status === 'invalid' || status === 'failed') {
        const key = JSON.stringify([name, code, [...new Set(failureShape ?? fields.map(value => fieldPattern(value.path)))].sort()])
        // Calls emitted together cannot have seen any receipt in this group.
        // Count the same failure once per model turn, including after resume.
        const failures = group.failures ??= []
        if (!failures.includes(key)) {
          failures.push(key)
          const previous = unsuccessful.get(key) ?? 0
          if (!previous) group.newDiagnostic = true
          unsuccessful.set(key, previous + 1)
        }
        const count = unsuccessful.get(key) ?? 0
        if (count >= limits.repetitions) { status = 'blocked'; group.blockedCause = code }
      }
      if (status === 'blocked') group.reachedLimit = true
      history.push({ role: 'tool', tool_call_id: call.id, content: content ?? JSON.stringify({ status, code, fields }) })
      group.next = ordinal + 1
      group.started = false
      host.settle({ callId: call.id, tool: name, status, ...(code ? { code } : {}) }, round, ordinal, state(round))
    }
    if (group.unknownWrite) return { state: 'blocked', reason: 'HARNESS_OPERATION_UNKNOWN' }
    if (host.deliveryComplete?.()) return { state: 'completed' }
    const scoped = group.toolNames
    const correction = scoped && group.calls.every(call => !scoped.includes(call.function.name)) && host.unavailableToolCorrection?.()
    if (correction) {
      if (previousTextRetry || corrections.has('unavailableTool')) return { state: 'blocked', reason: 'HARNESS_TOOL_NO_PROGRESS' }
      corrections.add('unavailableTool')
      history.push({ role: 'user', content: correction })
      group = undefined
      host.checkpoint?.(state(round + 1))
      continue
    }
    const informed = group.advanced || group.newDiagnostic
    noProgressRounds = informed ? 0 : noProgressRounds + 1
    if (!informed && (group.reachedLimit || noProgressRounds >= limits.repetitions))
      return { state: 'blocked', reason: 'HARNESS_TOOL_NO_PROGRESS', ...(group.blockedCause ? { cause: group.blockedCause } : {}) }
    // A round with a new result advanced the work. Its mixed failures should
    // not take the next round's correction chance away.
    if (group.advanced) unsuccessful.clear()
    group = undefined
    host.checkpoint?.(state(round + 1))
  }
}

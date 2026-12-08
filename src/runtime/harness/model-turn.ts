import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020.js'
import { ModelError, rejectedToolBatch, ToolBatchError, type ChatMessage, type Completion, type ToolCall, type ToolDefinition } from '../model/adapter'
import { normalizeToolInputJson } from '../model/json-normalization'
import { ContractError } from '../../shared/validation'
import defaults from '../../shared/contracts/development-defaults.json'
import type { WaitKey } from './kernel'
import type { InputDiagnostic } from '../../shared/input-diagnostic'
import { argumentJsonFeedback, argumentSchemaDiagnostic, resultLimit, toolExecutionFeedback, ToolOutcomeError } from './tool-feedback'
import { authorizeTool, available, effectEvidence, effectFor, offerTool, registeredTool, type ToolContract, type ToolEffect, type ToolEvidence, type ToolInput } from './tool-contract'

export type ReviewRequest = (messages: ChatMessage[], signal: AbortSignal, onText: (text: string) => void, valid: () => void,
  onRequest: (link: import('../model/request-evidence').RequestLink) => void) => Promise<Completion>
export type ToolScope = {
  valid(): void
  waitingValid(): void
  wait<T>(key: WaitKey, work: () => Promise<T>): Promise<T>
  readonly operationKey: string
  readonly attemptId?: string
  readonly workId?: string
  review(lease: import('../model/service').ModelLease, ...args: Parameters<ReviewRequest>): Promise<Completion>
}
export type HarnessTool = Readonly<{
  definition: ToolDefinition
  /** New turns may offer a narrower schema than the registered replay contract. */
  offerParameters?: ToolDefinition['function']['parameters']
  contract?: ToolContract
  leaseMs?: number
  interruptibleRead?: boolean
  permitsIndependentReads?: boolean
  parallelTarget?(input: ToolInput): string | undefined
  refreshResult?: boolean
  replayIdentity?(input: ToolInput): ToolInput
  validateReplay?(input: ToolInput, previous?: unknown): void
  refreshReplay?(input: ToolInput, previous: unknown): unknown
  /** Inspect the original adapter outcome without dispatching a business action. */
  inspectOperation?(key: string, workId: string, input: ToolInput): unknown
  reconcile?(key: string, workId?: string): Reconciliation
  run(input: ToolInput, signal: AbortSignal, scope: ToolScope): unknown | Promise<unknown>
}>
export type CallReceipt = Readonly<{ callId: string; tool: string; status: 'ok' | 'invalid' | 'reused' | 'blocked' | 'failed'; code?: string; evidence?: ToolEvidence; resultJson?: string }>
type Reconciliation = { confirmed: true; result: unknown } | { confirmed: false; notDispatched?: true }
type ModelTurnHost = {
  complete(messages: ChatMessage[], tools: ToolDefinition[] | undefined, signal: AbortSignal): Promise<Completion>
  allowedToolNames?(): readonly string[] | undefined
  unavailableToolCorrection?(): string | undefined
  acceptText?(text: string): { text: string } | { code: string; correction: string } | { blocked: string }
  stageTerminalText?(text: string): void
  acceptEmptyFinish?(hasToolCalls: boolean): boolean
  deliveryComplete?(round?: number, needsAttention?: boolean): boolean
  retainToolPreamble?: boolean
  singletonTools?: readonly string[]
  guard(): void
  settle(receipt: CallReceipt, round: number, ordinal: number, state: ModelCheckpoint): void
  checkpoint?(state: ModelCheckpoint): void
  park?(round: number): boolean
  prepare?(state: ModelCheckpoint, operationKey: string, tool: string, input: string, version: number, effect: ToolEffect): void
  execute?(tool: HarnessTool, input: ToolInput, signal: AbortSignal, operationKey: string, independent?: boolean): Promise<unknown>
  reconcile?(operationKey: string, tool: string): Reconciliation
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
  group?: { calls: ToolCall[]; toolNames?: string[]; failures?: string[]; newDiagnostic?: true; blockedCause?: string; next: number; started: boolean; advanced: boolean; reachedLimit: boolean; unknownWrite: boolean; needsAttention?: true;
    parallel?: Record<number, { status: 'ok' | 'failed' | 'blocked'; content: string; code?: string }>; parallelStarted?: number[] }
}
export type ModelWorkOutcome = { state: 'completed'; text?: string } | { state: 'blocked'; reason: string; cause?: string } | { state: 'waiting' }
const ajv = new Ajv2020({ allErrors: true, strict: false })
const validatorLimit = 64
const validators = new Map<string, { schema: object; validate: ValidateFunction }>()
const object = (value: unknown): value is ToolInput => !!value && typeof value === 'object' && !Array.isArray(value)
const outcomeNeedsAttention = (data: unknown) => object(data) && (typeof data.code === 'string' && ['not_applied', 'failed', 'cancelled'].includes(String(data.state))
  || object(data.error) || Array.isArray(data.warnings) && data.warnings.length > 0)
const needsAttention = (evidence: ToolEvidence | undefined) => evidence && ['not_applied', 'unknown'].includes(evidence.state)
const safeToResume = (result: Reconciliation | undefined, compatibility = false) => result && (result.confirmed || result.notDispatched || compatibility)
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
  const reject = (path: string, expected: string): never => { throw rejectedToolBatch('HARNESS_TOOL_GROUP_INVALID', path, expected) }
  if (calls.length > defaults.model.tool_calls) reject('/tool_calls', `At most ${defaults.model.tool_calls} calls per batch`)
  const seen = new Set<string>()
  for (const [index, call] of calls.entries()) {
    const path = `/tool_calls/${index}`
    if (typeof call.id !== 'string' || !call.id || call.id.length > 200 || seen.has(call.id)) reject(`${path}/id`, 'A nonempty call ID unique to this batch')
    if (call.type !== 'function') reject(`${path}/type`, 'function')
    if (typeof call.function?.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(call.function.name)) reject(`${path}/function/name`, 'An offered tool name using letters, digits, underscores or hyphens')
    if (typeof call.function.arguments !== 'string') reject(`${path}/function/arguments`, 'Tool arguments encoded as a string')
    seen.add(call.id)
  }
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
  limits: { repetitions?: number }, checkpoint?: ModelCheckpoint): Promise<ModelWorkOutcome> {
  const tools = new Map(provided.map(tool => {
    const name = tool.definition.function.name, contract = registeredTool(tool)
    return [name, { ...tool, contract, registered: !!tool.contract, validate: validateToolShape(tool.definition.function.parameters as object),
      run: (input: ToolInput, signal: AbortSignal, scope: ToolScope) => {
        const check = (guard: () => void) => () => { guard(); authorizeTool(name, contract, input, 'commit') }
        return tool.run(input, signal, { ...scope, get attemptId() { return scope.attemptId },
          valid: check(scope.valid), waitingValid: check(scope.waitingValid) })
      }, validateReplay: (input: ToolInput, previous?: unknown) => {
        authorizeTool(name, contract, input, 'replay'); tool.validateReplay?.(input, previous)
      } }]
  }))
  if (tools.size !== provided.length) throw new ContractError('HARNESS_TOOL_INVALID', 'Tool names must be distinct')
  const history = checkpoint?.history ?? [], unsuccessful = new Map(checkpoint?.unsuccessful), results = new Map(checkpoint?.results)
  let group = checkpoint?.group, finishRetryUsed = checkpoint?.finishRetryUsed
  const corrections = new Set(checkpoint?.corrections), previousTextRetry = checkpoint?.textRetryUsed
  let noProgressRounds = checkpoint?.noProgressRounds ?? 0
  const execute = (tool: HarnessTool, input: ToolInput, operationKey: string, independent = false) => host.execute
    ? host.execute(tool, input, signal, operationKey, independent)
    : tool.run(input, signal, { operationKey, valid: host.guard, waitingValid: host.guard, wait: (_key, work) => work(), review: () => { throw new ContractError('HARNESS_APPROVAL_UNAVAILABLE', 'Approval review requires a host approval segment') } })
  const encode = (key: string, data: unknown, read: boolean, evidence?: ToolEvidence) => {
    const result = JSON.stringify({ status: 'ok', data })
    const bytes = Buffer.byteLength(result)
    if (bytes <= defaults.read.content_response_bytes) return { content: result }
    if (read || !host.prepare || !evidence) throw resultLimit(bytes, read)
    return { content: JSON.stringify({ status: 'ok', data: { effect: evidence, result_ref: key, details_available: true } }), resultJson: JSON.stringify({ data }) }
  }
  const state = (nextRound: number): ModelCheckpoint => ({ nextRound, history, unsuccessful: [...unsuccessful], results: [...results],
    ...(finishRetryUsed ? { finishRetryUsed } : {}), ...(previousTextRetry ? { textRetryUsed: true } : {}),
    ...(corrections.size ? { corrections: [...corrections] } : {}), ...(noProgressRounds ? { noProgressRounds } : {}), ...(group ? { group } : {}) })
  for (let round = checkpoint?.nextRound ?? 1; ; round++) {
    signal.throwIfAborted(); host.guard()
    if (!group) {
      if (round > 1 && host.park?.(round - 1)) return { state: 'waiting' }
      if (host.deliveryComplete?.()) return { state: 'completed' }
      const allowed = host.allowedToolNames?.()
      const offered = [...tools].filter(([name, tool]) => (!allowed || allowed.includes(name)) && available(tool.contract))
        .map(([, tool]) => offerTool(tool.offerParameters ? { ...tool.definition, function: { ...tool.definition.function, parameters: tool.offerParameters } } : tool.definition, tool.contract))
      let response: Completion
      try {
        response = await host.complete([...initial, ...history], offered?.length ? offered : undefined, signal)
        if (response.finish === 'tool_calls') checkGroup(response.calls)
      }
      catch (error) {
        if (limits.repetitions === undefined && error instanceof ToolBatchError && error.formatDiagnostic?.next_action.kind === 'resubmit_tool_batch') {
          signal.throwIfAborted(); host.guard()
          history.push({ role: 'user', content: JSON.stringify({ harness_tool_batch: { status: 'invalid', code: error.code, executed: false, diagnostic: error.formatDiagnostic } }) })
          host.checkpoint?.(state(round + 1))
          continue
        }
        // Only the compatibility route retains the old replacement inference.
        if (limits.repetitions === undefined || !(error instanceof ModelError) || error.code !== 'MODEL_STREAM_MISSING_FINISH' || !error.usage || finishRetryUsed) throw error
        signal.throwIfAborted(); host.guard()
        finishRetryUsed = true
        host.checkpoint?.(state(round + 1))
        continue
      }
      signal.throwIfAborted(); host.guard()
      if (!response.calls.length && response.finish === 'stop') {
        if (!response.text.trim()) return host.acceptEmptyFinish?.(history.some(message => !!message.tool_calls?.length)) === false ? { state: 'blocked', reason: 'HARNESS_EMPTY_ANSWER' } : { state: 'completed' }
        const accepted = host.acceptText?.(response.text) ?? { text: response.text }
        if ('text' in accepted) {
          if (accepted.text.trim()) host.stageTerminalText?.(accepted.text)
          return { state: 'completed', text: accepted.text }
        }
        if ('blocked' in accepted) return { state: 'blocked', reason: accepted.blocked }
        if (previousTextRetry || corrections.has(accepted.code)) return { state: 'blocked', reason: accepted.code }
        corrections.add(accepted.code)
        history.push({ role: 'user', content: accepted.correction })
        host.checkpoint?.(state(round + 1))
        continue
      }
      if (response.finish !== 'tool_calls' || !response.calls.length) throw new ContractError('HARNESS_TURN_INVALID', 'Incomplete model turn')
      history.push({ role: 'assistant', content: host.retainToolPreamble === false ? null : response.text || null, tool_calls: response.calls })
      group = { calls: response.calls, toolNames: offered.map(tool => tool.function.name),
        next: 0, started: false, advanced: false, reachedLimit: false, unknownWrite: false }
      host.checkpoint?.(state(round))
    }
    // Trusted adapters declare a concrete resource for effects that can run
    // with siblings. Unscoped effects and intersecting resources stay ordered.
    if (limits.repetitions === undefined && group.calls.length > 1) {
      const batch = group
      const candidates = batch.calls.flatMap((call, ordinal) => {
        const tool = !batch.toolNames || batch.toolNames.includes(call.function.name) ? tools.get(call.function.name) : undefined
        const parsed = normalizeToolInputJson(call.function.arguments, false, false)
        if (!tool || parsed.kind !== 'parsed' || !object(parsed.value) || !tool.validate(parsed.value) || host.singletonTools?.includes(call.function.name)) return []
        return [{ call, ordinal, tool, input: parsed.value, target: tool.parallelTarget?.(parsed.value) }]
      })
      await Promise.all(candidates.map(async item => {
        const { call, ordinal, tool, input, target } = item
        if (ordinal < batch.next || batch.parallel?.[ordinal] || !tool.interruptibleRead && !target) return
        if (candidates.some(other => other !== item && !other.tool.permitsIndependentReads &&
          (!tool.interruptibleRead || !other.tool.interruptibleRead) && (!target || !other.target || target === other.target))) return
        const key = `${round}:${ordinal}`
        signal.throwIfAborted(); host.guard()
        const dispatched = batch.parallelStarted?.includes(ordinal) || batch.started && ordinal === batch.next
        if (!dispatched) (batch.parallelStarted ??= []).push(ordinal)
        let entry: NonNullable<typeof batch.parallel>[number]
        let evidence: ToolEvidence | undefined, resultJson: string | undefined
        try {
          authorizeTool(call.function.name, tool.contract, input, 'invoke')
          host.prepare?.(state(round), key, call.function.name, canonical(input), tool.contract.version, effectFor(tool.contract, input))
          const recovered = dispatched && !tool.interruptibleRead ? host.reconcile?.(key, call.function.name) : undefined
          if (dispatched && !tool.interruptibleRead && !safeToResume(recovered)) throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'The interrupted write must be reconciled')
          const data = recovered?.confirmed ? recovered.result : await execute(tool, input, key, true)
          if (recovered?.confirmed) tool.validateReplay?.(input, data)
          evidence = effectEvidence(tool.contract, input, data)
          if (outcomeNeedsAttention(data) || needsAttention(evidence)) batch.needsAttention = true
          const encoded = encode(key, data, !!tool.interruptibleRead, evidence)
          resultJson = encoded.resultJson
          const { content } = encoded
          entry = { status: 'ok', content }
        } catch (error) {
          batch.needsAttention = true
          if (error instanceof ToolOutcomeError) evidence ??= error.evidence
          const feedback = toolExecutionFeedback(error, key, !tool.interruptibleRead), { code } = feedback
          const status = code === 'HARNESS_OPERATION_UNKNOWN' ? 'blocked' : 'failed'
          if (code === 'HARNESS_OPERATION_UNKNOWN') evidence ??= { state: 'unknown' }
          entry = { status, code, content: JSON.stringify({ status, ...feedback }) }
        }
        signal.throwIfAborted(); host.guard()
        const settled = batch.parallel ??= {}
        settled[ordinal] = entry
        host.settle({ callId: call.id, tool: call.function.name, status: entry.status, ...(entry.code ? { code: entry.code } : {}), evidence,
          resultJson: resultJson ?? (entry.status === 'ok' ? JSON.stringify({ data: JSON.parse(entry.content).data }) : undefined) }, round, ordinal, state(round))
      }))
    }
    for (let ordinal = group.next; ordinal < group.calls.length; ordinal++) {
      const call = group.calls[ordinal]!, wasDispatched = group.started
      const parallel = group.parallel?.[ordinal]
      if (parallel) {
        if (parallel.status !== 'ok') group.needsAttention = true
        history.push({ role: 'tool', tool_call_id: call.id, content: parallel.content })
        group.next = ordinal + 1
        continue
      }
      let status: CallReceipt['status'] = 'invalid', code: string | undefined, fields: { path: string; fix: string }[] = []
      let message: string | undefined, diagnostic: InputDiagnostic | undefined, details: Record<string, unknown> | undefined, suggestion: string | undefined
      let failureShape: string[] | undefined
      let content: string | undefined
      const name = call.function.name, tool = !group.toolNames || group.toolNames.includes(name) ? tools.get(name) : undefined
      const input = normalizeToolInputJson(call.function.arguments, false, false)
      let evidence: ToolEvidence | undefined, resultJson: string | undefined
      if (group.unknownWrite && limits.repetitions !== undefined) {
        status = 'blocked'; code = 'HARNESS_OPERATION_PENDING'; fields = [{ path: '/name', fix: 'Wait for the previous operation to be reconciled.' }]
      } else if (group.calls.length > 1 && host.singletonTools?.includes(name)) {
        code = 'HARNESS_TOOL_REQUIRES_SINGLE_CALL'; fields = [{ path: '/name', fix: 'Submit exactly one call to this tool, by itself.' }]
      } else if (!tool) {
        code = 'HARNESS_TOOL_UNAVAILABLE'; fields = [{ path: '/name', fix: 'Choose a tool from this request, or answer directly.' }]
        message = `The tool ${name} was not offered to this work in this turn.`
      } else if (input.kind !== 'parsed' || !object(input.value)) {
        code = 'HARNESS_TOOL_ARGUMENTS'; ({ fields, message, diagnostic } = argumentJsonFeedback(name, call.function.arguments, input))
      } else if (!tool.validate(input.value)) {
        const errors = tool.validate.errors ?? []
        failureShape = errors.map(error => `${error.schemaPath}:${fieldPattern(error.instancePath)}${error.keyword === 'required' ? '/' + pointer(error.params.missingProperty) : ''}`)
        code = 'HARNESS_TOOL_ARGUMENTS'; fields = errors.slice(0, 8).map(error => ({
          path: '/arguments' + error.instancePath + (error.keyword === 'required' ? '/' + pointer(error.params.missingProperty) :
            error.keyword === 'additionalProperties' ? '/' + pointer(error.params.additionalProperty) : ''),
          fix: error.message ?? 'Use the declared tool parameter type.',
        }))
        message = 'The tool was not run because its arguments did not match the declared parameters.'
        diagnostic = argumentSchemaDiagnostic(name, tool.validate, input.value)
      } else {
        signal.throwIfAborted(); host.guard()
        try {
          authorizeTool(name, tool.contract, input.value, 'invoke')
          const key = JSON.stringify([name, canonical(tool.replayIdentity?.(input.value) ?? input.value)])
          const previous = results.get(key)
          if (previous && !tool.refreshResult && (!tool.registered || effectFor(tool.contract, input.value) === 'read')) {
            const previousResult = JSON.parse(history[previous.index]!.content!).data
            tool.validateReplay?.(input.value, previousResult)
            previous.hits++
            const updated = tool.refreshReplay && JSON.stringify({ status: 'ok', data: tool.refreshReplay(input.value, previousResult) })
            if (updated && updated !== history[previous.index]!.content) {
              content = updated; status = 'ok'; group.advanced = true
              results.set(key, { index: history.length, hits: 0 })
            } else if (limits.repetitions !== undefined && previous.hits >= limits.repetitions) { status = 'blocked'; code = 'HARNESS_TOOL_NO_PROGRESS'; fields = [{ path: '/arguments', fix: 'Use the existing result, a different cursor, or finish.' }] }
            else { status = 'reused'; content = history[previous.index]!.content! }
            if (content && outcomeNeedsAttention(updated ? JSON.parse(updated).data : previousResult)) group.needsAttention = true
          } else {
            group.started = true
            const operationKey = `${round}:${ordinal}`
            if (host.prepare) host.prepare(state(round), operationKey, name, canonical(input.value), tool.contract.version, effectFor(tool.contract, input.value))
            else host.checkpoint?.(state(round))
            if (wasDispatched && !tool.refreshResult) tool.validateReplay?.(input.value)
            const recovered = wasDispatched && !tool.interruptibleRead ? host.reconcile?.(operationKey, name) : undefined
            if (wasDispatched && !tool.interruptibleRead && !safeToResume(recovered, limits.repetitions !== undefined)) throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'This interrupted tool must be reconciled by its original identity')
            const result = recovered?.confirmed ? recovered.result : await execute(tool, input.value, operationKey)
            if (recovered?.confirmed) tool.validateReplay?.(input.value, result)
            evidence = effectEvidence(tool.contract, input.value, result)
            if (outcomeNeedsAttention(result) || needsAttention(evidence)) group.needsAttention = true
            const encoded = encode(operationKey, result, !!tool.interruptibleRead, evidence)
            content = encoded.content; resultJson = encoded.resultJson ?? JSON.stringify({ data: result })
            if (!previous || history[previous.index]?.content !== content) group.advanced = true
            results.set(key, { index: history.length, hits: 0 }); status = 'ok'
          }
        } catch (error) {
          if (error instanceof ToolOutcomeError) evidence ??= error.evidence
          status = 'failed'; ({ code, fields, message, diagnostic, details, suggestion } = toolExecutionFeedback(error, `${round}:${ordinal}`, !tool.interruptibleRead))
          if (code === 'HARNESS_OPERATION_UNKNOWN') { evidence ??= { state: 'unknown' }; group.unknownWrite = limits.repetitions !== undefined; status = 'blocked' }
        }
      }
      signal.throwIfAborted(); host.guard()
      if (limits.repetitions !== undefined && (status === 'invalid' || status === 'failed')) {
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
      if (status === 'failed' || status === 'blocked' || status === 'invalid') group.needsAttention = true
      const reply = content ?? JSON.stringify({ status, code, message: message ?? fields[0]?.fix, fields, diagnostic, details, suggestion })
      history.push({ role: 'tool', tool_call_id: call.id, content: reply })
      group.next = ordinal + 1
      group.started = false
      host.settle({ callId: call.id, tool: name, status, ...(code ? { code } : {}), ...(evidence ? { evidence } : {}), resultJson: resultJson ?? reply }, round, ordinal, state(round))
    }
    if (group.unknownWrite) return { state: 'blocked', reason: 'HARNESS_OPERATION_UNKNOWN' }
    if (host.deliveryComplete?.(round, group.needsAttention)) return { state: 'completed' }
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
    noProgressRounds = limits.repetitions === undefined || informed ? 0 : noProgressRounds + 1
    if (limits.repetitions !== undefined && !informed && (group.reachedLimit || noProgressRounds >= limits.repetitions))
      return { state: 'blocked', reason: 'HARNESS_TOOL_NO_PROGRESS', ...(group.blockedCause ? { cause: group.blockedCause } : {}) }
    // A round with a new result advanced the work. Its mixed failures should
    // not take the next round's correction chance away.
    if (group.advanced) unsuccessful.clear()
    group = undefined
    host.checkpoint?.(state(round + 1))
  }
}

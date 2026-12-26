import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020.js'
import { createHash } from 'node:crypto'
import { invalidWireToolName, ModelError, rejectedToolBatch, ToolBatchError, type ChatMessage, type Completion, type ToolCall, type ToolDefinition } from '../model/adapter'
import { normalizeToolInputJson } from '../model/json-normalization'
import { ContractError } from '../../shared/validation'
import defaults from '../../shared/contracts/development-defaults.json'
import type { WaitKey } from './kernel'
import { diagnosticContext, inputDiagnostic, issue, type InputDiagnostic, type InputIssue } from '../../shared/input-diagnostic'
import { argumentJsonFeedback, argumentSchemaDiagnostic, resultLimit, toolExecutionFeedback, ToolOutcomeError } from './tool-feedback'
import { authorizeDelivery, authorizeTool, available, deliveryAfter, deliveryControlError, deliverySchema, effectEvidence, effectFor, offerTool, registeredTool, type DeliveryAfter, type DeliveryFollowup, type ToolContract, type ToolEffect, type ToolEvidence, type ToolInput } from './tool-contract'

export type ReviewRequest = (messages: ChatMessage[], signal: AbortSignal, onText: (text: string) => void, valid: () => void,
  onRequest: (link: import('../model/request-evidence').RequestLink) => void) => Promise<Completion>
export type ToolWaitScope = {
  valid(): void
  review(lease: import('../model/service').ModelLease, ...args: Parameters<ReviewRequest>): Promise<Completion>
}
export type ToolScope = {
  valid(candidateAttemptId?: string): void
  wait<T>(key: WaitKey, work: (waiting: ToolWaitScope) => Promise<T>): Promise<{ value: T; scope: ToolScope }>
  suspend?(): never
  readonly operationKey: string
  readonly attemptId?: string
  readonly workId?: string
  readonly after?: DeliveryAfter
}
export class ToolWorkSuspended extends Error {}
export function immediateToolScope(identity: Pick<ToolScope, 'operationKey' | 'attemptId' | 'workId'>, valid: () => void): ToolScope {
  const scope: ToolScope = { ...identity, valid, wait: async (_key, work) => ({ value: await work({ valid,
    review: () => { throw new ContractError('HARNESS_APPROVAL_UNAVAILABLE', 'Approval review requires a host approval segment') } }), scope }) }
  return scope
}
export type HarnessTool = Readonly<{
  definition: ToolDefinition
  /** Registered to settle durable calls; never offered for a new model turn. */
  replayOnly?: true
  /** Availability in the next catalog, independent of settling an accepted call. */
  modelAvailable?(): boolean
  modelDescription?(): string
  /** New turns may offer a narrower schema than the registered replay contract. */
  offerParameters?: ToolDefinition['function']['parameters']
  enforceOfferParameters?: boolean
  argumentHint?(input: ToolInput): Pick<InputIssue, 'path' | 'expected' | 'fix'> | undefined
  contract?: ToolContract
  leaseMs?: number
  interruptibleRead?: boolean
  /** Host-only continuation. It never runs inside a model or tool segment. */
  hostWait?(input: ToolInput, workId: string, signal: AbortSignal, valid: () => void): Promise<unknown>
  permitsIndependentReads?: boolean
  parallelTarget?(input: ToolInput): string | undefined
  refreshResult?: boolean
  replayIdentity?(input: ToolInput): ToolInput
  validateReplay?(input: ToolInput, previous?: unknown): void
  refreshReplay?(input: ToolInput, previous: unknown): unknown
  /** Inspect the original adapter outcome without dispatching a business action. */
  inspectOperation?(key: string, workId: string, input: ToolInput): unknown
  reconcile?(key: string, workId?: string): Reconciliation
  /** A trusted control tool can declare a transition without a business write. */
  workOutcome?(input: ToolInput): Omit<Extract<DeliveryFollowup, { kind: 'finish' }>, 'ordinal'> | Omit<Extract<DeliveryFollowup, { kind: 'wait' }>, 'ordinal'>
  /** The model must receive the other tool results before requesting this transition. */
  afterToolResults?: true
  run(input: ToolInput, signal: AbortSignal, scope: ToolScope): unknown | Promise<unknown>
}>
export type CallReceipt = Readonly<{ callId: string; tool: string; status: 'ok' | 'invalid' | 'reused' | 'blocked' | 'failed'; code?: string; evidence?: ToolEvidence; resultJson?: string }>
type Reconciliation = { confirmed: true; result: unknown } | { confirmed: false; notDispatched?: true }
type ModelTurnHost = {
  skillRevision?: string
  complete(messages: ChatMessage[], tools: ToolDefinition[] | undefined, signal: AbortSignal, refreshTools: () => ToolDefinition[]): Promise<Completion>
  allowedToolNames?(): readonly string[] | undefined
  projectCatalog?(offered: ToolDefinition[], history: readonly ChatMessage[]): ToolDefinition[]
  toolOrder?(name: string): number
  unavailableToolCorrection?(): string | undefined
  unofferedToolCorrection?(): string
  acceptText?(text: string): { text: string } | { code: string; correction: string } | { blocked: string }
  stageTerminalText?(text: string, round: number): void
  outcome?: 'declared' | 'bound-reply' | 'internal' | 'delegated'
  optionalSilentFinish?: boolean
  canFinishSilently?(): boolean
  missingDelivery?(): { code: string; correction: string } | undefined
  resolveOutcomeWait?(eventId: string): WaitKey
  authorizeInternalOutcome?(): void
  deliveryComplete?(round?: number, needsAttention?: boolean): boolean
  retainToolPreamble?: boolean
  singletonTools?: readonly string[]
  resultPaging?: boolean
  guard(): void
  settle(receipt: CallReceipt, round: number, ordinal: number, state: ModelCheckpoint): void
  checkpoint?(state: ModelCheckpoint): void
  /** Registers the entire accepted model response before any action is dispatched. */
  acceptModelTurn?(state: ModelCheckpoint, signal: 'tool_calls' | 'stop'): void
  park?(round: number): boolean
  /** Installs this exact wait and advances the checkpoint atomically. */
  afterDeliveryWait?(operationKey: string, target: WaitKey, state: ModelCheckpoint): void
  prepare?(state: ModelCheckpoint, operationKey: string, tool: string, input: string, version: number, effect: ToolEffect): void
  execute?(tool: HarnessTool, input: ToolInput, signal: AbortSignal, operationKey: string, independent?: boolean): Promise<unknown>
  reconcile?(operationKey: string, tool: string): Reconciliation
  settledResult?(operationKey: string): { data?: unknown } | undefined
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
  terminal?: Exclude<ModelWorkOutcome, { state: 'waiting' }>
  group?: { calls: ToolCall[]; callIssues?: Record<number, InputIssue>; toolNames?: string[]; strictOfferSchemas?: string[]; historyQueryVersion?: 2; failures?: string[]; newDiagnostic?: true; blockedCause?: string; next: number; started: boolean; advanced: boolean; reachedLimit: boolean; unknownWrite: boolean; needsAttention?: true;
    skillSnapshot?: { revision: string; schemaDigest: string; contractDigest: string }
    parallel?: Record<number, { status: 'ok' | 'failed' | 'blocked'; content: string; code?: string }>; parallelStarted?: number[]; followup?: DeliveryFollowup }
}
export type ModelWorkOutcome = { state: 'completed'; text?: string } | { state: 'blocked'; reason: string; cause?: string } | { state: 'waiting' }
export const outcomeUndeclared = 'HARNESS_OUTCOME_UNDECLARED'
export const finishWorkGuidance = 'Call finish_work by itself only after reviewing tool results and completing everything the user requested, when no further reply is needed.'
export const workOutcomeGuidance = `${finishWorkGuidance} To wait after asking a question, use the wait option on that delivery or wait_for_event with its event ID.`

export function workOutcomeTools(host: Pick<ModelTurnHost, 'authorizeInternalOutcome' | 'resolveOutcomeWait' | 'afterDeliveryWait'>): HarnessTool[] {
  const internal = host.authorizeInternalOutcome
  const result: HarnessTool[] = [{
    definition: { type: 'function', function: { name: 'finish_work', description: internal ? 'End this work. Put any authorized result for your parent in internal_result.' : finishWorkGuidance,
      parameters: { type: 'object', properties: internal ? { internal_result: { type: 'string', pattern: '\\S' } } : {}, additionalProperties: false } } },
    contract: { version: 1, effect: 'internal', delegatedInternal: true, authorize: input => { if (input.internal_result !== undefined) internal!() } }, interruptibleRead: true,
    ...(!internal ? { afterToolResults: true as const } : {}),
    workOutcome: input => ({ kind: 'finish', ...(typeof input.internal_result === 'string' ? { internalResult: input.internal_result } : {}) }), run: () => ({ declared: 'finish' }),
  }]
  const resolve = host.resolveOutcomeWait
  if (resolve && host.afterDeliveryWait) result.push({
    definition: { type: 'function', function: { name: 'wait_for_event', description: 'Wait for an existing authorized event by the event_id returned by a tool. This action does not send a new message.',
      parameters: { type: 'object', properties: { event_id: { type: 'string', minLength: 1, maxLength: 256 } }, required: ['event_id'], additionalProperties: false } } },
    contract: { version: 1, effect: 'internal', authorize: input => { resolve(String(input.event_id)) } }, interruptibleRead: true,
    workOutcome: input => ({ kind: 'wait', target: resolve(String(input.event_id)) }), run: () => ({ declared: 'wait' }),
  })
  return result
}
const ajv = new Ajv2020({ allErrors: true, strict: false })
const validatorLimit = 64
const validators = new Map<string, { schema: object; validate: ValidateFunction }>()
const object = (value: unknown): value is ToolInput => !!value && typeof value === 'object' && !Array.isArray(value)
const outcomeNeedsAttention = (data: unknown) => object(data) && (typeof data.code === 'string' && ['not_applied', 'failed', 'cancelled'].includes(String(data.state))
  || object(data.error) || Array.isArray(data.warnings) && data.warnings.length > 0)
const needsAttention = (evidence: ToolEvidence | undefined) => evidence && ['not_applied', 'unknown'].includes(evidence.state)
const safeToResume = (result: Reconciliation | undefined) => result && (result.confirmed || result.notDispatched)
const replayable = (tool: HarnessTool, input: ToolInput) => !!tool.workOutcome || !!tool.interruptibleRead && effectFor(registeredTool(tool), input) === 'read'
const pointer = (value: string) => value.replaceAll('~', '~0').replaceAll('/', '~1')
// Exact positions are useful in the reply, but moving the same failure to a
// different array item does not give the loop new information.
const fieldPattern = (path: string) => path.replace(/\/\d+(?=\/|$)/g, '/*')
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (object(value)) return '{' + Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',') + '}'
  return JSON.stringify(value)
}
function checkGroup(response: Completion): Pick<Completion, 'calls' | 'callIssues'> {
  const reject = (path: string, expected: string): never => { throw rejectedToolBatch('HARNESS_TOOL_GROUP_INVALID', path, expected) }
  const seen = new Set<string>()
  const callIssues = { ...response.callIssues }
  const calls = response.calls.map((call, index) => {
    const path = `/tool_calls/${index}`
    if (typeof call?.id !== 'string' || !call.id || call.id.length > 200 || seen.has(call.id)) reject(`${path}/id`, 'A nonempty call ID unique to this batch')
    seen.add(call.id)
    const invalid = (field: string, expected: string) => {
      callIssues[index] ??= issue('HARNESS_TOOL_CALL_INVALID', `${path}/${field}`, expected, 'This call was not executed. Correct this field and resubmit only this call if needed.')
    }
    const named = typeof call.function?.name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(call.function.name)
    const encoded = typeof call.function?.arguments === 'string'
    if (call.type !== 'function') invalid('type', 'function')
    if (!named) invalid('function/name', 'An offered tool name using letters, digits, underscores or hyphens')
    if (!encoded) invalid('function/arguments', 'Tool arguments encoded as a string')
    return callIssues[index] ? { id: call.id, type: 'function' as const, function: { name: named ? call.function.name : invalidWireToolName, arguments: encoded ? call.function.arguments : '{}' } } : call
  })
  return { calls, ...(Object.keys(callIssues).length ? { callIssues } : {}) }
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
  const controlsOffered = host.outcome && host.outcome !== 'delegated' ? workOutcomeTools(host)
    : host.optionalSilentFinish ? workOutcomeTools({}).map(tool => ({ ...tool, modelAvailable: host.canFinishSilently })) : []
  const tools = new Map([...provided, ...controlsOffered].map(tool => {
    const name = tool.definition.function.name, contract = registeredTool(tool)
    const argumentSchema = deliverySchema(tool.definition.function.parameters, contract)
    return [name, { ...tool, contract, registered: !!tool.contract, validate: validateToolShape(argumentSchema),
      validateOffer: tool.enforceOfferParameters && tool.offerParameters ? validateToolShape(deliverySchema(tool.offerParameters, contract)) : undefined,
      run: (input: ToolInput, signal: AbortSignal, scope: ToolScope) => {
        const check = (guard: ToolScope['valid']) => (attemptId?: string) => { guard(attemptId); authorizeTool(name, contract, input, 'commit') }
        const after = deliveryAfter(contract, input)
        const payload = after ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'after')) : input
        const wrap = (active: ToolScope): ToolScope => ({ ...active, after, valid: check(active.valid),
          wait: async (key, work) => {
            const next = await active.wait(key, waiting => work({ ...waiting, valid: check(waiting.valid) }))
            return { value: next.value, scope: wrap(next.scope) }
          } })
        return tool.run(payload, signal, wrap(scope))
      }, validateReplay: (input: ToolInput, previous?: unknown) => {
        authorizeTool(name, contract, input, 'replay'); tool.validateReplay?.(input, previous)
      } }]
  }))
  if (tools.size !== provided.length + controlsOffered.length) throw new ContractError('HARNESS_TOOL_INVALID', 'Tool names must be distinct')
  const history = checkpoint?.history ?? [], unsuccessful = new Map(checkpoint?.unsuccessful), results = new Map(checkpoint?.results)
  let group = checkpoint?.group, finishRetryUsed = checkpoint?.finishRetryUsed
  const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
  const contractDigest = (names: string[]) => digest(names.map(name => {
    const tool = tools.get(name)
    return tool ? [name, tool.contract.version, tool.contract.effect, tool.definition.function.parameters] : null
  }))
  if (group && (host.skillRevision || group.skillSnapshot) && (!group.skillSnapshot || !group.toolNames ||
    host.skillRevision !== group.skillSnapshot.revision || contractDigest(group.toolNames) !== group.skillSnapshot.contractDigest))
    throw new ContractError('SKILL_RESTORE_BLOCKED', 'The original tool contracts are unavailable.')
  const validator = (tool: HarnessTool & { validate: ValidateFunction; validateOffer?: ValidateFunction }) =>
    group?.strictOfferSchemas?.includes(tool.definition.function.name) && tool.validateOffer ? tool.validateOffer : tool.validate
  const corrections = new Set(checkpoint?.corrections), previousTextRetry = checkpoint?.textRetryUsed
  if (checkpoint?.terminal) { signal.throwIfAborted(); host.guard(); return checkpoint.terminal }
  let noProgressRounds = checkpoint?.noProgressRounds ?? 0
  const execute = (tool: HarnessTool, input: ToolInput, operationKey: string, independent = false) => host.execute
    ? host.execute(tool, input, signal, operationKey, independent)
    : tool.run(input, signal, immediateToolScope({ operationKey }, host.guard))
  const encode = (key: string, data: unknown, read: boolean, evidence?: ToolEvidence, delivery = false) => {
    const result = JSON.stringify({ status: 'ok', data, ...(delivery && evidence ? { delivery: { operation_key: key, ...evidence } } : {}) })
    const bytes = Buffer.byteLength(result)
    if (bytes <= defaults.read.content_response_bytes) return { content: result }
    if (!host.prepare || !host.resultPaging && (read || !evidence)) throw resultLimit(bytes, read)
    const reference = { result_ref: key, details_available: true, result_bytes: bytes }
    const preview = JSON.stringify({ status: 'ok', data: { ...reference, ...(evidence ? { effect: evidence } : {}) } })
    const content = Buffer.byteLength(preview) <= defaults.read.content_response_bytes ? preview
      : JSON.stringify({ status: 'ok', data: { ...reference, ...(evidence ? { effect: { state: evidence.state } } : {}) } })
    return { content, resultJson: JSON.stringify({ data }) }
  }
  const state = (nextRound: number): ModelCheckpoint => ({ nextRound, history, unsuccessful: [...unsuccessful], results: [...results],
    ...(finishRetryUsed ? { finishRetryUsed } : {}), ...(previousTextRetry ? { textRetryUsed: true } : {}),
    ...(corrections.size ? { corrections: [...corrections] } : {}), ...(noProgressRounds ? { noProgressRounds } : {}), ...(group ? { group } : {}) })
  const accept = (value: ModelCheckpoint, source: 'tool_calls' | 'stop') => {
    if (host.acceptModelTurn) host.acceptModelTurn(value, source)
    else host.checkpoint?.(value)
  }
  const control = (tool: HarnessTool & { contract: ToolContract }, input: ToolInput) => {
    const after = deliveryAfter(tool.contract, input)
    const declared = tool.contract.controlsWork?.(input)
    return { explicit: !!tool.workOutcome || after === 'finish' || after === 'wait_for_answer' || declared === 'explicit', legacy: declared === true }
  }
  const confirmedFollowup = (name: string, tool: HarnessTool & { contract: ToolContract }, input: ToolInput, evidence: ToolEvidence | undefined, ordinal: number): DeliveryFollowup | undefined => {
    if (tool.workOutcome) return { ...tool.workOutcome(input), ordinal }
    const { contract } = tool
    const after = deliveryAfter(contract, input)
    if (after === 'continue' || evidence?.state !== 'confirmed' || !evidence.results?.length) return
    if (!after) return
    if (after === 'respond') return group?.calls.length === 1 ? { kind: 'respond', ordinal } : undefined
    if (after === 'finish') {
      if (contract.delivery?.finishOnlyAlone && (group?.calls.length !== 1 || group.needsAttention)) return
      return { kind: 'finish', ordinal }
    }
    const target = contract.delivery?.answerEvent?.(evidence)
    if (!target) throw deliveryControlError(name, 'HARNESS_DELIVERY_WAIT_UNAVAILABLE', 'The confirmed delivery did not identify an answer event. Check the receipt before waiting.')
    return { kind: 'wait', ordinal, target }
  }
  for (let round = checkpoint?.nextRound ?? 1; ; round++) {
    signal.throwIfAborted(); host.guard()
    if (!group) {
      if (round > 1 && host.park?.(round - 1)) return { state: 'waiting' }
      if (!host.outcome && host.deliveryComplete?.()) return { state: 'completed' }
      const allowed = host.allowedToolNames?.()
      const catalog = () => {
        const entries = [...tools].filter(([name, tool]) => !tool.replayOnly && (!allowed || allowed.includes(name) || !!tool.workOutcome) && available(tool.contract) && tool.modelAvailable?.() !== false)
        const order = host.toolOrder
        if (order) entries.sort(([left], [right]) => order(left) - order(right))
        const definitions = entries.map(([, tool]) => {
          const definition = tool.offerParameters || tool.modelDescription ? { ...tool.definition, function: { ...tool.definition.function,
            parameters: tool.offerParameters ?? tool.definition.function.parameters, description: tool.modelDescription?.() ?? tool.definition.function.description } } : tool.definition
          return offerTool(definition, tool.contract)
        })
        return host.projectCatalog?.(definitions, history) ?? definitions
      }
      let offered = catalog()
      let response: Completion
      try {
        response = await host.complete([...initial, ...history], offered.length ? offered : undefined, signal, () => offered = catalog())
        if (response.finish === 'tool_calls') response = { ...response, ...checkGroup(response) }
      }
      catch (error) {
        if (!host.outcome && limits.repetitions === undefined && error instanceof ToolBatchError && error.formatDiagnostic?.next_action.kind === 'resubmit_tool_batch') {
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
        const missing = host.missingDelivery?.()
        if (missing) {
          if (corrections.has(missing.code)) return { state: 'blocked', reason: missing.code }
          corrections.add(missing.code)
          history.push({ role: 'user', content: missing.correction })
          host.checkpoint?.(state(round + 1))
          continue
        }
        const empty = !response.text.trim()
        if (empty && host.canFinishSilently?.() === false) {
          const code = 'HARNESS_REPLY_MISSING'
          if (corrections.has(code)) return { state: 'blocked', reason: code }
          corrections.add(code)
          history.push({ role: 'user', content: JSON.stringify({ harness_delivery: 'Nothing has been delivered. Answer with final text or complete the requested action.' }) })
          host.checkpoint?.(state(round + 1))
          continue
        }
        if (host.outcome === 'internal' || host.outcome === 'delegated') {
          const terminal = { state: 'completed' as const, ...(empty ? {} : { text: response.text }) }
          accept({ ...state(round), terminal }, 'stop')
          return terminal
        }
        if (host.outcome === 'declared' || empty) {
          const terminal = host.outcome === 'declared' || host.outcome === 'bound-reply'
            ? { state: 'blocked' as const, reason: outcomeUndeclared }
            : { state: 'completed' as const }
          accept({ ...state(round), terminal }, 'stop')
          return terminal
        }
        const accepted = host.acceptText?.(response.text) ?? { text: response.text }
        if ('text' in accepted) {
          if (accepted.text.trim()) host.stageTerminalText?.(accepted.text, round)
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
      group = { calls: response.calls, callIssues: response.callIssues, toolNames: offered.map(tool => tool.function.name),
        strictOfferSchemas: offered.map(tool => tool.function.name).filter(name => tools.get(name)?.validateOffer),
        next: 0, started: false, advanced: false, reachedLimit: false, unknownWrite: false }
      if (host.skillRevision) {
        group.skillSnapshot = { revision: host.skillRevision, contractDigest: contractDigest(group.toolNames!), schemaDigest: digest(offered) }
      }
      if (group.calls.length > 1 && group.calls.some(call => host.skillRevision && call.function.name === 'load_skill' ||
        call.function.name === 'activate_skill' && offered.some(tool => tool.function.name === 'activate_skill'))) {
        group.callIssues = Object.fromEntries(group.calls.map((_, index) => [index, issue('SKILL_LOAD_REQUIRES_SINGLE_CALL',
          `/tool_calls/${index}/function/name`, 'A standalone skill load', 'No calls ran. Load the skill alone, then use the next catalog.')]))
      }
      accept(state(round), 'tool_calls')
    }
    const controls = group.calls.flatMap((call, ordinal) => {
      if (group!.callIssues?.[ordinal]) return []
      const tool = !group!.toolNames || group!.toolNames.includes(call.function.name) ? tools.get(call.function.name) : undefined
      if (!tool || group!.calls.length > 1 && tool.afterToolResults) return []
      const parsed = normalizeToolInputJson(call.function.arguments, false, false)
      if (parsed.kind !== 'parsed' || !object(parsed.value) || !validator(tool)(parsed.value)) return []
      const selected = control(tool, parsed.value)
      return selected.explicit || selected.legacy ? [{ ordinal, ...selected }] : []
    })
    const conflicting = new Set(controls.length > 1 && controls.some(item => item.explicit) ? controls.map(item => item.ordinal) : [])
    // Trusted adapters declare a concrete resource for effects that can run
    // with siblings. Unscoped effects and intersecting resources stay ordered.
    if (limits.repetitions === undefined && group.calls.length > 1) {
      const batch = group
      const boundary = batch.calls.findIndex((call, ordinal) => ordinal >= batch.next && tools.get(call.function.name)?.hostWait)
      const candidates = batch.calls.flatMap((call, ordinal) => {
        if (boundary !== -1 && ordinal >= boundary) return []
        if (batch.callIssues?.[ordinal]) return []
        const tool = !batch.toolNames || batch.toolNames.includes(call.function.name) ? tools.get(call.function.name) : undefined
        const parsed = normalizeToolInputJson(call.function.arguments, false, false)
        if (!tool || tool.afterToolResults || conflicting.has(ordinal) || parsed.kind !== 'parsed' || !object(parsed.value) || !validator(tool)(parsed.value) || host.singletonTools?.includes(call.function.name)) return []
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
        let evidence: ToolEvidence | undefined, resultJson: string | undefined, followup: DeliveryFollowup | undefined
        try {
          authorizeTool(call.function.name, tool.contract, input, 'invoke')
          authorizeDelivery(call.function.name, tool.contract, input, !!host.afterDeliveryWait)
          host.prepare?.(state(round), key, call.function.name, canonical(input), tool.contract.version, effectFor(tool.contract, input))
          const mustReconcile = dispatched && !replayable(tool, input)
          const recovered = mustReconcile ? host.reconcile?.(key, call.function.name) : undefined
          if (mustReconcile && !safeToResume(recovered)) throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'The interrupted write must be reconciled')
          const data = recovered?.confirmed ? recovered.result : await execute(tool, input, key, true)
          if (recovered?.confirmed) tool.validateReplay?.(input, data)
          evidence = effectEvidence(tool.contract, input, data)
          if (outcomeNeedsAttention(data) || needsAttention(evidence)) batch.needsAttention = true
          const encoded = encode(key, data, !!tool.interruptibleRead, evidence, !!tool.contract.delivery)
          resultJson = encoded.resultJson
          const { content } = encoded
          followup = confirmedFollowup(call.function.name, tool, input, evidence, ordinal)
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
        if (followup) batch.followup = followup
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
      const validate = tool && validator(tool)
      const input = normalizeToolInputJson(call.function.arguments, false, false)
      let evidence: ToolEvidence | undefined, resultJson: string | undefined
      const structural = group.callIssues?.[ordinal]
      if (structural) {
        code = 'HARNESS_TOOL_CALL_INVALID'; fields = [{ path: structural.path, fix: structural.fix }]
        diagnostic = inputDiagnostic(diagnosticContext(name, 'tool_batch', 'resubmit_tool_call'), [structural])
      } else if (group.unknownWrite && limits.repetitions !== undefined) {
        status = 'blocked'; code = 'HARNESS_OPERATION_PENDING'; fields = [{ path: '/name', fix: 'Wait for the previous operation to be reconciled.' }]
      } else if (group.calls.length > 1 && tool?.afterToolResults) {
        code = 'HARNESS_TOOL_REQUIRES_SINGLE_CALL'
        fields = [{ path: '/name', fix: 'Review the other tool results first. Call finish_work by itself only when no work or reply remains.' }]
        diagnostic = inputDiagnostic(diagnosticContext(name, 'tool_batch', 'resubmit_tool_call'),
          [issue(code, '/name', 'A standalone finish call after the tool results', fields[0]!.fix)])
      } else if (group.calls.length > 1 && host.singletonTools?.includes(name)) {
        code = 'HARNESS_TOOL_REQUIRES_SINGLE_CALL'; fields = [{ path: '/name', fix: 'Submit exactly one call to this tool, by itself.' }]
      } else if (!tool) {
        code = 'HARNESS_TOOL_UNAVAILABLE'; fields = [{ path: '/name', fix: host.unofferedToolCorrection?.() ?? 'Choose a tool from this request, or answer directly.' }]
        message = `The tool ${name} was not offered to this work in this turn.`
      } else if (input.kind !== 'parsed' || !object(input.value)) {
        code = 'HARNESS_TOOL_ARGUMENTS'; ({ fields, message, diagnostic } = argumentJsonFeedback(name, call.function.arguments, input))
      } else if (!validate!(input.value)) {
        const errors = validate!.errors ?? []
        failureShape = errors.map(error => `${error.schemaPath}:${fieldPattern(error.instancePath)}${error.keyword === 'required' ? '/' + pointer(error.params.missingProperty) : ''}`)
        code = 'HARNESS_TOOL_ARGUMENTS'; fields = errors.slice(0, 8).map(error => ({
          path: '/arguments' + error.instancePath + (error.keyword === 'required' ? '/' + pointer(error.params.missingProperty) :
            error.keyword === 'additionalProperties' ? '/' + pointer(error.params.additionalProperty) : ''),
          fix: error.message ?? 'Use the declared tool parameter type.',
        }))
        message = 'The tool was not run because its arguments did not match the declared parameters.'
        const hint = validate === tool.validateOffer ? tool.argumentHint?.(input.value) : undefined
        if (hint) {
          fields = [{ path: hint.path, fix: hint.fix }, ...fields.filter(field => field.path !== hint.path)].slice(0, 8)
        }
        diagnostic = argumentSchemaDiagnostic(name, validate!, input.value, hint && issue(code, hint.path, hint.expected, hint.fix))
      } else if (conflicting.has(ordinal)) {
        code = 'HARNESS_DELIVERY_AFTER_CONFLICT'
        message = 'Choose at most one finish or wait instruction in this tool batch. Independent calls can stay in the batch.'
        diagnostic = deliveryControlError(name, code, message).diagnostic
      } else {
        signal.throwIfAborted(); host.guard()
        try {
          authorizeTool(name, tool.contract, input.value, 'invoke')
          authorizeDelivery(name, tool.contract, input.value, !!host.afterDeliveryWait)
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
            const mustReconcile = wasDispatched && !replayable(tool, input.value)
            const recovered = mustReconcile ? host.reconcile?.(operationKey, name) : undefined
            if (mustReconcile && !safeToResume(recovered)) throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'This interrupted tool must be reconciled by its original identity')
            const result = recovered?.confirmed ? recovered.result : await execute(tool, input.value, operationKey)
            if (recovered?.confirmed) tool.validateReplay?.(input.value, result)
            evidence = effectEvidence(tool.contract, input.value, result)
            if (outcomeNeedsAttention(result) || needsAttention(evidence)) group.needsAttention = true
            const encoded = encode(operationKey, result, !!tool.interruptibleRead, evidence, !!tool.contract.delivery)
            const followup = confirmedFollowup(name, tool, input.value, evidence, ordinal)
            if (followup) group.followup = followup
            content = encoded.content; resultJson = encoded.resultJson ?? JSON.stringify({ data: result })
            if (!previous || history[previous.index]?.content !== content) group.advanced = true
            results.set(key, { index: history.length, hits: 0 }); status = 'ok'
          }
        } catch (error) {
          if (error instanceof ToolWorkSuspended) return { state: 'waiting' }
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
    if (group.followup) {
      const followup = group.followup, call = group.calls[followup.ordinal]!, name = call.function.name
      const operation = `${round}:${followup.ordinal}`
      const parsed = normalizeToolInputJson(call.function.arguments, false, false)
      const tool = tools.get(name)
      let available = false
      try {
        if (!tool || parsed.kind !== 'parsed' || !object(parsed.value)) throw new ContractError('HARNESS_TOOL_UNAVAILABLE', 'The original delivery contract is unavailable.')
        const persisted = host.settledResult?.(operation)
        const message = persisted ? undefined : [...history].reverse().find(item => item.tool_call_id === call.id)
        tool.validateReplay(parsed.value, persisted ? persisted.data : message?.content ? JSON.parse(message.content).data : undefined)
        const resolved = tool.workOutcome?.(parsed.value)
        if (resolved?.kind === 'wait' && (followup.kind !== 'wait' || canonical(resolved.target) !== canonical(followup.target)))
          throw deliveryControlError(name, 'HARNESS_OUTCOME_WAIT_CHANGED', 'The original event is no longer available for this wait.')
        authorizeDelivery(name, tool.contract, parsed.value, !!host.afterDeliveryWait)
        available = true
      } catch (error) {
        history.push({ role: 'user', content: JSON.stringify({ harness_delivery_after: { status: 'failed', ...toolExecutionFeedback(error, operation, false) } }) })
      }
      if (available && followup.kind === 'respond') history.push({ role: 'user', content: JSON.stringify({ harness_delivery_after: {
        action: 'respond', operation, guidance: 'Use the confirmed receipt to answer the learner. Complete any remaining work first.' } }) })
      const implicitLegacyFinish = tool?.contract.delivery?.allowResponse && parsed.kind === 'parsed' && object(parsed.value) && !parsed.value.after
      if (available && followup.kind === 'finish' && !implicitLegacyFinish) {
        const missing = host.missingDelivery?.()
        if (!missing) return { state: 'completed', ...(followup.internalResult ? { text: followup.internalResult } : {}) }
        history.push({ role: 'user', content: missing.correction })
      }
      if (available && followup.kind === 'wait') {
        group = undefined
        host.afterDeliveryWait!(operation, followup.target, state(round + 1))
        continue
      }
    }
    if (!host.outcome && host.deliveryComplete?.(round, group.needsAttention)) return { state: 'completed' }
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
    if (group.advanced) {
      unsuccessful.clear()
      corrections.delete('unavailableTool')
    }
    group = undefined
    host.checkpoint?.(state(round + 1))
  }
}

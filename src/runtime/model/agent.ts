import { createHash } from 'node:crypto'
import defaults from '../../shared/contracts/development-defaults.json'
import agentTemplate from './prompts/agent-v0.1.txt?raw'
import type { ModelRequest } from '../../shared/contracts.generated'
import { ContractError } from '../../shared/validation'
import { diagnosticContext, inputDiagnostic, inputTarget, issue as inputIssue, pointerPart, type DiagnosticAction, type DiagnosticQuery, type InputDiagnostic, type InputIssue, type RouterState } from '../../shared/input-diagnostic'
import { ModelError, ToolBatchError, type ChatMessage, type Completion, type ToolCall, type ToolDefinition } from './adapter'
import { ModelService, type ModelLease } from './service'

import { modelTools } from './tools'
import { modelToolRequest, modelToolResult, modelToolSuggestion, queryInputError, readOnlyToolResult, type ModelInputNormalization } from './tool-input'
import { accountingResultLimit } from './accounting'
import { type RequestLink } from './request-evidence'
import { capacityPlan, serializedInput, rejectedContext, ContextRejectedError, type RejectionStage } from './capacity'
import { operationReplayLimits } from './limits'
import { WorkerResultRejection, type WorkerProfile } from '../runner/worker-profile'
import { RUNNER_LIMITS } from '../runner/limits'
import { DISCOVER_INPUTS, READ_BOUND_INPUT, READ_WORK_OUTPUT, ROUTE_WORK, DRAFT_REPLAY, WORK_OUTPUT_REPEAT_NOTICE } from '../runner/orchestration-tool'
import { CONTENT_OPERATIONS } from '../runner/content-tree-host'
import { correctionFeedback } from './result-input'
import { normalizeToolInputJson } from './json-normalization'

const unknownOperationNotice = 'Do not repeat this operation. Query only the original operation ID if the capability provides a status query; otherwise keep the outcome unknown.'
export interface AgentHost {
  context?(messages: ChatMessage[], recovery?: ContextRecovery): Promise<ChatMessage[]>
  valid(): void
  state(state: 'running' | 'waiting', reason?: string): void
  budget(value: BudgetState): void
  record(kind: string, payload: Record<string, unknown>): void
  recordToolResult?(payload: Record<string, unknown>): void
  withResultEvidence?<Result>(validate: () => Result): Result
  tool(request: unknown, signal: AbortSignal): Promise<unknown>
  toolsSettled?(): void
  allowFormatCorrection?(): void
  yieldAfterTools?(): boolean
  routerState?(): RouterState
}
export interface ContextRecovery { overflow: true; partial?: string }
export function correctionMessage(diagnostic: InputDiagnostic): ChatMessage {
  const instruction = diagnostic.next_action.router_action === 'discover_input' ? 'Run all catalog queries in query and additional_queries. Then follow after_discovery. Keep completed operations and do not repeat operations with unknown outcomes.' : diagnostic.next_action.router_action ? 'Follow the single next_action in this diagnostic. Keep completed operations and do not repeat operations with unknown outcomes.' : diagnostic.next_action.kind === 'resubmit_tool_batch'
    ? 'The rejected tool batch was not executed. Resubmit only calls that are still needed. Do not repeat any earlier successful operations.'
    : diagnostic.next_action.kind === 'resubmit_tool_call'
      ? 'Correct and resubmit only rejected or skipped calls that are still needed. Keep successful results; never repeat completed operations or operations with unknown outcomes.'
      : diagnostic.next_action.kind === 'resubmit_result'
        ? 'Return the complete corrected result. Reuse successful resources, drafts and tool results; do not repeat completed operations.'
        : diagnostic.next_action.kind === 'reassess_bound_action'
          ? diagnostic.next_action.locked_decision ? 'Return exactly one bare JSON object with decision and reason. Preserve the locked decision; correct only the format.'
            : 'Reassess the same action without a suggested decision. Return exactly one bare JSON object with decision and reason. Do not use tools.'
          : 'Correct the reported issues and follow next_action. Reuse successful resources and do not repeat completed operations.'
  return correctionFeedback(diagnostic, instruction)
}

export function correctionWindow(maximum = 2): { admit(diagnostic: InputDiagnostic): boolean; progress(): void } {
  const seen = new Set<string>()
  return {
    admit(diagnostic) {
      const signature = JSON.stringify([diagnostic.contract, diagnostic.layer, diagnostic.issues.map(item => [item.code, inputTarget(item) ?? item.path, item.expected]).sort()])
      if (seen.size >= maximum || seen.has(signature)) return false
      seen.add(signature)
      return true
    },
    progress() { seen.clear() }
  }
}
export interface WorkerResultIssue {
  code: string
  path: string
  value: unknown
  message: string
  issues?: readonly InputIssue[]
  diagnostic?: InputDiagnostic
  requiredTool?: ToolTarget
  sources?: readonly { task_id: string; kind: 'record' | 'resource' | 'action'; id: string }[]
  bundle_resource_ids?: readonly string[]
}
export interface WorkerExecution<Result> {
  profile: WorkerProfile<Result>
  validateResult?(result: Result): WorkerResultIssue | null
  onResult(result: Result): void | Promise<void>
}
type LegacyBudgetLimits = NonNullable<ModelLease['config']['limits']> & { run_model_requests?: number; run_tool_requests?: number; run_tokens?: number; run_wall_ms?: number }
export interface BudgetState { model_requests: number; tool_requests: number; tokens: number; accounting: 'estimated' | 'mixed' | 'provider-usage'; cost: 'unknown'; template: 'agent-v0.1'; limits_version: string; unbounded_output_requests?: number; limits?: LegacyBudgetLimits }
export class RunBudget {
  private totals: { usageResponses: number; state: BudgetState } = { usageResponses: 0, state: { model_requests: 0, tool_requests: 0, tokens: 0, accounting: 'estimated', cost: 'unknown', template: 'agent-v0.1', limits_version: defaults.version } }
  private observations = new Map<string, { input: string[]; tokens: number; tools: string }>()
  private reservations = new Map<number, { messages: ChatMessage[]; tools: ToolDefinition[] | undefined; config: ModelLease['config'] }[]>()
  constructor(private config: ModelLease['config']) { this.config = structuredClone(config) }
  get state(): BudgetState { return this.totals.state }
  forAttempt(): RunBudget {
    const budget = new RunBudget(this.config)
    budget.totals = this.totals
    return budget
  }
  fits(messages: ChatMessage[], tools: ToolDefinition[] | undefined, config = this.config): boolean {
    return this.plan(messages, tools, config).fits
  }
  plan(messages: ChatMessage[], tools: ToolDefinition[] | undefined, config = this.config) {
    const observed = this.observations.get(JSON.stringify({ config, tools }))
    if (!observed) return capacityPlan(config, messages, tools)
    const samePrefix = observed.tools === JSON.stringify(tools) && observed.input.every((value, index) => JSON.stringify(messages[index]) === value)
    if (!samePrefix) return capacityPlan(config, messages, tools)
    // Usage measures the last completed request, not newly appended tool results.
    // Unknown deltas go to the provider; byte size must not overrule known usage.
    const tokens = observed.tokens
    return { estimated_input: tokens, available_input: config.context_tokens, remaining: config.context_tokens - tokens, output_reserve: config.max_output_tokens ?? null, fits: true, needsCompaction: tokens >= config.context_tokens * (1 - defaults.context.safety_fraction), measurement: 'provider-usage' as const }
  }
  hasUsage(config = this.config): boolean { return [...this.observations.keys()].some(key => JSON.parse(key).config.id === config.id && JSON.stringify(JSON.parse(key).config) === JSON.stringify(config)) }
  observe(messages: ChatMessage[], tools: ToolDefinition[] | undefined, usage: NonNullable<Completion['usage']>, config = this.config): void {
    this.observations.set(JSON.stringify({ config, tools }), { input: messages.map(message => JSON.stringify(message)), tools: JSON.stringify(tools), tokens: usage.prompt_tokens + usage.completion_tokens })
  }
  estimate(messages: ChatMessage[], tools: ToolDefinition[] | undefined): number { return serializedInput(messages, tools) }
  rejection(messages: ChatMessage[], tools: ToolDefinition[] | undefined, stage: RejectionStage, code = 'CONTEXT_BUDGET_EXCEEDED', config = this.config) { return rejectedContext(config, messages, tools, stage, code) }
  reserve(messages: ChatMessage[], tools: ToolDefinition[] | undefined, config = this.config, stage: RejectionStage = 'main-input', providerCheck = false): number {
    const input = this.plan(messages, tools, config).estimated_input
    const output = config.max_output_tokens ?? 0
    if (!providerCheck && !this.plan(messages, tools, config).fits) throw this.rejection(messages, tools, stage, 'CONTEXT_BUDGET_EXCEEDED', config)
    this.state.model_requests++; this.state.tokens += input + output
    if (config.max_output_tokens === undefined) this.state.unbounded_output_requests = (this.state.unbounded_output_requests ?? 0) + 1
    this.state.accounting = this.totals.usageResponses ? 'mixed' : 'estimated'
    const reservation = input + output
    this.reservations.set(reservation, [...(this.reservations.get(reservation) ?? []), { messages: structuredClone(messages), tools, config }])
    return reservation
  }
  settle(reservation: number, response: Completion, messages?: ChatMessage[], tools?: ToolDefinition[]): void {
    const entries = this.reservations.get(reservation), reserved = entries?.shift()
    if (!entries?.length) this.reservations.delete(reservation)
    if (response.usage) {
      this.state.tokens += response.usage.prompt_tokens + response.usage.completion_tokens - reservation
      this.totals.usageResponses++
      this.state.accounting = this.totals.usageResponses === this.state.model_requests ? 'provider-usage' : 'mixed'
      if (reserved) this.observe(messages ?? reserved.messages, messages ? tools : reserved.tools, response.usage, reserved.config)
    } else if (reserved) {
      this.observations.delete(JSON.stringify({ config: reserved.config, tools: reserved.tools }))
    }
  }
  abandon(reservation: number): void {
    const entries = this.reservations.get(reservation); entries?.shift()
    if (!entries?.length) this.reservations.delete(reservation)
  }
  tool(): void { this.state.tool_requests++ }
}
export async function runAgent<Result = void>(service: ModelService, lease: ModelLease, task: string, initial: ChatMessage[], host: AgentHost, signal: AbortSignal, budget = new RunBudget(lease.config), execution?: WorkerExecution<Result>): Promise<void> {
  const profile = execution?.profile, tools = profile ? [...profile.tools] : modelTools
  const collator = profile?.role === 'collator'
  // A diagnosis returns bounded metadata, so cap its per-request output allowance.
  const requestConfig = profile?.role === 'diagnostic' ? { ...lease.config, max_output_tokens: Math.min(lease.config.max_output_tokens ?? 4096, 4096) } : lease.config
  if (profile && (new Set(tools).size !== tools.length || tools.some(tool => !modelTools.includes(tool)))) throw new ContractError('INVALID_WORKER_PROFILE', 'Worker tools must use the existing tool definitions')
  let messages: ChatMessage[] = [{ role: 'system', content: profile?.system ?? agentTemplate }, ...initial]
  let rejectedInput: string | undefined
  const trackQueryEvidence = !!(host.toolsSettled && profile && !collator && profile.role !== 'diagnostic')
  const queryResults = new QueryResults()
  const maxCorrectionTurns = profile?.role === 'diagnostic' ? 1 : 2
  const corrections = correctionWindow(maxCorrectionTurns)
  const unknownOperations = new OperationResults(false)
  const successfulOperations = new OperationResults(true)
  const routerFormat = (diagnostic: InputDiagnostic): InputDiagnostic => {
    if (!host.routerState) return diagnostic
    const router_state = diagnostic.router_state ?? host.routerState()
    const returning = diagnostic.next_action.kind === 'resubmit_result'
    const next_action = { ...diagnostic.next_action,
      router_action: diagnostic.next_action.router_action ?? (diagnostic.next_action.kind === 'stop' ? 'stop' as const : returning ? 'return_route' as const : 'retry_call' as const),
      ...(returning && !diagnostic.next_action.route && router_state.eligible_routes.length === 1 ? { route: { kind: router_state.eligible_routes[0]! } } : {}) }
    return inputDiagnostic({ ...diagnostic, next_action, router_state }, diagnostic.issues)
  }
  let pendingCorrection: { diagnostic: InputDiagnostic; targets?: readonly ToolTarget[]; message?: ChatMessage; context?: string } | undefined
  let resultCorrection: { diagnostic: InputDiagnostic; context?: string; requiredTool?: ToolTarget } | undefined
  let correctionTurns = 0
  const catalogFallbacks = new Set<DiagnosticQuery['arguments']['kind']>()
  const requestMessages = (): ChatMessage[] => {
    if (!pendingCorrection) return messages
    const { diagnostic, message: rejection, context } = pendingCorrection
    if (rejection && messages.some(message => message.role === 'tool' && message.tool_call_id === rejection.tool_call_id && message.content === rejection.content)) return messages
    const feedback = correctionMessage(diagnostic)
    if (diagnostic.next_action.kind !== 'resubmit_result' || diagnostic.next_action.router_action || collator || profile?.role === 'diagnostic') return [...messages, feedback]
    return [...messages, { ...feedback, content: [profile?.resultCorrection, feedback.content, context].filter(Boolean).join('\n\n') }]
  }
  const blockedCorrection = (error: unknown): unknown => error instanceof ContextRejectedError && pendingCorrection
    ? new ContextRejectedError(error.code, error.diagnostic, pendingCorrection.diagnostic) : error
  main: while (true) {
    const requestedCorrection = pendingCorrection
    const correcting = requestedCorrection !== undefined
    const discovery = host.routerState && requestedCorrection?.diagnostic.next_action.router_action === 'discover_input' ? requestedCorrection.diagnostic.next_action : undefined
    const remainingQueries = [discovery?.query, ...(discovery?.additional_queries ?? [])].filter(query => query !== undefined)
    const requiredQueries = remainingQueries.length
    if (!requiredQueries) catalogFallbacks.clear()
    const updateDiscovery = (diagnostic: InputDiagnostic, router_state = diagnostic.router_state): InputDiagnostic => {
      if (!discovery || !requiredQueries || diagnostic.next_action.kind === 'stop') return diagnostic
      const { query: _query, additional_queries: _additional, after_discovery, ...next } = discovery
      const [query, ...additional_queries] = remainingQueries
      const next_action: DiagnosticAction = query ? { ...next, query, after_discovery, ...(additional_queries.length ? { additional_queries } : {}) }
        : { ...next, router_action: after_discovery ?? (router_state?.draft_retained || next.target?.document !== 'accepted_draft' ? 'retry_call' : 'replace_draft') }
      const issues = diagnostic === requestedCorrection?.diagnostic ? diagnostic.issues : [...diagnostic.issues, ...requestedCorrection!.diagnostic.issues]
      return inputDiagnostic({ ...diagnostic, router_state, next_action }, issues)
    }
    host.valid(); if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
    if (requestedCorrection && ++correctionTurns > maxCorrectionTurns) throw new ModelError('MODEL_TOOL_NO_PROGRESS', false, false, undefined, undefined, requestedCorrection.diagnostic)
    if (host.context) try { messages = await host.context(messages) } catch (error) { throw blockedCorrection(error) }
    host.valid(); if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
    let response: Completion | undefined
    let providerCheck = false
    for (let attempt = 0; !response; attempt++) {
      let reservation: number
      try { reservation = budget.reserve(requestMessages(), tools, requestConfig, 'main-input', providerCheck) }
      catch (error) {
        if (error instanceof ModelError && error.code === 'CONTEXT_BUDGET_EXCEEDED' && host.context && !signal.aborted) {
          const before = serializedInput(requestMessages(), tools)
          try { messages = await host.context(messages, { overflow: true }) } catch (rejected) { throw blockedCorrection(rejected) }
          host.valid(); if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
          if (serializedInput(requestMessages(), tools) >= before) throw pendingCorrection ? blockedCorrection(error) : new ModelError('CONTEXT_RECOVERY_NO_PROGRESS')
          try { reservation = budget.reserve(requestMessages(), tools, requestConfig, 'main-input', !pendingCorrection) }
          catch (rejected) { throw blockedCorrection(rejected) }
        } else throw blockedCorrection(error)
      }
      host.budget(budget.state)
      host.state('waiting', 'model_queue')
      let partial = ''
      let requestLink: RequestLink | undefined
      try {
        response = await service.request(lease, task, requestMessages(), tools, signal, text => { partial = text }, requestConfig.max_output_tokens, () => host.state('running', 'model_generating'), 'main', link => { requestLink = link })
        host.valid(); try { budget.settle(reservation, response) } finally { host.budget(budget.state) }
      } catch (e) {
        if (e instanceof ModelError && e.formatDiagnostic && (e.formatDiagnostic.layer === 'tool_batch' || e.code === 'UNEXPECTED_TOOL_CALL')) {
          budget.settle(reservation, { text: '', calls: [], finish: 'stop', usage: e.usage }); host.budget(budget.state)
          host.valid(); if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
          const diagnostic = updateDiscovery(routerFormat(e.code === 'UNEXPECTED_TOOL_CALL' && profile ? { ...e.formatDiagnostic, contract: profile.id } : e.formatDiagnostic))
          host.record('model.format.rejected', { code: e.code, diagnostic, phase: correcting ? 'correction' : 'initial', ...(requestLink ? { request_link: requestLink } : {}) })
          if (diagnostic.next_action.kind === 'stop') throw e
          if (!corrections.admit(diagnostic)) throw e
          host.allowFormatCorrection?.()
          pendingCorrection = requiredQueries ? { ...requestedCorrection, diagnostic, message: undefined }
            : e instanceof ToolBatchError ? { diagnostic, targets: e.rejectedTools.map(name => ({ name })) } : { diagnostic }
          if (diagnostic.next_action.kind === 'resubmit_result') resultCorrection = pendingCorrection
          continue main
        }
        budget.abandon(reservation)
        if (partial) host.record('message.assistant.partial', { text: partial, incomplete: true, ...(requestLink ? { request_link: requestLink } : {}) })
        if (e instanceof ModelError && e.code === 'MODEL_CONTEXT_LENGTH_EXCEEDED' && host.context && !signal.aborted) {
          const before = serializedInput(requestMessages(), tools)
          try { messages = await host.context(messages, { overflow: true, ...(partial ? { partial } : {}) }) } catch (rejected) { throw blockedCorrection(rejected) }
          host.valid(); if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
          if (serializedInput(requestMessages(), tools) >= before) throw new ModelError('CONTEXT_RECOVERY_NO_PROGRESS', false, false, undefined, undefined, pendingCorrection?.diagnostic)
          providerCheck = !pendingCorrection
          continue
        }
        if (!(e instanceof ModelError) || !e.retryable || e.partial || partial || attempt >= defaults.model.no_output_retries || signal.aborted) throw e
        await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, defaults.model.retry_delay_ms); const abort = () => { clearTimeout(timer); reject(new ModelError('MODEL_CANCELLED')) }; signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort() })
      }
    }
    host.state('running')
    const assistant: ChatMessage = { role: 'assistant', content: response.text || null, ...(response.calls.length ? { tool_calls: response.calls } : {}) }
    const association = response.request_link ? { request_link: response.request_link } : {}
    const recordResponse = () => {
      host.record('model.response', { message: assistant, finish: response!.finish, ...association })
    }
    if (!response.calls.length && execution) {
      const format = diagnosticContext(execution.profile.id, 'model_result', 'resubmit_result')
      let result: Result
      let issue: WorkerResultIssue | null | undefined
      const rejected = Symbol('result preflight rejected')
      const validate = () => {
        const value = workerResult(execution.profile, response!)
        host.valid(); if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
        issue = execution.validateResult?.(value)
        host.valid(); if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
        if (issue) throw rejected
        return value
      }
      try {
        if (host.withResultEvidence) result = host.withResultEvidence(() => { recordResponse(); return validate() })
        else { result = validate(); recordResponse() }
      }
      catch (error) {
        if (error === rejected && issue) {
          const diagnostic = routerFormat(issue.diagnostic ?? inputDiagnostic(format, issue.issues ?? [inputIssue(issue.code, resultPointer(issue.path), 'A result consistent with this role’s current authorized inputs and outputs', issue.message)]))
          const admitted = diagnostic.next_action.kind !== 'stop' && corrections.admit(diagnostic)
          host.record('worker.result.rejected', { code: issue.code, path: issue.path, diagnostic, phase: correcting ? 'correction' : 'initial', ...(!admitted ? { no_progress: true } : {}), ...association })
          if (!admitted) throw new ContractError(issue.code, 'The result did not pass host preflight', undefined, diagnostic)
          const sources = issue.sources?.slice(0, 8), bundle_resource_ids = issue.bundle_resource_ids?.slice(0, 8)
          const context = sources?.length || bundle_resource_ids?.length ? `Previously available sources and resources: ${JSON.stringify({ sources, bundle_resource_ids })}` : undefined
          resultCorrection = { diagnostic, context, requiredTool: issue.requiredTool }
          pendingCorrection = resultCorrection
          continue
        }
        if (response.finish !== 'stop' || !(error instanceof WorkerResultError) || !error.correctable) throw error
        const diagnostic = routerFormat(error.diagnostic ?? inputDiagnostic(format, [inputIssue(error.code, resultPointer(error.detail?.path), 'A complete result matching the role’s declared contract', error.detail?.message ?? 'Use the role’s output shape and return the whole result.')]))
        const admitted = corrections.admit(diagnostic)
        host.record('worker.result.rejected', { code: error.code, ...error.detail, diagnostic, phase: correcting ? 'correction' : 'initial', ...(!admitted ? { no_progress: true } : {}), ...association })
        if (!admitted) throw new ContractError(error.code, error.message, undefined, diagnostic)
        host.allowFormatCorrection?.()
        pendingCorrection = resultCorrection = { diagnostic }
        continue
      }
      messages.push(assistant)
      if (host.context) await host.context(messages)
      host.valid(); if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
      await execution.onResult(result)
      host.valid(); if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
      if (response.text) host.record('message.assistant', { text: response.text, ...association })
      return
    }
    recordResponse()
    messages.push(assistant)
    if (response.text) host.record('message.assistant', { text: response.text, ...association })
    if (!response.calls.length) {
      if (host.context) await host.context(messages)
      return
    }
    let yielded = false, repeatedRejection = false
    let blockedBy: { index: number; tool_call_id: string; code: string } | undefined
    let replayedSuccesses = 0
    let correctedCall = false
    let offeredCatalogFallback = false
    let toolRejection: { diagnostic: InputDiagnostic; target: ToolTarget; message: ChatMessage; code?: string } | undefined
    let replayLimit: ModelError | undefined
    const batchSuccesses = new Map<string, { content: string; delivered: boolean }>()
    const batch: NonNullable<RouterState['batch']> = []
    for (const [index, call] of response.calls.entries()) {
      host.valid(); if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
      const errorCall = collator && !['list', 'read', 'write', 'call'].includes(call.function.name) ? { ...call, function: { ...call.function, name: 'unknown' } } : call
      let result: unknown
      let normalization: ModelInputNormalization | undefined
      let queryResultId: number | undefined
      let queryPattern: typeof READ_WORK_OUTPUT | undefined
      let remember: { key: string; unknown?: UnknownOperationReceipt } | undefined
      let wasDelivered = false
      let target: ToolTarget = { name: call.function.name }
      let toolCorrection: InputDiagnostic | undefined
      let mayYield = false
      const skipped = yielded || blockedBy !== undefined
      if (yielded) result = toolError(errorCall, 'WORKER_WAITING_INPUT', 'This attempt requested a wait; this call was not executed')
      else if (blockedBy) result = { ...toolError(errorCall, 'PREVIOUS_TOOL_FAILED', `Call ${blockedBy.index + 1} stopped this batch (${blockedBy.code}); this call was not executed. Follow that receipt and resubmit only calls still needed. Keep successful results; do not repeat calls with unknown outcomes.`), data: { blocked_by: blockedBy } }
      else {
        budget.tool(); host.budget(budget.state)
        let raw: unknown
        let validating = true
        try {
          if (collator && call.function.name !== 'read') throw new ContractError('WORKER_CAPABILITY_DENIED', 'Collator can read only its frozen runner metadata')
          raw = JSON.parse(call.function.arguments)
          target = toolTarget(call.function.name, raw)
          if (trackQueryEvidence && call.function.name === 'call' && raw && typeof raw === 'object' && 'capability' in raw && raw.capability === READ_WORK_OUTPUT) queryPattern = READ_WORK_OUTPUT
          const request = modelToolRequest(call.function.name, raw, observed => { normalization = observed })
          profile?.authorize(request)
          const catalogInput = requiredQueries && request.type === 'call' && request.input.capability === DISCOVER_INPUTS ? request.input : undefined
          if (remainingQueries.length && !catalogInput) {
            const fix = 'Run every remaining catalog query before resubmitting the plan.'
            const problem = inputIssue('CATALOG_REPAIR_ORDER', '', 'Each remaining catalog query before other tool calls', fix)
            const diagnostic = inputDiagnostic(requestedCorrection!.diagnostic, [{ ...problem, document: 'tool_arguments' }])
            throw new ContractError('INVALID_REQUEST', fix, undefined, diagnostic)
          }
          if (request.type === 'write') target.write = writeTarget(request.input.type, request.input)
          if (request.type === 'write' && request.input.type === 'resource.create' && request.input.content.type === 'json') {
            const value = request.input.content.value
            if (value && typeof value === 'object' && !Array.isArray(value) && value.profile === 'managed-v1') target.action = 'managed-v1'
          }
          if (request.type === 'call' && request.input.capability === CONTENT_OPERATIONS) {
            const args = request.input.arguments
            if (args && typeof args === 'object' && 'action' in args && typeof args.action === 'string') target.action = args.action
          }
          validating = false
          rejectedInput = undefined
          const operation = operationKey(request)
          const routeWork = request.type === 'call' && request.input.capability === ROUTE_WORK
          const original = operation === undefined ? undefined : unknownOperations.get(operation) ?? (correcting && !routeWork ? successfulOperations.get(operation) : undefined)
          if (operation && original === undefined) unknownOperations.requireReceiptCapacity(operation)
          const delivered = original ?? await host.tool(request, signal)
          const pluginRead = (delivered as { [readOnlyToolResult]?: boolean } | null)?.[readOnlyToolResult] === true
          let query: ReturnType<QueryResults['identify']>
          if (queryPattern && request.type === 'call') {
            const input = request.input.arguments as Record<string, unknown>
            query = queryResults.identify(queryPattern, JSON.stringify({ ...input, offset: input?.offset ?? 0 }), delivered)
          } else if (request.type === 'list' || request.type === 'read') query = queryResults.identify(request.type, call.function.arguments, delivered)
          else if (request.type === 'call' && (!operation || pluginRead)) query = queryResults.identify(request.input.capability, JSON.stringify(request.input), delivered, !pluginRead)
          if (trackQueryEvidence && (queryPattern || request.type === 'list' || request.type === 'read')) queryResultId = query?.id
          result = modelToolResult(call.function.name, raw, delivered)
          if (queryPattern && query?.repeated) result = { ...result as object, notice: WORK_OUTPUT_REPEAT_NOTICE }
          const outcome = result as { execution?: string; operation_id?: unknown; delivery?: string; data?: unknown; error?: { diagnostic?: InputDiagnostic } } | null
          if (outcome?.execution === 'not_executed') toolCorrection = outcome.error?.diagnostic
          const draftReplay = !!(delivered as { data?: { [DRAFT_REPLAY]?: true } } | null)?.data?.[DRAFT_REPLAY]
          if (outcome?.execution === 'success' && !original && !draftReplay) {
            if (operation && !pluginRead && !routeWork) remember = { key: operation }
            wasDelivered = outcome.delivery === 'delivered'
            if (wasDelivered && catalogInput) {
              for (const [index, required] of remainingQueries.entries()) {
                const match = matchDiscovery(required, catalogInput, outcome.data)
                if (!match) continue
                if (match === 'complete') remainingQueries.splice(index, 1)
                else if (!catalogFallbacks.has(required.arguments.kind)) {
                  catalogFallbacks.add(required.arguments.kind)
                  offeredCatalogFallback = true
                  result = { ...outcome, data: { ...recordInput(outcome.data), next_call: {
                    name: 'call', arguments: { capability: required.capability, input_json: JSON.stringify(required.arguments) }
                  } } }
                }
                break
              }
            }
            if (wasDelivered && !query?.repeated && requestedCorrection && !catalogInput) {
              if (resultCorrection?.requiredTool && sameToolTarget(resultCorrection.requiredTool, target)) {
                resultCorrection.requiredTool = undefined
                if (host.routerState) correctedCall = true
                else correctionTurns = 0
              }
              correctedCall ||= requestedCorrection.targets?.some(expected => requestedCorrection.diagnostic.layer === 'tool_batch' && expected.branch === undefined
                ? expected.name === target.name : sameToolTarget(expected, target)) === true
            }
          }
          if (outcome?.execution === 'success' && (original || draftReplay)) replayedSuccesses++
          if (outcome?.execution === 'unknown') {
            result = { ...result as object, recovery: unknownOperationNotice }
            if (operation && !original) remember = { key: operation, unknown: unknownOperationReceipt(request.type, outcome) }
          }
          mayYield = true
        } catch (caught) {
          host.valid(); if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
          if (caught instanceof ModelError && caught.code === 'MODEL_TOOL_REPLAY_LIMIT') replayLimit = caught
          const name = call.function.name
          const e = caught instanceof ContractError && (name === 'list' || name === 'read') ? queryInputError(name, caught)
            : caught instanceof ContractError && caught.code === 'WORKER_CAPABILITY_DENIED' && host.routerState
              ? new ContractError(caught.code, caught.message, undefined, inputDiagnostic({ ...diagnosticContext('tool.call', 'tool_arguments', 'stop'), next_action: { kind: 'stop', router_action: 'stop' } }, [inputIssue(caught.code, '/capability', 'A capability granted to this Router', 'Stop this call; the current role cannot execute it.')])) : caught
          if (e instanceof ContractError && e.diagnostic) {
            toolCorrection = e.diagnostic
            if (validating && name === 'write' && !target.write) target.write = rejectedWriteTarget(target.branch, raw)
          }
          else if (!validating && e instanceof ContractError && host.routerState) {
            toolCorrection = inputDiagnostic({ ...diagnosticContext(target.branch ?? 'router', 'host_response', 'stop'), next_action: { kind: 'stop', router_action: 'wait_host' } }, [inputIssue(e.code, '', 'A current eligible routing operation', 'The Host must handle this conflict. Do not change or repeat the call.')])
          }
          else if (validating && (e instanceof SyntaxError || e instanceof ContractError && e.code === 'INVALID_REQUEST')) {
            // A fresh call ID cannot make unchanged, rejected input executable.
            const signature = JSON.stringify([call.function.name, call.function.arguments])
            repeatedRejection = rejectedInput === signature
            rejectedInput = signature
          }
          const suggestion = !collator && !queryPattern && e instanceof ContractError ? modelToolSuggestion(call.function.name, raw, e, request => {
            if (!tools.some(tool => tool.function.name === request.type)) throw new ContractError('WORKER_CAPABILITY_DENIED', 'Suggested tool is unavailable')
            profile?.authorize(request)
          }) : undefined
          result = toolError(errorCall, e instanceof ContractError || e instanceof ModelError ? e.code : 'TOOL_FAILED', replayLimit ? 'Tool not executed; the host cannot determine whether this would repeat an earlier operation.' : collator ? 'Collator tool request was denied; only frozen runner metadata is available' : e instanceof ContractError ? e.message : 'Tool not executed; no automatic replay', suggestion, toolCorrection)
        }
      }
      const outcome = result as { execution?: string; delivery?: string; operation_id?: unknown; error?: { code?: unknown } } | null
      if (!skipped && ((outcome?.execution && outcome.execution !== 'success') || outcome?.delivery === 'failed')) {
        const code = outcome?.error?.code
        blockedBy = { index, tool_call_id: call.id, code: typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : outcome?.delivery === 'failed' ? 'TOOL_RESULT_DELIVERY_FAILED' : 'TOOL_FAILED' }
      }
      const status = skipped ? 'skipped' : outcome?.execution === 'unknown' ? 'unknown' : outcome?.execution === 'success' && outcome.delivery !== 'failed' ? 'succeeded' : 'failed'
      batch.push({ index, status })
      if (toolCorrection && !toolRejection && host.routerState) {
        // A rejection stops execution. The remaining calls cannot run, so the summary is already known.
        const formatted = routerFormat(toolCorrection)
        const diagnostic = remainingQueries.length ? updateDiscovery(formatted) : formatted
        const firstTarget = inputTarget(diagnostic.issues[0]!)
        const next_action = { ...diagnostic.next_action,
          ...(!diagnostic.next_action.target && firstTarget ? { target: firstTarget } : {}),
          ...(target.branch === ROUTE_WORK && diagnostic.next_action.kind === 'resubmit_tool_call' && diagnostic.next_action.base_revision === undefined ? { base_revision: diagnostic.router_state!.revision } : {}) }
        const remaining = response.calls.slice(index + 1).map((_, offset) => ({ index: index + offset + 1, status: 'skipped' as const }))
        toolCorrection = inputDiagnostic({ ...diagnostic, next_action, router_state: { ...diagnostic.router_state!, batch: [...batch, ...remaining] } }, diagnostic.issues)
        result = { ...result as object, error: { ...outcome?.error, diagnostic: toolCorrection } }
      }
      let content = JSON.stringify(result)
      const overLimit = Buffer.byteLength(content) > (call.function.name === 'read' ? accountingResultLimit(result) : defaults.read.text_bytes)
      if (overLimit) {
        const execution = outcome?.execution === 'success' || outcome?.execution === 'not_executed' ? outcome.execution : 'unknown'
        const operation_id = outcome?.operation_id
        content = JSON.stringify({ request_type: errorCall.function.name, execution, delivery: 'failed', truncated: true,
          ...(typeof operation_id === 'string' && operation_id.length <= 400 ? { operation_id } : {}),
          error: { code: 'TOOL_RESULT_LIMIT', message: 'The tool result exceeded the delivery limit.' }, ...(execution === 'unknown' ? { recovery: unknownOperationNotice } : {}) })
      }
      if (remember?.unknown) unknownOperations.remember(remember.key, content, remember.unknown)
      else if (remember) batchSuccesses.set(remember.key, { content, delivered: !overLimit && wasDelivered })
      const message: ChatMessage = { role: 'tool', tool_call_id: call.id, content }
      if (toolCorrection && !toolRejection) toolRejection = { diagnostic: toolCorrection, target, message, code: typeof outcome?.error?.code === 'string' ? outcome.error.code : undefined }
      const evidence = { ...association, ...(queryPattern ? { query_pattern: queryPattern } : {}), ...(queryResultId === undefined ? {} : { query_result_id: queryResultId }) }
      if (host.recordToolResult) host.recordToolResult({ message, ...evidence })
      else host.record('model.tool_result', { message, ...evidence })
      if (overLimit) throw new ModelError('TOOL_RESULT_LIMIT')
      messages.push(message)
      if (mayYield) yielded = host.yieldAfterTools?.() === true
      if (normalization) {
        const execution = (result as { execution?: string } | null)?.execution
        const validation = execution === 'success' ? 'accepted' : execution === 'not_executed' ? 'rejected' : 'unknown'
        try { host.record('model.input.normalized', { ...normalization, validation, tool_call_id: call.id, ...association }) } catch {}
      }
    }
    for (const [key, result] of batchSuccesses) successfulOperations.remember(key, result.content, result.delivered)
    host.valid()
    if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
    host.toolsSettled?.()
    if (replayLimit) throw replayLimit
    if (yielded) return
    const discoveryAdvanced = remainingQueries.length < requiredQueries
    // Reserve a plan retry after discovery and one unfiltered fallback per required kind.
    if (discoveryAdvanced || offeredCatalogFallback) correctionTurns--
    if (correctedCall && requestedCorrection?.diagnostic.layer !== 'tool_batch' && (!resultCorrection || !!host.routerState)) corrections.progress()
    if (toolRejection) {
      const { diagnostic, target, message, code } = toolRejection
      host.record('model.format.rejected', { code: 'INVALID_TOOL_INPUT', diagnostic, phase: correcting ? 'correction' : 'initial', ...association })
      if (diagnostic.next_action.kind === 'stop') throw new ContractError(code ?? diagnostic.issues[0]!.code, diagnostic.issues[0]!.fix, undefined, diagnostic)
      if (!corrections.admit(diagnostic)) throw new ModelError('MODEL_TOOL_NO_PROGRESS', false, false, undefined, undefined, diagnostic)
      const discriminator = target.name === 'write' ? '/operation' : target.name === 'call' ? '/capability' : '/kind'
      const invalidField = (path: string) => diagnostic.layer === 'tool_arguments' && diagnostic.issues.some(issue => issue.path === path)
      const retryTarget = target.name === 'read' ? { ...target,
        ...(invalidField('/kind') ? { branch: undefined } : {}), ...(invalidField('/id') ? { readId: undefined } : {}),
        ...(invalidField('/selection/revision') ? { readRevision: undefined } : {}) }
        : invalidField(discriminator) ? { name: target.name } : relaxWriteTarget(target, diagnostic)
      pendingCorrection = remainingQueries.length && diagnostic.next_action.router_action === 'discover_input' ? { ...requestedCorrection, diagnostic, message }
        : { diagnostic, targets: [retryTarget], message }
    } else if (repeatedRejection) throw new ModelError('MODEL_TOOL_NO_PROGRESS')
    else if (correctedCall && !blockedBy) {
      correctionTurns = 0
      if (host.routerState && resultCorrection && !resultCorrection.requiredTool) resultCorrection = undefined
      pendingCorrection = resultCorrection
    } else if (host.routerState && requestedCorrection && discoveryAdvanced) {
      const diagnostic = updateDiscovery(requestedCorrection.diagnostic, { ...host.routerState(), batch })
      pendingCorrection = { ...requestedCorrection, diagnostic, message: undefined }
      if (resultCorrection) resultCorrection = { ...resultCorrection, diagnostic }
    } else if (requestedCorrection && replayedSuccesses === response.calls.length) {
      const diagnostic = inputDiagnostic(requestedCorrection.diagnostic, [inputIssue('ALREADY_EXECUTED', '', 'A correction rather than a repeat of completed operations', 'Use the saved tool results and correct the remaining issue below.'), ...requestedCorrection.diagnostic.issues])
      if (!corrections.admit(diagnostic)) throw new ModelError('MODEL_TOOL_NO_PROGRESS', false, false, undefined, undefined, diagnostic)
      pendingCorrection = { ...requestedCorrection, diagnostic, message: undefined }
    }
  }
}

type WriteTarget = { id?: string; revision?: number; views?: (string | undefined)[] }
type ToolTarget = { name: string; branch?: string; action?: string; readId?: string; readRevision?: number; write?: WriteTarget }

function recordInput(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function matchDiscovery(query: DiagnosticQuery, input: Extract<ModelRequest, { type: 'call' }>['input'], page: unknown): 'complete' | 'empty_filter' | undefined {
  const args = recordInput(input.arguments)
  if (input.capability !== query.capability || args?.kind !== query.arguments.kind || args.cursor !== undefined) return
  if (args.name_query === query.arguments.name_query) return 'complete'
  if (query.arguments.name_query !== undefined || typeof args.name_query !== 'string') return
  if (!args.name_query.trim()) return 'complete'
  // An empty narrowed page does not establish that the kind has no candidates.
  const items = recordInput(page)?.items
  if (Array.isArray(items)) return items.length ? 'complete' : 'empty_filter'
}

function writeTargetId(branch?: string): string | undefined {
  return branch === 'resource.create' ? 'display_name' : branch === 'surface.update' ? 'surface_id'
    : branch === 'task_data.replace' || branch === 'task_data.remove' ? 'id' : undefined
}

function writeTarget(branch: string | undefined, value: unknown): WriteTarget | undefined {
  const input = recordInput(value), key = writeTargetId(branch)
  if (!key || !input) return
  const id = input[key], revision = input.expected_revision
  const views = branch === 'surface.update' && Array.isArray(input.operations) ? input.operations.map(value => {
    const operation = recordInput(value)
    if (operation?.type === 'layout.set') return 'layout'
    if ((operation?.type === 'view.replace' || operation?.type === 'view.remove') && typeof operation.view_id === 'string') return `view:${operation.view_id}`
    if (operation?.type === 'view.create' && typeof operation.client_ref === 'string') return `create:${operation.client_ref}`
    return undefined
  }) : undefined
  return { ...(typeof id === 'string' && id.length > 0 && id.length <= 400 ? { id } : {}),
    ...(key !== 'display_name' && typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0 ? { revision } : {}),
    ...(views?.length ? { views } : {}) }
}

function rejectedWriteTarget(branch: string | undefined, raw: unknown): WriteTarget | undefined {
  const input = recordInput(raw)
  if (!input || Object.hasOwn(input, 'input_json') && Object.hasOwn(input, 'input')) return
  const encoded = input.input_json ?? input.input
  if (typeof encoded !== 'string') return writeTarget(branch, encoded)
  const decoded = normalizeToolInputJson(encoded, branch === 'resource.create')
  return decoded.kind === 'parsed' ? writeTarget(branch, decoded.value) : undefined
}

function relaxWriteTarget(target: ToolTarget, diagnostic: InputDiagnostic): ToolTarget {
  if (!target.write || diagnostic.layer !== 'operation_input') return target
  const paths = diagnostic.issues.map(issue => issue.path)
  return { ...target, write: { ...target.write,
    ...(paths.includes(`/${writeTargetId(target.branch)}`) ? { id: undefined } : {}),
    ...(paths.includes('/expected_revision') ? { revision: undefined } : {}),
    views: paths.includes('/operations') ? undefined : target.write.views?.map((view, index) => {
      const operation = `/operations/${index}`
      return paths.some(path => path === operation || path === `${operation}/type` || path === `${operation}/client_ref` || path === `${operation}/view_id`) ? undefined : view
    }) } }
}

function toolTarget(name: string, raw: unknown): ToolTarget {
  const field = name === 'write' ? 'operation' : name === 'call' ? 'capability' : 'kind'
  const input = raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined
  const value = input?.[field], id = name === 'read' ? input?.id : undefined
  const readId = typeof id === 'string' && id.length > 0 && id.length <= 400 && [...id].length <= 200 ? id : undefined
  const selection = name === 'read' ? input?.selection : undefined
  const revision = selection && typeof selection === 'object' && 'revision' in selection ? selection.revision : undefined
  const readRevision = typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0 ? revision : undefined
  const branch = typeof value === 'string' && value.length <= 200 ? value : undefined
  return { name, branch, readId, readRevision }
}

function sameToolTarget(expected: ToolTarget, actual: ToolTarget): boolean {
  return expected.name === actual.name && (expected.branch === undefined || expected.branch === actual.branch)
    && (expected.readId === undefined || expected.readId === actual.readId)
    && (expected.readRevision === undefined || expected.readRevision === actual.readRevision)
    && (expected.write?.id === undefined || expected.write.id === actual.write?.id)
    && (expected.write?.revision === undefined || expected.write.revision === actual.write?.revision)
    && (expected.write?.views === undefined || expected.write.views.every(view => view === undefined || actual.write?.views?.includes(view)))
    && (expected.action === undefined ? actual.action !== 'query' : expected.action === actual.action)
}

function operationKey(request: ModelRequest): string | undefined {
  if (request.type === 'call') {
    const { capability, arguments: args } = request.input
    if ([DISCOVER_INPUTS, READ_BOUND_INPUT, READ_WORK_OUTPUT].includes(capability)) return
    if (capability === CONTENT_OPERATIONS && args && typeof args === 'object' && 'action' in args && args.action === 'query') return
  } else if (request.type !== 'write') return
  return createHash('sha256').update(resultSignature(JSON.stringify(request))).digest('hex')
}

type UnknownOperationReceipt = { request_type: ModelRequest['type']; execution: 'unknown'; delivery: 'delivered' | 'failed' | 'pending' | 'not_applicable'; truncated: true; operation_id?: string; recovery: string }

function unknownOperationReceipt(type: ModelRequest['type'], outcome: { operation_id?: unknown; delivery?: string }): UnknownOperationReceipt {
  const { operation_id: id, delivery } = outcome
  return { request_type: type, execution: 'unknown', delivery: delivery === 'failed' || delivery === 'pending' || delivery === 'not_applicable' ? delivery : 'delivered',
    truncated: true, ...(typeof id === 'string' && id.length > 0 && id.length <= 400 ? { operation_id: id } : {}), recovery: unknownOperationNotice }
}

class OperationResults {
  private readonly entries = new Map<string, { content: string; bytes: number }>()
  private readonly fingerprints = new Map<string, boolean | UnknownOperationReceipt>()
  private bytes = 0
  private incomplete = false

  constructor(private readonly keepRecent: boolean) {}

  get(key: string): unknown {
    const result = this.entries.get(key)
    if (result) return JSON.parse(result.content)
    const receipt = this.fingerprints.get(key)
    if (receipt && typeof receipt !== 'boolean') return receipt
    if (receipt !== undefined) return {
      execution: 'success', delivery: receipt ? 'delivered' : 'failed', truncated: true,
      notice: 'This operation already succeeded. Its full result is no longer cached. Use the original result or read the object; do not execute it again.'
    }
    if (this.incomplete) throw new ModelError('MODEL_TOOL_REPLAY_LIMIT')
  }

  requireReceiptCapacity(key: string): void {
    if (!this.fingerprints.has(key) && this.fingerprints.size >= operationReplayLimits.fingerprints) throw new ModelError('MODEL_TOOL_REPLAY_LIMIT')
  }

  remember(key: string, content: string, receipt: boolean | UnknownOperationReceipt): void {
    if (this.fingerprints.has(key) || this.fingerprints.size < operationReplayLimits.fingerprints) this.fingerprints.set(key, receipt)
    else this.incomplete = true
    const bytes = Buffer.byteLength(key) + Buffer.byteLength(content)
    const previous = this.entries.get(key)
    if (previous) { this.entries.delete(key); this.bytes -= previous.bytes }
    while (this.entries.size >= operationReplayLimits.entries || this.bytes + bytes > operationReplayLimits.bytes) {
      const oldest = this.entries.keys().next().value
      if (!this.keepRecent || oldest === undefined) return
      this.bytes -= this.entries.get(oldest)!.bytes
      this.entries.delete(oldest)
    }
    this.entries.set(key, { content, bytes })
    this.bytes += bytes
  }
}

// Compare delivered query data within one attempt. Only the opaque local ID is
// recorded as progress metadata; the observer never receives arguments or data.
class QueryResults {
  private readonly entries = new Map<string, { id: number; data: string; bytes: number }>()
  private bytes = 0
  private nextId = 0

  identify(pattern: string, input: string, value: unknown, ignoreCursor = false): { id: number; repeated: boolean } | undefined {
    const result = value as { execution?: string; delivery?: string; data?: unknown } | null
    if (result?.execution !== 'success' || result.delivery !== 'delivered' || result.data === undefined) return
    const key = JSON.stringify([pattern, resultSignature(input)])
    const data = JSON.stringify(result.data, (key, value) => ignoreCursor && key === 'next_cursor' && typeof value === 'string' ? true : value)
    const bytes = Buffer.byteLength(key) + Buffer.byteLength(data), maxBytes = RUNNER_LIMITS.progress_query_result_bytes
    const previous = this.entries.get(key)
    if (previous) { this.entries.delete(key); this.bytes -= previous.bytes }
    if (bytes > maxBytes) return
    while (this.bytes + bytes > maxBytes || this.entries.size >= RUNNER_LIMITS.progress.evidence_max_calls) {
      const oldest = this.entries.keys().next().value!
      this.bytes -= this.entries.get(oldest)!.bytes; this.entries.delete(oldest)
    }
    const repeated = previous?.data === data
    const id = repeated ? previous.id : ++this.nextId
    this.entries.set(key, { id, data, bytes }); this.bytes += bytes
    return { id, repeated }
  }
}

function resultSignature(text: string): string {
  function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical)
    if (value !== null && typeof value === 'object') {
      const entries = value as Record<string, unknown>
      return Object.fromEntries(Object.keys(entries).sort().map(key => [key, canonical(entries[key])]))
    }
    return value
  }
  try { return JSON.stringify(canonical(JSON.parse(text))) } catch { return text.trim() }
}
class WorkerResultError extends ContractError {
  constructor(code: string, readonly correctable: boolean, readonly detail?: { path: string; message: string }, diagnostic?: InputDiagnostic) { super(code, 'Worker result does not satisfy its required contract', undefined, diagnostic) }
}
function resultPointer(path = ''): string {
  if (path.startsWith('/')) return path
  return [...path.matchAll(/(?:^|\.)([a-zA-Z_][a-zA-Z_0-9]*)|\[(\d+)\]/g)].map(match => '/' + pointerPart(match[1] ?? match[2]!)).join('')
}
function workerResult<Result>(profile: WorkerProfile<Result>, response: Completion): Result {
  try {
    const result = profile.parseResult(response)
    if (result !== null && (typeof result === 'object' || typeof result === 'function') && typeof (result as { then?: unknown }).then === 'function') {
      void Promise.resolve(result).catch(() => {})
      throw Error()
    }
    return result
  } catch (error) {
    const detail = error instanceof WorkerResultRejection ? { path: error.path, message: error.message } : undefined
    const contract = error instanceof ContractError ? error : undefined
    throw new WorkerResultError(contract?.diagnostic ? contract.code : 'INVALID_WORKER_RESULT', !!contract?.diagnostic || contract?.code === 'INVALID_WORKER_RESULT' && !!profile.resultCorrection, detail, contract?.diagnostic)
  }
}
function toolError(call: ToolCall, code: string, message: string, suggestion?: string, diagnostic?: InputDiagnostic) { return { request_type: call.function.name, execution: 'not_executed', delivery: 'delivered', truncated: false, error: { code, message, ...(suggestion ? { suggestion } : {}), ...(diagnostic ? { diagnostic } : {}) } } }

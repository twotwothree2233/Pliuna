import type { ModelConfiguration, ProviderTokenUsage } from '../../shared/contracts.generated'
import defaults from '../../shared/contracts/development-defaults.json'
import { jsonDiagnostic, jsonIssue, jsonLocation } from './json-diagnostic'
import { diagnosticContext, inputDiagnostic, issue, type InputDiagnostic, type InputIssue } from '../../shared/input-diagnostic'
import { modelRequestDeadline } from './limits'
import { normalizeToolInputJson, toolInputJsonDepth } from './json-normalization'
import { constants as bufferConstants } from 'node:buffer'
import { messagesBody, messagesStream } from './anthropic'
import { PrefixDiagnostics } from './prefix-diagnostics'
import { createHash } from 'node:crypto'

type ServiceEndpoint = Pick<ModelConfiguration, 'base_url' | 'protocol'>
function credentials(config: ServiceEndpoint, key: string): Record<string, string> {
  if (config.protocol === 'anthropic') return { 'anthropic-version': '2023-06-01', 'x-api-key': key }
  return key ? { Authorization: `Bearer ${key}` } : {}
}

const terminalUsageWaitMs = 250

export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export interface StreamOptions {
  prefixPartition?: string
  onToolPreview?: (index: number, name: string, args: string) => void
}
export interface ChatMessage { role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string }
export interface ToolDefinition { type: 'function'; function: { name: string; description: string; parameters: unknown } }
export interface Completion { request_link?: import('./request-evidence').RequestLink; text: string; calls: ToolCall[]; callIssues?: Record<number, InputIssue>; finish: 'stop' | 'tool_calls'; usage?: ProviderTokenUsage }
export const invalidWireToolName = 'invalid_tool_call'
export type ToolBatchPolicy = 'legacy' | 'individual-receipts'
export type ModelToolChoice = 'required'
export const outcomeUnsupported = 'HARNESS_OUTCOME_TRANSPORT_UNSUPPORTED'
export interface ModelCandidate { id: string; context_tokens?: number; max_output_tokens?: number; conflicts: string[] }
export interface ModelCatalogue { models: ModelCandidate[]; source: 'service'; fetched_at: string }
export type ModelCapacityFault = { layer: 'model-transport'; resource: 'sse-event' | 'response-bytes' | 'retained-response'; source: 'host-string-storage' | 'model-configuration'; limit_bytes: number; observed_bytes: number; affected: 'current-response' }
export class ModelError extends Error {
  constructor(readonly code: string, readonly partial = false, readonly retryable = false, readonly usage?: Completion['usage'], readonly inputDiagnostic?: string, readonly formatDiagnostic?: InputDiagnostic, readonly capacity?: ModelCapacityFault) { super(inputDiagnostic ? `${code}: ${inputDiagnostic}` : code) }
}
const transportLimit = (resource: ModelCapacityFault['resource'], limit_bytes: number, observed_bytes: number) => {
  const source = resource === 'response-bytes' ? 'model-configuration' : 'host-string-storage'
  const problem = { ...issue('SIZE_LIMIT', `/${resource}`, `At most ${limit_bytes} bytes`, 'Use the configured transport capacity or request the result in smaller pieces.'), observed: observed_bytes }
  return new ModelError(resource === 'sse-event' ? 'MODEL_FRAME_LIMIT' : 'MODEL_OUTPUT_LIMIT', false, false, undefined,
    `model-transport/${resource}: ${observed_bytes} > ${limit_bytes} bytes (${source}); current response only`,
    inputDiagnostic(diagnosticContext('model.transport', 'host_response', 'stop'), [problem]),
    { layer: 'model-transport', resource, source, limit_bytes, observed_bytes, affected: 'current-response' })
}
export class ToolBatchError extends ModelError {
  constructor(code: string, usage: Completion['usage'], legacy: string | undefined, diagnostic: InputDiagnostic, readonly rejectedTools: readonly string[]) {
    super(code, true, false, usage, legacy, diagnostic)
  }
}
export const rejectedToolBatch = (code: string, path: string, expected: string, usage?: Completion['usage']): ToolBatchError =>
  new ToolBatchError(code, usage, undefined, inputDiagnostic(diagnosticContext('assistant.tool_calls', 'tool_batch', 'resubmit_tool_batch'), [
    { ...issue(code, path, expected, 'No call in this batch was executed. Send fresh, individually identifiable calls for the work still needed, or answer without tools.'), document: 'tool_batch' },
  ]), [])
const invalidHostResponse = (contract: string, problem: InputIssue): ModelError => new ModelError('INCOMPATIBLE_RESPONSE', false, false, undefined, undefined, inputDiagnostic(diagnosticContext(contract, 'host_response', 'stop'), [problem]))
function contextOverflow(error: unknown): boolean {
  if (!object(error)) return false
  if (['context_length_exceeded', 'context_window_exceeded', 'max_context_length_exceeded'].includes(error.code) || ['context_length_exceeded', 'context_window_exceeded'].includes(error.type)) return true
  return typeof error.message === 'string' && /maximum context length|context (?:length|window).*(?:exceed|too (?:long|large))|exceed.*(?:context length|context window)/i.test(error.message)
}
function requiresOutputLimit(error: unknown): boolean {
  if (!object(error)) return false
  const field = /\bmax_(?:completion_)?tokens\b/u
  const required = /\b(?:required|missing|must be (?:set|provided))\b/i
  return field.test(String(error.param ?? '')) && (['missing_required_parameter', 'missing_parameter'].includes(error.code ?? error.type) || required.test(String(error.message ?? '')))
    || typeof error.message === 'string' && field.test(error.message) && required.test(error.message)
}
function providerCapacityError(error: unknown, outputLimit: number | undefined) {
  if (contextOverflow(error)) return 'MODEL_CONTEXT_LENGTH_EXCEEDED'
  if (outputLimit === undefined && requiresOutputLimit(error)) return 'MODEL_OUTPUT_LIMIT_REQUIRED'
}
function object(v: unknown): v is Record<string, any> { return !!v && typeof v === 'object' && !Array.isArray(v) }
export function endpoint(base: string, route: string): string {
  let url: URL
  try { url = new URL(base) } catch { throw new ModelError('INVALID_SERVICE_URL') }
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) throw new ModelError('INVALID_SERVICE_URL')
  url.pathname = url.pathname.replace(/\/$/, '') + '/' + route
  return url.href
}
function thinkingParameters(config: ModelConfiguration, schema?: object) {
  const mode = config.thinking_mode
  const effort = mode === 'disabled' || mode === 'enabled' ? undefined : mode
  if (config.protocol === 'anthropic') {
    const output = { ...(effort ? { effort } : {}), ...(schema ? { format: { type: 'json_schema', schema } } : {}) }
    return {
      ...(mode ? { thinking: { type: mode === 'disabled' ? 'disabled' : 'adaptive' } } : {}),
      ...(schema || effort ? { output_config: output } : {}),
    }
  }
  if (!mode) return {}
  if (config.protocol === 'ollama' || config.thinking_parameter === 'reasoning_effort') {
    return mode === 'enabled' ? {} : { reasoning_effort: mode === 'disabled' ? 'none' : mode }
  }
  return { thinking: { type: mode === 'disabled' ? 'disabled' : 'enabled' }, ...(effort ? { reasoning_effort: effort } : {}) }
}
function modelParameters(config: ModelConfiguration, schema?: object) {
  if (config.protocol === 'anthropic' && config.max_output_tokens === undefined) throw new ModelError('MODEL_OUTPUT_LIMIT_REQUIRED')
  const outputField = config.compatibility_profile === 'chat-max-tokens' ? 'max_tokens' : 'max_completion_tokens'
  return {
    model: config.wire_model_id,
    ...(config.max_output_tokens === undefined ? {} : { [outputField]: config.max_output_tokens }),
    ...thinkingParameters(config, schema),
  }
}
export function requestBody(config: ModelConfiguration, messages: ChatMessage[], tools?: ToolDefinition[], toolChoice?: ModelToolChoice, schema?: object, partition?: string) {
  const request = config.protocol === 'anthropic' ? messagesBody(messages, tools)
    : { messages, stream_options: { include_usage: true },
      ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: 'pliuna_check', strict: true, schema } } } : {}),
      ...(tools?.length ? { tools, ...(toolChoice ? { tool_choice: toolChoice } : {}) } : {}) }
  const routing = partition && (config.protocol ?? 'openai') === 'openai' ? { prompt_cache_key:createHash('sha256').update(partition).digest('hex') } : {}
  return JSON.stringify({ ...modelParameters(config, schema), stream: true, ...request, ...routing })
}
export class ChatAdapter {
  private readonly unsupportedRoutes = new Set<string>()
  private readonly prefixDiagnostics?: PrefixDiagnostics
  private prefixSequence = 0
  // JSON and SQLite checkpoint serialization require representable strings. Bound
  // actual bytes of retained data; discarded frames don't consume this budget.
  constructor(private readonly transport: typeof fetch = fetch, private readonly stringBytes = bufferConstants.MAX_STRING_LENGTH,
    diagnostics = process.env.PLIUNA_PREFIX_DIAGNOSTICS === '1',
    private readonly report: (event: 'prefix.request' | 'prefix.usage', metrics: object) => void = console.info) {
    if (diagnostics) this.prefixDiagnostics = new PrefixDiagnostics()
  }
  async discover(config: ServiceEndpoint, key: string, signal: AbortSignal): Promise<string[]> {
    return (await this.catalogue(config, key, signal)).models.map(model => model.id)
  }
  async catalogue(config: ServiceEndpoint, key: string, signal: AbortSignal): Promise<ModelCatalogue> {
    try {
      const response = await this.transport(endpoint(config.base_url, 'models'), { headers: credentials(config, key), redirect: 'error', signal })
      if (!response.ok) { await response.body?.cancel(); throw this.httpError(response.status) }
      const text = await boundedText(response, signal)
      let data: unknown
      try { data = JSON.parse(text) } catch { throw invalidHostResponse('model.catalogue', jsonIssue(text, '', 'A JSON model catalogue object')) }
      if (!object(data) || !Array.isArray(data.data)) throw invalidHostResponse('model.catalogue', issue('INVALID_TYPE', object(data) ? '/data' : '', 'An object containing a data array', 'Use a service that returns a model catalogue in this format.'))
      if (data.data.length > 1000) throw new ModelError('MODEL_CATALOG_LIMIT')
      const rows = new Map<string, Record<string, any>[]>()
      for (const [index, value] of data.data.entries()) {
        if (!object(value) || typeof value.id !== 'string' || !value.id.trim() || value.id.length > 200 || /[\x00-\x1f]/.test(value.id)) throw invalidHostResponse('model.catalogue', issue('INVALID_MODEL_ENTRY', `/data/${index}${object(value) ? '/id' : ''}`, 'A model object with a non-empty string ID', 'Use a service that returns valid model IDs.'))
        rows.set(value.id, [...(rows.get(value.id) ?? []), value])
      }
      const models = [...rows].map(([id, values]): ModelCandidate => {
        const result: ModelCandidate = { id, conflicts: [] }
        const field = (name: 'context_tokens' | 'max_output_tokens', candidates: unknown[], min: number, max: number) => {
          const provided = candidates.filter(value => value !== undefined)
          if (!provided.length) return
          if (provided.some(value => !Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) || new Set(provided).size !== 1) { result.conflicts.push(name); return }
          result[name] = provided[0] as number
        }
        field('context_tokens', values.flatMap(value => [value.context_tokens, value.context_length, value.context_window, value.max_context_length, value.top_provider?.context_length]), 1, Number.MAX_SAFE_INTEGER)
        field('max_output_tokens', values.flatMap(value => [value.max_output_tokens, value.max_completion_tokens, value.top_provider?.max_completion_tokens]), 1, Number.MAX_SAFE_INTEGER)
        return result
      })
      return { models, source: 'service', fetched_at: new Date().toISOString() }
    } catch (e) { if (e instanceof ModelError) throw e; throw new ModelError(signal.aborted ? 'MODEL_CANCELLED' : 'MODEL_NETWORK_ERROR') }
  }
  private httpError(status: number): ModelError {
    if (status === 401 || status === 403) return new ModelError('MODEL_AUTHENTICATION')
    if (status === 404) return new ModelError('MODEL_UNAVAILABLE')
    if (status === 429 || status >= 500) return new ModelError('MODEL_TEMPORARY_ERROR', false, true)
    return new ModelError('MODEL_INVALID_REQUEST')
  }
  async testConnection(config: ModelConfiguration, key: string, signal: AbortSignal): Promise<void> {
    try {
      const response = await this.transport(endpoint(config.base_url, config.protocol === 'anthropic' ? 'messages' : 'chat/completions'), {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...credentials(config, key) }, redirect: 'error', signal,
        body: JSON.stringify({ ...modelParameters(config), messages: [{ role: 'user', content: 'Hi' }], stream: false })
      })
      if (!response.ok) { await response.body?.cancel(); throw this.httpError(response.status) }
      const text = await boundedText(response, signal, config.limits?.response_bytes ?? this.stringBytes)
      let data: unknown
      try { data = JSON.parse(text) }
      catch { throw invalidHostResponse('model.connection', jsonIssue(text, '', 'A JSON connection response object')) }
      if (!object(data)) throw invalidHostResponse('model.connection', issue('INVALID_TYPE', '', 'A JSON object', 'Use a service that returns a JSON connection response.'))
      if (data.error) throw new ModelError('MODEL_PROVIDER_ERROR')
    } catch (error) {
      if (error instanceof ModelError) throw error
      throw new ModelError(signal.aborted ? 'MODEL_CANCELLED' : 'MODEL_NETWORK_ERROR')
    }
  }
  async complete(config: ModelConfiguration, key: string, messages: ChatMessage[], tools: ToolDefinition[] | undefined, signal: AbortSignal, onText?: (text: string) => void, toolBatch: ToolBatchPolicy = 'legacy', toolChoice?: ModelToolChoice, schema?: object, options?: StreamOptions): Promise<Completion> {
    const outputLimit = config.max_output_tokens
    if (toolChoice === 'required' && (config.protocol === 'anthropic' || !tools?.length)) throw new ModelError(outcomeUnsupported)
    let partial = false, usage: Completion['usage'], upstream: ModelError | undefined
    const terminalDrain = new AbortController()
    let terminalTimer: ReturnType<typeof setTimeout> | undefined
    const rejectAfterUsage = (code: string) => {
      if (upstream) return
      upstream = new ModelError(code, partial)
      terminalTimer = setTimeout(() => terminalDrain.abort(), terminalUsageWaitMs)
    }
    try {
      const native = config.protocol === 'anthropic'
      const translate = native ? messagesStream(() => { throw new ModelError('INCOMPATIBLE_STREAM', partial) }) : undefined
      const route = JSON.stringify([config.base_url, config.wire_model_id])
      const partition = options?.prefixPartition
      const routed = partition && (config.protocol ?? 'openai') === 'openai' && !this.unsupportedRoutes.has(route)
      const body = requestBody(config,messages,tools,toolChoice,schema,routed ? partition : undefined)
      const sequence = this.prefixDiagnostics && ++this.prefixSequence
      if (this.prefixDiagnostics) this.report('prefix.request', { sequence, ...(partition ? { routed:!!routed } : {}), ...this.prefixDiagnostics.compare(body,partition) })
      const response = await this.transport(endpoint(config.base_url, native ? 'messages' : 'chat/completions'), {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...credentials(config, key) }, redirect: 'error', signal,
        body
      })
      if (!response.ok) {
        if ([400, 413, 422].includes(response.status)) {
          let detail = ''
          let parsed: unknown
          try {
            detail = await boundedText(response, signal)
            parsed = JSON.parse(detail)
          } catch { /* Never expose provider error bodies. */ }
          const error = object(parsed) ? parsed.error : undefined
          const capacity = providerCapacityError(error, outputLimit)
          if (capacity) throw new ModelError(capacity)
          if (routed && response.status !== 413 && /\bprompt_cache_key\b/i.test(detail)) {
            this.unsupportedRoutes.add(route)
            return this.complete(config,key,messages,tools,signal,onText,toolBatch,toolChoice,schema,options)
          }
          if (toolChoice === 'required' && object(error) && error.param === 'tool_choice')
            throw new ModelError('MODEL_ACTION_CONSTRAINT_REJECTED')
        } else await response.body?.cancel()
        throw this.httpError(response.status)
      }
      if (!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') || !response.body) { await response.body?.cancel(); throw new ModelError('INCOMPATIBLE_STREAM') }
      let text = '', finish: Completion['finish'] | undefined, done = false
      const calls = new Map<number, ToolCall>()
      const callIds = new Set<string>()
      const callIssues = new Map<number, InputIssue>()
      let retainedBytes = 0
      const retain = (value: string) => {
        retainedBytes += Buffer.byteLength(value)
        if (retainedBytes > this.stringBytes) throw transportLimit('retained-response', this.stringBytes, retainedBytes)
      }
      for await (const frame of sse(response, AbortSignal.any([signal, terminalDrain.signal]), this.stringBytes, config.limits?.response_bytes)) {
        if (done) throw new ModelError('TRAILING_STREAM_DATA', partial)
        if (!native && frame === '[DONE]') { done = true; break }
        let chunk: unknown
        try { chunk = JSON.parse(frame) } catch { throw new ModelError('INVALID_STREAM_JSON', partial) }
        partial = true
        if (translate && object(chunk)) {
          chunk = translate(chunk)
          if (chunk === 'done') { done = true; break }
          if (chunk === null) continue
        }
        if (!object(chunk)) throw new ModelError('INCOMPATIBLE_STREAM', partial)
        if (chunk.usage != null) {
          const u = chunk.usage
          if (!object(u) || ![u.prompt_tokens, u.completion_tokens].every(n => Number.isSafeInteger(n) && n >= 0)) throw new ModelError('INVALID_USAGE', partial)
          const cached = (object(u.prompt_tokens_details) ? u.prompt_tokens_details.cached_tokens : undefined) ?? u.prompt_cache_hit_tokens
          usage = { prompt_tokens: u.prompt_tokens, completion_tokens: u.completion_tokens,
            ...(Number.isSafeInteger(cached) && cached >= 0 && cached <= u.prompt_tokens ? { cached_prompt_tokens: cached } : {}) }
        }
        if (chunk.error) {
          const capacity = providerCapacityError(chunk.error, outputLimit)
          if (capacity) throw new ModelError(capacity, partial, false, usage)
          const server = object(chunk.error) && (chunk.error.type === 'server_error' || chunk.error.code === 'internal_server_error')
          rejectAfterUsage(server ? 'MODEL_PROVIDER_SERVER_ERROR' : 'MODEL_PROVIDER_ERROR')
          continue
        }
        if (upstream) continue
        if (!Array.isArray(chunk.choices) || chunk.choices.length > 1) throw new ModelError('INCOMPATIBLE_STREAM', partial)
        if (!chunk.choices.length) continue
        const choice = chunk.choices[0]
        if (!object(choice) || choice.index !== 0 || !object(choice.delta)) throw new ModelError('INCOMPATIBLE_STREAM', partial)
        const delta = choice.delta
        if (delta.refusal) throw new ModelError('MODEL_REFUSAL', partial)
        if (delta.role !== undefined && delta.role !== 'assistant') throw new ModelError('INCOMPATIBLE_ROLE', partial)
        if (delta.content !== undefined && delta.content !== null) {
          if (typeof delta.content !== 'string' || finish) throw new ModelError('INCOMPATIBLE_STREAM', partial)
          if (delta.content) { partial = true; retain(delta.content); text += delta.content; onText?.(text) }
        }
        if (delta.tool_calls !== undefined) {
          if (!Array.isArray(delta.tool_calls) || finish) throw new ModelError('UNEXPECTED_TOOL_CALL', partial)
          for (const [deltaIndex, part] of delta.tool_calls.entries()) {
            partial = true
            const reject = (code: string, path: string, expected: string): never => {
              if (toolBatch === 'individual-receipts') throw rejectedToolBatch(code, path, expected, usage)
              throw new ModelError(code, true, false, usage, undefined, inputDiagnostic(diagnosticContext('assistant.tool_calls', 'tool_batch', 'stop'), [
                { ...issue('INVALID_TOOL_CALL', path, expected, 'No call was executed. Stop this incomplete or untrusted provider batch.'), document: 'tool_batch' }
              ]))
            }
            if (!object(part) || !Number.isSafeInteger(part.index) || part.index < 0) reject('INVALID_TOOL_DELTA', `/tool_calls/${deltaIndex}/index`, 'A non-negative safe integer tool index')
            const path = `/tool_calls/${part.index}`
            const invalid = (code: string, path: string, expected: string) => {
              if (toolBatch === 'legacy') reject(code, path, expected)
              if (!callIssues.has(part.index)) callIssues.set(part.index, { ...issue(code, path, expected, 'This call was not executed. Resubmit only this call if it is still needed.'), document: 'tool_batch' })
            }
            let call = calls.get(part.index)
            if (!call) {
              call = { id: '', type: 'function', function: { name: '', arguments: '' } }
              retain(JSON.stringify(call)); calls.set(part.index, call)
            }
            if (part.id !== undefined) {
              if (typeof part.id !== 'string' || !part.id || part.id.length > 200 || (call.id && call.id !== part.id) || (!call.id && callIds.has(part.id))) reject('INVALID_TOOL_ID', `${path}/id`, 'A stable tool ID unique to this batch, 1–200 characters')
              if (!call.id) { retain(part.id); call.id = part.id; callIds.add(part.id) }
            }
            if (part.type !== undefined && part.type !== 'function') invalid('INVALID_TOOL_TYPE', `${path}/type`, 'function')
            if (part.function !== undefined) {
              if (!object(part.function)) invalid('INVALID_TOOL_DELTA', `${path}/function`, 'A function object')
              else for (const k of ['name', 'arguments'] as const) if (part.function[k] !== undefined) {
                if (typeof part.function[k] !== 'string') invalid('INVALID_TOOL_DELTA', `${path}/function/${k}`, 'A string fragment')
                else { retain(part.function[k]); call.function[k] += part.function[k] }
              }
              if (!callIssues.has(part.index)) options?.onToolPreview?.(part.index, call.function.name, call.function.arguments)
            }
          }
        }
        if (choice.finish_reason != null) {
          if (finish) throw new ModelError('MODEL_STREAM_INVALID_FINISH', partial)
          switch (choice.finish_reason) {
            case 'stop':
            case 'tool_calls': finish = choice.finish_reason; break
            case 'length': rejectAfterUsage('MODEL_OUTPUT_TOKEN_LIMIT'); break
            case 'content_filter': rejectAfterUsage('MODEL_REFUSAL'); break
            case 'insufficient_system_resource': rejectAfterUsage('MODEL_PROVIDER_SERVER_ERROR'); break
            default: rejectAfterUsage('MODEL_STREAM_INVALID_FINISH')
          }
        }
      }
      if (signal.aborted) throw new ModelError('MODEL_CANCELLED', partial)
      if (upstream) throw upstream
      if (!done) throw new ModelError('MODEL_STREAM_MISSING_DONE', partial)
      if (!finish && toolBatch === 'individual-receipts' && usage)
        throw new ModelError('MODEL_STREAM_MISSING_FINISH', partial, false, usage)
      if (!finish || (finish === 'stop' && calls.size) || (finish === 'tool_calls' && !calls.size)) throw new ModelError('MODEL_STREAM_INVALID_FINISH', partial)
      if (this.prefixDiagnostics) this.report('prefix.usage', { sequence, input: usage?.prompt_tokens, hit: usage?.cached_prompt_tokens ?? null })
      const ordered = [...calls].sort(([a], [b]) => a - b)
      if (toolBatch === 'individual-receipts') {
        const issues: Record<number, InputIssue> = {}
        for (const [position, [index, call]] of ordered.entries()) {
          const path = `/tool_calls/${index}`
          if (!call.id) throw rejectedToolBatch('INVALID_TOOL_CALL', `${path}/id`, 'A nonempty unique call ID', usage)
          let problem = callIssues.get(index)
          if (!/^[a-zA-Z0-9_-]{1,64}$/.test(call.function.name)) {
            problem ??= { ...issue('INVALID_TOOL_CALL', `${path}/function/name`, 'An offered tool name using letters, digits, underscores or hyphens', 'Choose a tool from the offered list. This call was not executed.'), document: 'tool_batch' }
            call.function.name = invalidWireToolName
          }
          if (problem) issues[position] = problem
        }
        return { text, calls: ordered.map(([, call]) => call), ...(Object.keys(issues).length ? { callIssues: issues } : {}), finish, usage }
      }
      if (ordered.length && !tools?.length) {
        if (ordered.some(([index, call], position) => index !== position || !call.id)) throw new ModelError('INVALID_TOOL_CALL', true)
        const diagnostic = inputDiagnostic(diagnosticContext('model_result', 'model_result', 'resubmit_result'), [issue('UNEXPECTED_TOOL_CALL', '/tool_calls', 'A final response without tool calls', 'Return the required final result directly. Do not call any tool.')])
        throw new ModelError('UNEXPECTED_TOOL_CALL', true, false, usage, undefined, diagnostic)
      }
      const context = diagnosticContext('assistant.tool_calls', 'tool_batch', 'resubmit_tool_batch')
      const problems: InputIssue[] = []
      const rejectedTools = new Set<string>()
      const knownTools = ['list', 'read', 'write', 'call']
      let code: string | undefined, legacy: string | undefined
      let untrusted = false
      let unoffered = false
      for (let i = 0; i < ordered.length; i++) {
        const [index, call] = ordered[i]!
        const path = `/tool_calls/${i}/function`
        const name = call.function.name
        if (index !== i || !call.id) {
          untrusted = true; code ??= 'INVALID_TOOL_CALL'
          problems.push({ ...issue('INVALID_TOOL_CALL', `/tool_calls/${i}/${index !== i ? 'index' : 'id'}`, index !== i ? `The next sequential index ${i}` : 'A nonempty, unique tool call ID', 'Stop this incomplete batch; no call was executed.'), document: 'tool_batch' })
          continue
        }
        const known = knownTools.includes(name)
        if (!known) code ??= 'INVALID_TOOL_CALL'
        const offered = known && tools?.some(tool => tool.function.name === name)
        const problemCount = problems.length
        const parsed = normalizeToolInputJson(call.function.arguments, false, true)
        if (parsed.kind === 'invalid_json') {
          if (!code) { code = 'INVALID_TOOL_ARGUMENTS'; legacy = jsonDiagnostic(call.function.arguments, 'tool arguments') }
          problems.push({ ...jsonIssue(call.function.arguments, path + '/arguments', 'A JSON object encoded as a string', true), document: 'tool_arguments' })
        } else if (parsed.kind !== 'parsed') {
          code ??= 'INVALID_TOOL_ARGUMENTS'
          const limit = parsed.kind === 'depth_limit', duplicate = parsed.kind === 'duplicate_key'
          const problem = issue(duplicate ? 'DUPLICATE_KEY' : limit ? 'DEPTH_LIMIT' : 'SIZE_LIMIT', path + '/arguments', duplicate ? 'Each object key appears once'
            : limit ? `At most ${toolInputJsonDepth} JSON levels` : `At most ${defaults.transport.rpc_message_bytes} UTF-8 bytes`, 'Correct the outer arguments and resubmit only calls still needed.')
          const location = 'offset' in parsed ? jsonLocation(call.function.arguments, parsed.offset) : undefined
          problems.push({ ...problem, document: 'tool_arguments', ...(location ? { location: { line: location.line, column: location.column } } : {}) })
        }
        if (parsed.kind === 'parsed' && !object(parsed.value)) {
          if (!code) { code = 'INVALID_TOOL_ARGUMENTS'; legacy = 'tool arguments must be a JSON object; no input was executed' }
          problems.push({ ...issue('INVALID_TYPE', path + '/arguments', 'A JSON object encoded as a string', 'Encode the tool parameter object once and resubmit only needed calls.'), document: 'tool_arguments' })
        }
        if (!offered) {
          unoffered = true
          problems.push({ ...issue('UNKNOWN_TOOL', path + '/name', `An offered tool: ${tools?.map(tool => tool.function.name).join(', ')}`, 'Choose an offered tool name and use its declared arguments.'), document: 'tool_batch' })
        } else if (problems.length > problemCount) rejectedTools.add(name)
      }
      if (untrusted) throw new ModelError(code ?? 'INVALID_TOOL_CALL', true, false, usage, legacy, inputDiagnostic({ ...context, next_action: { kind: 'stop' } }, problems))
      if (code || unoffered) throw new ToolBatchError(code ?? 'INVALID_TOOL_CALL', usage, legacy, inputDiagnostic(context, problems), [...rejectedTools])
      return { text, calls: ordered.map(([, c]) => c), finish, usage }
    } catch (caught) {
      if (signal.aborted && signal.reason !== modelRequestDeadline) throw new ModelError('MODEL_CANCELLED', partial, false, usage)
      const e = upstream ?? caught
      if (config.protocol === 'anthropic' && !partial && e instanceof SyntaxError) throw new ModelError('INVALID_TOOL_ARGUMENTS')
      if (e instanceof ToolBatchError) throw e
      if (e instanceof ModelError) throw new ModelError(e.code, partial || e.partial, !partial && e.retryable, usage ?? e.usage, e.inputDiagnostic, e.formatDiagnostic, e.capacity)
      throw new ModelError(signal.aborted ? 'MODEL_CANCELLED' : partial ? 'MODEL_STREAM_INTERRUPTED' : 'MODEL_NETWORK_ERROR', partial, !partial && !signal.aborted, usage)
    } finally { clearTimeout(terminalTimer) }
  }
}
async function* sse(response: Response, signal: AbortSignal, stringBytes: number, maximum?: number): AsyncGenerator<string> {
  const reader = response.body!.getReader(), decoder = new TextDecoder('utf-8', { fatal: true })
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  let bytes = 0, lineBytes = 0, dataBytes = 0, pieces: Uint8Array[] = [], data: string[] = []
  try {
    while (true) {
      if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
      const item = await reader.read()
      if (signal.aborted) throw new ModelError('MODEL_CANCELLED')
      if (item.done) { if (lineBytes || data.length) throw new ModelError('MODEL_STREAM_MISSING_DONE'); break }
      bytes += item.value.byteLength
      if (maximum !== undefined && bytes > maximum) throw transportLimit('response-bytes', maximum, bytes)
      for (let start = 0; start < item.value.length;) {
        const newline = item.value.indexOf(10, start)
        const end = newline < 0 ? item.value.length : newline
        const part = item.value.subarray(start, end)
        lineBytes += part.length
        if (lineBytes > stringBytes) throw transportLimit('sse-event', stringBytes, lineBytes)
        if (newline < 0) { if (part.length) pieces.push(part.slice()); break }
        const line = decoder.decode(pieces.length ? Buffer.concat([...pieces, part], lineBytes) : part).replace(/\r$/, '')
        pieces = []; lineBytes = 0; start = end + 1
        if (!line) {
          if (data.length) { const event = data.join('\n'); data = []; dataBytes = 0; yield event }
        } else if (line.startsWith('data:')) {
          const value = line.slice(5).replace(/^ /, '')
          dataBytes += Buffer.byteLength(value) + (data.length ? 1 : 0)
          if (dataBytes > stringBytes) throw transportLimit('sse-event', stringBytes, dataBytes)
          data.push(value)
        } else if (!line.startsWith(':') && !/^(event|id|retry):/.test(line)) throw new ModelError('INCOMPATIBLE_STREAM')
      }
    }
  } finally { signal.removeEventListener('abort', cancel); await reader.cancel().catch(() => {}); reader.releaseLock() }
}
async function boundedText(response: Response, signal: AbortSignal, maximum = defaults.model.catalogue_bytes): Promise<string> {
  if (!response.body) throw new ModelError('INCOMPATIBLE_RESPONSE')
  const reader = response.body.getReader(); let bytes = 0; const chunks: Uint8Array[] = []
  try { while (true) { if (signal.aborted) throw new ModelError('MODEL_CANCELLED'); const item = await reader.read(); if (item.done) break; bytes += item.value.byteLength; if (bytes > maximum) throw new ModelError('MODEL_OUTPUT_LIMIT'); chunks.push(item.value) } }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}

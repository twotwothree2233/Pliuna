import Ajv2020 from 'ajv/dist/2020.js'
import { ContractError, structuredError, validateModel } from '../../shared/validation'
import { diagnosticContext, issue, schemaIssues, type DiagnosticContext } from '../../shared/input-diagnostic'
import type { ModelRequest } from '../../shared/contracts.generated'
import defaults from '../../shared/contracts/development-defaults.json'
import { modelTools } from './tools'
import core from '../../shared/contracts/core.schema.json'
import { jsonDiagnostic, jsonIssue, jsonLocation, resourceInputJsonDiagnostic } from './json-diagnostic'
import { normalizeToolInputJson, toolInputJsonDepth, type JsonRepair } from './json-normalization'

export interface ReadSelection {
  view?: 'object' | 'text' | 'guide' | 'schema' | 'example' | 'metadata' | 'export_check'
  lines?: [number, number]
  pages?: [number, number]
  find?: string
  revision?: number
  section?: string
}
export interface ModelReadOptions { max_chars: number; selection: ReadSelection; explicit?: { max_chars?: number; selection?: ReadSelection } }
const reads = new WeakMap<object, ModelReadOptions>()
const submittedRouterInputs = new WeakMap<object, string>()
export const submittedRouterInput = (input: object): string | undefined => submittedRouterInputs.get(input)
export const readOnlyToolResult = Symbol('host-confirmed read-only tool result')
export const setModelReadOptions = (request: object, options: ModelReadOptions): void => { reads.set(request, options) }
export const modelReadOptions = (request: object): ModelReadOptions | undefined => reads.get(request)
const ajv = new Ajv2020({ strict: false, allErrors: true })
const validators = new Map(modelTools.map(tool => [tool.function.name, ajv.compile(tool.function.parameters as object)]))
const diagnosticAjv = new Ajv2020({ strict: false, allErrors: true })
diagnosticAjv.addSchema(core)
const executionValidators = new Map(['list', 'model_read', 'call'].map(name => [name === 'model_read' ? 'read' : name, diagnosticAjv.getSchema(`${core.$id}#/$defs/${name}`)!]))
for (const [index, branch] of core.$defs.write.oneOf.entries()) executionValidators.set(branch.properties.type.const, diagnosticAjv.getSchema(`${core.$id}#/$defs/write/oneOf/${index}`)!)
const fail = (message: string): never => { throw new ContractError('INVALID_REQUEST', message) }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
export interface ModelInputNormalization {
  rules: JsonRepair[]
  layer: 'operation_input' | 'capability_input'
  field: 'input' | 'input_json'
}

function rejectJson(text: string, layer: string, context?: DiagnosticContext): never {
  if (context?.contract === 'write.resource.create') {
    const { message, problem } = resourceInputJsonDiagnostic(text, layer)
    throw structuredError('INVALID_REQUEST', context, [problem], message)
  }
  const message = jsonDiagnostic(text, layer)
  if (context) {
    const router = context.next_action.router_action === 'retry_call'
    const problem = jsonIssue(text, router ? `/${layer}` : '', undefined, router)
    if (router) {
      problem.document = 'tool_arguments'
      if (problem.code === 'INVALID_JSON_ESCAPE') problem.fix += ' Resubmit only this call, with input_json encoded once in its arguments.'
    }
    throw structuredError('INVALID_REQUEST', context, [problem], message)
  }
  return fail(message)
}

export function decodeModelInput(text: string, layer = 'input_json', context?: DiagnosticContext): unknown {
  try { return JSON.parse(text) } catch { return rejectJson(text, layer, context) }
}

function decodeToolInput(text: string, field: ModelInputNormalization['field'], context: DiagnosticContext & { layer: ModelInputNormalization['layer'] }, onNormalized?: (value: ModelInputNormalization) => void): unknown {
  const normalized = normalizeToolInputJson(text, context.contract === 'write.resource.create')
  if (normalized.kind === 'parsed') {
    if (normalized.repairs.length) onNormalized?.({ rules: normalized.repairs, layer: context.layer, field })
    return normalized.value
  }
  const router = context.next_action.router_action === 'retry_call'
  const path = router ? `/${field}` : ''
  const located = (problem: ReturnType<typeof issue>) => router ? { ...problem, document: 'tool_arguments' as const } : problem
  if (normalized.kind === 'size_limit') throw structuredError('INVALID_REQUEST', context, [located(issue('SIZE_LIMIT', path, `At most ${defaults.transport.rpc_message_bytes} UTF-8 bytes`, 'Reduce the JSON input size and resubmit.'))])
  if (normalized.kind === 'depth_limit' || normalized.kind === 'duplicate_key') {
    const { line, column } = jsonLocation(text, normalized.offset)
    const problem = normalized.kind === 'depth_limit'
      ? issue('DEPTH_LIMIT', path, `At most ${toolInputJsonDepth} levels of JSON nesting`, 'Flatten deeply nested values and resubmit.')
      : issue('DUPLICATE_KEY', path, 'Each object key appears once', 'Remove or merge the duplicate key at the reported location and resubmit.')
    throw structuredError('INVALID_REQUEST', context, [{ ...located(problem), location: { line, column } }])
  }
  return rejectJson(text, field, context)
}

// Presentation options are ephemeral; the validated execution contract stays unchanged.
export function modelToolRequest(name: string, raw: unknown, onNormalized?: (value: ModelInputNormalization) => void): ModelRequest {
  const context = diagnosticContext(`tool.${['list', 'read', 'write', 'call'].includes(name) ? name : 'unknown'}`, 'tool_arguments', 'resubmit_tool_call')
  const routerCall = name === 'call' && object(raw) && ['builtin:route-work:v1', 'builtin:discover-inputs:v1'].includes(String(raw.capability))
  if (routerCall) context.next_action.router_action = 'retry_call'
  const reject = (path: string, expected: string, fix: string, code = 'INVALID_FIELD', message?: string): never => { throw structuredError('INVALID_REQUEST', context, [issue(code, path, expected, fix)], message) }
  if (Buffer.byteLength(JSON.stringify(raw) ?? '') > defaults.transport.rpc_message_bytes) reject('', `At most ${defaults.transport.rpc_message_bytes} UTF-8 bytes in tool arguments`, 'Reduce the size of the arguments.', 'SIZE_LIMIT', 'Model wire exceeds transport limit')
  // Some providers serialize the resource's structured input as JSON text.
  // Route exactly that representation through the existing encoded-input validator.
  let inputField: ModelInputNormalization['field'] = 'input_json'
  if (name === 'write' && object(raw) && raw.operation === 'resource.create' && typeof raw.input === 'string' && !Object.hasOwn(raw, 'input_json')) {
    const { input, ...rest } = raw
    raw = { ...rest, input_json: input }
    inputField = 'input'
  }
  const check = validators.get(name)
  if (!check) return reject('', 'A declared tool', 'Choose list, read, write or call.', 'UNKNOWN_TOOL', 'Unknown tool')
  if (name === 'write' && object(raw)) {
    const hasInput = Object.hasOwn(raw, 'input'), hasJson = Object.hasOwn(raw, 'input_json')
    const payloadMessage = 'write requires exactly one of input or input_json'
    if (hasInput && hasJson) reject('', 'Exactly one of input and input_json', 'Keep only input for resource.create, or only input_json for other operations.', 'FIELD_COMBINATION', payloadMessage)
    if (!hasInput && !hasJson && raw.operation === 'resource.create') reject('/input', 'Resource content as a structured object', 'Add input: {display_name,content}. Set content to {type:"text",text} for plain text or {type:"json",value} for JSON. Do not omit both payload fields.', 'REQUIRED_FIELD', payloadMessage)
    if (!hasInput && !hasJson && typeof raw.operation === 'string' && executionValidators.has(raw.operation)) reject('/input_json', 'A JSON string containing the operation payload', 'Add input_json with the complete operation object encoded once.', 'REQUIRED_FIELD', payloadMessage)
  }
  const misplacedCursor = name === 'read' && object(raw) && object(raw.selection) && Object.hasOwn(raw.selection, 'cursor')
  const materialRead = name === 'read' && object(raw) && raw.kind === 'material'
  const readKindIssue = (problem: ReturnType<typeof issue>) => materialRead && problem.path === '/kind'
    ? { ...issue('MATERIAL_REFERENCE_NOT_READ_KIND', '/kind', 'resource for an authorized material body', 'Use kind:"resource" with the same authorized resource ID and selection. A catalog reference with kind:"material" belongs in assignment inputs. If the Router has no read grant for that ID, bind the reference to the Worker instead.'), repair: { op: 'replace' as const, value: 'resource' } }
    : problem
  const resourceCreate = name === 'write' && object(raw) && raw.operation === 'resource.create'
  if (!check(raw)) {
    const issues = schemaIssues(check.errors, { schema: check.schema, input: raw, exactFields: routerCall,
      misplacedFields: resourceCreate ? { '/content': 'Remove the outer content field. Keep content inside the resource.create input and resubmit only this call.' } : undefined }).map(readKindIssue)
    if (misplacedCursor) {
      issues.unshift(issue('CURSOR_LOCATION', '/selection/cursor', 'A top-level cursor', 'Remove selection.cursor. Use cursor from data.next_call at the top level of arguments for the same query.'))
    }
    throw structuredError('INVALID_REQUEST', context, issues)
  }
  const value = raw as Record<string, any>
  let input: Record<string, unknown> = value, options: ModelReadOptions | undefined
  if (name === 'read') {
    const selection: ReadSelection = value.selection ?? {}
    const contract = ['object_type', 'capability'].includes(value.kind)
    const view = selection.view ?? (contract ? 'guide' : value.kind === 'resource' ? undefined : 'object')
    const selectorError = (path: string, message: string, fix: string, code = 'INVALID_FIELD'): never => reject(`/selection${path}`, message, fix, code, message)
    if (['guide', 'schema', 'example'].includes(view ?? '') && !contract) selectorError('/view', 'Contract views require object_type or capability', 'Use a contract kind or remove the contract view.')
    if (view === 'metadata' && value.kind !== 'resource') selectorError('/view', 'metadata requires a resource', 'Use resource or remove the metadata view.')
    if (view === 'export_check' && (!['view', 'view_history'].includes(value.kind) || selection.lines || selection.pages || selection.find !== undefined || selection.section !== undefined)) selectorError('', 'export_check requires a View or view_history without text selections or contract sections', 'Use a view target and omit lines, pages, find and section.')
    if (selection.section !== undefined && (!contract || !['guide', 'schema', 'example'].includes(view ?? ''))) selectorError('/section', 'section requires a contract view', 'Use an authorized contract view or remove section.')
    if ([selection.lines, selection.pages, selection.find].filter(item => item !== undefined).length > 1) selectorError('', 'Choose only one of lines, pages or find', 'Keep only one selector.', 'FIELD_COMBINATION')
    for (const field of ['lines', 'pages'] as const) {
      const range = selection[field]
      if (range && (!range.every(Number.isSafeInteger) || range[0] > range[1])) selectorError(`/${field}`, 'Selection start must not exceed end', 'Use safe integers and set the first position no higher than the last.')
    }
    const locating = selection.lines || selection.pages || selection.find !== undefined
    if (locating && !(value.kind === 'resource' && (view === undefined || view === 'text') || value.kind === 'content_tree' && selection.find !== undefined || selection.lines && view === 'object')) selectorError('', 'lines require text or object; pages/find require a text resource or content structure', contract ? 'For a contract, keep view and optional section. Remove lines, pages and find. Continue only with the returned data.next_call, which supplies cursor at the top level.' : 'Use lines for text or object, pages for an indexed text resource, or find for text or content_tree.')
    if (selection.find !== undefined && Buffer.from(selection.find).toString() !== selection.find) selectorError('/find', 'find must contain valid Unicode text', 'Replace unpaired surrogate code units.')
    if (selection.revision !== undefined && (!Number.isSafeInteger(selection.revision) || selection.revision < 1)) selectorError('/revision', 'Invalid revision', 'Use the exact authorized revision as a positive safe integer.')
    if (view === 'text' && value.kind !== 'resource') selectorError('/view', 'Text requires an immutable resource', 'Omit selection.view or use the object view for this target.')
    if (view === 'text' && selection.revision !== undefined) selectorError('/revision', 'Immutable text does not accept a revision', 'Omit selection.revision for this text resource.')
    options = { max_chars: value.max_chars ?? defaults.read.content_default_chars, selection: { ...selection, ...(view ? { view } : {}) }, explicit: { ...(value.max_chars !== undefined ? { max_chars: value.max_chars } : {}), ...(value.selection !== undefined ? { selection: value.selection } : {}) } }
    input = { target: { kind: value.kind, id: value.id, ...(selection.revision !== undefined ? { expected_revision: selection.revision } : {}) }, ...(value.cursor !== undefined ? { cursor: value.cursor } : {}) }
  } else if (name === 'write') {
    const structured = Object.hasOwn(value, 'input'), encoded = Object.hasOwn(value, 'input_json')
    if (structured && value.operation !== 'resource.create') reject('/input', 'Structured input is supported only for resource.create', 'Encode the object once in input_json and omit input.', 'INVALID_FIELD', 'Structured input is supported only for resource.create')
    const operation = { ...diagnosticContext(`write.${value.operation}`, 'operation_input', 'resubmit_tool_call'), layer: 'operation_input' as const }
    const decoded = structured ? value.input : decodeToolInput(value.input_json, inputField, operation, onNormalized)
    if (!object(decoded)) throw structuredError('INVALID_REQUEST', operation, [issue('INVALID_TYPE', '', 'A JSON object', 'Submit an object, not an array, scalar or double-encoded string.')], 'write input must be an object or input_json must decode to an object')
    if (Object.hasOwn(decoded, 'type')) throw structuredError('INVALID_REQUEST', operation, [issue('HOST_FIELD', '/type', 'Operation type supplied by the host', 'Remove type from the inner object and select the operation in the outer arguments.')], 'write input type cannot override operation')
    input = { type: value.operation, ...decoded }
  } else if (name === 'call') {
    if (routerCall && value.references?.length) throw structuredError('INVALID_RUNNER_CONTRACT', context, [issue('REFERENCES_MUST_BE_EMPTY', '/references', 'An empty array or omitted references', 'Put exact input bindings inside input_json; remove the outer references.')])
    const capabilityContext = { ...context, contract: routerCall ? value.capability : 'tool.call', layer: 'capability_input' as const }
    input = { capability: value.capability, arguments: decodeToolInput(value.input_json, 'input_json', capabilityContext, onNormalized), references: value.references ?? [] }
  }
  let request: ModelRequest
  try { request = validateModel({ type: name, input }) }
  catch (error) {
    if (!(error instanceof ContractError)) throw error
    const selected = executionValidators.get(name === 'write' ? value.operation : name)
    if (!selected) fail('Unknown operation; list object_type for supported operation contracts')
    selected!(input)
    const paths = (path: string) => name === 'read' ? path.replace(/^\/target\/(kind|id)(?=\/|$)/, '/$1').replace(/^\/target\/expected_revision$/, '/selection/revision') : path
    const issues = schemaIssues(selected!.errors, { schema: selected!.schema, root: core, input, path: paths }).map(readKindIssue)
    throw structuredError('INVALID_REQUEST', name === 'write' ? diagnosticContext(`write.${value.operation}`, 'operation_input', 'resubmit_tool_call') : context, issues)
  }
  if (options) reads.set(request, options)
  if (routerCall && request.type === 'call') submittedRouterInputs.set(request.input, value.input_json)
  return request
}

export function queryInputError(name: 'list' | 'read', error: ContractError): ContractError {
  if (error.diagnostic) return error
  const issues = error.code === 'INVALID_CURSOR' ? [issue('INVALID_CURSOR', '/cursor', 'The cursor from the same query and representation', 'Use the latest next_cursor from that query, or omit cursor to restart.')]
    : error.code === 'UNSUPPORTED_FILTER' ? [issue('UNSUPPORTED_FILTER', '/filters', 'Filters supported by the selected directory', 'Omit the filters object and restart the query.')]
    : []
  return issues.length ? structuredError(error.code, diagnosticContext(`tool.${name}`, 'tool_arguments', 'resubmit_tool_call'), issues, error.message) : error
}

export function modelToolResult(name: string, raw: unknown, result: unknown): unknown {
  if (!['list', 'read'].includes(name) || !object(result) || result.execution !== 'success' || result.delivery !== 'delivered' || !object(result.data) || typeof result.data.next_cursor !== 'string') return result
  return { ...result, data: { ...result.data, next_call: { name, arguments: name === 'read' ? { kind: (raw as any).kind, id: (raw as any).id, cursor: result.data.next_cursor } : { ...raw as object, cursor: result.data.next_cursor } } } }
}

export function modelToolSuggestion(name: string, raw: unknown, error: ContractError, authorize?: (request: ModelRequest) => void): string | undefined {
  if (error.diagnostic?.next_action.kind === 'resubmit_result') return undefined
  const permitted = (suggestion: string): string | undefined => {
    if (!authorize) return suggestion
    try {
      const next = JSON.parse(suggestion)
      if (!object(next) || typeof next.name !== 'string') return undefined
      authorize(modelToolRequest(next.name, next.arguments))
      return suggestion
    } catch { return undefined }
  }
  if (error.suggestion) return permitted(error.suggestion)
  if (!object(raw)) return undefined
  const target = name === 'write' && typeof raw.operation === 'string' && (core.$defs.write.oneOf.some(branch => branch.properties.type.const === raw.operation))
    ? { kind: 'object_type', id: raw.operation }
    : name === 'call' && typeof raw.capability === 'string' && raw.capability.length <= 200
      ? { kind: 'capability', id: raw.capability }
      : ['read', 'list'].includes(name) ? { kind: 'object_type', id: 'tool.' + name } : undefined
  if (!target) return undefined
  let section: string | undefined
  if (name === 'write' && raw.operation === 'surface.update') {
    if (['PERSONAL_BINDING_REQUIRED', 'PERSONAL_BINDING_INVALID', 'EXPORT_FRAGMENT_OVERLAP', 'EXPORT_FRAGMENT_INVALID', 'INVALID_SNAPSHOT'].includes(error.code)) section = 'export-rules'
    else if (typeof raw.input_json === 'string') {
      try {
        const input = JSON.parse(raw.input_json), index = /^\/operations\/(\d+)(?:\s|\/)/.exec(error.message)?.[1]
        const type = index !== undefined ? input?.operations?.[Number(index)]?.type : undefined
        if (core.$defs.view_op.oneOf.some(branch => branch.properties.type.const === type)) section = type
      } catch { /* An invalid input stays invalid; only a readable branch may be linked. */ }
    }
  }
  return permitted(JSON.stringify({ name: 'read', arguments: { ...target, ...(section ? { selection: { view: 'guide', section } } : {}) } }))
}

import type { ErrorObject } from 'ajv'

export type InputLayer = 'tool_batch' | 'tool_arguments' | 'operation_input' | 'capability_input' | 'model_result' | 'host_input' | 'host_response'
export type CorrectionKind = 'resubmit_tool_batch' | 'resubmit_tool_call' | 'resubmit_result' | 'resubmit_sample_stage' | 'reassess_bound_action' | 'stop'
export type ApprovalDecision = 'approve' | 'deny' | 'escalate'
export type InputDocument = 'tool_batch' | 'tool_arguments' | 'submitted_input' | 'accepted_draft' | 'installed_work' | 'route'
export type InputTarget = { document: Exclude<InputDocument, 'installed_work'>; path: string }
  | { document: 'installed_work'; path: string; work_id: string; plan_revision: number }
export type RouterAction = 'retry_call' | 'append_draft' | 'replace_draft' | 'return_route' | 'discover_input' | 'wait_host' | 'await_user' | 'stop'
export type DeliveryRoute = 'new' | 'delegate'
export interface RouterState {
  status: 'empty' | 'incomplete' | 'ready' | 'installed'
  revision: number
  draft_retained: boolean
  plan_installed: boolean
  eligible_routes: DeliveryRoute[]
  missing_delivery?: string[]
  batch?: { index: number; status: 'succeeded' | 'failed' | 'skipped' | 'unknown' }[]
}
export type DiagnosticQuery = { capability: string; arguments: { kind: 'material' | 'published' | 'output'; name_query?: string } }
export interface DiagnosticAction {
  kind: CorrectionKind
  locked_decision?: ApprovalDecision
  router_action?: RouterAction
  after_discovery?: 'retry_call' | 'replace_draft'
  tool_action?: 'revise'
  base_revision?: number
  route?: { kind: DeliveryRoute | 'updated' | 'blocked' }
  target?: InputTarget
  query?: DiagnosticQuery
  additional_queries?: DiagnosticQuery[]
}
export interface DiagnosticContext {
  contract: string
  layer: InputLayer
  next_action: DiagnosticAction
  router_state?: RouterState
}
export type InputIssue = { code: string; path: string; expected: string; fix: string
  location?: { line: number; column: number }
  observed?: string | number | boolean | null
  assignment_key?: string
  related_paths?: InputTarget[]
  repair?: { op: 'remove' } | { op: 'replace'; value: string | number | boolean | null | string[] }
} & (Omit<Extract<InputTarget, { document: 'installed_work' }>, 'path'> | { document?: Exclude<InputDocument, 'installed_work'> })

export function inputTarget(problem: InputIssue): InputTarget | undefined {
  const { document, path } = problem
  if (document === 'installed_work') return { document, path, work_id: problem.work_id, plan_revision: problem.plan_revision }
  if (document) return { document, path }
}
export interface InputDiagnostic extends DiagnosticContext { version: 1; issues: InputIssue[]; issues_truncated?: true }

type Schema = Record<string, any>
type Subject = { schema: unknown; root?: unknown; input: unknown; path?: (pointer: string) => string; exactFields?: boolean; misplacedFields?: Readonly<Record<string, string>> }
export const diagnosticContext = (contract: string, layer: InputLayer, kind: CorrectionKind): DiagnosticContext => ({ contract, layer, next_action: { kind } })
export const pointerPart = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1')
const tokens = (path: string): string[] => path.split('/').slice(1).map(key => key.replaceAll('~1', '/').replaceAll('~0', '~'))
const own = (value: any, key: string): any => value && Object.hasOwn(value, key) ? value[key] : undefined
const at = (root: unknown, path: string): any => tokens(path).reduce(own, root)
const formatIssue: InputIssue = { code: 'INVALID_STRUCTURE', path: '', expected: 'The selected contract shape', fix: 'Use the declared fields and types and resubmit the input.' }
export const issue = (code: string, path: string, expected: string, fix: string): InputIssue => ({ code, path, expected, fix })

export function inputDiagnostic(context: DiagnosticContext, problems: readonly InputIssue[]): InputDiagnostic {
  const { contract, layer, next_action, router_state } = context
  const diagnostic: InputDiagnostic = { version: 1, contract, layer, next_action: { ...next_action }, ...(router_state ? { router_state: { ...router_state } } : {}), issues: [] }
  if ('issues_truncated' in context && context.issues_truncated) diagnostic.issues_truncated = true
  const bytes = (issues: InputIssue[]) => Buffer.byteLength(JSON.stringify({ ...diagnostic, issues, issues_truncated: true }))
  const clip = (text: string, limit: number) => text.length > limit ? text.slice(0, limit - 1) + '…' : text
  const boundedPointer = (path: string): string => {
    while (Buffer.byteLength(path) > 512) path = path.slice(0, path.lastIndexOf('/'))
    return path
  }
  const document: InputDocument | undefined = layer === 'capability_input' ? 'submitted_input' : layer === 'model_result' ? 'route'
    : layer === 'tool_batch' || layer === 'tool_arguments' ? layer : undefined
  if (bytes([formatIssue]) > 3500 && diagnostic.router_state) {
    delete diagnostic.router_state.missing_delivery
    diagnostic.issues_truncated = true
  }
  if (bytes([formatIssue]) > 3200) {
    if (diagnostic.next_action.target) diagnostic.next_action.target = { ...diagnostic.next_action.target, path: boundedPointer(diagnostic.next_action.target.path) }
    const boundedQuery = ({ capability, arguments: { kind } }: DiagnosticQuery): DiagnosticQuery => ({ capability: clip(capability, 160), arguments: { kind } })
    if (diagnostic.next_action.query) diagnostic.next_action.query = boundedQuery(diagnostic.next_action.query)
    if (diagnostic.next_action.additional_queries) diagnostic.next_action.additional_queries = diagnostic.next_action.additional_queries.map(boundedQuery)
    diagnostic.contract = clip(contract, 256)
    diagnostic.issues_truncated = true
  }
  const seen = new Set<string>()
  for (const original of problems) {
    let problem = original.document || !next_action.router_action || !document ? original : { ...original, document }
    const key = JSON.stringify([inputTarget(problem) ?? problem.path, problem.code, problem.location])
    if (seen.has(key)) continue
    seen.add(key)
    if (!diagnostic.issues.length && bytes([problem]) > 4096) {
      const { observed: _observed, repair: _repair, related_paths: _related, ...first } = problem
      problem = { ...first, expected: clip(first.expected, 240), fix: clip(first.fix, 320) }
      diagnostic.issues_truncated = true
      if (bytes([problem]) > 4096) {
        const { assignment_key: _key, ...core } = problem
        problem = { ...core, path: boundedPointer(problem.path), expected: clip(core.expected, 96), fix: clip(core.fix, 160) }
      }
    }
    if (diagnostic.issues.length >= 8 || bytes([...diagnostic.issues, problem]) > 4096) {
      diagnostic.issues_truncated = true
      continue
    }
    diagnostic.issues.push(problem)
  }
  if (!diagnostic.issues.length) diagnostic.issues.push(formatIssue)
  return diagnostic
}

export const diagnosticMessage = (diagnostic: InputDiagnostic): string => {
  const first = diagnostic.issues[0]!
  return `${first.path || '/'} ${first.expected}. ${first.fix}`
}

function describeValues(values: unknown[]): string {
  const simple = values.every(value => value === null || ['number', 'boolean', 'string'].includes(typeof value))
  if (!simple) return 'one of the values declared by the contract'
  const text = values.map(value => JSON.stringify(value)).join(', ')
  return text && text.length <= 500 ? text : 'one of the values declared by the contract'
}

export function schemaIssues(errors: readonly ErrorObject[] | null | undefined, subject: Subject): InputIssue[] {
  const resolve = (node: Schema | undefined): Schema | undefined => {
    const visited = new Set<string>()
    while (node?.$ref?.startsWith('#/') && !visited.has(node.$ref)) {
      visited.add(node.$ref)
      node = at(subject.root ?? subject.schema, node.$ref)
    }
    return node
  }
  const branch = (nodes: Schema[], value: unknown) => {
    const branches = nodes.map(node => resolve(node)?.properties as Schema | undefined)
    const keys = Object.keys(branches[0] ?? {})
    for (const field of keys) {
      const discriminators = branches.map(properties => own(properties, field)?.const)
      const values = [...new Set(discriminators)]
      if (discriminators.includes(undefined) || values.length < 2) continue
      const selected = discriminators.flatMap((item, index) => item === own(value, field) ? [index] : [])
      if (selected.length <= 1) return { field, values, selected: selected[0] ?? -1 }
      for (const subfield of Object.keys(branches[selected[0]!] ?? {})) {
        const groups = selected.map(index => own(branches[index], subfield)?.enum)
        if (!groups.every(Array.isArray)) continue
        const allowed = groups.flat()
        if (new Set(allowed).size !== allowed.length) continue
        const match = groups.findIndex(choices => choices.includes(own(value, subfield)))
        return { field: subfield, values: allowed, selected: selected[match] ?? -1 }
      }
    }
    if (subject.exactFields && branches.some(properties => own(properties, 'resource_id')?.$ref || own(properties, 'plan_revision')?.type === 'integer') && branches.some(properties => own(properties, 'kind')?.const === 'published')) {
      const local = own(value, 'assignment_key') !== undefined
      const installed = own(value, 'work_id') !== undefined || !local && (own(value, 'plan_revision') !== undefined || own(value, 'output_key') !== undefined)
      const kind = own(value, 'kind')
      const selected = [local, installed, kind !== undefined].filter(Boolean).length !== 1 ? -1
        : branches.findIndex(properties => local ? !!own(properties, 'assignment_key') : installed ? !!own(properties, 'work_id') : own(properties, 'kind')?.const === kind)
      return { field: '', values: [], selected }
    }
    return undefined
  }
  const schemaAt = (path: string): { node?: Schema; path: string } => {
    let node = resolve(subject.schema as Schema), value = subject.input, safe = ''
    for (const key of tokens(path)) {
      const branches = node?.oneOf ?? node?.anyOf
      if (branches) {
        const selected = branch(branches, value)?.selected ?? -1
        if (selected >= 0) node = resolve(branches[selected])
      }
      const next = node?.type === 'array' && /^(0|[1-9]\d*)$/.test(key)
        ? node.prefixItems?.[Number(key)] ?? node.items : own(node?.properties, key)
      if (!next) return { path: safe }
      node = resolve(next)
      safe += '/' + pointerPart(key)
      value = own(value, key)
    }
    return { node, path: safe }
  }

  const unions = (errors ?? []).flatMap(error => {
    if (!['oneOf', 'anyOf'].includes(error.keyword)) return []
    const node = schemaAt(error.instancePath).node
    const branches = node?.[error.keyword] ?? at(subject.root ?? subject.schema, error.schemaPath.slice(error.schemaPath.indexOf('#')))
    const match = Array.isArray(branches) && branch(branches, at(subject.input, error.instancePath))
    return match ? [{ error, match }] : []
  })
  const within = (path: string, parent: string) => path === parent || path.startsWith(parent + '/')
  const excluded = (error: ErrorObject) => unions.some(({ error: union, match }) =>
    within(error.instancePath, union.instancePath) && error.schemaPath.startsWith(union.schemaPath + '/') &&
    !unions.some(({ error: nested }) => nested.schemaPath === union.schemaPath && nested.instancePath !== union.instancePath &&
      within(nested.instancePath, union.instancePath) && within(error.instancePath, nested.instancePath)) &&
    Number(error.schemaPath.slice(union.schemaPath.length + 1).split('/')[0]) !== match.selected)
  const problems: InputIssue[] = []
  for (const { error, match } of unions) {
    if (match.selected !== -1 || excluded(error)) continue
    const path = schemaAt(error.instancePath).path + (match.field ? '/' + pointerPart(match.field) : '')
    problems.push(match.field ? issue('INVALID_BRANCH', subject.path?.(path) ?? path, describeValues(match.values), 'Choose one of the allowed branch values, then use that branch’s fields.')
      : issue('INPUT_REFERENCE_SHAPE', subject.path?.(path) ?? path, 'Exactly one declared input-reference shape', 'Use either assignment_key/output_key for a draft output, work_id/output_key/plan_revision for installed output, or copy one exact material or published reference from the input catalog.'))
  }
  for (const error of errors ?? []) {
    if (excluded(error) || ['oneOf', 'anyOf', 'if'].includes(error.keyword)) continue
    if (unions.some(({ error: union, match }) => match.selected === -1 && !excluded(union) && within(error.instancePath, union.instancePath))) continue
    const { node, path: safe } = schemaAt(error.instancePath)
    if (safe !== error.instancePath) continue
    const path = subject.path?.(safe) ?? safe
    const params = error.params
    switch (error.keyword) {
      case 'required': {
        const selected = node?.oneOf ?? node?.anyOf
        const selectedIndex = selected ? branch(selected, at(subject.input, safe))?.selected ?? -1 : -1
        const properties = selectedIndex >= 0 ? resolve(selected[selectedIndex])?.properties : node?.properties
        if (properties && !own(properties, params.missingProperty)) break
        const missing = safe + '/' + pointerPart(params.missingProperty)
        const field = resolve(own(properties, params.missingProperty))
        const expected = field?.type ? `Required ${Array.isArray(field.type) ? field.type.join(' or ') : field.type} field` : 'Required field'
        problems.push(issue('REQUIRED_FIELD', subject.path?.(missing) ?? missing, expected, 'Add this field with the type declared by the contract.'))
        break
      }
      case 'additionalProperties':
      case 'unevaluatedProperties': {
        const name = params.additionalProperty ?? params.unevaluatedProperty
        const fieldPart = typeof name === 'string' ? '/' + pointerPart(name) : ''
        const fix = fieldPart ? subject.misplacedFields?.[safe + fieldPart] : undefined
        const field = fix || subject.exactFields && typeof name === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(name) ? path + fieldPart : path
        const problem = issue('UNKNOWN_FIELDS', field, 'Only declared fields', fix ?? (field === path ? 'Remove fields not listed for this object in the selected contract.' : 'Remove this field from the selected branch.'))
        problems.push(fix ? { ...problem, repair: { op: 'remove' } } : problem)
        break
      }
      case 'type': problems.push(issue('INVALID_TYPE', path, `must be ${params.type}`, 'Use this JSON type at the reported path.')); break
      case 'enum':
      case 'const': problems.push(issue('INVALID_VALUE', path, describeValues(params.allowedValues ?? [params.allowedValue]), 'Use one of the declared values.')); break
      case 'minimum': case 'maximum': case 'exclusiveMinimum': case 'exclusiveMaximum':
        problems.push(issue('NUMBER_RANGE', path, `Number ${params.comparison} ${params.limit}`, 'Adjust the number to this range.')); break
      case 'minLength': case 'maxLength': case 'minItems': case 'maxItems': case 'minProperties': case 'maxProperties': {
        const unit = error.keyword.endsWith('Length') ? 'characters' : error.keyword.endsWith('Items') ? 'items' : 'fields'
        problems.push(issue('SIZE_LIMIT', path, `${error.keyword.startsWith('min') ? 'At least' : 'At most'} ${params.limit} ${unit}`, 'Adjust the size to the stated limit.'))
        break
      }
      case 'uniqueItems': {
        const first = Math.min(params.i, params.j), duplicate = Math.max(params.i, params.j)
        const itemPath = `${safe}/${duplicate}`
        problems.push(subject.exactFields && Number.isInteger(first) ? { ...issue('DUPLICATE_ITEMS', subject.path?.(itemPath) ?? itemPath, 'Unique items', 'Remove this duplicate item.'), related_paths: [{ document: 'submitted_input', path: `${safe}/${first}` }] }
          : issue('DUPLICATE_ITEMS', path, 'Unique items', 'Remove duplicate items from this array.'))
        break
      }
      case 'pattern': case 'format': problems.push(issue('INVALID_FORMAT', path, 'The field format declared by the contract', 'Use a value matching the format for this field.')); break
      case 'not': problems.push(issue('FIELD_COMBINATION', path, 'An allowed field combination', 'Remove incompatible fields before resubmitting.')); break
    }
  }
  return problems.length ? problems : [formatIssue]
}

import type { ErrorObject } from 'ajv'

export type InputLayer = 'tool_batch' | 'tool_arguments' | 'operation_input' | 'capability_input' | 'model_result' | 'host_input' | 'host_response'
export type CorrectionKind = 'resubmit_tool_batch' | 'resubmit_tool_call' | 'resubmit_result' | 'resubmit_sample_stage' | 'reassess_bound_action' | 'stop'
export type ApprovalDecision = 'approve' | 'deny' | 'escalate'
export interface DiagnosticContext {
  contract: string
  layer: InputLayer
  next_action: { kind: CorrectionKind; locked_decision?: ApprovalDecision }
}
export interface InputIssue { code: string; path: string; expected: string; fix: string; location?: { line: number; column: number } }
export interface InputDiagnostic extends DiagnosticContext { version: 1; issues: InputIssue[]; issues_truncated?: true }

type Schema = Record<string, any>
type Subject = { schema: unknown; root?: unknown; input: unknown; path?: (pointer: string) => string }
export const diagnosticContext = (contract: string, layer: InputLayer, kind: CorrectionKind): DiagnosticContext => ({ contract, layer, next_action: { kind } })
export const pointerPart = (key: string): string => key.replaceAll('~', '~0').replaceAll('/', '~1')
const tokens = (path: string): string[] => path.split('/').slice(1).map(key => key.replaceAll('~1', '/').replaceAll('~0', '~'))
const own = (value: any, key: string): any => value && Object.hasOwn(value, key) ? value[key] : undefined
const at = (root: unknown, path: string): any => tokens(path).reduce(own, root)
const formatIssue: InputIssue = { code: 'INVALID_STRUCTURE', path: '', expected: 'The selected contract shape', fix: 'Use the declared fields and types and resubmit the input.' }
export const issue = (code: string, path: string, expected: string, fix: string): InputIssue => ({ code, path, expected, fix })

export function inputDiagnostic(context: DiagnosticContext, problems: readonly InputIssue[]): InputDiagnostic {
  const diagnostic: InputDiagnostic = { version: 1, ...context, issues: [] }
  const seen = new Set<string>()
  for (const problem of problems) {
    const key = JSON.stringify(problem)
    if (seen.has(key)) continue
    seen.add(key)
    if (diagnostic.issues.length >= 8 || Buffer.byteLength(JSON.stringify({ ...diagnostic, issues: [...diagnostic.issues, problem], issues_truncated: true })) > 4096) {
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
    const path = schemaAt(error.instancePath).path + '/' + pointerPart(match.field)
    problems.push(issue('INVALID_BRANCH', subject.path?.(path) ?? path, describeValues(match.values), 'Choose one of the allowed branch values, then use that branch’s fields.'))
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
      case 'unevaluatedProperties': problems.push(issue('UNKNOWN_FIELDS', path, 'Only declared fields', 'Remove fields not listed for this object in the selected contract.')); break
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
      case 'uniqueItems': problems.push(issue('DUPLICATE_ITEMS', path, 'Unique items', 'Remove duplicate items from this array.')); break
      case 'pattern': case 'format': problems.push(issue('INVALID_FORMAT', path, 'The field format declared by the contract', 'Use a value matching the format for this field.')); break
      case 'not': problems.push(issue('FIELD_COMBINATION', path, 'An allowed field combination', 'Remove incompatible fields before resubmitting.')); break
    }
  }
  return problems.length ? problems : [formatIssue]
}

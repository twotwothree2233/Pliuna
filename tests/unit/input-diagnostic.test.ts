import Ajv2020 from 'ajv/dist/2020.js'
import { expect, it } from 'vitest'
import { diagnosticContext, inputDiagnostic, issue, schemaIssues } from '../../src/shared/input-diagnostic'
import { assertContract, ContractError } from '../../src/shared/validation'
import { jsonIssue } from '../../src/runtime/model/json-diagnostic'

const context = diagnosticContext('write.surface.update', 'operation_input', 'resubmit_tool_call')

it('reports only the selected branch and keeps unknown keys and values private', () => {
  const input = { type: 'surface.update', surface_id: 'secret-value', expected_revision: 1, operations: [{ type: 'view.remove', view_id: 'secret-view', expected_view_revision: 1, 'private-key': true }] }
  try { assertContract('write', input, context); throw Error('expected rejection') }
  catch (error) {
    expect(error).toBeInstanceOf(ContractError)
    const failure = error as ContractError
    expect(failure.code).toBe('INVALID_REQUEST')
    expect(failure.diagnostic?.issues).toEqual([
      expect.objectContaining({ code: 'REQUIRED_FIELD', path: '/operations/0/expected_state_revision' }),
      expect.objectContaining({ code: 'UNKNOWN_FIELDS', path: '/operations/0' })
    ])
    expect(JSON.stringify([failure.message, failure.diagnostic])).not.toMatch(/private-key|secret-value|secret-view|client_ref/)
    assertContract('error', { code: failure.code, message: failure.message, diagnostic: failure.diagnostic })
    assertContract('error', { code: failure.code, message: failure.message })
  }
})

it('reports the allowed discriminator when no branch matches', () => {
  const input = { type: 'private' }
  expect(() => assertContract('write', input, context)).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ code: 'INVALID_BRANCH', path: '/type', expected: expect.stringContaining('surface.update') })] }) }))
})

it('escapes known field names and reports JSON coordinates without echoing the input', () => {
  const schema = { type: 'object', properties: { 'a/~b': { type: 'string' } }, required: ['a/~b'], additionalProperties: false }
  const check = new Ajv2020({ allErrors: true }).compile(schema)
  const input = { 'a/~b': 3, '/secret/~': 'secret' }
  expect(check(input)).toBe(false)
  expect(schemaIssues(check.errors, { schema, input })).toEqual([
    expect.objectContaining({ code: 'UNKNOWN_FIELDS', path: '' }),
    expect.objectContaining({ code: 'INVALID_TYPE', path: '/a~1~0b' })
  ])
  const syntax = jsonIssue('{\n"private": "secret",\n"x": }', '')
  expect(syntax).toMatchObject({ code: 'INVALID_JSON', location: { line: 3, column: 6 } })
  expect(JSON.stringify(syntax)).not.toMatch(/private|secret/)
})

it('keeps a bounded, deduplicated diagnostic with an actionable first issue', () => {
  const problems = Array.from({ length: 12 }, (_, index) => issue('REQUIRED_FIELD', `/items/${index}`, 'Field', 'Add a value.'))
  const diagnostic = inputDiagnostic(context, [problems[0]!, ...problems])
  expect(diagnostic.issues).toEqual(problems.slice(0, 8))
  expect(diagnostic.issues_truncated).toBe(true)
  const large = inputDiagnostic(context, problems.map(problem => ({ ...problem, expected: '实'.repeat(500) })))
  expect(large.issues[0]?.fix).toBe('Add a value.')
  expect(large.issues_truncated).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThanOrEqual(4096)
})

it('keeps an actionable first issue and draft state with a full batch and oversized metadata', () => {
  const router_state = { status: 'incomplete', revision: 3, draft_retained: true, plan_installed: false, eligible_routes: [],
    batch: Array.from({ length: 32 }, (_, index) => ({ index, status: 'failed' as const })) } as const
  const diagnostic = inputDiagnostic({ ...context, layer: 'capability_input', router_state: { ...router_state, eligible_routes: [] }, next_action: { kind: 'resubmit_tool_call', router_action: 'append_draft', base_revision: 3 } }, [
    { ...issue('LIMIT', '/assignments/0', '说明'.repeat(4096), '先修改这一处。'.repeat(2048)), observed: 'x'.repeat(4096) },
    { ...issue('LIMIT', '/assignments/0', 'Same root cause', 'Duplicate fix') }
  ])
  expect(diagnostic).toMatchObject({ router_state, next_action: { router_action: 'append_draft', base_revision: 3 }, issues_truncated: true,
    issues: [expect.objectContaining({ path: '/assignments/0', document: 'submitted_input' })] })
  expect(Buffer.byteLength(JSON.stringify(diagnostic))).toBeLessThanOrEqual(4096)
  assertContract('error', { code: 'INVALID_REQUEST', message: 'Test', diagnostic })
})

import { expect, it, vi } from 'vitest'
import { decodeModelInput, modelReadOptions, modelToolRequest, modelToolResult, queryInputError } from '../../src/runtime/model/tool-input'
import { ContractError } from '../../src/shared/validation'
import { operationContract } from '../../src/runtime/model/operation-contracts'
import { montyContract } from '../../src/runtime/monty/contract'
import { toolInputJsonDepth } from '../../src/runtime/model/json-normalization'
import defaults from '../../src/shared/contracts/development-defaults.json'

it('limits repair to tool input strings and preserves the original diagnostic layer', () => {
  const input = { display_name: '讲义', content: { type: 'text', text: '```json\n{,}\n```' } }
  const observe = vi.fn()
  const standard = modelToolRequest('write', { operation: 'resource.create', input }, observe)
  expect(observe).not.toHaveBeenCalled()
  expect(modelToolRequest('write', { operation: 'resource.create', input: JSON.stringify(input) + '}' }, observe)).toEqual(standard)
  expect(observe).toHaveBeenLastCalledWith({ layer: 'operation_input', field: 'input', rules: [{ rule: 'extra_closing_delimiter', offsets: [JSON.stringify(input).length] }] })
  expect(modelToolRequest('write', { operation: 'resource.create', input_json: '\uFEFF' + JSON.stringify(input) }, observe)).toEqual(standard)
  expect(observe).toHaveBeenLastCalledWith({ layer: 'operation_input', field: 'input_json', rules: [{ rule: 'leading_bom', offsets: [0] }] })
  expect(modelToolRequest('call', { capability: 'x', input_json: '[1,]' }, observe).input).toMatchObject({ arguments: [1] })
  expect(observe).toHaveBeenLastCalledWith({ layer: 'capability_input', field: 'input_json', rules: [{ rule: 'trailing_comma', offsets: [2] }] })
  expect(() => decodeModelInput('[1,]')).toThrow('invalid JSON')
  expect(() => modelToolRequest('write', { operation: 'task_data.remove', input: '{"id":"x","expected_revision":1,}' }, observe)).toThrow()
  expect(observe).toHaveBeenCalledTimes(3)
})

it('preserves literal backslashes in resource content while repairing a redundant root close', () => {
  const html = String.raw`<p>中😀 $\arg\max$</p>` + '\n<p>Keep the newline and "quotes".</p>'
  const input = { display_name: 'Fixture', content: { type: 'json', value: { profile: 'managed-v1', html, css: '' } } }
  const encoded = JSON.stringify(input).replace('\\\\arg', '\\arg').replace('\\\\max', '\\max') + '}'
  const observe = vi.fn()
  expect(modelToolRequest('write', { operation: 'resource.create', input: encoded }, observe)).toEqual(modelToolRequest('write', { operation: 'resource.create', input }))
  expect(observe).toHaveBeenCalledExactlyOnceWith({ layer: 'operation_input', field: 'input', rules: [
    { rule: 'extra_closing_delimiter', offsets: [encoded.length - 1] },
    { rule: 'invalid_escape', offsets: [encoded.indexOf('\\arg'), encoded.indexOf('\\max')] }
  ] })
  const text = String.raw`{"display_name":"Fixture","content":{"type":"text","text":"C:\Docs"}}`
  expect(modelToolRequest('write', { operation: 'resource.create', input_json: text }).input).toMatchObject({ content: { text: String.raw`C:\Docs` } })
})

it('does not repair invalid escapes in keys, identifiers, arbitrary JSON or capabilities', () => {
  const observe = vi.fn()
  const invalid = [
    String.raw`{"display_name":"\doc","content":{"type":"text","text":"Test"}}`,
    String.raw`{"display_name":"Fixture","content":{"type":"text","\key":"Test"}}`,
    String.raw`{"display_name":"Fixture","content":{"type":"json","value":{"html":"\arg"}}}`,
    String.raw`{"display_name":"Fixture","content":{"type":"text","text":"\ufoo"}}`,
    String.raw`{"display_name":"Fixture","content":{"type":"text","text":"\arg",}}`,
    `{"display_name":"Fixture","content":{"type":"text","text":"${'\\arg'.repeat(9)}"}}`
  ]
  for (const input of invalid) expect(() => modelToolRequest('write', { operation: 'resource.create', input }, observe)).toThrow('invalid JSON')
  expect(() => modelToolRequest('call', { capability: 'fixture', input_json: String.raw`{"content":{"type":"text","text":"\arg"}}` }, observe)).toThrow('invalid JSON')
  expect(() => modelToolRequest('write', { operation: 'resource.create', input: String.raw`{"display_name":"Fixture","content":{"type":"text","text":"\arg","text":"other"}}` }, observe)).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ code: 'DUPLICATE_KEY' })] }) }))
  expect(observe).not.toHaveBeenCalled()
})

it('gives exact steps for a missing write payload and a misplaced read cursor', () => {
  expect(() => modelToolRequest('write', { operation: 'resource.create' })).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ code: 'REQUIRED_FIELD', path: '/input', fix: expect.stringContaining('{display_name,content}') })] }) }))
  expect(() => modelToolRequest('write', { operation: 'task_data.remove' })).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ code: 'REQUIRED_FIELD', path: '/input_json' })] }) }))
  const contract = { kind: 'object_type', id: 'resource.create' }
  expect(() => modelToolRequest('read', { ...contract, selection: { view: 'schema', cursor: 'private-cursor' } })).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ issues: expect.arrayContaining([expect.objectContaining({ path: '/selection/cursor', fix: expect.stringContaining('data.next_call') })]) }) }))
  expect(() => modelToolRequest('read', { ...contract, selection: { view: 'schema', find: 'text' } })).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ fix: expect.stringContaining('Remove lines, pages and find.') })] }) }))
  expect(() => modelToolRequest('read', { kind: 'resource', id: 'text', selection: { lines: [1, 2], find: 'text' } })).toThrow(expect.objectContaining({
    code: 'INVALID_REQUEST', message: 'Choose only one of lines, pages or find', diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ code: 'FIELD_COMBINATION', path: '/selection' })] })
  }))
})

it('returns actionable diagnostics for duplicates, size limits and excess nesting without echoing data', () => {
  const cases = [
    [String.raw`{"PRIVATE":"SENSITIVE","PRIVAT\u0045":2}`, 'DUPLICATE_KEY', 'capability_input', { line: 1, column: 24 }],
    ['['.repeat(toolInputJsonDepth + 1) + ']'.repeat(toolInputJsonDepth + 1), 'DEPTH_LIMIT', 'capability_input', { line: 1, column: toolInputJsonDepth + 1 }],
    ['SENSITIVE'.repeat(defaults.transport.rpc_message_bytes / 9 + 1), 'SIZE_LIMIT', 'tool_arguments', undefined]
  ] as const
  for (const [input_json, code, layer, location] of cases) {
    expect.assertions(9)
    try { modelToolRequest('call', { capability: 'fixture', input_json }) } catch (error) {
      expect(error).toBeInstanceOf(ContractError)
      const { diagnostic } = error as ContractError
      expect(diagnostic).toMatchObject({ layer, next_action: { kind: 'resubmit_tool_call' }, issues: [{ code, path: '', fix: expect.any(String), ...(location ? { location } : {}) }] })
      expect(JSON.stringify(diagnostic)).not.toMatch(/PRIVATE|SENSITIVE/)
    }
  }
})

it('reports only relevant input fields and unambiguous read-unit rules', () => {
  expect(() => modelToolRequest('list', { kind: 'contract_target' })).toThrow('object_type')
  expect(() => modelToolRequest('call', { capability: 'x', input_json: '{}', unexpected: true })).toThrow('Only declared fields')
  expect(() => modelToolRequest('read', { kind: 'resource', id: 'r', selection: { view: 'text', unit: 'lines', start: 1, end: 2 } })).toThrow('/selection Only declared fields')
  expect(() => modelToolRequest('write', { operation: 'task_data.remove', input_json: '{"id":"d","expected_revision":0}' })).toThrow('expected_revision')
  expect(() => modelToolRequest('write', { operation: 'resource.create', input_json: '{"display_name":"x","content":{"type":"text","text":3}}' })).toThrow('/content/text must be string')
  try { modelToolRequest('list', { kind: 'contract_target' }) } catch (error) {
    expect((error as Error).message).not.toMatch(/oneOf|schemaPath|anyOf/)
    expect((error as Error).message.length).toBeLessThan(500)
  }
  const rules = JSON.stringify(operationContract('tool.read'))
  expect(rules).toContain('search scan is not body delivery')
  expect(rules).toContain('saved page index')
  expect(montyContract.description).toContain('references do not bind variables or load resource content')
})

it('locates tool arguments in the model wire without reclassifying denied or stale requests', () => {
  const cases = [
    ['list', { kind: 'task', filters: { secret_filter: 'secret' } }, '/filters', 'UNKNOWN_FIELDS'],
    ['list', { kind: 'task', cursor: '' }, '/cursor', 'SIZE_LIMIT'],
    ['read', { kind: 'resource', id: 'res', selection: { lines: [1, 2], pages: [1, 2] } }, '/selection', 'FIELD_COMBINATION'],
    ['write', { operation: 'resource.create', input: {}, input_json: '{}' }, '', 'FIELD_COMBINATION'],
    ['call', { capability: 'opaque', input_json: '{}', references: [{ name: 'source', target: { kind: 'resource' } }] }, '/references/0/target/id', 'REQUIRED_FIELD']
  ] as const
  for (const [name, raw, path, code] of cases) {
    expect(() => modelToolRequest(name, raw)).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST', diagnostic: expect.objectContaining({ layer: 'tool_arguments', issues: expect.arrayContaining([expect.objectContaining({ code, path })]) }) }))
  }
  for (const code of ['WORKER_CAPABILITY_DENIED', 'VERSION_CONFLICT']) {
    const original = new ContractError(code, 'unchanged')
    expect(queryInputError('read', original)).toBe(original)
  }
  expect(queryInputError('read', new ContractError('INVALID_CURSOR', 'expired')).diagnostic?.issues[0]).toMatchObject({ path: '/cursor' })
})

it('maps minimal wire into unchanged strict execution contracts', () => {
  expect(modelToolRequest('list', { kind: 'resource' })).toEqual({ type: 'list', input: { kind: 'resource' } })
  const text = modelToolRequest('read', { kind: 'resource', id: 'r', max_chars: 32000, selection: { lines: [4, 10] } })
  expect(text.input).toEqual({ target: { kind: 'resource', id: 'r' } })
  const data = modelToolRequest('read', { kind: 'task_data', id: 'd', selection: { revision: 2, lines: [1, 2] } })
  expect(data.input).toEqual({ target: { kind: 'task_data', id: 'd', expected_revision: 2 } })
  expect(modelReadOptions(data)).toMatchObject({ max_chars: 4000, selection: { view: 'object', revision: 2, lines: [1, 2] } })
  const input = { id: 'd', expected_revision: 1, value: { stage: 'updated', literal: '{"x":1}' }, references: [] }
  expect(modelToolRequest('write', { operation: 'task_data.replace', input_json: JSON.stringify(input) }).input).toEqual({ type: 'task_data.replace', ...input })
  for (const args of [null, true, 2, 'text', '{"code":"literal"}', [1, 2], { code: 'result = 1' }]) expect(modelToolRequest('call', { capability: 'builtin:monty:v1', input_json: JSON.stringify(args) }).input).toEqual({ capability: 'builtin:monty:v1', arguments: args, references: [] })
})

it('preserves structured resource HTML and CSS through one wire encoding and keeps legacy input compatible', () => {
  const value = {
    profile: 'managed-v1',
    html: '<section id="lesson" data-note=\'"quoted"\'>中😀\n<code>{"path":"C:\\\\notes"}</code></section>',
    css: '#lesson::after { content: "\\\\ quoted \\\"text\\\""; }\n@media (width > 600px) { #lesson { color: red; } }',
    nested: { literal: '{"keep":"a JSON string"}', enabled: true, values: [null, 3.5] }
  }
  const input = { display_name: '讲义 "一"', content: { type: 'json', value } }
  const wire = JSON.parse(JSON.stringify({ operation: 'resource.create', input }))
  expect(modelToolRequest('write', wire)).toEqual({ type: 'write', input: { type: 'resource.create', ...input } })
  expect(modelToolRequest('write', { operation: 'resource.create', input_json: JSON.stringify(input) })).toEqual(modelToolRequest('write', wire))
  expect(modelToolRequest('write', { operation: 'resource.create', input: JSON.stringify(input) })).toEqual(modelToolRequest('write', wire))
  expect(wire.input.content.value).toEqual(value)
  expect(value.nested.literal).toBe('{"keep":"a JSON string"}')
})

it('rejects ambiguous or invalid structured resource inputs before execution', () => {
  const input = { display_name: 'Output', content: { type: 'text', text: 'body' } }
  for (const raw of [
    { operation: 'resource.create' },
    { operation: 'resource.create', input, input_json: JSON.stringify(input) },
    { operation: 'resource.create', input, input_json: '{' },
    { operation: 'resource.create', input_json: input },
    { operation: 'resource.create', input: null },
    { operation: 'resource.create', input: [] },
    { operation: 'resource.create', input: JSON.stringify(JSON.stringify(input)) },
    { operation: 'resource.create', input: JSON.stringify(input), input_json: JSON.stringify(input) },
    { operation: 'resource.create', input: JSON.stringify({ ...input, type: 'task_data.remove' }) },
    { operation: 'resource.create', input, unexpected: true },
    { operation: 'resource.create', input: { ...input, type: 'resource.create' } },
    { operation: 'resource.create', input: { ...input, type: 'task_data.remove' } },
    { operation: 'resource.create', input: { ...input, extra: true } },
    { operation: 'resource.create', input: { ...input, content: { type: 'text', text: 3 } } },
    { operation: 'resource.create', input: { ...input, content: { type: 'text', text: 'body', extra: true } } },
    { operation: 'task_data.remove', input: { id: 'd', expected_revision: 1 } },
    { operation: 'task_data.replace', input: { id: 'd', expected_revision: 1, value: {}, references: [] } },
    { operation: 'surface.update', input: { surface_id: 's', expected_revision: 1, operations: [] } }
  ]) expect(() => modelToolRequest('write', raw)).toThrow()
  expect(() => modelToolRequest('write', { operation: 'resource.create', input: { ...input, content: { type: 'text', text: 3 } } })).toThrow('/content/text must be string')
})

it('rejects invalid encoding, overrides and selections before dispatch', () => {
  for (const raw of [null, [], 1, 'text', '{"value":1}']) expect(() => modelToolRequest('write', { operation: 'task_data.replace', input_json: JSON.stringify(raw) })).toThrow()
  for (const [name, raw] of [
    ['write', { operation: 'task_data.remove', input_json: '{' }],
    ['write', { operation: 'task_data.remove', input_json: '{"type":"task_data.remove","id":"d","expected_revision":1}' }],
    ['write', { operation: 'task_data.remove', input_json: '{"id":"d","expected_revision":0}' }],
    ['write', { operation: 'task_data.remove', input: { id: 'd', expected_revision: 1 } }],
    ['call', { capability: 'x', arguments: {} }],
    ['call', { capability: 'x', input_json: '{}', references: null }],
    ['call', { capability: 'x', input_json: '{}', extra: true }],
    ['read', { kind: 'resource', id: 'r', selection: { max_chars: 4 } }],
    ['read', { kind: 'resource', id: 'r', max_chars: 32001 }],
    ['read', { kind: 'resource', id: 'r', max_chars: 0 }],
    ['read', { kind: 'resource', id: 'r', selection: { start: 0 } }],
    ['read', { kind: 'resource', id: 'r', selection: { view: 'text', revision: 1 } }],
    ['read', { kind: 'resource', id: 'r', selection: { view: 'text', unit: 'bytes', start: -1 } }],
    ['read', { kind: 'resource', id: 'r', selection: { view: 'text', unit: 'pages', start: 1 } }],
    ['read', { kind: 'resource', id: 'r', selection: { view: 'text', unit: 'lines', start: 1, end: 2 } }],
    ['read', { kind: 'resource', id: 'r', selection: { unit: 'lines', start: 3, end: 2 } }],
    ['read', { kind: 'resource', id: 'r', selection: { view: 'schema' } }],
    ['read', { kind: 'resource', id: 'r', selection: { section: 'x' } }],
    ['list', { kind: 'resource', filters: { sql: 'anything' } }],
    ['future', {}]
  ]) expect(() => modelToolRequest(name as string, raw)).toThrow()
  expect(modelToolRequest('call', { capability: 'x', input_json: '```json\n{}\n```' })).toEqual({ type: 'call', input: { capability: 'x', arguments: {}, references: [] } })
})

it('returns exact continuation calls only for successfully delivered pages', () => {
  const raw = { kind: 'resource', id: 'r', selection: { view: 'text' }, max_chars: 10 }, result = { execution: 'success', delivery: 'delivered', data: { next_cursor: 'signed' } }
  expect(modelToolResult('read', raw, result)).toMatchObject({ data: { next_call: { name: 'read', arguments: { kind: 'resource', id: 'r', cursor: 'signed' } } } })
  expect(result.data).not.toHaveProperty('next_call')
  for (const change of [{ execution: 'not_executed' }, { delivery: 'failed' }, { data: { next_cursor: null } }]) { const value = { ...result, ...change }; expect(modelToolResult('read', raw, value)).toBe(value) }
})

it('locates malformed JSON without echoing payload contents or repairing it', () => {
  const input = '{\n"private":"保密😀",\n"x": }'
  try { decodeModelInput(input); throw Error('must reject') } catch (error) {
    expect((error as Error).message).toContain('input_json: invalid JSON at offset ' + input.indexOf('}'))
    expect((error as Error).message).toContain('UTF-16 code units), line 3, column 6')
    expect((error as Error).message).not.toContain('保密')
  }
  expect(() => decodeModelInput('{"x":')).toThrow('offset 5')
})

it.each(['input', 'input_json'])('pinpoints an unescaped HTML attribute quote inside resource.create %s', field => {
  const html = '<div class="PRIVATE_CARD">保密😀</div>'
  const input = { display_name: 'Fixture', content: { type: 'json', value: { profile: 'managed-v1', html, css: '' } } }
  const malformed = JSON.stringify(input, null, 2).replace('\\"PRIVATE_CARD\\"', '"PRIVATE_CARD"')
  const submit = (value: unknown) => modelToolRequest('write', { operation: 'resource.create', [field]: value })
  const observe = vi.fn()
  try {
    modelToolRequest('write', { operation: 'resource.create', [field]: malformed }, observe)
    expect.unreachable('a raw HTML attribute quote cannot be normalized')
  } catch (error) {
    expect(error).toMatchObject({ code: 'INVALID_REQUEST', diagnostic: {
      contract: 'write.resource.create', layer: 'operation_input', next_action: { kind: 'resubmit_tool_call' }, issues: [{
        code: 'INVALID_JSON_UNESCAPED_QUOTE', path: '/content/value/html', location: { line: 7, column: 27 },
        observed: expect.stringContaining('double quote ended the inner JSON string early'),
        fix: expect.stringContaining('Pass input and input.content.value as objects, with input.content.value.html as a string.')
      }]
    } })
    expect(JSON.stringify(error) + String(error)).not.toMatch(/PRIVATE_CARD|保密/)
  }
  expect(observe).not.toHaveBeenCalled()
  expect(submit(JSON.stringify(input))).toEqual(modelToolRequest('write', { operation: 'resource.create', input }))
  expect(modelToolRequest('write', { operation: 'resource.create', input }).input).toMatchObject({ content: { value: { html } } })
})

it('does not guess a resource HTML attribute error when the syntax points elsewhere', () => {
  const reject = (input: string, path: string) => expect(() => modelToolRequest('write', { operation: 'resource.create', input })).toThrow(expect.objectContaining({
    diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ code: 'INVALID_JSON', path })] })
  }))
  reject('{"content":{"value":{"html":"<div class=" "css":""}}}', '')
  reject('{"content":{"value":{"html":"truncated', '/content/value/html')
  reject('{"content":{"value":{"nested":{"html":"<div class="x">"}}}}', '')
})

it('reports replace/remove branch fields, never unrelated create fields', () => {
  for (const type of ['view.replace', 'view.remove']) {
    const input = { surface_id: 's', expected_revision: 1, operations: [{ type, view_id: 'v', expected_view_revision: 1 }] }
    try { modelToolRequest('write', { operation: 'surface.update', input_json: JSON.stringify(input) }); throw Error('must reject') } catch (error) {
      expect((error as Error).message).toMatch(/bundle|state_transition|expected_state_revision/)
      expect((error as Error).message).not.toMatch(/client_ref|slot_id/)
    }
  }
  const input = JSON.parse((operationContract('surface.update')!.example as any).input_json)
  input.operations.push({ type: 'view.replace', view_id: 'v', expected_view_revision: 1, bundle: { type: 'resource', resource: { kind: 'resource' } }, state_transition: { type: 'reset', expected_state_revision: 1 } })
  expect(() => modelToolRequest('write', { operation: 'surface.update', input_json: JSON.stringify(input) })).toThrow('/operations/1/bundle/resource')
})

it('distinguishes the Router tool envelope, inner JSON syntax and legitimate literal escapes', () => {
  const capability = 'builtin:route-work:v1', submit = (input_json: string) => modelToolRequest('call', { capability, input_json })
  const cases = [
    [String.raw`{"text":"\g"}`, 'INVALID_JSON_ESCAPE', 'capability_input'],
    [String.raw`{"x":0,"\u0078":1}`, 'DUPLICATE_KEY', 'capability_input'],
    ['['.repeat(129) + ']'.repeat(129), 'DEPTH_LIMIT', 'capability_input'],
    ['x'.repeat(1048576), 'SIZE_LIMIT', 'tool_arguments']
  ] as const
  for (const [input, code, layer] of cases) expect(() => submit(input)).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST', diagnostic: expect.objectContaining({ layer,
    issues: [expect.objectContaining({ code, document: 'tool_arguments', path: layer === 'capability_input' ? '/input_json' : '' })], next_action: { kind: 'resubmit_tool_call', router_action: 'retry_call' }
  }) }))
  expect(submit(String.raw`{"text":"\\g"}`).input).toMatchObject({ arguments: { text: String.raw`\g` } })
})

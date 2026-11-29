import { expect, it } from 'vitest'
import { normalizeToolInputJson, toolInputJsonDepth } from '../../src/runtime/model/json-normalization'
import defaults from '../../src/shared/contracts/development-defaults.json'

it.each([null, true, 0, 'literal } , ] \uFEFF', [], {}, [{ same: '😀' }, { same: '中' }]].map(value => ({ value })))('preserves legal JSON: $value', ({ value }) => {
  expect(normalizeToolInputJson(JSON.stringify(value))).toEqual({ kind: 'parsed', value, repairs: [] })
})

it.each([
  ['\uFEFF{"body":"😀"}', { body: '😀' }, 'leading_bom', [0]],
  [' \t```json\r\n{"body":"😀"}\r\n  ```\r\n', { body: '😀' }, 'json_fence', [2, 28]],
  ['```\n[1]\n```', [1], 'json_fence', [0, 8]],
  ['[1, {"body":"😀",}]', [1, { body: '😀' }], 'trailing_comma', [16]],
  ['{"array":[3, ]}', { array: [3] }, 'trailing_comma', [11]],
  ['{"body":"😀"}}', { body: '😀' }, 'extra_closing_delimiter', [13]],
  ['[true] ]\n', [true], 'extra_closing_delimiter', [7]]
] as const)('removes only the whitelisted syntax in %s', (input, value, rule, offsets) => {
  expect(normalizeToolInputJson(input)).toEqual({ kind: 'parsed', value, repairs: [{ rule, offsets }] })
})

it('composes the wrappers and one punctuation edit without modifying string content', () => {
  const value = { text: '```json\n{,] \uFEFF \\"中文😀'}
  const body = JSON.stringify(value)
  const input = '\uFEFF \n```json\n' + body + '}\n```\n'
  expect(normalizeToolInputJson(input)).toEqual({ kind: 'parsed', value, repairs: [
    { rule: 'leading_bom', offsets: [0] },
    { rule: 'json_fence', offsets: [input.indexOf('```'), input.lastIndexOf('```')] },
    { rule: 'extra_closing_delimiter', offsets: [input.lastIndexOf('}')] }
  ] })
})

it.each([
  '{,}', '[,]', '{"a":1,,}', '{"a":[1,],}', '{"a":1,}}', '{}}}', '{}]', '[]}', '[}', '{"a":',
  '{}{}', 'true}', '1]', '```json\n{}\n``` outside', 'outside\n```json\n{}\n```',
  '```js\n{}\n```', '```json {} ```', '\uFEFF\uFEFF{}', ' \uFEFF{}', '```\n\uFEFF{}\n```',
  '\u00a0```json\n{}\n```', '```json\n{}\n```\u2028', '{"a":1 /* comment */,}', '[NaN,]', '[01,]',
  String.raw`{"body":"bad\q",}`
])('refuses to guess how to repair %j', input => {
  expect(normalizeToolInputJson(input)).toEqual({ kind: 'invalid_json' })
})

it('rejects duplicate decoded keys without returning names, values or document excerpts', () => {
  const input = String.raw`{"outer":{"private😀":"do not echo","private\ud83d\ude00":2}}`
  const offset = input.indexOf(String.raw`"private\u`)
  expect(normalizeToolInputJson(input)).toEqual({ kind: 'duplicate_key', offset })
  expect(normalizeToolInputJson('\uFEFF' + input + '}')).toEqual({ kind: 'duplicate_key', offset: offset + 1 })
  expect(normalizeToolInputJson('{"__proto__":1,"__proto__":2}')).toEqual({ kind: 'duplicate_key', offset: 15 })
  expect(normalizeToolInputJson(String.raw`{"é":1,"e\u0301":2}`)).toEqual({ kind: 'parsed', value: { é: 1, 'e\u0301': 2 }, repairs: [] })
})

it('bounds the scan by the encoded byte size and actual container depth', () => {
  const depth = toolInputJsonDepth
  const nested = '['.repeat(depth) + '0' + ']'.repeat(depth)
  expect(normalizeToolInputJson(nested)).toMatchObject({ kind: 'parsed', repairs: [] })
  expect(normalizeToolInputJson(nested.replace('0', '[0]'))).toEqual({ kind: 'depth_limit', offset: depth })
  expect(normalizeToolInputJson('\uFEFF```\n' + '['.repeat(depth + 1) + '\n```')).toEqual({ kind: 'depth_limit', offset: depth + 5 })
  const text = '😀'.repeat(defaults.transport.rpc_message_bytes / 4)
  expect(normalizeToolInputJson(JSON.stringify(text))).toEqual({ kind: 'size_limit' })
})

import { expect, it } from 'vitest'
import { learningBaselineToolTrace } from '../helpers/learning-baseline-tool-trace'
import { approvedLearningBaselineUpstream } from '../helpers/learning-baseline-model'

it('requires a matching approved model origin before live qualification', () => {
  const base = 'https://model.example/v1'
  expect(approvedLearningBaselineUpstream(base, 'https://model.example').href).toBe(`${base}/chat/completions`)
  expect(() => approvedLearningBaselineUpstream(base, undefined)).toThrow('BASELINE_UPSTREAM_NOT_APPROVED')
  expect(() => approvedLearningBaselineUpstream(base, 'https://model.example.invalid')).toThrow('BASELINE_UPSTREAM_NOT_APPROVED')
  expect(() => approvedLearningBaselineUpstream('http://model.example/v1', 'http://model.example')).toThrow('BASELINE_UPSTREAM_NOT_APPROVED')
})

it('links repeated calls to legacy and harness receipts without retaining raw IDs or content', () => {
  const trace = learningBaselineToolTrace()
  const name = 'read', first = '{"kind":"material","id":"private-argument"}', reordered = '{"id":"private-argument","kind":"material"}'
  expect(trace.finish(name, first, 'private-provider-id')).toEqual({ identity: 1, occurrence: 1, duplicate: false })
  const exchange = (id: string, args: string, receipt: unknown) => trace.receipts([
    { role: 'assistant', tool_calls: [{ id, function: { name, arguments: args } }] },
    { role: 'tool', tool_call_id: id, content: JSON.stringify(receipt) },
  ], value => value === name ? name : 'other').map(row => row.observation)
  const data = { text: 'private-result', page: 1 }
  expect(exchange('private-provider-id', first, { execution: 'success', delivery: 'delivered', truncated: false, data })).toEqual([
    { tool: name, call_identity: 1, call_occurrence: 1, execution: 'success', delivery: 'delivered', truncated: false, result_identity: 1 },
  ])
  expect(trace.finish(name, reordered, 'another-id')).toEqual({ identity: 1, occurrence: 2, duplicate: true })
  expect(exchange('another-id', reordered, { status: 'reused', data: { page: 1, text: data.text } })).toEqual([
    { tool: name, call_identity: 1, call_occurrence: 2, status: 'reused', result_identity: 1 },
  ])
  expect(exchange('next-id', reordered, { status: 'ok', data: { ...data, page: 2 } })).toEqual([
    { tool: name, call_identity: 1, status: 'ok', result_identity: 2 },
  ])
  expect(exchange('failed-id', reordered, { execution: 'not_executed', delivery: 'delivered', error: { code: 'INVALID_REQUEST', message: 'private-error' } })).toEqual([
    { tool: name, call_identity: 1, execution: 'not_executed', delivery: 'delivered', code: 'INVALID_REQUEST' },
  ])
  expect(exchange('missing-id', '{"different":true}', { status: 'ok', data })).toEqual([{ tool: name, status: 'ok' }])
  expect(exchange('another-id', reordered, { execution: 'success', delivery: 'failed', truncated: true, data })).toEqual([
    { tool: name, call_identity: 1, call_occurrence: 2, execution: 'success', delivery: 'failed', truncated: true },
  ])
  trace.finish(name, reordered, 'another-id')
  expect(exchange('another-id', reordered, { status: 'ok', data })).toEqual([{ tool: name, call_identity: 1, status: 'ok', result_identity: 1 }])
  expect(learningBaselineToolTrace().finish(name, reordered)).toEqual({ identity: 1, occurrence: 1, duplicate: false })
})

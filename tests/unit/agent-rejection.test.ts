import { expect, it, vi } from 'vitest'
import { runAgent, type AgentHost } from '../../src/runtime/model/agent'
import { ModelService, type ModelLease } from '../../src/runtime/model/service'
import { ChatAdapter, type ChatMessage, type Completion } from '../../src/runtime/model/adapter'
import { ContractError } from '../../src/shared/validation'
import { modelErrorMessage } from '../../src/renderer/src/model-errors'
import { createWorkerProfile } from '../../src/runtime/runner/worker-profile'
import { DISCOVER_INPUTS, InitialWorkDraft, READ_BOUND_INPUT, ROUTE_WORK } from '../../src/runtime/runner/orchestration-tool'
import { operationReplayLimits } from '../../src/runtime/model/limits'
import { restoreMessages } from '../../src/runtime/model/context'
import { readOnlyToolResult } from '../../src/runtime/model/tool-input'
import { frame } from '../helpers/model-server'
import type { ModelRequest } from '../../src/shared/contracts.generated'

const lease: ModelLease = {
  id: 'isolated', revision: 1,
  config: { id: 'isolated', base_url: 'https://example.invalid', wire_model_id: 'fixture', context_tokens: 1000000, compatibility_profile: 'chat-max-tokens' },
  release() {}
}
const done: Completion = { text: 'done', calls: [], finish: 'stop' }
function write(id: string, input: string, operation = 'resource.create'): Completion {
  return { text: '', finish: 'tool_calls', calls: [{ id, type: 'function', function: { name: 'write', arguments: JSON.stringify({ operation, input_json: input }) } }] }
}
function resourceInput(text: string): string {
  return JSON.stringify({ display_name: text, content: { type: 'text', text } })
}
function callCapability(id: string, capability: string, input: unknown): Completion {
  return { text: '', finish: 'tool_calls', calls: [{ id, type: 'function', function: { name: 'call', arguments: JSON.stringify({ capability, input_json: JSON.stringify(input) }) } }] }
}
function host(tool: AgentHost['tool']) {
  const results: unknown[] = []
  const events: { kind: string; payload: Record<string, unknown> }[] = []
  const value: AgentHost = { valid() {}, state() {}, budget() {}, tool, record(kind, payload) { events.push({ kind, payload }); if (kind === 'model.tool_result') results.push(payload.message) } }
  return { value, results, events }
}

it.each([
  ['{"display_name":"example","content":{"type":"text"}}}', 'REQUIRED_FIELD'],
  ['{"display_name":"example","content":{"type":"text","text":3},}', 'INVALID_TYPE'],
  ['{"type":"task_data.remove",}', 'HOST_FIELD']
])('does not dispatch repaired syntax when its contract still fails (%s)', async (input, code) => {
  const service = new ModelService(), tool = vi.fn(), recorded = host(tool)
  vi.spyOn(service, 'request').mockResolvedValueOnce(write('bad-contract', input)).mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  expect(tool).not.toHaveBeenCalled()
  const [reply] = recorded.results as ChatMessage[]
  expect(reply?.tool_call_id).toBe('bad-contract')
  expect(JSON.parse(reply!.content!)).toMatchObject({ execution: 'not_executed', error: { code: 'INVALID_REQUEST', diagnostic: { issues: expect.arrayContaining([expect.objectContaining({ code })]) } } })
  expect(recorded.events.find(event => event.kind === 'model.input.normalized')?.payload).toMatchObject({ validation: 'rejected' })
})

it('does not grant a worker an unauthorized operation after repair', async () => {
  const service = new ModelService(), tool = vi.fn(), recorded = host(tool)
  const profile = createWorkerProfile({ id: 'fixture', role: 'producer', system: 'fixture', grants: [{ type: 'write', operation: 'task_data.create' }], parseResult: () => 'done' })
  vi.spyOn(service, 'request').mockResolvedValueOnce(write('unauthorized', '\uFEFF{"display_name":"example","content":{"type":"text","text":"example"}}')).mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000), undefined, { profile, onResult() {} })
  const [reply] = recorded.results as ChatMessage[]
  expect(JSON.parse(reply!.content!)).toMatchObject({ execution: 'not_executed', error: { code: 'WORKER_CAPABILITY_DENIED' } })
  expect(tool).not.toHaveBeenCalled()
  expect(recorded.events.some(event => event.kind === 'model.format.rejected')).toBe(false)
})

it.each([false, true])('emits only internal repair metadata and tolerates observation failures: %s', async recordFails => {
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered' })), recorded = host(tool)
  const input = '\uFEFF{"display_name":"SECRET_NAME","content":{"type":"text","text":"PRIVATE_BODY😀"}}'
  const requestLink = { request_id: 'request', evidence_event_id: 'record' }
  const request = vi.spyOn(service, 'request').mockResolvedValueOnce({ ...write('create', input), request_link: requestLink }).mockResolvedValueOnce(done)
  const record = recorded.value.record
  recorded.value.record = (kind, payload) => {
    record(kind, payload)
    if (recordFails && kind === 'model.input.normalized') throw Error('unavailable observation')
  }
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  expect(request).toHaveBeenCalledTimes(2)
  expect(tool).toHaveBeenCalledOnce()
  const normalized = recorded.events.filter(event => event.kind === 'model.input.normalized')
  expect(normalized).toEqual([{ kind: 'model.input.normalized', payload: {
    tool_call_id: 'create', request_link: requestLink, layer: 'operation_input', field: 'input_json', validation: 'accepted', rules: [{ rule: 'leading_bom', offsets: [0] }]
  } }])
  expect(JSON.stringify(normalized)).not.toMatch(/SECRET_NAME|PRIVATE_BODY/)
  const [reply] = recorded.results as ChatMessage[]
  expect(reply?.tool_call_id).toBe('create')
  expect(JSON.parse(reply!.content!)).toEqual({ execution: 'success', delivery: 'delivered' })
  expect(recorded.events.some(event => event.kind === 'model.format.rejected')).toBe(false)
})

it('ends an unchanged malformed tool loop after returning its error to the model', async () => {
  const service = new ModelService(), tool = vi.fn(), recorded = host(tool)
  const invalid = '{"display_name":"讲义","content":}'
  const request = vi.spyOn(service, 'request')
    .mockResolvedValueOnce(write('first', invalid))
    .mockImplementationOnce(async (_lease, _task, messages) => {
      const feedback = messages.find(message => message.role === 'tool')
      expect(JSON.parse(feedback?.content ?? '{}').error.code).toBe('INVALID_REQUEST')
      return write('different-call-id', invalid)
    })
    .mockResolvedValueOnce(done)
  await expect(runAgent(service, lease, 'task', [], recorded.value, new AbortController().signal)).rejects.toMatchObject({ code: 'MODEL_TOOL_NO_PROGRESS' })
  expect(request).toHaveBeenCalledTimes(2)
  expect(tool).not.toHaveBeenCalled()
  expect(recorded.results).toHaveLength(2)
  expect(modelErrorMessage('MODEL_TOOL_NO_PROGRESS')).toContain('本次执行已结束')
})

it('allows two distinct format corrections before successful progress', async () => {
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered' })), recorded = host(tool)
  const request = vi.spyOn(service, 'request')
    .mockResolvedValueOnce(write('first', '{"content":}'))
    .mockResolvedValueOnce(write('second', '{"display_name":"讲义","content":{"type":"text"}}'))
    .mockResolvedValueOnce(write('corrected', JSON.stringify({ display_name: '讲义', content: { type: 'text', text: '正文' } })))
    .mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, new AbortController().signal)
  expect(request).toHaveBeenCalledTimes(4)
  expect(tool).toHaveBeenCalledOnce()
  expect(tool.mock.calls[0]?.[0]).toMatchObject({ type: 'write', input: { type: 'resource.create', content: { type: 'text', text: '正文' } } })
})

it('delivers an HTML quote diagnosis and accepts a structured resource correction exactly once', async () => {
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered' })), recorded = host(tool)
  const html = '<div class="private-card">正文😀</div>'
  const input = { display_name: 'Fixture', content: { type: 'json', value: { profile: 'managed-v1', html, css: '' } } }
  const submit = (id: string, input: unknown): Completion => ({ text: '', finish: 'tool_calls', calls: [
    { id, type: 'function', function: { name: 'write', arguments: JSON.stringify({ operation: 'resource.create', input }) } }
  ] })
  const request = vi.spyOn(service, 'request')
    .mockResolvedValueOnce(submit('broken', JSON.stringify(input).replace('\\"private-card\\"', '"private-card"')))
    .mockImplementationOnce(async (_lease, _task, messages) => {
      expect(tool).not.toHaveBeenCalled()
      const receipt = messages.find(message => message.role === 'tool' && message.tool_call_id === 'broken')
      expect(receipt?.content).not.toContain('private-card')
      expect(JSON.parse(receipt!.content!)).toMatchObject({ execution: 'not_executed', error: { code: 'INVALID_REQUEST', diagnostic: {
        layer: 'operation_input', next_action: { kind: 'resubmit_tool_call' }, issues: [{ code: 'INVALID_JSON_UNESCAPED_QUOTE', path: '/content/value/html',
          fix: expect.stringContaining('Omit input_json.') }]
      } } })
      return submit('fixed', input)
    }).mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, new AbortController().signal)
  expect(request).toHaveBeenCalledTimes(3)
  expect(tool).toHaveBeenCalledExactlyOnceWith({ type: 'write', input: { type: 'resource.create', ...input } }, expect.any(AbortSignal))
  expect((recorded.results as ChatMessage[]).map(result => [result.tool_call_id, JSON.parse(result.content!).execution])).toEqual([
    ['broken', 'not_executed'], ['fixed', 'success']
  ])
})

it('retains a successful write, rejects the middle call and fills every original call ID', async () => {
  const batches: ChatMessage[][] = []
  const call = (id: string, input: string, index: number) => ({ index, ...write(id, input).calls[0] })
  const adapter = new ChatAdapter(async (_url, options) => {
    const messages: ChatMessage[] = JSON.parse(String(options?.body)).messages
    batches.push(messages)
    const data = batches.length === 1 ? frame({ tool_calls: [call('A', resourceInput('A') + '}', 0), call('B', '{"content":}', 1), call('C', '\uFEFF' + resourceInput('C'), 2)] }, 'tool_calls')
      : batches.length === 2 ? frame({ tool_calls: [call('repeat-A', resourceInput('A'), 0), call('fixed-B', resourceInput('B'), 1), call('needed-C', resourceInput('C'), 2)] }, 'tool_calls')
      : batches.length === 3 ? frame({ tool_calls: [call('new-A', resourceInput('A'), 0)] }, 'tool_calls')
      : frame({ content: 'done' }, 'stop')
    return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  let created = 0
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered', data: { id: ++created } })), recorded = host(tool)
  vi.spyOn(service, 'request').mockImplementation((current, _task, messages, tools, signal) => adapter.complete(current.config, '', messages, tools, signal))
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  const results = batches[1]!.filter(message => message.role === 'tool').map(message => ({ id: message.tool_call_id, ...JSON.parse(message.content!) }))
  expect(results).toMatchObject([
    { id: 'A', execution: 'success' },
    { id: 'B', execution: 'not_executed', error: { code: 'INVALID_REQUEST', diagnostic: { contract: 'write.resource.create', layer: 'operation_input' } } },
    { id: 'C', execution: 'not_executed', error: { code: 'PREVIOUS_TOOL_FAILED' }, data: { blocked_by: { index: 1, tool_call_id: 'B', code: 'INVALID_REQUEST' } } }
  ])
  expect(tool.mock.calls.map(([request]) => (request as { input: { display_name: string } }).input.display_name)).toEqual(['A', 'B', 'C', 'A'])
  expect((recorded.results as ChatMessage[]).filter(message => ['A', 'repeat-A', 'new-A'].includes(message.tool_call_id!)).map(message => JSON.parse(message.content!).data.id)).toEqual([1, 1, 4])
  expect(recorded.events.filter(event => event.kind === 'model.input.normalized').map(event => event.payload.tool_call_id)).toEqual(['A'])
})

it.each(['cancelled', 'oversize', 'unknown-oversize'])('preserves Router tool receipts before a later call is %s', async failure => {
  const service = new ModelService(), controller = new AbortController(), draft = new InitialWorkDraft()
  const batch = ['first', 'second', 'third'].map(id => callCapability(id, DISCOVER_INPUTS, { name_query: id }).calls[0]!)
  const requests = vi.spyOn(service, 'request').mockResolvedValueOnce({ text: '', finish: 'tool_calls', calls: batch })
  const tool = vi.fn<AgentHost['tool']>()
    .mockResolvedValueOnce({ execution: 'success', delivery: 'delivered', operation_id: 'op-1', data: {} })
    .mockImplementationOnce(async () => {
      expect(recorded.results).toHaveLength(1)
      if (failure === 'cancelled') { controller.abort(); throw new Error('Cancelled') }
      return { execution: failure === 'oversize' ? 'success' : 'unknown', delivery: 'delivered', operation_id: 'op-2', data: 'x'.repeat(1024 * 1024) }
    })
  const recorded = host(tool)
  recorded.value.routerState = () => draft.state()
  await expect(runAgent(service, lease, 'task', [], recorded.value, controller.signal)).rejects.toMatchObject({ code: failure === 'cancelled' ? 'MODEL_CANCELLED' : 'TOOL_RESULT_LIMIT' })
  const results = (recorded.results as ChatMessage[]).map(message => ({ id: message.tool_call_id, ...JSON.parse(message.content!) }))
  expect(results[0]).toMatchObject({ id: 'first', execution: 'success', operation_id: 'op-1' })
  if (failure === 'cancelled') expect(results).toHaveLength(1)
  else expect(results[1]).toMatchObject({ id: 'second', execution: failure === 'oversize' ? 'success' : 'unknown', delivery: 'failed', operation_id: 'op-2', error: { code: 'TOOL_RESULT_LIMIT' } })
  const history = restoreMessages(recorded.events.map(({ kind, payload }, index) => ({ id: String(index), sequence: index, kind, payload })))
  expect(history).toEqual([expect.objectContaining({ role: 'user', content: expect.stringContaining('interrupted_history') })])
  expect(requests).toHaveBeenCalledOnce()
  expect(tool).toHaveBeenCalledTimes(2)
})

it.each([[DISCOVER_INPUTS, {}], [READ_BOUND_INPUT, { input_ref: 'source' }]] as const)('runs a fresh %s read during format correction', async (capability, input) => {
  let reads = 0
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered', data: { revision: ++reads } })), recorded = host(tool)
  const firstRead = callCapability('first', capability, input)
  const initial = { ...firstRead, calls: [...firstRead.calls, ...write('bad', '{"content":}').calls] }
  vi.spyOn(service, 'request').mockResolvedValueOnce(initial).mockResolvedValueOnce(callCapability('fresh', capability, input)).mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  expect(tool).toHaveBeenCalledTimes(2)
  expect(JSON.parse((recorded.results.at(-1) as ChatMessage).content!)).toMatchObject({ data: { revision: 2 } })
})

it('does not leave correction mode by only repeating an already successful write', async () => {
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered' })), recorded = host(tool)
  const initial = write('first', resourceInput('A'))
  const request = vi.spyOn(service, 'request')
    .mockResolvedValueOnce({ ...initial, calls: [...initial.calls, ...write('bad', '{"content":}').calls] })
    .mockResolvedValueOnce(write('repeated', resourceInput('A')))
    .mockImplementationOnce(async (_lease, _task, messages) => {
      expect(messages.at(-1)?.content).toContain('ALREADY_EXECUTED')
      return write('repeated-again', resourceInput('A'))
    })
  await expect(runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'MODEL_TOOL_NO_PROGRESS' })
  expect(request).toHaveBeenCalledTimes(3)
  expect(tool).toHaveBeenCalledOnce()
})

it('protects earlier writes across a lookup but dispatches independent same-batch writes', async () => {
  const service = new ModelService()
  const dispatched: string[] = []
  const recorded = host(async raw => {
    const request = raw as ModelRequest
    if (request.type === 'write' && request.input.type === 'resource.create') dispatched.push(request.input.display_name)
    return { execution: 'success', delivery: 'delivered', data: { id: dispatched.length } }
  })
  vi.spyOn(service, 'request')
    .mockResolvedValueOnce({ ...write('A', resourceInput('A')), calls: [...write('A', resourceInput('A')).calls, ...write('bad', '{"content":}').calls] })
    .mockResolvedValueOnce(callCapability('lookup', DISCOVER_INPUTS, {}))
    .mockResolvedValueOnce({ ...write('repeated-A', resourceInput('A')), calls: [
      ...write('repeated-A', resourceInput('A')).calls, ...write('first-B', resourceInput('B')).calls, ...write('second-B', resourceInput('B')).calls
    ] })
    .mockResolvedValueOnce(write('new-A', resourceInput('A')))
    .mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  expect(dispatched).toEqual(['A', 'B', 'B', 'A'])
  expect((recorded.results as ChatMessage[]).filter(message => ['repeated-A', 'first-B', 'second-B', 'new-A'].includes(message.tool_call_id!))
    .map(message => JSON.parse(message.content!).data.id)).toEqual([1, 2, 3, 4])
})

it('keeps replay protection after an unrelated write of the same operation type', async () => {
  const service = new ModelService(), dispatched: string[] = []
  const recorded = host(async raw => {
    const request = raw as ModelRequest
    if (request.type === 'write' && request.input.type === 'resource.create') dispatched.push(request.input.display_name)
    return { execution: 'success', delivery: 'delivered', operation_id: `operation-${dispatched.length}` }
  })
  const original = write('original', resourceInput('already saved')), retry = write('retry', resourceInput('already saved'))
  vi.spyOn(service, 'request')
    .mockResolvedValueOnce({ ...original, calls: [...original.calls, ...write('rejected', '{"display_name":"needs correction","content":{"type":"text"}}').calls] })
    .mockResolvedValueOnce(write('unrelated', resourceInput('unrelated')))
    .mockResolvedValueOnce({ ...retry, calls: [...retry.calls, ...write('corrected', resourceInput('needs correction')).calls] })
    .mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  expect(dispatched).toEqual(['already saved', 'unrelated', 'needs correction'])
  expect(JSON.parse((recorded.results as ChatMessage[]).find(message => message.tool_call_id === 'retry')!.content!)).toMatchObject({ execution: 'success', operation_id: 'operation-1' })
})

it('does not count an update of another View on the same Surface as the correction', async () => {
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered' })), recorded = host(tool)
  const surface = (callId: string, viewId: string, stateRevision?: number) => write(callId, JSON.stringify({ surface_id: 'surface', expected_revision: 1,
    operations: [{ type: 'view.remove', view_id: viewId, expected_view_revision: 1, expected_state_revision: stateRevision }] }), 'surface.update')
  const original = write('original', resourceInput('already saved')), retry = write('retry', resourceInput('already saved'))
  vi.spyOn(service, 'request')
    .mockResolvedValueOnce({ ...original, calls: [...original.calls, ...surface('invalid', 'needs correction').calls] })
    .mockResolvedValueOnce(surface('unrelated', 'other View', 1))
    .mockResolvedValueOnce({ ...retry, calls: [...retry.calls, ...surface('corrected', 'needs correction', 1).calls] })
    .mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  expect(tool.mock.calls.map(([request]) => request)).toMatchObject([
    { input: { type: 'resource.create' } },
    { input: { type: 'surface.update', operations: [{ view_id: 'other View' }] } },
    { input: { type: 'surface.update', operations: [{ view_id: 'needs correction' }] } }
  ])
})

it.each([true, false])('reuses only a side-effecting plugin success during format correction: read=%s', async readOnly => {
  const service = new ModelService(), capability = `plugin:${'a'.repeat(64)}:${'b'.repeat(32)}`
  let dispatches = 0
  const recorded = host(async () => ({ execution: 'success', delivery: 'delivered', data: { revision: ++dispatches }, [readOnlyToolResult]: readOnly }))
  const first = callCapability('original', capability, {})
  vi.spyOn(service, 'request')
    .mockResolvedValueOnce({ ...first, calls: [...first.calls, ...write('bad', '{"content":}').calls] })
    .mockResolvedValueOnce(callCapability('reread', capability, {}))
    .mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  const expected = readOnly ? 2 : 1
  expect(dispatches).toBe(expected)
  expect(JSON.parse((recorded.results as ChatMessage[]).at(-1)!.content!).data.revision).toBe(expected)
})

it('does not reset correction quota when a repeated route error follows a successful catalog read', async () => {
  const service = new ModelService(), draft = new InitialWorkDraft()
  const recorded = host(async raw => {
    const request = raw as Extract<ModelRequest, { type: 'call' }>
    if (request.input.capability === ROUTE_WORK) draft.propose(request.input)
    return { execution: 'success', delivery: 'delivered', data: { items: [], next_cursor: null } }
  })
  const rejectedBatch = (round: number) => {
    const discover = callCapability(`catalog-${round}`, DISCOVER_INPUTS, {})
    return { ...discover, calls: [...discover.calls, ...callCapability(`route-${round}`, ROUTE_WORK, { action: 'dispatch', base_revision: 0, assignments: [], final_answer: {} }).calls] }
  }
  const requests = vi.spyOn(service, 'request').mockResolvedValueOnce(rejectedBatch(1)).mockResolvedValueOnce(rejectedBatch(2)).mockResolvedValueOnce(done)
  await expect(runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'MODEL_TOOL_NO_PROGRESS' })
  expect(requests).toHaveBeenCalledTimes(2)
})

it.each([false, true])('counts unrelated lookups and new diagnostics toward the same correction limit (new diagnostic: %s)', async newDiagnostic => {
  const service = new ModelService()
  const tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered', data: { items: [], next_cursor: null } }))
  const recorded = host(tool)
  const lookup = (id: string) => callCapability(id, DISCOVER_INPUTS, { name_query: id })
  const request = vi.spyOn(service, 'request')
    .mockResolvedValueOnce(write('bad', '{"content":}'))
    .mockResolvedValueOnce(newDiagnostic ? write('missing-text', '{"display_name":"Fixture","content":{"type":"text"}}') : lookup('first-lookup'))
    .mockResolvedValueOnce(lookup('second-lookup'))
    .mockResolvedValueOnce(done)
  await expect(runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))).rejects.toMatchObject({
    code: 'MODEL_TOOL_NO_PROGRESS', formatDiagnostic: { contract: 'write.resource.create' }
  })
  expect(request).toHaveBeenCalledTimes(3)
  expect(tool).toHaveBeenCalledTimes(newDiagnostic ? 1 : 2)
})

it.each([false, true])('counts only a corrected read of the same target as progress (corrected: %s)', async corrected => {
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered', data: {} })), recorded = host(tool)
  const read = (callId: string, id: string, selection: unknown): Completion => ({ text: '', finish: 'tool_calls', calls: [
    { id: callId, type: 'function', function: { name: 'read', arguments: JSON.stringify({ kind: 'resource', id, selection }) } }
  ] })
  const invalid = read('invalid', 'intended', { lines: [1, 1], find: 'text' })
  const unrelated = read('unrelated', 'other', { lines: [1, 1] })
  const next = corrected ? read('corrected', 'intended', { lines: [1, 1] }) : read('unrelated-again', 'another', { lines: [1, 1] })
  const request = vi.spyOn(service, 'request').mockResolvedValueOnce(invalid).mockResolvedValueOnce(unrelated)
    .mockResolvedValueOnce(next).mockResolvedValueOnce(done)
  const execution = runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  if (corrected) {
    await execution
    expect(request).toHaveBeenCalledTimes(4)
    expect(tool).toHaveBeenLastCalledWith(expect.objectContaining({ input: { target: { kind: 'resource', id: 'intended' } } }), expect.anything())
  } else {
    await expect(execution).rejects.toMatchObject({ code: 'MODEL_TOOL_NO_PROGRESS', formatDiagnostic: { contract: 'tool.read' } })
    expect(request).toHaveBeenCalledTimes(3)
  }
  expect(tool).toHaveBeenCalledTimes(2)
})

it.each([1, 2, undefined])('counts a read as correction progress only for the pinned revision (read revision: %s)', async revision => {
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered', data: {} })), recorded = host(tool)
  const read = (callId: string, selection: unknown): Completion => ({ text: '', finish: 'tool_calls', calls: [
    { id: callId, type: 'function', function: { name: 'read', arguments: JSON.stringify({ kind: 'task_data', id: 'intended', selection }) } }
  ] })
  const invalid = { revision: 1, lines: [1, 1], find: 'text' }
  const request = vi.spyOn(service, 'request').mockResolvedValueOnce(read('invalid', invalid))
    .mockResolvedValueOnce(read('retry', { revision, lines: [1, 1] }))
    .mockResolvedValueOnce(read('same-error', invalid)).mockResolvedValueOnce(done)
  const execution = runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  if (revision === 1) {
    await execution
    expect(request).toHaveBeenCalledTimes(4)
  } else {
    await expect(execution).rejects.toMatchObject({ code: 'MODEL_TOOL_NO_PROGRESS' })
    expect(request).toHaveBeenCalledTimes(3)
  }
  expect(tool).toHaveBeenCalledOnce()
})

it('counts omitting a disallowed read revision as progress when the diagnostic requests it', async () => {
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered', data: {} })), recorded = host(tool)
  const read = (callId: string, revision?: number): Completion => ({ text: '', finish: 'tool_calls', calls: [
    { id: callId, type: 'function', function: { name: 'read', arguments: JSON.stringify({ kind: 'resource', id: 'intended', selection: { view: 'text', revision } }) } }
  ] })
  const request = vi.spyOn(service, 'request').mockResolvedValueOnce(read('invalid', 1)).mockResolvedValueOnce(read('fixed'))
    .mockResolvedValueOnce(read('another-request', 1)).mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  expect(request).toHaveBeenCalledTimes(4)
  expect(tool).toHaveBeenCalledOnce()
  expect(recorded.events.filter(event => event.kind === 'model.format.rejected').map(event => event.payload.diagnostic)).toMatchObject([
    { issues: [{ path: '/selection/revision' }] }, { issues: [{ path: '/selection/revision' }] }
  ])
})

it('does not replay an operation with an unknown outcome when its call ID changes', async () => {
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'unknown', operation_id: 'original', delivery: 'delivered' })), recorded = host(tool)
  const input = JSON.stringify({ display_name: 'A', content: { type: 'text', text: 'A' } })
  vi.spyOn(service, 'request').mockResolvedValueOnce(write('initial', input + '}')).mockImplementationOnce(async (_lease, _task, messages) => {
    expect(messages.at(-1)?.content).toContain('Query only the original operation ID')
    return write('different', '```json\n' + input + '\n```')
  }).mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  expect(tool).toHaveBeenCalledOnce()
  expect((recorded.results as ChatMessage[]).map(result => JSON.parse(result.content!))).toMatchObject(Array(2).fill({ execution: 'unknown', operation_id: 'original' }))
  expect(recorded.events.filter(event => event.kind === 'model.input.normalized').map(event => event.payload.validation)).toEqual(['unknown', 'unknown'])
})

it('keeps evicted success fingerprints without blocking an unrelated corrected write', async () => {
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered' })), recorded = host(tool)
  const responses = vi.spyOn(service, 'request')
  const capacity = operationReplayLimits.entries
  for (let index = 0; index <= capacity; index++) responses.mockResolvedValueOnce(write(`operation-${index}`, resourceInput(String(index))))
  const duplicate = write('replay', resourceInput('0'))
  responses.mockResolvedValueOnce(write('bad', '{"content":}')).mockResolvedValueOnce({ ...duplicate, calls: [...duplicate.calls, ...write('corrected', resourceInput('new')).calls] }).mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(2000))
  expect(tool).toHaveBeenCalledTimes(capacity + 2)
  expect(JSON.parse((recorded.results as ChatMessage[]).find(message => message.tool_call_id === 'replay')!.content!)).toMatchObject({ execution: 'success', truncated: true })
  expect(tool.mock.lastCall?.[0]).toMatchObject({ input: { display_name: 'new' } })
})

it('returns the original unknown operation ID after its full result no longer fits', async () => {
  let dispatched = 0
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'unknown', delivery: 'failed', operation_id: `unknown-${++dispatched}` })), recorded = host(tool)
  const responses = vi.spyOn(service, 'request')
  const capacity = operationReplayLimits.entries
  for (let index = 0; index <= capacity; index++) responses.mockResolvedValueOnce(write(`operation-${index}`, resourceInput(String(index))))
  responses.mockResolvedValueOnce(write('replay', resourceInput(String(capacity)))).mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(2000))
  expect(tool).toHaveBeenCalledTimes(capacity + 1)
  expect(JSON.parse((recorded.results.at(-1) as ChatMessage).content!)).toMatchObject({ execution: 'unknown', delivery: 'failed', truncated: true,
    operation_id: `unknown-${capacity + 1}`, recovery: expect.stringContaining('Query only the original operation ID') })
})

it('permits repeated successful tools and rejects only unchanged invalid input', async () => {
  const service = new ModelService(), tool = vi.fn(async () => ({ execution: 'success', delivery: 'delivered', data: {} })), recorded = host(tool)
  const request = vi.spyOn(service, 'request')
  for (let index = 0; index < 5; index++) request.mockResolvedValueOnce({ text: '', finish: 'tool_calls', calls: [{ id: String(index), type: 'function', function: { name: 'read', arguments: JSON.stringify({ kind: 'resource', id: 'same-resource' }) } }] })
  request.mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, new AbortController().signal)
  expect(request).toHaveBeenCalledTimes(6)
  expect(tool).toHaveBeenCalledTimes(5)
})

it('does not treat a dispatched host error as an unchanged input rejection', async () => {
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => { throw new ContractError('INVALID_REQUEST', 'Host state changed') }), recorded = host(tool)
  const valid = JSON.stringify({ display_name: '讲义', content: { type: 'text', text: '正文' } })
  vi.spyOn(service, 'request').mockResolvedValueOnce(write('first', valid)).mockResolvedValueOnce(write('second', valid)).mockResolvedValueOnce(done)
  await runAgent(service, lease, 'task', [], recorded.value, new AbortController().signal)
  expect(tool).toHaveBeenCalledTimes(2)
})

it.each(['complete', 'unoffered tool', 'missing ID', 'truncated'])('dispatches none of an invalid outer batch (%s)', async shape => {
  const requests: ChatMessage[][] = []
  const adapter = new ChatAdapter(async (_url, options) => {
    requests.push(JSON.parse(String(options?.body)).messages)
    const invalid = frame({ tool_calls: [
      { index: 0, id: 'first', type: 'function', function: { name: 'list', arguments: '{"kind":"capability"}' } },
      { index: 1, ...(shape !== 'missing ID' ? { id: 'second' } : {}), type: 'function', function: shape === 'unoffered tool' ? { name: 'write', arguments: '{}' } : { name: 'list', arguments: '{"sentinel":}' } }
    ] }) + frame({}, 'tool_calls') + (shape === 'truncated' ? '' : 'data: [DONE]\n\n')
    return new Response(requests.length === 1 ? invalid : frame({ content: 'done' }, 'stop') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const service = new ModelService(), tool = vi.fn(), recorded = host(tool)
  vi.spyOn(service, 'request').mockImplementation((current, _task, messages, tools, signal) => adapter.complete(current.config, '', messages, tools, signal))
  const profile = createWorkerProfile({ id: 'list-only', role: 'producer', system: 'fixture', grants: [{ type: 'list', kind: 'capability' }], parseResult: () => 'done' })
  const correcting = shape === 'complete' || shape === 'unoffered tool'
  const execution = runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000), undefined, { profile, onResult() {} })
  if (correcting) await execution
  else await expect(execution).rejects.toMatchObject({ code: shape === 'missing ID' ? 'INVALID_TOOL_CALL' : 'MODEL_STREAM_MISSING_DONE' })
  expect(requests).toHaveLength(correcting ? 2 : 1)
  if (requests[1]) {
    expect(JSON.stringify(requests[1])).toContain(`/tool_calls/1/function/${shape === 'unoffered tool' ? 'name' : 'arguments'}`)
    expect(JSON.stringify(requests[1])).not.toMatch(/sentinel|tool_call_id|tool_calls\\?":\s*\[/)
  }
  expect(tool).not.toHaveBeenCalled()
  expect(recorded.results).toEqual([])
})

it.each(['corrected lookup', 'unrelated writes', 'same-tool writes'] as const)('bounds whole-batch repair without blocking normal continuation: %s', async scenario => {
  const wireCall = (id: string, name: string, args: string) => frame({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] }, 'tool_calls')
  const wireWrite = (id: string) => wireCall(id, 'write', JSON.stringify({ operation: 'resource.create', input_json: resourceInput(id) }))
  const invalid = wireCall('invalid', scenario === 'same-tool writes' ? 'write' : 'list', '{"kind":}')
  const complete = frame({ content: 'done' }, 'stop')
  const replies = scenario === 'corrected lookup' ? [invalid, wireCall('list', 'list', '{"kind":"resource"}'), wireCall('read', 'read', '{"kind":"resource","id":"fixture"}'), complete]
    : scenario === 'same-tool writes' ? [invalid, wireWrite('unrelated-one'), invalid] : [invalid, wireWrite('unrelated-one'), wireWrite('unrelated-two'), complete]
  const adapter = new ChatAdapter(async () => new Response(replies.shift() + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }))
  const service = new ModelService(), tool = vi.fn<AgentHost['tool']>(async () => ({ execution: 'success', delivery: 'delivered', data: { id: 'fixture' } })), recorded = host(tool)
  vi.spyOn(service, 'request').mockImplementation((current, _task, messages, tools, signal) => adapter.complete(current.config, '', messages, tools, signal))
  const execution = runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))
  if (scenario === 'corrected lookup') {
    await execution
    expect(tool.mock.calls.map(([request]) => (request as ModelRequest).type)).toEqual(['list', 'read'])
    expect(recorded.events.at(-1)).toMatchObject({ kind: 'message.assistant', payload: { text: 'done' } })
  } else {
    await expect(execution).rejects.toMatchObject({ code: scenario === 'same-tool writes' ? 'INVALID_TOOL_ARGUMENTS' : 'MODEL_TOOL_NO_PROGRESS' })
    expect(tool).toHaveBeenCalledTimes(scenario === 'same-tool writes' ? 1 : 2)
  }
  expect(replies).toHaveLength(scenario === 'unrelated writes' ? 1 : 0)
})

it('records partial Router batches and counts exact draft replays and catalog reads against pending repair', async () => {
  const service = new ModelService(), draft = new InitialWorkDraft()
  const data = { action: 'dispatch', base_revision: 0, assignments: [{ assignment_key: 'prep', required: false, instructions: 'Prepare input', requirement_ids: [], outputs: [{ output_key: 'text', kind: 'answer' }] }] }
  const tool = vi.fn<AgentHost['tool']>(async raw => {
    const { input } = raw as Extract<ModelRequest, { type: 'call' }>
    return { execution: 'success', delivery: 'delivered', data: input.capability === ROUTE_WORK ? draft.propose(input) : { items: [] } }
  })
  const recorded = host(tool)
  recorded.value.routerState = () => draft.state()
  const first = callCapability('accepted', ROUTE_WORK, data)
  const bad = callCapability('bad', ROUTE_WORK, { ...data, base_revision: 1, final_answer: null })
  const skipped = callCapability('skipped', ROUTE_WORK, { ...data, base_revision: 1 })
  const requests = vi.spyOn(service, 'request').mockResolvedValueOnce({ ...first, calls: [...first.calls, ...bad.calls, ...skipped.calls] })
    .mockResolvedValueOnce(callCapability('lookup', DISCOVER_INPUTS, { kind: 'material' }))
    .mockResolvedValueOnce(callCapability('replay', ROUTE_WORK, data))
    .mockResolvedValueOnce(done)
  await expect(runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'MODEL_TOOL_NO_PROGRESS' })
  expect(requests).toHaveBeenCalledTimes(3)
  expect(draft.state()).toMatchObject({ revision: 1, draft_retained: true, plan_installed: false })
  expect(JSON.parse((recorded.results[1] as ChatMessage).content!)).toMatchObject({ error: { diagnostic: { router_state: { batch: [
    { index: 0, status: 'succeeded' }, { index: 1, status: 'failed' }, { index: 2, status: 'skipped' }
  ] }, next_action: { router_action: 'retry_call', base_revision: 1 } } } })
  expect(tool).toHaveBeenCalledTimes(4)
})

it.each(['completed kind', 'unrelated kind', 'repeated empty name filter'] as const)('bounds Router repair for a catalog lookup with %s', async lookup => {
  const service = new ModelService()
  const draft = new InitialWorkDraft(undefined, undefined, () => { throw new ContractError('RUNNER_DEPENDENCY_INVALID', 'Material unavailable') },
    () => { throw new ContractError('RUNNER_OUTPUT_UNAVAILABLE', 'Output unavailable') })
  const tool = vi.fn<AgentHost['tool']>(async raw => {
    const { input } = raw as Extract<ModelRequest, { type: 'call' }>
    return { execution: 'success', delivery: 'delivered', data: input.capability === ROUTE_WORK ? draft.propose(input) : { items: [], next_cursor: null } }
  })
  const recorded = host(tool)
  recorded.value.routerState = () => draft.state()
  const invalid = { action: 'dispatch', base_revision: 0, final_answer: 'answer', assignments: [{ assignment_key: 'answer', required: true,
    instructions: 'Use both sources', requirement_ids: ['answer'], outputs: [{ output_key: 'answer', kind: 'answer' }], inputs: [
      { kind: 'material', resource_id: 'stale' }, { work_id: 'source', plan_revision: 1, result_revision: 1, output_key: 'answer' }
    ] }] }
  const noProgress = lookup === 'completed kind' ? { kind: 'material' } : lookup === 'unrelated kind' ? { kind: 'published' } : { kind: 'output', name_query: 'unrelated' }
  const request = vi.spyOn(service, 'request').mockResolvedValueOnce(callCapability('reject', ROUTE_WORK, invalid))
    .mockResolvedValueOnce(callCapability('material', DISCOVER_INPUTS, { kind: 'material' }))
    .mockResolvedValueOnce(callCapability('lookup-1', DISCOVER_INPUTS, noProgress))
    .mockResolvedValueOnce(callCapability('lookup-2', DISCOVER_INPUTS, noProgress))
  const repeatedFilter = lookup === 'repeated empty name filter'
  if (repeatedFilter) request.mockResolvedValueOnce(callCapability('lookup-3', DISCOVER_INPUTS, noProgress))
  request.mockResolvedValueOnce(callCapability('output', DISCOVER_INPUTS, { kind: 'output' }))
  await expect(runAgent(service, lease, 'task', [], recorded.value, AbortSignal.timeout(1000))).rejects.toMatchObject({
    code: 'MODEL_TOOL_NO_PROGRESS', formatDiagnostic: { next_action: { router_action: 'discover_input', query: { arguments: { kind: 'output' } } } }
  })
  expect(request).toHaveBeenCalledTimes(repeatedFilter ? 5 : 4)
  expect(draft.state()).toMatchObject({ draft_retained: false, revision: 0 })
})

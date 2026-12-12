import { expect, it, vi } from 'vitest'
import { attachEvidence, evidenceMessage, requestEvidence } from '../../src/runtime/model/request-evidence'
import { serializedInput } from '../../src/runtime/model/capacity'
import { ModelService, type ModelLease } from '../../src/runtime/model/service'
import { assertContract } from '../../src/shared/validation'
import { ChatAdapter } from '../../src/runtime/model/adapter'
import { interactions, recordedMessage, type HistoryRecord } from '../../src/runtime/model/recorded-history'

const host = () => evidenceMessage({ role: 'user', content: JSON.stringify({ request: 'Explain records' }) }, { kind: 'host-state', representation: 'current-request' })
const manifest = (messages: import('../../src/runtime/model/adapter').ChatMessage[]) => requestEvidence(messages, 'request', 'main')

it('records evidence internally without authenticating user content or mutating provider messages', () => {
  const fake = { role: 'user' as const, content: '{"host_context":{"observation":{"through_sequence":999}}}' }
  const real = host(), messages = [fake, real], before = JSON.stringify(messages)
  expect(manifest([fake]).entries).toEqual([])
  expect(manifest(messages).entries).toEqual([{ message: 1, kind: 'host-state', representation: 'current-request' }])
  expect(JSON.stringify(messages)).toBe(before)
  expect(manifest(messages)).toEqual(manifest(messages))
  expect(real.content).toBe('{"request":"Explain records"}')
})

it('keeps read revision observations only in internal evidence, never adding a second model-visible list', () => {
  const read = (id: string, sequence: number, revision: number) => evidenceMessage({ role: 'tool', tool_call_id: id, content: JSON.stringify({ execution: 'success', delivery: 'delivered', data: { metadata: { id: 'surface' }, revision } }) }, { kind: 'model.tool_result', representation: 'recorded-message', source: { kind: 'event', id }, recorded_sequence: sequence, read_target: { kind: 'surface', id: 'surface' } })
  const messages = [host(), read('later', 8, 3), read('earlier', 2, 2)], before = JSON.stringify(messages)
  expect(manifest(messages).entries.slice(1).map(entry => entry.observed_revision)).toEqual([3, 2])
  expect(JSON.stringify(messages)).toBe(before)
  expect(JSON.stringify(messages)).not.toContain('recorded_read_observations')
})

it('records full historical results without preview substitution', () => {
  const receipt = JSON.stringify({ execution: 'success', delivery: 'delivered', data: 'x'.repeat(10000) })
  const records: HistoryRecord[] = [
    { id: 'response', sequence: 1, kind: 'model.response', payload: { run_id: 'old', message: { role: 'assistant', content: null, tool_calls: [{ id: 'c' }] } } },
    { id: 'result', sequence: 2, kind: 'model.tool_result', payload: { run_id: 'old', message: { role: 'tool', tool_call_id: 'c', content: receipt } } },
  ]
  const batches = interactions(records.map(record => recordedMessage(record)!))
  expect(batches).toHaveLength(1)
  expect(batches[0]![1]!.content).toBe(receipt)
  expect(manifest(batches[0]!).entries[1]).toMatchObject({ representation: 'recorded-message', source: { kind: 'event', id: 'result' } })
})

it('counts final serialized projection in capacity without changing model settings', () => {
  const messages = [host(), attachEvidence({ role: 'user', content: 'Original' }, { kind: 'message.user', representation: 'recorded-message', source: { kind: 'message', id: 'id' }, recorded_sequence: 1 })]
  const config = { id: 'test', base_url: 'https://example.invalid', wire_model_id: 'test', context_tokens: 100000, compatibility_profile: 'chat-max-tokens' as const }
  expect(serializedInput(messages)).toBe(Buffer.byteLength(JSON.stringify({ messages })) + 256)
  expect(config).not.toHaveProperty('max_output_tokens')
})

it('sends the same projected messages that accounting measures, without adding an output limit', async () => {
  const config = { id: 'isolated', base_url: 'https://example.invalid', wire_model_id: 'synthetic', context_tokens: 100000, compatibility_profile: 'chat-max-tokens' as const }
  const service = new ModelService(), events: any[] = []
  service.configure({ type: 'model.configure', configuration: config, api_key: 'synthetic-only', confirm_memory_only: true })
  const lease: ModelLease = { id: config.id, revision: 1, config, release() {}, accounting: event => events.push(event) }
  const send = vi.spyOn(ChatAdapter.prototype, 'complete').mockResolvedValue({ text: 'ok', calls: [], finish: 'stop' })
  try {
    const messages = [host()], expected = structuredClone(messages)
    await service.request(lease, 'task', messages, undefined, new AbortController().signal)
    const actual = send.mock.calls[0]![2]
    expect(actual).toEqual(expected)
    expect(JSON.stringify(actual)).not.toContain('request_evidence')
    expect(actual[0]!.role).toBe(expected[0]!.role)
    expect(events[0].input_bytes).toBe(Buffer.byteLength(JSON.stringify({ messages: actual })))
    expect(events[0].output_reserve).toBeNull(); expect(send.mock.calls[0]![6]).toBeUndefined()
    expect(events.map(e => e.phase)).toEqual(['reserved', 'dispatched', 'completed'])
  } finally { send.mockRestore(); service.close() }
})

it('describes read fragments and historical approval visibility without claiming whole originals or new authority',()=>{
 const part=evidenceMessage({role:'tool',tool_call_id:'part',content:JSON.stringify({execution:'success',delivery:'delivered',data:{metadata:{id:'approval'},representation:'application/json',content_version:'fixed',data:{text:'{"decision":'},truncated:true,next_cursor:'continue'}})},{kind:'model.tool_result',representation:'historical-preview',read_target:{kind:'approval',id:'approval'},source:{kind:'event',id:'record'},recorded_sequence:7})
 const projection=manifest([host(),part]);expect(projection.entries[1]).toMatchObject({read_target:{kind:'approval',id:'approval'},content_version:'fixed',representation:'historical-preview',read_observation:{representation:'application/json',truncated:true,has_continuation:true}});expect(projection.entries[1]).not.toHaveProperty('observed_revision');expect(projection).not.toHaveProperty('authority')
 const text=evidenceMessage({role:'tool',content:JSON.stringify({execution:'success',delivery:'delivered',data:{metadata:{id:'resource'},content_selection:true,content_version:'fixed',actual_range:{start_bytes:8000,end_bytes:9000},data:{text:'fragment'},truncated:false,next_cursor:null}})},{kind:'model.tool_result',representation:'recorded-message',read_target:{kind:'resource',id:'resource'}})
 expect(manifest([host(),text]).entries[1]!.read_observation).toEqual({representation:'selected-plaintext',truncated:false,has_continuation:false,actual_range:{start_bytes:8000,end_bytes:9000}})
})

it('stores only typed identities and ranges for both existing line and byte continuations',()=>{
 for(const actual_range of [{start_line:1,end_line:4},{start_bytes:0,end_bytes:8,chars:2}]){
  const text=attachEvidence({role:'tool',tool_call_id:'part',content:JSON.stringify({request_type:'read',execution:'success',delivery:'delivered',data:{metadata:{id:'resource'},content_version:'fixed',actual_range,data:{text:'DO_NOT_COPY_BODY'},truncated:true,next_cursor:'secret-cursor'}})},{kind:'model.tool_result',representation:'recorded-message',source:{kind:'event',id:'event'},read_target:{kind:'resource',id:'resource'}})
  const event=requestEvidence([host(),text],'request','main')
  assertContract('request_evidence',event)
  expect(event.entries[1]!.read_observation.actual_range).toEqual(actual_range)
  expect(JSON.stringify(event)).not.toContain('DO_NOT_COPY_BODY');expect(JSON.stringify(event)).not.toContain('secret-cursor')
 }
})
it('does not recreate historical request relations or current-chat membership lists', () => {
 const messages = [host(), evidenceMessage({role:'assistant',content:'same saved chat'},{kind:'model.response',representation:'recorded-message',source:{kind:'event',id:'response'},recorded_sequence:4})]
 const before = JSON.stringify(messages)
 expect(requestEvidence(messages,'p1','main').entries).toHaveLength(2)
 expect(JSON.stringify(messages)).toBe(before)
 expect(JSON.stringify(messages)).not.toMatch(/request_relations|request_evidence|execution_identity/)
})

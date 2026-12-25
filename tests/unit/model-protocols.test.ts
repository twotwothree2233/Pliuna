import { expect, it } from 'vitest'
import { ChatAdapter } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import { frame } from '../helpers/model-server'

const config = { id: 'model', base_url: 'http://127.0.0.1:11434/v1', wire_model_id: 'fixture-local', compatibility_profile: 'chat-max-tokens', protocol: 'anthropic', max_output_tokens: 8192 } as const
const headers = { 'Content-Type': 'text/event-stream' }
const event = (type: string, fields: object = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
function nativeStream(text?: string, end = true) {
  const start = event('message_start', { message: { role: 'assistant', usage: { input_tokens: 3, cache_read_input_tokens: 2 } } })
  const content = text === undefined ? event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'call_one', name: 'list', input: {} } }) +
    ['{"kind":', '"capability"}'].map(partial_json => event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json } })).join('')
    : event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) + event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })
  return new Response(start + event('ping') + content + event('content_block_stop', { index: 0 }) + event('message_delta', {
    delta: { stop_reason: text === undefined ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 7 } }) + (end ? event('message_stop') : ''), { headers })
}
it('uses Messages authentication and validates a streamed native tool round trip and schema without approving a role', async () => {
  const calls: { url: string; headers: Headers; body: any }[] = []
  const adapter = new ChatAdapter(async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null
    calls.push({ url: String(url), headers: new Headers(init?.headers), body })
    if (!body) return Response.json({ data: [{ id: 'fixture-local' }] })
    if (!body.stream) return Response.json({ type: 'message' })
    if (body.tools) return nativeStream()
    if (body.output_config) return nativeStream(JSON.stringify({ result: body.output_config.format.schema.properties.result.enum[0] }))
    const last = body.messages.at(-1).content[0]
    return nativeStream(last.type === 'tool_result' ? JSON.parse(last.content).code : 'PLIUNA_OK')
  })
  const service = new ModelService(adapter)
  await service.configureChannel({ type: 'model.channel.configure', channel: { id: 'native', name: 'Messages', protocol: config.protocol, base_url: config.base_url, compatibility_profile: config.compatibility_profile }, api_key: 'test-only', confirm_memory_only: true })
  await service.configureChannelModel({ type: 'model.channel.model', channel_id: 'native', configuration: config })
  expect(await service.discoverChannel('native', 'catalogue')).toMatchObject({ models: [{ id: 'fixture-local' }] })
  await service.testConnection(config.id)
  service.acquire(config.id, 'main').release()
  expect(await service.testCapabilities(config.id)).toMatchObject({ stream: true, tools: true, structured_output: true, errors: {} })
  service.acquire(config.id, 'main').release()
  service.acquire(config.id, 'approval').release()
  expect(service.approvalModel).toBe('')
  expect(calls).toHaveLength(6)
  for (const call of calls) {
    if (call.body) expect(call.body.max_tokens).toBe(config.max_output_tokens)
    expect(call.url).toBe(config.base_url + (call.body ? '/messages' : '/models'))
    expect(call.headers.get('authorization')).toBeNull()
    expect(call.headers.get('x-api-key')).toBe('test-only')
    expect(call.headers.get('anthropic-version')).toBe('2023-06-01')
  }
  expect(calls[3]!.body.tools[0]).toMatchObject({ name: 'list', input_schema: { type: 'object' } })
  expect(calls[4]!.body.messages.slice(1)).toMatchObject([{ role: 'assistant', content: [{ type: 'tool_use', input: { kind: 'capability' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_one' }] }])
  service.close()
})
it('applies configured adaptive thinking and only streams the answer to the preview', async () => {
  const previews: string[] = []
  const adapter = new ChatAdapter(async (_, init) => {
    expect(JSON.parse(String(init?.body))).toMatchObject({ thinking:{ type:'adaptive' }, output_config:{ effort:'high', format:{ type:'json_schema', schema:{ type:'object' } } } })
    return new Response([
      event('message_start', { message:{ role:'assistant' } }),
      event('content_block_start', { index:0, content_block:{ type:'thinking', thinking:'' } }),
      event('content_block_delta', { index:0, delta:{ type:'thinking_delta', thinking:'private' } }),
      event('content_block_delta', { index:0, delta:{ type:'signature_delta', signature:'signature' } }),
      event('content_block_stop', { index:0 }),
      event('content_block_start', { index:1, content_block:{ type:'text', text:'answer' } }),
      event('content_block_stop', { index:1 }),
      event('message_delta', { delta:{ stop_reason:'end_turn' } }), event('message_stop'),
    ].join(''), { headers })
  })
  const result = await adapter.complete({ ...config, thinking_mode:'high' }, '', [], undefined, new AbortController().signal, text => previews.push(text), 'legacy', undefined, { type:'object' })
  expect(result.text).toBe('answer')
  expect(previews).toEqual(['answer'])
})
it('converts system messages and cached usage, rejects incomplete or errored Messages streams', async () => {
  let request: any
  const run = (response: Response) => new ChatAdapter(async (_, init) => {
    request = JSON.parse(String(init?.body)); return response
  }).complete(config, '', [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Test' }], undefined, new AbortController().signal)
  expect(await run(nativeStream('answer'))).toMatchObject({ text: 'answer', usage: { prompt_tokens: 5, cached_prompt_tokens: 2, completion_tokens: 7 } })
  expect(request).toMatchObject({ system: 'Rules', max_tokens: config.max_output_tokens, messages: [{ role: 'user' }] })
  await expect(run(nativeStream('cut', false))).rejects.toThrow('MODEL_STREAM_MISSING_DONE')
  await expect(run(new Response(event('error', { error: { type: 'overloaded_error' } }), { headers }))).rejects.toThrow('MODEL_PROVIDER_ERROR')
})
it('never invents an output limit for Messages requests', async () => {
  const adapter = new ChatAdapter(async () => { throw Error('unexpected network request') })
  const model = { ...config, max_output_tokens: undefined }
  const signal = new AbortController().signal
  await expect(adapter.testConnection(model, '', signal)).rejects.toThrow('MODEL_OUTPUT_LIMIT_REQUIRED')
  await expect(adapter.complete(model, '', [], undefined, signal)).rejects.toThrow('MODEL_OUTPUT_LIMIT_REQUIRED')
})
it.each(['openai', 'ollama'])('checks %s independently, rejects ignored schema, preserves report on cancellation', async protocol => {
  let waiting = false, failed = false
  const adapter = new ChatAdapter(async (url, init) => {
    if (!init?.body) return Response.json({ data: [] })
    if (waiting) return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(Error('cancelled'))))
    if (failed) return new Response('provider-private', { status: 401 })
    const body = JSON.parse(String(init.body))
    const ok = String(url).endsWith('/chat/completions') && new Headers(init.headers).get('authorization') === 'Bearer test-only'
    return new Response(frame({ content: ok && !body.response_format ? 'PLIUNA_OK' : '{}' }) + frame({}, 'stop') + 'data: [DONE]\n\n', { headers })
  })
  const service = new ModelService(adapter)
  service.configure({ type: 'model.configure', configuration: { ...config, protocol }, api_key: 'test-only', confirm_memory_only: true })
  expect(await service.discover(config.id)).toEqual([])
  const report = await service.testCapabilities(config.id)
  expect(report).toMatchObject({ stream: true, tools: false, structured_output: false })
  waiting = true
  const pending = service.testCapabilities(config.id, 'operation')
  service.cancel('operation')
  await expect(pending).rejects.toThrow('MODEL_CANCELLED')
  expect(service.list()).toMatchObject([{ capabilities: report, occupied: false }])
  waiting = false; failed = true
  expect(await service.testCapabilities(config.id)).toMatchObject({ stream: false, tools: null, structured_output: null, errors: { stream: 'MODEL_AUTHENTICATION' } })
  service.close()
})

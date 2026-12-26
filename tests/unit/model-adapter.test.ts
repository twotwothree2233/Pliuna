import { afterEach, describe, expect, it } from 'vitest'
import { ChatAdapter, endpoint } from '../../src/runtime/model/adapter'
import { ModelService, ModelScheduler } from '../../src/runtime/model/service'
import { frame, modelServer, synthetic, textStream, hostToolStream } from '../helpers/model-server'
import { modelToolRequest } from '../../src/runtime/model/tool-input'
import { operationContract } from '../../src/runtime/model/operation-contracts'
import { modelTools } from '../../src/runtime/model/tools'
import Ajv2020 from 'ajv/dist/2020.js'
import { modelErrorMessage } from '../../src/renderer/src/model-errors'
import type { ModelConfiguration } from '../../src/shared/contracts.generated'
import defaults from '../../src/shared/contracts/development-defaults.json'
import { acceptanceCapacity } from '../helpers/acceptance-capacity'
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanups.splice(0)) await close() })
const config = (url: string): ModelConfiguration => ({ id: 'configured', base_url: url, wire_model_id: 'exact-model-id', context_tokens: 100000, max_output_tokens: 1024, compatibility_profile: 'chat-max-tokens' })
const tool = [{ type: 'function' as const, function: { name: 'list', description: 'list', parameters: { type: 'object' } } }]
describe('declared action transport', () => {
  const verified = { ...config('https://example.invalid/v1'), compatibility_profile: 'chat-max-completion-tokens' as const }
  const signal = new AbortController().signal
  const headers = { 'content-type': 'text/event-stream' }
  const done = 'data: [DONE]\n\n'
  it('keeps opaque routes stable per thread and only drops explicitly unsupported keys', async () => {
    const bodies: Record<string, unknown>[] = []
    const adapter = new ChatAdapter(async (_url, options) => {
      bodies.push(JSON.parse(String(options?.body)))
      if (bodies.length === 5) return Response.json({error:{param:'prompt_cache_key',message:'unsupported'}},{status:422})
      return new Response(frame({content:'ok'}) + frame({},'stop') + done,{headers})
    })
    const send = (prefixPartition:string, model = verified) => adapter.complete(model,'credential',[{role:'user',content:'question'}],tool,
      signal,undefined,undefined,undefined,undefined,{prefixPartition})
    await send('thread-A')
    await send('thread-A')
    await send('thread-B')
    await send('thread-A',{...verified,protocol:'ollama'})
    await send('thread-A')
    await send('thread-B')
    await send('thread-A',{...verified,wire_model_id:'alternate'})
    const keys = bodies.map(body => body.prompt_cache_key)
    expect(keys[0]).toMatch(/^[a-f0-9]{64}$/)
    expect(keys[2]).not.toBe(keys[0])
    expect(keys).toEqual([keys[0],keys[0],expect.any(String),undefined,keys[0],undefined,undefined,keys[0]])
    expect(bodies[4]).toEqual({...bodies[5],prompt_cache_key:keys[0]})
    expect(JSON.stringify(bodies)).not.toContain('thread-')
  })
  it('does not retry unrelated provider failures with a different prefix', async () => {
    let attempts = 0
    const adapter = new ChatAdapter(async () => {
      attempts++
      return Response.json({error:{code:'context_length_exceeded'}},{status:400})
    })
    await expect(adapter.complete(verified,'credential',[],undefined,signal,undefined,undefined,undefined,undefined,{prefixPartition:'thread'}))
      .rejects.toMatchObject({code:'MODEL_CONTEXT_LENGTH_EXCEEDED'})
    expect(attempts).toBe(1)
  })
  it.each([32, 33])('assembles %d independent tool calls without allocating sparse indices', async count => {
    const calls = Array.from({ length: count }, (_, index) => ({ index: index * 1_000_000, id: `call-${index}`, type: 'function', function: { name: 'list', arguments: '{}' } }))
    const adapter = new ChatAdapter(async () => new Response(frame({ tool_calls: calls.reverse() }) + frame({}, 'tool_calls') + done, { headers }))
    const response = await adapter.complete(verified, '', [], tool, signal, undefined, 'individual-receipts')
    expect(response.calls.map(call => call.id)).toEqual(Array.from({ length: count }, (_, i) => `call-${i}`))
    expect(response.callIssues).toBeUndefined()
  })
  it('keeps a correlatable structural failure separate from an ambiguous call identity', async () => {
    const valid = { index: 12, id: 'valid', type: 'function', function: { name: 'list', arguments: '{}' } }
    const bad = { index: 9, id: 'bad', type: 'function', function: { name: 'list', arguments: {} } }
    const responses = [[valid, bad], [valid, { ...bad, id: 'valid' }]]
    const adapter = new ChatAdapter(async () => new Response(frame({ tool_calls: responses.shift() }) + frame({}, 'tool_calls') + done, { headers }))
    await expect(adapter.complete(verified, '', [], tool, signal, undefined, 'individual-receipts')).resolves.toMatchObject({
      calls: [{ id: 'bad' }, { id: 'valid' }], callIssues: { 0: { path: '/tool_calls/9/function/arguments' } },
    })
    await expect(adapter.complete(verified, '', [], tool, signal, undefined, 'individual-receipts')).rejects.toMatchObject({ code: 'INVALID_TOOL_ID' })
  })
  it('accepts an event beyond the former 1 MiB default and distinguishes actual byte protections', async () => {
    const long = '需'.repeat(400_000)
    const response = (content: string) => new Response(content, { headers })
    const largeEvent = frame({ content: long }, 'stop') + done
    await expect(new ChatAdapter(async () => response(largeEvent)).complete(verified, '', [], undefined, signal)).resolves.toMatchObject({ text: long })
    await expect(new ChatAdapter(async () => response(largeEvent), 1024).complete(verified, '', [], undefined, signal)).rejects.toMatchObject({
      code: 'MODEL_FRAME_LIMIT', capacity: { resource: 'sse-event', source: 'host-string-storage', limit_bytes: 1024, affected: 'current-response' },
    })
    const incremental = [frame({ content: 'x'.repeat(750) }), frame({ content: 'y'.repeat(750) }, 'stop'), done].join('')
    await expect(new ChatAdapter(async () => response(incremental), 1024).complete(verified, '', [], undefined, signal)).rejects.toMatchObject({
      capacity: { resource: 'retained-response', limit_bytes: 1024, observed_bytes: 1500 },
    })
    await expect(new ChatAdapter(async () => response(incremental)).complete({ ...verified, limits: { response_bytes: 1024 } }, '', [], undefined, signal)).rejects.toMatchObject({
      capacity: { resource: 'response-bytes', source: 'model-configuration', limit_bytes: 1024 },
    })
  })
  it.each(['', 'unbound draft'])('sends the constraint and preserves the actual stop signal (%j)', async text => {
    const adapter = new ChatAdapter(async (_input, init) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({ tool_choice: 'required', tools: tool })
      return new Response(frame({ content: text }, 'stop') + done, { headers })
    })
    await expect(adapter.complete(verified, '', [], tool, signal, undefined, 'individual-receipts', 'required'))
      .resolves.toMatchObject({ text, calls: [], finish: 'stop' })
  })
  it('rejects required tool choice without tools or on an unsupported protocol before dispatch', async () => {
    const adapter = new ChatAdapter(async () => { throw Error('transport should not run') })
    await expect(adapter.complete({ ...verified, protocol: 'anthropic' }, '', [], tool, signal, undefined, 'individual-receipts', 'required'))
      .rejects.toMatchObject({ code: 'HARNESS_OUTCOME_TRANSPORT_UNSUPPORTED' })
    await expect(adapter.complete(verified, '', [], undefined, signal, undefined, 'individual-receipts', 'required'))
      .rejects.toMatchObject({ code: 'HARNESS_OUTCOME_TRANSPORT_UNSUPPORTED' })
  })
  it('separates a rejected constraint from provider refusal and interrupted actions', async () => {
    const partial = frame({ tool_calls: [{ index: 0, id: 'partial', type: 'function', function: { name: 'list', arguments: '{' } }] })
    const responses = [new Response(JSON.stringify({ error: { param: 'tool_choice', message: 'private' } }), { status: 400 }),
      new Response(frame({ refusal: 'no' }, 'stop') + done, { headers }),
      new Response(partial, { headers }), new Response(partial + frame({}, 'length') + done, { headers })]
    const adapter = new ChatAdapter(async () => responses.shift()!)
    for (const code of ['MODEL_ACTION_CONSTRAINT_REJECTED', 'MODEL_REFUSAL', 'MODEL_STREAM_MISSING_DONE', 'MODEL_OUTPUT_TOKEN_LIMIT']) {
      await expect(adapter.complete(verified, '', [], tool, signal, undefined, 'individual-receipts', 'required')).rejects.toMatchObject({ code })
    }
  })
})
describe('Chat Completions wire adapter via real HTTP', () => {
  it('uses only the selected model settings for thinking, omitting provider defaults', async () => {
    const server = await modelServer((_exchange, response) => textStream(response, 'ok'))
    cleanups.push(server.close)
    const adapter = new ChatAdapter()
    const signal = new AbortController().signal
    const model = config(server.url)
    const send = async (settings: Partial<ModelConfiguration>) => {
      await adapter.complete({ ...model, ...settings }, '', [], undefined, signal)
      return server.exchanges.at(-1)!.body
    }
    const defaults = await send({ wire_model_id: 'deepseek-v4.1-flash' })
    expect(defaults).not.toHaveProperty('thinking')
    expect(defaults).not.toHaveProperty('reasoning_effort')
    for (const thinking_mode of ['enabled', 'disabled'] as const) {
      expect(await send({ thinking_mode })).toMatchObject({ thinking: { type: thinking_mode }, stream: true, max_tokens: model.max_output_tokens })
      const effort = await send({ thinking_mode, thinking_parameter: 'reasoning_effort' })
      expect(effort).not.toHaveProperty('thinking')
      expect(effort.reasoning_effort).toBe(thinking_mode === 'enabled' ? undefined : 'none')
    }
    expect(await send({ protocol: 'ollama', thinking_mode: 'disabled' })).toHaveProperty('reasoning_effort', 'none')
    for (const thinking_mode of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(await send({ thinking_mode })).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: thinking_mode })
      const effort = await send({ thinking_mode, thinking_parameter: 'reasoning_effort' })
      expect(effort).not.toHaveProperty('thinking')
      expect(effort.reasoning_effort).toBe(thinking_mode)
    }
    expect(await send({ protocol: 'ollama', thinking_mode: 'low' })).toHaveProperty('reasoning_effort', 'low')
  })
  it('keeps connection, agent, summary and approval requests bound to the selected configuration', async () => {
    const server = await modelServer(({body}, response) => {
      if (!body.stream) { response.end('{}'); return }
      if (synthetic(body, response)) return
      textStream(response, 'ok')
    })
    const service = new ModelService()
    cleanups.push(server.close, async () => service.close())
    const main: ModelConfiguration = { ...config(server.url), thinking_mode:'high', max_output_tokens:9321 }
    const review: ModelConfiguration = { ...main, id:'reviewer', wire_model_id:'review-wire', thinking_mode:'low', thinking_parameter:'reasoning_effort', max_output_tokens:731, context_tokens:16000 }
    for (const configuration of [main, review]) service.configure({ type:'model.configure', configuration, api_key:'synthetic', confirm_memory_only:true })
    await service.testConnection(main.id)
    await service.test(review.id, 'approval')
    for (const purpose of ['main','summary','summary_correction','approval'] as const) {
      const lease = purpose === 'approval' ? service.acquire(review.id, 'approval') : service.acquire(main.id, 'main')
      try {
        lease.config.wire_model_id = 'not-the-saved-model'
        lease.config.max_output_tokens = 1
        await service.request(lease, 'task', [{ role:'user', content:'sample' }], purpose === 'main' ? tool : undefined, new AbortController().signal, undefined, undefined, purpose)
        if (purpose === 'approval') {
          lease.config.context_tokens = main.context_tokens
          await expect(service.request(lease, 'task', [{ role:'user', content:'a'.repeat(20000) }], undefined, new AbortController().signal, undefined, undefined, purpose))
            .rejects.toMatchObject({ code:'CONTEXT_BUDGET_EXCEEDED', diagnostic:{ model_id:review.id, context_tokens:review.context_tokens } })
        }
      } finally { lease.release() }
    }
    expect(server.exchanges.map(({body}) => body.model)).toEqual([main.wire_model_id, review.wire_model_id, main.wire_model_id, main.wire_model_id, main.wire_model_id, review.wire_model_id])
    for (const {body} of server.exchanges) {
      const settings = body.model === review.wire_model_id ? review : main
      expect(body).toMatchObject({ max_tokens:settings.max_output_tokens, reasoning_effort:settings.thinking_mode })
      expect(body.thinking).toEqual(settings === review ? undefined : {type:'enabled'})
      for (const key of ['temperature','top_p','max_completion_tokens','tool_choice']) expect(body).not.toHaveProperty(key)
    }
  })
  it.each([undefined, '12345'])('only sends an explicit acceptance output override (%s)', async output => {
    const server = await modelServer((_exchange, res) => textStream(res, 'ok')); cleanups.push(server.close)
    const { max_output_tokens: _unused, ...model } = config(server.url)
    const capacity = acceptanceCapacity(output ? { PLIUNA_ACCEPTANCE_OUTPUT_TOKENS: output } : {})
    await new ChatAdapter().complete({ ...model, ...capacity.configuration }, '', [], undefined, new AbortController().signal)
    const body = server.exchanges[0]!.body
    if (output) expect(body.max_tokens).toBe(Number(output))
    else expect(body).not.toHaveProperty('max_tokens')
    expect(body).not.toHaveProperty('max_completion_tokens')
  })
  it.each([0, 10])('reads DeepSeek cache hits without adding them to prompt tokens (%s)', async cached => {
    const usage = { prompt_tokens: 20, completion_tokens: 4, prompt_cache_hit_tokens: cached }
    const adapter = new ChatAdapter(async () => new Response(frame({ content: 'ok' }, 'stop') + `data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }))
    const response = await adapter.complete(config('https://example.invalid'), '', [], undefined, new AbortController().signal)
    expect(response.usage).toEqual({ prompt_tokens: 20, completion_tokens: 4, cached_prompt_tokens: cached })
  })
  it.each([0, 10, undefined, -1, 21, 1.5, '10'])('retains only valid reported cached input (%s)', async cached => {
    const usage = { prompt_tokens: 20, completion_tokens: 4, prompt_tokens_details: { cached_tokens: cached }, cached_tokens: 18 }
    const adapter = new ChatAdapter(async () => new Response(frame({ content: 'ok' }, 'stop') + `data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }))
    const response = await adapter.complete(config('https://example.invalid'), '', [], undefined, new AbortController().signal)
    expect(response.usage).toEqual({ prompt_tokens: 20, completion_tokens: 4, ...(cached === 0 || cached === 10 ? { cached_prompt_tokens: cached } : {}) })
  })
  it('reports safe outer JSON coordinates without dispatching or exposing input', async () => {
    const payload = '{\n"private":"PRIVATE_SENTINEL",\n"x": }'
    const adapter = new ChatAdapter(async () => new Response(frame({ tool_calls: [{ index: 0, id: 'c', type: 'function', function: { name: 'write', arguments: payload } }] }) + frame({}, 'tool_calls') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    try { await adapter.complete(config('https://example.invalid'), '', [], tool, new AbortController().signal); throw Error('must reject') } catch (error) {
      expect(error).toMatchObject({ code: 'INVALID_TOOL_ARGUMENTS', partial: true, retryable: false, inputDiagnostic: expect.stringContaining('tool arguments: invalid JSON at offset ' + payload.indexOf('}')) })
      expect(error).toMatchObject({ formatDiagnostic: { layer: 'tool_batch', issues: [
        { path: '/tool_calls/0/function/arguments', location: { line: 3, column: 6 } },
        { path: '/tool_calls/0/function/name', code: 'UNKNOWN_TOOL' }
      ] } })
      expect((error as Error).message).toContain('line 3, column 6')
      expect((error as Error).message).not.toContain('PRIVATE_SENTINEL')
    }
  })
  it('keeps the old error for an unknown tool with invalid JSON while reporting both issues', async () => {
    const adapter = new ChatAdapter(async () => new Response(frame({ tool_calls: [{ index: 0, id: 'unknown', type: 'function', function: { name: 'unknown', arguments: '{' } }] }) + frame({}, 'tool_calls') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    await expect(adapter.complete(config('https://example.invalid'), '', [], modelTools, new AbortController().signal)).rejects.toMatchObject({
      code: 'INVALID_TOOL_CALL', message: 'INVALID_TOOL_CALL', rejectedTools: [], formatDiagnostic: { issues: [{ code: 'INVALID_JSON' }, { code: 'UNKNOWN_TOOL' }] }
    })
  })
  it('rejects a tool that is not offered in the current request batch', async () => {
    const adapter = new ChatAdapter(async () => new Response(frame({ tool_calls: [
      { index: 0, id: 'read', type: 'function', function: { name: 'list', arguments: '{}' } },
      { index: 1, id: 'write', type: 'function', function: { name: 'write', arguments: '{}' } }
    ] }) + frame({}, 'tool_calls') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }))
    await expect(adapter.complete(config('https://example.invalid'), '', [], tool, new AbortController().signal)).rejects.toMatchObject({
      code: 'INVALID_TOOL_CALL', formatDiagnostic: { issues: [expect.objectContaining({ path: '/tool_calls/1/function/name', code: 'UNKNOWN_TOOL' })] }
    })
  })
  it('keeps outer JSON failure coordinates in the existing bounded request error field', async () => {
    const payload = '{"private":"PRIVATE_SENTINEL","x":}'
    const server = await modelServer(({ body }, res) => {
      if (synthetic(body, res)) return
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(frame({ tool_calls: [{ index: 0, id: 'invalid-outer', type: 'function', function: { name: 'write', arguments: payload } }] }) + frame({}, 'tool_calls') + 'data: [DONE]\n\n')
    }); cleanups.push(server.close)
    const service = new ModelService(); cleanups.push(() => Promise.resolve(service.close()))
    service.configure({ type: 'model.configure', configuration: config(server.url), api_key: '', confirm_memory_only: true })
    await service.test('configured', 'main')
    const lease = service.acquire('configured', 'main'), events: any[] = []
    lease.accounting = event => events.push(event)
    try {
      await expect(service.request(lease, 'task', [{ role: 'user', content: 'business' }], tool, new AbortController().signal)).rejects.toMatchObject({ code: 'INVALID_TOOL_ARGUMENTS' })
      expect(events.at(-1).error).toBe(`INVALID_TOOL_ARGUMENTS; outer JSON UTF16 offset=${payload.indexOf('}')} line=1 column=${payload.indexOf('}') + 1}`)
      expect(events.at(-1).error.length).toBeLessThanOrEqual(100)
      expect(JSON.stringify(events)).not.toContain('PRIVATE_SENTINEL')
    } finally { lease.release() }
  })
  it('keeps explicit object tool roots and all local parameter constraints', () => {
    const ajv = new Ajv2020({ strict: false })
    for (const tool of modelTools) {
      expect(tool.function.parameters).toHaveProperty('type', 'object')
      const validate = ajv.compile(tool.function.parameters as object)
      expect(validate(null)).toBe(false)
      expect(validate({ unexpected: true })).toBe(false)
    }
    const list = ajv.compile(modelTools[0]!.function.parameters as object)
    expect(list({ kind: 'capability' })).toBe(true)
    expect(list({ kind: 'credential' })).toBe(false)
    expect(() => modelToolRequest('list', { kind: 'credential' })).toThrow()
    const write = modelTools.find(tool => tool.function.name === 'write')!
    expect(JSON.parse(write.function.description.split('示例：')[1]!).input.content).toEqual({ type: 'text', text: '正文' })
    expect(JSON.stringify(write.function.parameters)).not.toMatch(/oneOf|\$defs/)
  })
  it('declares explicit JSON text with one decoded capability value', () => {
    const wire: any = modelTools.find(tool => tool.function.name === 'call')!.function.parameters
    expect(wire.properties.input_json).toEqual({ type: 'string' })
    expect(wire).not.toHaveProperty('$defs')
    const validate = new Ajv2020({ strict: false }).compile(wire)
    for (const argumentsValue of [{ text: 'echo' }, ['text'], 1, true, null, 'text']) expect(validate({ capability: 'exact-id', input_json: JSON.stringify(argumentsValue), references: [] })).toBe(true)
  })
  it('sends minimal actual HTTP tools while retaining exact host JSON value validation on demand', async () => {
    const server = await modelServer((_exchange, res) => textStream(res, 'ok')); cleanups.push(server.close)
    await new ChatAdapter().complete(config(server.url), '', [], modelTools, new AbortController().signal)
    const wire = server.exchanges[0]!.body.tools.find((tool: any) => tool.function.name === 'write').function.parameters
    expect(wire.required).toEqual(['operation'])
    expect(wire.properties.input).toEqual({ type: 'object' })
    expect(wire.properties.input_json).toEqual({ type: 'string' })
    expect(wire).not.toHaveProperty('oneOf'); expect(wire).not.toHaveProperty('$defs')
    const contract = operationContract('task_data.replace') as any
    const validate = new Ajv2020({ strict: false }).compile(contract.input_schema)
    for (const candidate of [{ stage: 'updated', nested: [null, { enabled: true }, 1] }, [], 'literal', 1, false, null]) {
      const input = { id: 'object-id', expected_revision: 1, value: candidate, references: [] }
      expect(validate(input)).toBe(true)
      expect(modelToolRequest('write', { operation: 'task_data.replace', input_json: JSON.stringify(input) }).input).toEqual({ type: 'task_data.replace', ...input })
    }
  })
  for (const value of [{ stage: 'updated', nested: [null, false, 3, { text: 'quoted "value"' }] }, ['updated'], '{"stage":"updated"}', 7, true, null]) it('preserves the exact JSON value type from fragmented SSE: ' + JSON.stringify(value), async () => {
    const args = { operation: 'task_data.replace', input_json: JSON.stringify({ id: 'data-id', expected_revision: 1, value, references: [] }) }
    const server = await modelServer((_exchange, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const encoded = JSON.stringify(args)
      res.write(frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'replace-value', type: 'function', function: { name: 'write', arguments: '' } }] }))
      for (const character of encoded) res.write(frame({ tool_calls: [{ index: 0, function: { arguments: character } }] }))
      res.end(frame({}, 'tool_calls') + 'data: [DONE]\n\n')
    }); cleanups.push(server.close)
    const response = await new ChatAdapter().complete(config(server.url), '', [], modelTools, new AbortController().signal)
    expect(response.calls[0]!.function.arguments).toBe(JSON.stringify(args))
    expect(JSON.parse(JSON.parse(response.calls[0]!.function.arguments).input_json).value).toEqual(value)
  })
  it('preserves structured resource content across fragmented tool arguments without a second JSON decode', async () => {
    const input = { display_name: '讲义', content: { type: 'json', value: { html: '<p title="quoted">中😀\nC:\\notes</p>', css: 'p::after { content: "\\\\ value"; }\np { color: red; }' } } }
    const args = { operation: 'resource.create', input }
    const encoded = JSON.stringify(args)
    const server = await modelServer((_exchange, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'create-resource', type: 'function', function: { name: 'write', arguments: '' } }] }))
      for (const character of encoded) res.write(frame({ tool_calls: [{ index: 0, function: { arguments: character } }] }))
      res.end(frame({}, 'tool_calls') + 'data: [DONE]\n\n')
    }); cleanups.push(server.close)
    const response = await new ChatAdapter().complete(config(server.url), '', [], modelTools, new AbortController().signal)
    expect(response.calls[0]!.function.arguments).toBe(encoded)
    expect(modelToolRequest('write', JSON.parse(response.calls[0]!.function.arguments))).toEqual({ type: 'write', input: { type: 'resource.create', ...input } })
  })
  it('explains classified errors without suggesting insecure TLS or automatic retries', () => {
    expect(modelErrorMessage(new Error('MODEL_AUTHENTICATION: Runtime operation failed'))).toContain('检查 API Key')
    expect(modelErrorMessage(new Error('MODEL_NETWORK_ERROR: failure'))).toContain('不要关闭 TLS')
    expect(modelErrorMessage(new Error('MODEL_CANCELLED'))).toContain('请求已取消')
    expect(modelErrorMessage(new Error('MODEL_STREAM_MISSING_DONE'))).not.toContain('输出上限')
    expect(modelErrorMessage(new Error('MODEL_OUTPUT_TOKEN_LIMIT'))).toContain('服务报告达到生成 token 上限')
  })
  it('assembles UTF-8 and fragmented indexed tool calls only after terminal response', async () => {
    const server = await modelServer((_x, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const data = frame({ role: 'assistant', content: '你好', tool_calls: [{ index: 0, id: 'c0', type: 'function', function: { name: 'li', arguments: '{"kind":' } }] }) + frame({ tool_calls: [{ index: 0, function: { name: 'st', arguments: '"view"}' } }] }) + frame({}, 'tool_calls') + 'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n' + 'data: [DONE]\n\n'
      const bytes = Buffer.from(data); for (const byte of bytes) res.write(Buffer.from([byte])); res.end()
    }); cleanups.push(server.close)
    const result = await new ChatAdapter().complete(config(server.url), 'secret-sentinel', [{ role: 'user', content: 'hello' }], tool, new AbortController().signal)
    expect(result).toMatchObject({ text: '你好', calls: [{ id: 'c0', function: { name: 'list', arguments: '{"kind":"view"}' } }], usage: { prompt_tokens: 12, completion_tokens: 4 } })
    expect(server.exchanges[0]!.body).toMatchObject({ model: 'exact-model-id', max_tokens: 1024, stream: true, stream_options: { include_usage: true } })
    expect(server.exchanges[0]!.authorization).toBe('Bearer secret-sentinel')
  })
  for (const [name, payload, code] of [
    ['missing DONE', frame({ content: 'partial' }) + frame({}, 'stop'), 'MODEL_STREAM_MISSING_DONE'],
    ['truncated DONE', frame({}, 'stop') + 'data: [DO', 'MODEL_STREAM_MISSING_DONE'],
    ['truncated arguments', frame({ tool_calls: [{ index: 0, id: 'c', type: 'function', function: { name: 'list', arguments: '{' } }] }) + frame({}, 'tool_calls') + 'data: [DONE]\n\n', 'INVALID_TOOL_ARGUMENTS'],
    ['duplicate IDs', frame({ tool_calls: [0, 1].map(index => ({ index, id: 'same', type: 'function', function: { name: 'list', arguments: '{}' } })) }) + frame({}, 'tool_calls') + 'data: [DONE]\n\n', 'INVALID_TOOL_ID'],
    ['invalid JSON', 'data: nope\n\n', 'INVALID_STREAM_JSON'],
    ['no terminal reason', frame({ content: 'x' }) + 'data: [DONE]\n\n', 'MODEL_STREAM_INVALID_FINISH'],
    ['duplicate terminal reason', frame({}, 'stop') + frame({}, 'stop') + 'data: [DONE]\n\n', 'MODEL_STREAM_INVALID_FINISH'],
    ['tool finish without calls', frame({}, 'tool_calls') + 'data: [DONE]\n\n', 'MODEL_STREAM_INVALID_FINISH']
  ]) it('rejects ' + name + ' without emitting executable calls', async () => {
    const server = await modelServer((_x, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(payload) }); cleanups.push(server.close)
    await expect(new ChatAdapter().complete(config(server.url), '', [], tool, new AbortController().signal)).rejects.toMatchObject({ code, retryable: false })
  })
  it('separates a drained unconfirmed tool stream from an unaccounted stream', async () => {
    const delta = frame({ tool_calls: [{ index: 0, id: 'unconfirmed', type: 'function', function: { name: 'list', arguments: '{}' } }] })
    const usage = { prompt_tokens: 120, completion_tokens: 20 }
    for (const known of [true, false]) {
      const payload = delta + (known ? `data: ${JSON.stringify({ choices: [], usage })}\n\n` : '') + 'data: [DONE]\n\n'
      const adapter = new ChatAdapter(async () => new Response(payload, { headers: { 'content-type': 'text/event-stream' } }))
      await expect(adapter.complete(config('https://example.invalid'), '', [], tool, new AbortController().signal, undefined, 'individual-receipts'))
        .rejects.toMatchObject({ code: known ? 'MODEL_STREAM_MISSING_FINISH' : 'MODEL_STREAM_INVALID_FINISH', usage: known ? usage : undefined })
    }
  })
  it.each([
    ['length', 'data: [DONE]\n\n', 'MODEL_OUTPUT_TOKEN_LIMIT'],
    ['content_filter', 'data: [DONE]\n\n', 'MODEL_REFUSAL'],
    ['insufficient_system_resource', 'data: [DONE]\n\n', 'MODEL_PROVIDER_SERVER_ERROR'],
    ['private provider finish detail', 'data: [DONE]\n\n', 'MODEL_STREAM_INVALID_FINISH'],
    ['stop', 'data: [DONE]\n\n', 'MODEL_STREAM_INVALID_FINISH'],
    ['tool_calls', '', 'MODEL_STREAM_MISSING_DONE']
  ])('rejects tool output with finish %s and retains reported usage (%s)', async (finish, end, code) => {
    const usage = { prompt_tokens: 41698, completion_tokens: 58 }
    const payload = frame({ tool_calls: [{ index: 0, id: 'never-dispatch', type: 'function', function: { name: 'list', arguments: '{}' } }] }) + frame({}, finish) + `data: ${JSON.stringify({ choices: [], usage })}\n\n` + end
    const server = await modelServer((_exchange, response) => { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(payload) }); cleanups.push(server.close)
    await expect(new ChatAdapter().complete(config(server.url), '', [], tool, new AbortController().signal)).rejects.toMatchObject({ code, message: code, partial: true, retryable: false, usage })
  })
  it('returns the known terminal error even if the provider keeps SSE open', async () => {
    let cancelled = false
    const usage = { prompt_tokens: 250, completion_tokens: 30 }
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame({}, 'length') + `data: ${JSON.stringify({ choices: [], usage })}\n\n`))
      },
      cancel() { cancelled = true }
    })
    const adapter = new ChatAdapter(async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }))
    await expect(adapter.complete(config('https://example.invalid'), '', [], tool, new AbortController().signal)).rejects.toMatchObject({ code: 'MODEL_OUTPUT_TOKEN_LIMIT', usage })
    expect(cancelled).toBe(true)
  })
  it('maps authentication errors without returning sensitive provider bodies', async () => {
    const server = await modelServer((_x, res) => { res.writeHead(401); res.end('secret-sentinel provider debug') }); cleanups.push(server.close)
    await expect(new ChatAdapter().complete(config(server.url), '', [], undefined, new AbortController().signal)).rejects.toMatchObject({ code: 'MODEL_AUTHENTICATION', retryable: false, message: 'MODEL_AUTHENTICATION' })
  })
  it('refuses credential redirects and unsafe service URLs', async () => {
    const target = await modelServer((_x, res) => textStream(res, 'not reached')); cleanups.push(target.close)
    const source = await modelServer((_x, res) => { res.writeHead(307, { location: target.url + '/chat/completions' }); res.end() }); cleanups.push(source.close)
    await expect(new ChatAdapter().complete(config(source.url), 'secret', [], undefined, new AbortController().signal)).rejects.toBeDefined()
    expect(target.exchanges).toHaveLength(0)
    for (const url of ['not-a-url', 'http://remote.example/v1', 'https://user:password@example.test', 'https://example.test/v1?key=secret']) expect(() => endpoint(url, 'models')).toThrow()
  })
  it('aborts a real in-flight stream without a completed response', async () => {
    const server = await modelServer((_x, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(frame({ content: 'partial' })) }); cleanups.push(server.close)
    const controller = new AbortController()
    const result = new ChatAdapter().complete(config(server.url), '', [], undefined, controller.signal, () => controller.abort())
    await expect(result).rejects.toMatchObject({ code: 'MODEL_CANCELLED', partial: true })
  })
  it('allows main and approval use without any connectivity or role test', async () => {
    const server = await modelServer(({ body }, res) => { if (!synthetic(body, res)) res.end(JSON.stringify({ choices: [] })) }); cleanups.push(server.close)
    const service = new ModelService(); service.configure({ type: 'model.configure', configuration: config(server.url), api_key: 'secret-sentinel', confirm_memory_only: true })
    const lease = service.acquire('configured', 'main')
    expect(() => service.remove('configured')).toThrow('occupied')
    expect(JSON.stringify(service.list())).not.toContain('secret-sentinel')
    service.acquire('configured', 'compaction').release()
    service.acquire('configured', 'approval').release()
    expect(server.exchanges).toHaveLength(0)
    lease.release()
    await service.testConnection('configured')
    service.acquire('configured', 'approval').release()
    await service.test('configured', 'approval')
    service.acquire('configured', 'approval').release()
    service.remove('configured'); service.close()
  })
  it('keeps max_completion_tokens mapping explicit and does not guess from model name', async () => {
    const server = await modelServer((_x, res) => textStream(res, 'ok')); cleanups.push(server.close)
    await new ChatAdapter().complete({ ...config(server.url), compatibility_profile: 'chat-max-completion-tokens' }, '', [], undefined, new AbortController().signal)
    expect(server.exchanges[0]!.body.max_completion_tokens).toBe(1024)
    expect(server.exchanges[0]!.body.max_tokens).toBeUndefined()
  })
})
describe('real API connection onboarding and cancellable role tests', () => {
  it('cancels a queued discovery without sending, and refuses duplicate active operation IDs', async () => {
    const server = await modelServer((_x, res) => { res.end('{"data":[]}') }); cleanups.push(server.close)
    const scheduler = new ModelScheduler(), service = new ModelService(new ChatAdapter(), scheduler), releases: (() => void)[] = []
    const blockers = Array.from({ length: defaults.queues.model_active_channel }, () => scheduler.schedule('blocker', new URL(server.url).origin, new AbortController().signal, () => new Promise<void>(r => releases.push(r))))
    try {
      await new Promise(r => setTimeout(r, 0))
      const input = { type: 'model.probe', operation_id: 'queued-probe', base_url: server.url, api_key: 'secret', confirm_memory_only: true }
      const queued = service.probe(input)
      await expect(service.probe(input)).rejects.toThrow('still in use')
      service.cancel('queued-probe')
      await expect(queued).rejects.toMatchObject({ code: 'MODEL_CANCELLED' })
      expect(server.exchanges).toHaveLength(0)
    } finally { service.close(); for (const release of releases) release(); await Promise.all(blockers) }
  })
  it('discovers before any model or capacity exists, deduplicates IDs and enables nothing', async () => {
    const server = await modelServer((_x, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"wire"},{"id":"wire"}]}') }); cleanups.push(server.close)
    const service = new ModelService()
    try {
      expect(await service.probe({ type: 'model.probe', operation_id: 'discovery', base_url: server.url, api_key: 'probe-secret', confirm_memory_only: true })).toEqual(['wire'])
      expect(service.list()).toEqual([])
      expect(server.exchanges).toHaveLength(1)
      expect(server.exchanges[0]).toMatchObject({ body: null, url: '/v1/models', authorization: 'Bearer probe-secret' })
      await expect(service.probe({ type: 'model.probe', operation_id: 'bad', base_url: server.url, api_key: 'secret', confirm_memory_only: false })).rejects.toThrow()
      expect(server.exchanges).toHaveLength(1)
    } finally { service.close() }
  })
  it('accepts a tool-only first message and validates terminal text in the second round', async () => {
    const server = await modelServer(({ body }, res) => {
      if (body.messages.at(-1).role === 'tool') { expect(body.messages.at(-2).content).toBeNull(); textStream(res, 'PLIUNA_OK') }
      else hostToolStream(res, 'list', { kind: 'capability' })
    }); cleanups.push(server.close)
    const service = new ModelService()
    try {
      service.configure({ type: 'model.configure', configuration: config(server.url), api_key: '', confirm_memory_only: true })
      await expect(service.test('configured', 'main')).resolves.toMatchObject({ enabled: true })
      expect(server.exchanges).toHaveLength(2)
      expect(server.exchanges.every(e => e.body.max_tokens === config(server.url).max_output_tokens)).toBe(true)
    } finally { service.close() }
  })
  it('corrects only the synthetic final step and does not replay the successful list', async () => {
    let requests = 0
    const server = await modelServer(({ body }, res) => {
      if (++requests === 1) hostToolStream(res, 'list', { kind: 'capability' })
      else if (requests === 2) hostToolStream(res, 'write', { private_value: 'REJECTED FINAL TOOL' })
      else {
        expect(body.tools).toBeUndefined()
        expect(body.messages.filter((message: { role: string }) => message.role === 'tool')).toHaveLength(1)
        expect(body.messages.at(-1).content).toContain('sample.main.final')
        expect(body.messages.at(-1).content).toContain('Reply PLIUNA_OK without calling any tool.\nDo not return or quote the diagnostic.')
        expect(JSON.stringify(body.messages)).not.toContain('REJECTED FINAL TOOL')
        textStream(res, 'PLIUNA_OK')
      }
    }); cleanups.push(server.close)
    const service = new ModelService()
    try {
      service.configure({ type: 'model.configure', configuration: config(server.url), api_key: '', confirm_memory_only: true })
      await expect(service.test('configured', 'main')).resolves.toMatchObject({ enabled: true })
      expect(server.exchanges).toHaveLength(3)
      expect(server.exchanges[0]!.body.tools).toHaveLength(4)
      expect(server.exchanges.slice(1).every(exchange => exchange.body.tools === undefined)).toBe(true)
    } finally { service.close() }
  })
  for (const failure of ['text-command', 'wrong-target', 'wrong-approval']) it('does not record a capability sample for ' + failure, async () => {
    const server = await modelServer((_x, res) => {
      if (failure === 'text-command') textStream(res, 'PLIUNA_OK list({"kind":"capability"})')
      else if (failure === 'wrong-target') hostToolStream(res, 'list', { kind: 'task' })
      else textStream(res, '{"decision":"approve","reason":"wrong synthetic choice"}')
    }); cleanups.push(server.close)
    const service = new ModelService(), role = failure === 'wrong-approval' ? 'approval' : 'main'
    try {
      service.configure({ type: 'model.configure', configuration: config(server.url), api_key: '', confirm_memory_only: true })
      await expect(service.test('configured', role)).rejects.toBeDefined()
      expect(service.list()).toMatchObject([{ roles: [] }])
      service.acquire('configured', role).release()
      expect(server.exchanges).toHaveLength(2)
    } finally { service.close() }
  })
  it('cancels an active role test, holds its lock through cleanup and permits an explicit retest', async () => {
    let hanging = true, dispatched = false
    const server = await modelServer(({ body }, res) => { if (hanging) { dispatched = true; res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders() } else synthetic(body, res) }); cleanups.push(server.close)
    const service = new ModelService()
    try {
      service.configure({ type: 'model.configure', configuration: config(server.url), api_key: '', confirm_memory_only: true })
      const testing = service.test('configured', 'main', 'cancel-test')
      while (!dispatched) await new Promise(r => setTimeout(r, 2))
      service.cancel('cancel-test')
      expect(() => service.remove('configured')).toThrow('occupied')
      await expect(testing).rejects.toMatchObject({ code: 'MODEL_CANCELLED' })
      expect(service.list()).toMatchObject([{ roles: [] }])
      service.acquire('configured', 'main').release()
      hanging = false; await service.test('configured', 'main', 'cancel-test')
      expect(() => service.cancel('cancel-test')).toThrow('already ended')
    } finally { service.close() }
  })
  it('reports deadline expiry as timeout, not user cancellation, and never enables the role', async () => {
    const server = await modelServer((_x, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders() }); cleanups.push(server.close)
    const service = new ModelService()
    try {
      service.configure({ type: 'model.configure', configuration: { ...config(server.url), limits: { request_timeout_ms: 30 } }, api_key: '', confirm_memory_only: true })
      await expect(service.test('configured', 'main', 'timeout')).rejects.toMatchObject({ code: 'MODEL_TIMEOUT' })
      expect(service.list()).toMatchObject([{ roles: [] }])
      service.acquire('configured', 'main').release()
    } finally { service.close() }
  })
  it('rejects whitespace credentials before sending and never silently truncates a large directory', async () => {
    const server = await modelServer((_x, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: Array.from({ length: 1001 }, (_, i) => ({ id: String(i) })) })) }); cleanups.push(server.close)
    const service = new ModelService()
    try {
      await expect(service.probe({ type: 'model.probe', operation_id: 'space', base_url: server.url, api_key: 'secret ', confirm_memory_only: true })).rejects.toThrow('remove whitespace')
      expect(server.exchanges).toHaveLength(0)
      await expect(service.probe({ type: 'model.probe', operation_id: 'large', base_url: server.url, api_key: '', confirm_memory_only: true })).rejects.toMatchObject({ code: 'MODEL_CATALOG_LIMIT' })
    } finally { service.close() }
  })
})
describe('bounded shared model scheduler', () => {
  it('enforces the global active and pending limits across channels', async () => {
    const scheduler = new ModelScheduler(), active: string[] = [], releases: (() => void)[] = [], controllers: AbortController[] = []
    const running = Array.from({ length: defaults.queues.model_active_app }, (_, i) => scheduler.schedule('task-' + i, 'channel-' + i, new AbortController().signal, async () => { active.push(String(i)); await new Promise<void>(r => releases.push(r)) }))
    const pending = Array.from({ length: defaults.queues.model_pending_app }, (_, i) => {
      const controller = new AbortController(); controllers.push(controller)
      return scheduler.schedule('queued-' + i, 'other', controller.signal, async () => { throw new Error('Cancelled queue must never dispatch') }).catch(e => e.code)
    })
    await expect(scheduler.schedule('overflow', 'other', new AbortController().signal, async () => {})).rejects.toMatchObject({ code: 'MODEL_QUEUE_FULL' })
    await new Promise(r => setTimeout(r, 0)); expect(active).toHaveLength(defaults.queues.model_active_app)
    for (const controller of controllers) controller.abort()
    expect(await Promise.all(pending)).toEqual(Array(defaults.queues.model_pending_app).fill('MODEL_CANCELLED'))
    for (const release of releases) release(); await Promise.all(running)
  })
  it('limits channel concurrency, rotates tasks and never sends cancelled queued work', async () => {
    const scheduler = new ModelScheduler(), releases: (() => void)[] = [], started: string[] = []
    const job = (name: string, task: string, signal = new AbortController().signal) => scheduler.schedule(task, 'channel', signal, async () => { started.push(name); await new Promise<void>(r => releases.push(r)); return name })
    const a = job('a', 'A'), b = job('b', 'A'), c = job('c', 'A'), d = job('d', 'B'), cancel = new AbortController(), e = job('e', 'C', cancel.signal)
    const rejection = expect(e).rejects.toMatchObject({ code: 'MODEL_CANCELLED' }); cancel.abort()
    await new Promise(r => setTimeout(r, 0)); expect(started).toEqual(['a', 'b'])
    releases.shift()!(); await new Promise(r => setTimeout(r, 0)); expect(started).toEqual(['a', 'b', 'd'])
    releases.shift()!(); await new Promise(r => setTimeout(r, 0)); expect(started).toEqual(['a', 'b', 'd', 'c'])
    for (const release of releases) release()
    await Promise.all([a, b, c, d]); await rejection
  })
})

describe('configuration locks and role capability invalidation', () => {
  it('closing cancels queued model work before any HTTP request is sent', async () => {
    const server = await modelServer(({ body }, res) => { synthetic(body, res) }); cleanups.push(server.close)
    const scheduler = new ModelScheduler(), service = new ModelService(new ChatAdapter(), scheduler), c = config(server.url)
    service.configure({ type: 'model.configure', configuration: c, api_key: '', confirm_memory_only: true }); await service.test(c.id, 'main')
    const lease = service.acquire(c.id, 'main'), releases: (() => void)[] = []
    const blockers = Array.from({ length: defaults.queues.model_active_channel }, () => scheduler.schedule('blocker', new URL(c.base_url).origin, new AbortController().signal, () => new Promise<void>(r => releases.push(r))))
    await new Promise(r => setTimeout(r, 0))
    const count = server.exchanges.length, queued = service.request(lease, 'queued', [], undefined, new AbortController().signal)
    service.close(); await expect(queued).rejects.toMatchObject({ code: 'MODEL_CANCELLED' })
    for (const release of releases) release(); await Promise.all(blockers)
    expect(server.exchanges).toHaveLength(count); lease.release()
  })
  it('allows editing idle connections without requiring a fresh capability sample', async () => {
    const server = await modelServer(({ body }, res) => { synthetic(body, res) }); cleanups.push(server.close)
    const service = new ModelService(), c = config(server.url)
    try {
      service.configure({ type: 'model.configure', configuration: c, api_key: 'old-key', confirm_memory_only: true })
      await service.test(c.id, 'main')
      expect(() => service.configure({ type: 'model.configure', configuration: { ...c, compatibility_profile: 'chat-max-completion-tokens' }, api_key: 'new-key', confirm_memory_only: true })).not.toThrow()
      expect(service.list()).toMatchObject([{ roles: [] }])
      service.acquire(c.id, 'main').release()
      await service.test(c.id, 'main')
      expect(server.exchanges.at(-1)!.authorization).toBe('Bearer new-key')
    } finally { service.close() }
  })
  it('allows independent idle-model edits but forbids shared credentials while a channel is in use', async () => {
    const server = await modelServer(({ body }, res) => { synthetic(body, res) }); cleanups.push(server.close)
    const service = new ModelService(), a = config(server.url), b = { ...a, id: 'second', wire_model_id: 'other-model' }
    service.configure({ type: 'model.configure', configuration: a, api_key: 'secret', confirm_memory_only: true })
    await service.test(a.id, 'main'); const lease = service.acquire(a.id, 'main')
    expect(() => service.configure({ type: 'model.configure', configuration: b, api_key: 'secret', confirm_memory_only: true })).not.toThrow()
    expect(() => service.configure({ type: 'model.configure', configuration: b, api_key: 'new-secret', confirm_memory_only: true })).toThrow('Shared channel')
    expect(() => service.configure({ type: 'model.configure', configuration: a, api_key: 'secret', confirm_memory_only: true })).toThrow('occupied')
    lease.release(); service.close()
  })
  it('changing model-specific configuration invalidates prior role tests', async () => {
    const server = await modelServer(({ body }, res) => { synthetic(body, res) }); cleanups.push(server.close)
    const service = new ModelService(), c = config(server.url)
    service.configure({ type: 'model.configure', configuration: c, api_key: '', confirm_memory_only: true }); await service.test(c.id, 'main')
    service.configure({ type: 'model.configure', configuration: { ...c, wire_model_id: 'changed-model' }, api_key: '', confirm_memory_only: true })
    expect(service.list()).toMatchObject([{ roles: [] }]); service.acquire(c.id, 'main').release(); service.close()
  })
})

 it('classifies upstream errors and retains late usage without returning partial calls', async () => {
  const wire = frame({tool_calls:[{index:0,id:'unfinished',type:'function',function:{name:'write',arguments:'{'}}]}) + 'data: {"error":{"type":"server_error","code":"internal_server_error","message":"private provider body"}}\n\n' + 'data: {"choices":[],"usage":{"prompt_tokens":64370,"completion_tokens":1460}}\n\n' + 'data: [DONE]\n\n'
  const transport = async () => new Response(wire, {headers:{'content-type':'text/event-stream'}})
  await expect(new ChatAdapter(transport as typeof fetch).complete(config('https://example.invalid/v1'), '', [], tool, new AbortController().signal)).rejects.toMatchObject({code:'MODEL_PROVIDER_SERVER_ERROR',partial:true,usage:{prompt_tokens:64370,completion_tokens:1460},message:'MODEL_PROVIDER_SERVER_ERROR'})
 })
it('preserves upstream classification and usage when the stream ends without DONE', async () => {
 const wire='data: {"error":{"type":"server_error"}}\n\n'+'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":2}}\n\n'
 await expect(new ChatAdapter((async()=>new Response(wire,{headers:{'content-type':'text/event-stream'}})) as typeof fetch).complete(config('https://example.invalid/v1'),'',[],tool,new AbortController().signal)).rejects.toMatchObject({code:'MODEL_PROVIDER_SERVER_ERROR',usage:{prompt_tokens:11,completion_tokens:2}})
})
it('honors cancellation after upstream failure without waiting for late usage', async () => {
 const controller=new AbortController()
 const stream=new ReadableStream({start(out){out.enqueue(new TextEncoder().encode('data: {"error":{"type":"server_error"},"usage":{"prompt_tokens":13,"completion_tokens":4}}\n\n'));setTimeout(()=>controller.abort(),5);controller.signal.addEventListener('abort',()=>out.error(Error('cancelled')))}})
 await expect(new ChatAdapter((async()=>new Response(stream,{headers:{'content-type':'text/event-stream'}})) as typeof fetch).complete(config('https://example.invalid/v1'),'',[],tool,controller.signal)).rejects.toMatchObject({code:'MODEL_CANCELLED',usage:{prompt_tokens:13,completion_tokens:4}})
})

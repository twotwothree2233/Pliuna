import { expect, it } from 'vitest'
import { capacityPlan, continuousCapacity, inputCapacity, serializedInput, usageAnchor } from '../../src/runtime/model/capacity'
import { ModelScheduler, ModelService } from '../../src/runtime/model/service'
import { ChatAdapter } from '../../src/runtime/model/adapter'
import { completedBoundary } from '../../src/runtime/harness/turn-context'

it('M8 compacts returned receipts regardless of business state but never splits a tool batch', () => {
  const pair = (name: string, status: string) => [{ role:'assistant' as const, content:null,
    tool_calls:[{ id:name, type:'function' as const, function:{ name, arguments:'{}' } }] },
    { role:'tool' as const, tool_call_id:name, content:JSON.stringify({ status }) }]
  const read = pair('read','ok')
  for (const state of ['pending','unknown','blocked','not_applied']) {
    const returned = pair('publish',state)
    expect(completedBoundary([...returned,...read])).toBe(4)
    returned[1]!.content = JSON.stringify({status:'ok',data:{state}})
    expect(completedBoundary([...returned,...read])).toBe(4)
  }
  expect(completedBoundary([...read,...pair('read','ok').slice(0,1)])).toBe(2)
  expect(completedBoundary([...read,pair('first','ok')[0]!,pair('other','ok')[1]!])).toBe(2)
  expect(completedBoundary([...read,...pair('publish','ok')])).toBe(4)
})

it('M8.4 measures actual Messages framing and does not reserve output twice', async () => {
  const config = { id:'native', base_url:'https://example.invalid', wire_model_id:'m', protocol:'anthropic' as const,
    compatibility_profile:'chat-max-tokens' as const, context_tokens:20000, max_output_tokens:19000 }
  const messages = Array.from({ length:100 }, (_,index) => ({ role:index % 2 ? 'user' as const : 'assistant' as const, content:'内容' }))
  const plan = continuousCapacity(config,messages)
  let actual = 0
  const adapter = new ChatAdapter(async (_url,init) => {
    actual = Buffer.byteLength(String(init?.body))
    return new Response('',{ status:400 })
  })
  await expect(adapter.complete(config,'',messages,undefined,new AbortController().signal)).rejects.toThrow()
  expect(plan).toMatchObject({ input_bytes:actual, measurement:'local-token-estimate', fits:true, available_input:20000, output_reserve:19000 })
  expect(plan.estimated_input).toBeLessThan(actual)
})

it('M8.4 counts the measured input once and replaces only the changed tail', () => {
  const config = { id:'test', base_url:'https://example.invalid', wire_model_id:'m', compatibility_profile:'chat-max-tokens' as const, context_tokens:10000 }
  const prefix = { role:'user' as const, content:'history '.repeat(3000) }
  const previous = [prefix,{role:'user' as const,content:'x'.repeat(800)}]
  const anchor = usageAnchor(previous,undefined,1,8900)
  const next = [prefix,{role:'user' as const,content:'y'.repeat(1200)}]
  expect(continuousCapacity(config,next,undefined,anchor)).toMatchObject({ estimated_input:9000, measurement:'usage-plus-delta', fits:true, needsCompaction:true })
  expect(continuousCapacity(config,previous,undefined,anchor).estimated_input).toBe(8900)
  expect(continuousCapacity(config,[{...prefix,content:'edited'}],undefined,anchor).measurement).toBe('local-token-estimate')
})

it('M8.4 isolates summary requests from simultaneous channel traffic', async () => {
  const scheduler = new ModelScheduler(), signal = new AbortController().signal, order:string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const summary = scheduler.schedule('first','shared',signal,async () => { order.push('summary'); await gate },'foreground',true,true)
  const main = scheduler.schedule('second','shared',signal,async () => { order.push('main') },'foreground',true)
  await scheduler.schedule('second','independent',signal,async () => { order.push('independent') })
  expect(order).toEqual(['summary','independent'])
  release()
  await Promise.all([summary,main])
  expect(order.at(-1)).toBe('main')
})

it('shares the exact projected serialization and configured role reserves without hidden output defaults', () => {
  const messages = [{ role: 'user' as const, content: 'Unicode 容量 "\\\n' }]
  const config = { id: 'test', base_url: 'https://example.invalid', wire_model_id: 'test', context_tokens: 240000, max_output_tokens: 128000, compatibility_profile: 'chat-max-tokens' as const }
  const plan = capacityPlan(config, messages)
  expect(inputCapacity(config)).toBe(240000)
  expect(plan).toMatchObject({ output_reserve: 128000, available_input: 240000, fits: true })
  expect(plan.estimated_input).toBe(serializedInput(messages))
  expect(serializedInput(messages)).toBe(Buffer.byteLength(JSON.stringify({ messages })) + 256)
  const { max_output_tokens: _output, ...unset } = config
  expect(capacityPlan(unset, messages).output_reserve).toBeNull()
  expect(unset).not.toHaveProperty('max_output_tokens')
})

it('triggers at exactly ten percent remaining without reserving output or rejecting a threshold crossing', () => {
  const messages = [{ role: 'user' as const, content: 'x'.repeat(10000) }]
  const size = serializedInput(messages), config = { id: 'test', base_url: 'https://example.invalid', wire_model_id: 'test', context_tokens: 20000, compatibility_profile: 'chat-max-tokens' as const }
  const body = (size: number) => [{ role: 'user' as const, content: 'x'.repeat(size - serializedInput([{ role: 'user', content: '' }])) }]
  for (const max_output_tokens of [undefined, 20000, 128000]) {
    const saved = { ...config, ...(max_output_tokens === undefined ? {} : { max_output_tokens }) }
    expect(capacityPlan(saved, body(17999))).toMatchObject({ fits: true, needsCompaction: false, remaining: 2001 })
    expect(capacityPlan(saved, body(18000))).toMatchObject({ fits: true, needsCompaction: true, remaining: 2000 })
    expect(capacityPlan(saved, body(20000))).toMatchObject({ fits: true, needsCompaction: true, remaining: 0 })
    expect(capacityPlan(saved, body(20001))).toMatchObject({ fits: false, needsCompaction: true })
    expect(capacityPlan(saved, messages)).toMatchObject({ estimated_input: size, output_reserve: max_output_tokens ?? null })
  }
})

it('preserves unknown capacity through configuration, request and accounting', async () => {
  const config = { id: 'test', base_url: 'https://example.invalid', wire_model_id: 'test', compatibility_profile: 'chat-max-tokens' as const }
  const messages = [{ role: 'user' as const, content: '原记录'.repeat(32_000) }]
  expect(capacityPlan(config, messages)).toMatchObject({ available_input: null, remaining: null, output_reserve: null, fits: true, needsCompaction: false })
  const requests: unknown[] = []
  const service = new ModelService(new ChatAdapter(async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return new Response(JSON.stringify({ error: { param: 'max_tokens', code: 'missing_required_parameter' } }), { status: 400 })
  }))
  service.configure({ type: 'model.configure', configuration: config, api_key: '', confirm_memory_only: true })
  const lease = service.acquire(config.id, 'main')
  const events: unknown[] = []; lease.accounting = event => events.push(event)
  try {
    await expect(service.request(lease, 'task', messages, undefined, new AbortController().signal)).rejects.toMatchObject({ code: 'MODEL_OUTPUT_LIMIT_REQUIRED' })
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ messages })
    expect(requests[0]).not.toHaveProperty('max_tokens')
    expect(events.at(-1)).toMatchObject({ context_tokens: null, capacity_source: { context: 'unknown', output: 'service-default' } })
  } finally { lease.release(); service.close() }
})

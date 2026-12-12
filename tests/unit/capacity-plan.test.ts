import { expect, it } from 'vitest'
import { capacityPlan, inputCapacity, serializedInput } from '../../src/runtime/model/capacity'
import { ModelService } from '../../src/runtime/model/service'
import { ChatAdapter } from '../../src/runtime/model/adapter'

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

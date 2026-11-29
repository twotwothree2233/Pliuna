import { expect, it } from 'vitest'
import { ChatAdapter } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'

const catalogue = (rows: unknown[]) => {
  const adapter = new ChatAdapter(async () => new Response(JSON.stringify({ data: rows }), { headers: { 'content-type': 'application/json' } }))
  return adapter.catalogue({ base_url: 'https://example.test/v1' }, 'synthetic-only', new AbortController().signal)
}
it('uses explicit service fields and reports retrieval source without returning provider payload', async () => {
  const result = await catalogue([{ id: 'wire', context_length: 240000, max_output_tokens: 8192, private_field: 'not-returned' }])
  expect(result).toEqual({ source: 'service', fetched_at: expect.any(String), models: [{ id: 'wire', context_tokens: 240000, max_output_tokens: 8192, conflicts: [] }] })
  expect(Number.isFinite(Date.parse(result.fetched_at))).toBe(true)
})
it('keeps missing values unknown and never infers capacities from model names', async () => {
  expect((await catalogue([{ id: 'model-1000000' }])).models).toEqual([{ id: 'model-1000000', conflicts: [] }])
})
it('rejects conflicting aliases, duplicate-row conflicts, nonnumeric values and accepts independent input/output capacities', async () => {
  const result = await catalogue([
    { id: 'alias', context_length: 240000, context_tokens: 120000, max_output_tokens: 8192 },
    { id: 'duplicate', context_length: 240000 }, { id: 'duplicate', context_length: 120000 },
    { id: 'invalid', context_length: '240000', max_output_tokens: 0 },
    { id: 'relationship', context_length: 1024, max_output_tokens: 2048 }
  ])
  expect(result.models).toEqual([
    { id: 'alias', max_output_tokens: 8192, conflicts: ['context_tokens'] },
    { id: 'duplicate', conflicts: ['context_tokens'] },
    { id: 'invalid', conflicts: ['context_tokens', 'max_output_tokens'] },
    { id: 'relationship', context_tokens: 1024, max_output_tokens: 2048, conflicts: [] }
  ])
})
it('retains compatible ID-only discovery and exact IDs', async () => {
  const adapter = new ChatAdapter(async () => new Response(JSON.stringify({ data: [{ id: 'vendor/exact' }, { id: 'vendor/exact' }] })))
  expect(await adapter.discover({ base_url: 'https://example.test/v1' }, '', new AbortController().signal)).toEqual(['vendor/exact'])
})

it('returns safe discovery and connection errors without a corrective model request', async () => {
  const fetches: string[] = []
  const adapter = new ChatAdapter(async url => {
    fetches.push(String(url))
    return new Response(String(url).endsWith('/models') ? '{"data":[{"id":false,"private":"sentinel"}]}' : '{"private":"sentinel",}')
  })
  const service = new ModelService(adapter)
  try {
    const probe = { type: 'model.probe', operation_id: 'probe', base_url: 'https://example.test/v1', api_key: '', confirm_memory_only: true }
    await expect(service.probe({ ...probe, 'private-field': 'sentinel' })).rejects.toMatchObject({ code: 'INVALID_REQUEST', diagnostic: { layer: 'host_input', issues: [{ code: 'UNKNOWN_FIELDS', path: '' }] } })
    await expect(service.probe(probe)).rejects.toMatchObject({ code: 'INCOMPATIBLE_RESPONSE', formatDiagnostic: { layer: 'host_response', issues: [{ path: '/data/0/id' }] } })
    await expect(adapter.testConnection({ id: 'fixture', base_url: 'https://example.test/v1', wire_model_id: 'model', context_tokens: 10000, compatibility_profile: 'chat-max-tokens' }, '', AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'INCOMPATIBLE_RESPONSE', formatDiagnostic: { layer: 'host_response', issues: [{ code: 'INVALID_JSON', location: { line: 1 } }] } })
    expect(fetches).toEqual(['https://example.test/v1/models', 'https://example.test/v1/chat/completions'])
  } finally { service.close() }
})

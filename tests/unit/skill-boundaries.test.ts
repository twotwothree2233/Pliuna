import { expect, test, vi } from 'vitest'
import { ChatAdapter } from '../../src/runtime/model/adapter'
import { frame } from '../helpers/model-server'
import { summarizeBoundaries, type BoundarySample } from '../../scripts/skill-boundaries'
import { PrefixDiagnostics } from '../../src/runtime/model/prefix-diagnostics'

test('optional transport diagnostics preserve the wire and distinguish a zero from missing usage', async () => {
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  const wires: string[] = []
  try {
    for (const mode of ['0', '1']) {
      vi.stubEnv('PLIUNA_PREFIX_DIAGNOSTICS', mode)
      const adapter = new ChatAdapter(async (_url, options) => {
        wires.push(String(options?.body))
        const usage = { prompt_tokens: 42, completion_tokens: 1, prompt_cache_hit_tokens: 0 }
        const stream = frame({ content: 'ok' }) + frame({}, 'stop') + `data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
      })
      await adapter.complete({ id: 'private-id', base_url: 'https://example.invalid/v1', wire_model_id: 'private-model',
        context_tokens: 48000, compatibility_profile: 'chat-max-tokens' }, 'private-key', [{ role: 'user', content: 'private-question' }], undefined, new AbortController().signal)
    }
    expect(wires[0]).toBe(wires[1])
    expect(log.mock.calls).toEqual([['prefix.request', { sequence: 1, initial: true }], ['prefix.usage', { sequence: 1, input: 42, hit: 0 }]])
  } finally { log.mockRestore(); vi.unstubAllEnvs() }
})

test('diagnoses changes without emitting text, IDs, model names or tool names', () => {
  const tracker = new PrefixDiagnostics()
  const request = (names: string[], text: string, effort = 'low', extra = false) => JSON.stringify({ model: 'private-model', reasoning_effort: effort,
    messages: [{ role: 'system', content: 'private-system' }, { role: 'user', content: JSON.stringify({ delivery_context: { notes: [text] } }) },
      ...(extra ? [{ role: 'user', content: 'private-question' }] : [])], tools: names.map(name => ({ function: { name } })) })
  const first = ['private-1', 'private-2']
  expect(tracker.compare(request(first, 'private'))).toEqual({ initial: true })
  expect(tracker.compare(request([], 'unrelated'), 'other-thread')).toEqual({ initial: true })
  const changed = tracker.compare(request(first.slice().reverse(), 'private-update', 'high'))
  expect(changed).toMatchObject({ firstDifference: 'delivery_context', changedFields: ['notes'], sharedMessages: 1, tools: 'order', effortChanged: true })
  expect(JSON.stringify(changed)).not.toContain('private')
  expect(tracker.compare(request(first, 'private-update', 'high', true))).toMatchObject({ firstDifference: 'append' })
  expect(tracker.compare(request([], 'private-update'))).toMatchObject({ firstDifference: 'removed', tools: 'membership' })
})

function samples(model: string, input: number, rate: number): BoundarySample[] {
  return Array.from({ length: 6 }, (_, pair) => (['split', 'joined'] as const).map(layout => ({ model, input, hit: input * rate, pair, layout, elapsedMs: 100 }))).flat()
}

test('excludes both sides of a large paired deviation while preserving raw metrics and genuine zeros', () => {
  const rows = samples('one', 100, 0)
  rows[1]!.hit = 100
  const report = summarizeBoundaries([...rows, ...samples('two', 1000, 1)])
  expect(report.models[0]!.excluded).toEqual([{ pair: 0, reason: 'paired-rate-outlier' }])
  expect(report.models[0]!.raw.split.zero).toBe(6)
  expect(report.filtered).toEqual({ models: 2, split: 0.5, joined: 0.5 })
  expect(report.sensitivity[0]?.filtered).toEqual({ models: 1, split: 1, joined: 1 })
  expect(report.raw.joined).toBeGreaterThan(0.5)
})

test('does not count missing, malformed or unpaired reports as cold requests', () => {
  const rows = samples('one', 100, 0)
  rows[0]!.hit = null
  rows[2]!.hit = 101
  rows.pop()
  const report = summarizeBoundaries(rows)
  expect(report.models[0]!.excluded).toHaveLength(3)
  expect(report.filtered).toEqual({ models: 0, split: null, joined: null })
})

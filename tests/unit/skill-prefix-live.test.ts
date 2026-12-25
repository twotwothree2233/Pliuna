import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { FileModelStore } from '../../src/main/file-model-store'
import { ChatAdapter, type ChatMessage, type ToolDefinition } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import type { SavedConnection } from '../../src/runtime/model/persistence'
import type { VaultLoad } from '../../src/main/secure-model-store'
import { frame } from '../helpers/model-server'
import { SubmissionFixtureStore } from '../helpers/submission-store'
import { PrefixDiagnostics } from '../../src/runtime/model/prefix-diagnostics'
import { summarizeBoundaries, type BoundarySample } from '../../scripts/skill-boundaries'
import { resumeRouting, routingSchedule, summarizeRouting, routes, type RoutingSample } from '../../scripts/skill-routing'
import { independentSchedule, summarizeIndependent, type IndependentSample } from '../../scripts/skill-independent'

type Payload = { messages: ChatMessage[]; tools: ToolDefinition[] }
const target = 'gpt-6-luna'
const question = '请只用一句话解释矩阵的特征值，不需要生成讲义。'

async function capture(saved?: VaultLoad) {
  const payloads: Payload[] = []
  const adapter = new ChatAdapter(async (_url, options) => {
    payloads.push(JSON.parse(String(options?.body)))
    return new Response(frame({ content: '特征值描述线性变换在特征向量方向的缩放。' }) + frame({}, 'stop') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const models = new ModelService(adapter, undefined, saved ? { load: async () => saved, save: async () => { throw Error('Read only') } } : undefined)
  if (saved) await models.restore()
  else models.configure({ type: 'model.configure', configuration: { id: 'pilot', base_url: 'https://example.invalid/v1', wire_model_id: target,
    context_tokens: 48000, compatibility_profile: 'chat-max-tokens' }, api_key: 'synthetic', confirm_memory_only: true })
  const [model] = models.list() as { id: string }[]
  const root = mkdtempSync(join(tmpdir(), 'pliuna-prefix-'))
  const store = new SubmissionFixtureStore(root, models, { viewReplacement: true, monty: false, skillLoading: 'progressive', contextPolicy:'legacy' })
  try {
    const task_id = store.create('线性代数').task.id
    for (const text of [question, '请用一句话解释矩阵的秩。']) {
      const { request_id } = store.handle({ type: 'request.submit', task_id, model_config_id: model!.id, text, resource_ids: [], import_ids: [],
        learning_workspace: { delivery: 'material' } }) as { request_id: string }
      await vi.waitFor(() => expect(store.handle({ type: 'request.status', task_id, request_id })).toMatchObject({ run_state: 'completed' }))
    }
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
  if (payloads.length !== 2 || payloads[0]!.messages.length !== 4 || payloads[1]!.messages.length !== 5 ||
    !payloads[1]!.messages[2]!.content?.startsWith('{"conversation_index":')) throw Error('Unexpected context shape')
  return { base: payloads[0]!, history: payloads[1]!.messages[2]! }
}

function variants({ base, history }: Awaited<ReturnType<typeof capture>>, trial?: number) {
  const tag = trial === undefined ? '' : `Trial ${trial}. `
  const change = (edit: (body: Payload) => void) => {
    const body = structuredClone(base)
    edit(body)
    return body
  }
  return {
    exact: base,
    question: change(body => { body.messages.at(-1)!.content = tag + '一句话说明矩阵的秩，不需要生成讲义。' }),
    request: change(body => {
      const origin = JSON.parse(body.messages[2]!.content!)
      origin.current_input.request_id = crypto.randomUUID()
      body.messages[2]!.content = JSON.stringify(origin)
    }),
    message: change(body => {
      const origin = JSON.parse(body.messages[2]!.content!)
      origin.current_input.message_id = crypto.randomUUID()
      body.messages[2]!.content = JSON.stringify(origin)
    }),
    history: change(body => {
      const data = JSON.parse(history.content!)
      if (tag) for (const item of data.conversation_index.items) item.message_id = crypto.randomUUID()
      body.messages.splice(2, 0, { ...history, content: JSON.stringify(data) })
    }),
    delivery: change(body => {
      const data = JSON.parse(body.messages[1]!.content!)
      data.delivery_context = { ...data.delivery_context, notes: [{ id: tag || 'example', text: '矩阵复习' }] }
      body.messages[1]!.content = JSON.stringify(data)
    }),
    system: change(body => { body.messages[0]!.content = tag + 'Use concise language. ' + body.messages[0]!.content }),
    lastTool: change(body => { body.tools.at(-1)!.function.description += ' Follow the schema.' }),
    firstTool: change(body => { body.tools[0]!.function.description = tag + 'Follow the schema. ' + body.tools[0]!.function.description }),
  }
}

function shared(left: unknown, right: unknown) {
  const first = Buffer.from(JSON.stringify(left)), second = Buffer.from(JSON.stringify(right))
  let offset = 0
  while (offset < first.length && first[offset] === second[offset]) offset++
  return offset
}

function paired(base: Payload) {
  const questions = ['请用一句话说明什么是单位矩阵。', '请用一句话解释线性无关。', '请用一句话说明什么是方阵。', '请用一句话解释矩阵转置。']
  const orders = [['normal', 'without', 'tail'], ['without', 'tail', 'normal'], ['tail', 'normal', 'without'], ['normal', 'tail', 'without']]
  return questions.flatMap((text, pair) => {
    const current_input = { request_id: crypto.randomUUID(), message_id: crypto.randomUUID() }
    return orders[pair]!.map(label => {
      const body = structuredClone(base)
      const metadata = body.messages[2]!
      const data = JSON.parse(metadata.content!)
      if (label === 'normal') data.current_input = current_input
      else delete data.current_input
      metadata.content = JSON.stringify(data)
      body.messages[3]!.content = text
      if (label === 'tail') body.messages.push({ role: 'user', content: JSON.stringify({ current_input }) })
      return { label, pair, body }
    })
  })
}

test('prefix probes change only the intended message or tool', async () => {
  const probes = variants(await capture())
  for (const [label, body] of Object.entries(probes)) {
    const changed = (['messages', 'tools'] as const).filter(key => JSON.stringify(body[key]) !== JSON.stringify(probes.exact[key]))
    expect(changed).toEqual(label === 'exact' ? [] : [label.endsWith('Tool') ? 'tools' : 'messages'])
  }
  expect(new Set(Object.values(probes).map(body => JSON.stringify(body))).size).toBe(Object.keys(probes).length)
  const pairs = paired(probes.exact)
  expect(pairs).toHaveLength(12)
  for (const probe of pairs) {
    const metadata = probe.body.messages.filter(message => message.content?.startsWith('{')).map(message => JSON.parse(message.content!))
    const identities = metadata.flatMap(data => data.current_input ? [data.current_input] : [])
    expect(identities).toHaveLength(probe.label === 'without' ? 0 : 1)
    if (identities.length) expect(identities[0]).toEqual({ request_id: expect.any(String), message_id: expect.any(String) })
    expect(probe.body.tools).toEqual(probes.exact.tools)
  }
})

function boundaryPair(base: Payload, subject: string) {
  const split = structuredClone(base)
  const data = JSON.parse(split.messages[1]!.content!)
  data.delivery_context.notes = [{ id: crypto.randomUUID(), text: `复习主题：${subject}`, color: 'y', category: 'key point' }]
  split.messages[1]!.content = JSON.stringify(data) + '\n'
  const metadata = JSON.parse(split.messages[2]!.content!)
  metadata.current_input = { request_id: crypto.randomUUID(), message_id: crypto.randomUUID() }
  split.messages[2]!.content = JSON.stringify(metadata)
  split.messages[3]!.content = `请用一句话解释${subject}，仅用文字回答。`
  const joined = structuredClone(split)
  joined.messages[1]!.content += joined.messages.splice(2, 1)[0]!.content!
  return { split, joined }
}

test('boundary pairs preserve text, roles, settings and tools apart from a user boundary', async () => {
  const { split, joined } = boundaryPair((await capture()).base, '特征值')
  expect(split.messages.map(item => item.role)).toEqual(['system', 'user', 'user', 'user'])
  expect(joined.messages.map(item => item.role)).toEqual(['system', 'user', 'user'])
  const flat = (body: Payload) => ({ ...body, messages: body.messages.map(item => item.content).join('') })
  expect(flat(split)).toEqual(flat(joined))
})

function channel() {
  const profile = process.env.PLIUNA_MODEL_PROFILE
  if (!profile) throw Error('Missing profile')
  const saved = new FileModelStore(profile).load()
  const original = saved.records[0] as SavedConnection | undefined
  if (saved.error || saved.records.length !== 1 || !original?.key || original.configuration.protocol === 'anthropic') throw Error('Requires one chat channel')
  const baseline = original.configuration.wire_model_id
  const models = [...new Set([baseline, ...(process.env.PLIUNA_BOUNDARY_MODELS ?? 'gpt-6-luna,hy4-flash,muse-ember-1.1,subq-savant-1.4-free').split(',').map(name => name.trim()).filter(Boolean)])]
  return { saved, original, baseline, models, key: original.key }
}

test('routing balances positions and isolates agent, session and per-call keys', () => {
  const schedule = routingSchedule(3).flat()
  for (const [index, route] of routes.entries()) {
    const group = schedule.filter(item => item.route === route)
    expect(new Set(group.map(item => item.key).filter(Boolean)).size).toBe([0, 2, 1, 8][index])
    for (const position of [0, 1, 2, 3]) expect(group.filter(item => item.position === position)).toHaveLength(2)
  }
  const samples = schedule.map(({ pair, route, position }) => ({ pair, route, position, model: 'fixture', input: 100, hit: 0,
    output: 2, status: route === 'random' ? 400 : 200, keyRejected: route === 'random', elapsedMs: 10, direct: true }))
  const summary = summarizeRouting(samples)
  expect(summary.comparisons[0]!.raw).toMatchObject({ models: 1, split: 0, joined: 0 })
  expect(summary.comparisons[2]!.raw.models).toBe(0)
  expect(summary.models[0]!.stats[3]).toMatchObject({ rejected: 8, rate: null })
})

test('routing resumes only complete model sequences and rejects mixed schedules', () => {
  const models = ['first', 'second']
  const rows = models.flatMap((model, offset) => routingSchedule(offset).flat().map(({ pair, route, position }) => ({
    model, pair, route, position, input: 100, hit: 0, output: 2, status: 200, keyRejected: false, elapsedMs: 10, direct: true,
  })))
  expect(resumeRouting(models, rows.slice(0, 34))).toEqual({ completed: 1, samples: rows.slice(0, 32) })
  expect(() => resumeRouting(models, rows.slice(1))).toThrow(/order/)
  expect(() => resumeRouting(models, [...rows, rows[0]!])).toThrow(/Extra/)
  const rejected = rows.slice(0, 32).filter(row => row.route === 'none' || (row.pair === 0 && row.position === 1))
  rejected[1]!.status = 422
  rejected[1]!.keyRejected = true
  expect(resumeRouting(models, rejected).completed).toBe(1)
})

test('independent waves balance question slots and positions without replays', () => {
  for (const seed of [0, 1, 2]) {
    const waves = independentSchedule(seed)
    const steps = waves.flat()
    expect(new Set(steps.map(step => step.subject)).size).toBe(18)
    for (const route of ['none', 'session', 'agent']) {
      expect(new Set(steps.filter(step => step.route === route).map(step => step.key).filter(Boolean)).size)
        .toBe(route === 'none' ? 0 : route === 'session' ? 2 : 1)
      for (const wave of waves) {
        const group = wave.filter(step => step.route === route)
        for (const field of ['topic', 'position', 'pair'] as const) expect(new Set(group.map(step => step[field])).size).toBe(3)
      }
    }
    const summary = summarizeIndependent(steps.map(step => ({ ...step, model: 'fixture', startedMs: 0, status: 200, input: 100, hit: 0,
      output: 3, elapsedMs: 20, firstTextMs: step.wave ? 10 : null, direct: !!step.wave, keyRejected: false })))
    expect(summary.comparisons).toHaveLength(2)
    expect(summary.macro[0]).toMatchObject({ sent: 6, direct: 3, meanMedianFirstTextMs: 10, meanMedianElapsedMs: 20, waveRates: [0, 0] })
    expect(summary.models[0]!.stats[0]).toMatchObject({ visible: 3, direct: 3, medianFirstTextMs: 10, zero: 6 })
  }
})

test.skipIf(!process.env.PLIUNA_INDEPENDENT_REPORT)('recompute a completed independent experiment offline', () => {
  const source = process.env.PLIUNA_INDEPENDENT_REPORT!
  if (!/^skill-independent-[a-zA-Z0-9]+$/.test(source)) throw Error('Invalid report name')
  const directory = join('test-results', source)
  const { models, seed } = JSON.parse(readFileSync(join(directory, 'run.json'), 'utf8')) as { models: string[]; seed: number }
  const rows: IndependentSample[] = readFileSync(join(directory, 'samples.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const rejected = new Set<string>()
  let index = 0
  for (const wave of [0, 1]) {
    for (const [offset, model] of models.entries()) {
      for (const { pair, position, topic, route } of independentSchedule(seed + offset)[wave]!) {
        if (route !== 'none' && rejected.has(model)) continue
        const row = rows[index++]!
        expect(row).toMatchObject({ model, wave, pair, position, topic, route })
        if (row.keyRejected) rejected.add(model)
        else expect(row.status).toBe(200)
      }
    }
  }
  expect(index).toBe(rows.length)
  const report = summarizeIndependent(rows)
  writeFileSync(join(directory, 'summary.json'), JSON.stringify(report, null, 2))
  console.info(report.macro)
})

test.skipIf(process.env.PLIUNA_SKILL_LIVE !== 'paid-independent')('serial independent cache reuse across waves', async () => {
  const { saved, original, baseline, models, key } = channel()
  const seed = Math.floor(Math.random() * 3)
  const schedules = models.map((_, offset) => independentSchedule(seed + offset))
  const samples: IndependentSample[] = []
  const rejected = new Set<string>()
  mkdirSync('test-results', { recursive: true })
  const directory = mkdtempSync('test-results/skill-independent-')
  writeFileSync(join(directory, 'run.json'), JSON.stringify({ models, seed }))
  console.info(directory, models, seed)
  for (const wave of [0, 1]) {
    for (const [offset, model] of models.entries()) {
      const configuration = model === baseline ? original.configuration : { ...original.configuration, metadata: undefined, display_name: model, wire_model_id: model }
      const { base } = await capture({ ...saved, records: [{ key, revision: original.revision, protocol: original.protocol, configuration, roles: [] }] })
      for (const { pair, position, topic, route, subject, key: cacheKey } of schedules[offset]![wave]!) {
        if (cacheKey && rejected.has(model)) continue
        const body = boundaryPair(base, subject).split
        const wire = JSON.stringify(body)
        let sent = false, status = 0, keyRejected = false
        const adapter = new ChatAdapter(async (url, options) => {
          if (sent || options?.body !== wire || JSON.parse(wire).model !== model) throw Error('Wire mismatch')
          sent = true
          const response = await fetch(url, { ...options, body: cacheKey ? JSON.stringify({ ...body, prompt_cache_key: cacheKey }) : wire })
          status = response.status
          if (cacheKey && [400, 422].includes(status)) keyRejected = /prompt_cache_key/i.test(await response.clone().text())
          return response
        })
        const startedMs = Date.now(), start = performance.now()
        let firstTextMs: number | null = null
        let result: Awaited<ReturnType<ChatAdapter['complete']>> | undefined
        try {
          result = await adapter.complete(configuration, key, body.messages, body.tools, AbortSignal.timeout(120000), text => {
            if (firstTextMs === null && text.trim()) firstTextMs = Math.round(performance.now() - start)
          }, 'individual-receipts')
        } catch (error) {
          if (keyRejected) rejected.add(model)
          else throw error
        } finally {
          const row = { model, wave, pair, position, topic, route, startedMs, firstTextMs, status, keyRejected,
            elapsedMs: Math.round(performance.now() - start), input: result?.usage?.prompt_tokens ?? null,
            hit: result?.usage?.cached_prompt_tokens ?? null, output: result?.usage?.completion_tokens ?? null,
            direct: !!result?.text.trim() && !result.calls.length }
          samples.push(row)
          appendFileSync(join(directory, 'samples.jsonl'), JSON.stringify(row) + '\n')
        }
      }
      writeFileSync(join(directory, 'summary.json'), JSON.stringify(summarizeIndependent(samples), null, 2))
      console.info('wave', wave + 1, model, samples.length)
    }
  }
}, 21000000)

test.skipIf(process.env.PLIUNA_SKILL_LIVE !== 'paid-routing')('serial cache routing and compatibility', async () => {
  const { saved, original, baseline, models, key } = channel()
  const subjects = ['单位矩阵', '方阵', '矩阵转置', '矩阵的秩', '特征向量', '线性无关', '对称矩阵', '正交矩阵']
  const source = process.env.PLIUNA_ROUTING_RESUME
  if (source && !/^skill-routing-[a-zA-Z0-9]+$/.test(source)) throw Error('Invalid checkpoint name')
  const previous: RoutingSample[] = source ? readFileSync(join('test-results', source, 'samples.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  const { completed, samples } = resumeRouting(models, previous)
  mkdirSync('test-results', { recursive: true })
  const directory = mkdtempSync('test-results/skill-routing-')
  const metadata = { source, models, completed, reused: samples.length, interrupted: previous.length - samples.length }
  writeFileSync(join(directory, 'run.json'), JSON.stringify(metadata))
  writeFileSync(join(directory, 'samples.jsonl'), samples.map(row => JSON.stringify(row) + '\n').join(''))
  console.info(directory, metadata)
  for (const [offset, model] of models.entries()) {
    if (offset < completed) continue
    const configuration = model === baseline ? original.configuration : { ...original.configuration, metadata: undefined, display_name: model, wire_model_id: model }
    const { base } = await capture({ ...saved, records: [{ key, revision: original.revision, protocol: original.protocol, configuration, roles: [] }] })
    let unsupported = false
    for (const batch of routingSchedule(offset)) {
      const body = boundaryPair(base, subjects[batch[0]!.pair]!).split
      const wire = JSON.stringify(body)
      for (const { pair, route, position, key: cacheKey } of batch) {
        if (unsupported && cacheKey) continue
        let status = 0, keyRejected = false, sent = false
        const adapter = new ChatAdapter(async (url, options) => {
          if (sent || options?.body !== wire || JSON.parse(wire).model !== model) throw Error('Wire mismatch')
          sent = true
          const response = await fetch(url, { ...options, body: cacheKey ? JSON.stringify({ ...body, prompt_cache_key: cacheKey }) : wire })
          status = response.status
          if (cacheKey && [400, 422].includes(status)) keyRejected = /prompt_cache_key/i.test(await response.clone().text())
          return response
        })
        const start = performance.now()
        let result: Awaited<ReturnType<ChatAdapter['complete']>> | undefined
        try {
          result = await adapter.complete(configuration, key, body.messages, body.tools, AbortSignal.timeout(120000), undefined, 'individual-receipts')
        } catch (error) {
          if (keyRejected) unsupported = true
          else throw error
        } finally {
          const row = { model, pair, route, position, status, keyRejected, elapsedMs: Math.round(performance.now() - start),
            input: result?.usage?.prompt_tokens ?? null, hit: result?.usage?.cached_prompt_tokens ?? null, output: result?.usage?.completion_tokens ?? null,
            direct: !!result?.text.trim() && !result.calls.length }
          samples.push(row)
          appendFileSync(join(directory, 'samples.jsonl'), JSON.stringify(row) + '\n')
        }
      }
      console.info(model, 'batch', batch[0]!.pair + 1, '/', subjects.length)
    }
    const summary = summarizeRouting(samples)
    writeFileSync(join(directory, 'summary.json'), JSON.stringify(summary, null, 2))
    console.info(model, summary.models.at(-1)?.stats.map(item => [item.route, item.success, item.rate]))
  }
}, 21000000)

test.skipIf(process.env.PLIUNA_SKILL_LIVE !== 'paid-boundaries')('serial multi-model message boundary comparison', async () => {
  const { saved, original, baseline, models, key } = channel()
  const subjects = ['矩阵的特征值', '方阵', '矩阵的秩', '线性无关', '单位矩阵', '矩阵转置', '对称矩阵']
  const samples: BoundarySample[] = []
  mkdirSync('test-results', { recursive: true })
  const directory = mkdtempSync('test-results/skill-boundaries-')
  console.info(directory)
  for (const [position, model] of models.entries()) {
    const configuration = model === baseline ? original.configuration : { ...original.configuration, metadata: undefined, display_name: model, wire_model_id: model }
    const { base } = await capture({ ...saved, records: [{ key: original.key, revision: original.revision, protocol: original.protocol, configuration, roles: [] }] })
    const diagnostics = new PrefixDiagnostics()
    for (const [index, subject] of subjects.entries()) {
      const bodies = boundaryPair(base, subject)
      const order: BoundarySample['layout'][] = (position + index) % 2 ? ['joined', 'split'] : ['split', 'joined']
      for (const layout of order) {
        const body = bodies[layout], wire = JSON.stringify(body)
        const trace = diagnostics.compare(wire)
        let sent = false
        const adapter = new ChatAdapter(async (url, options) => {
          if (sent || options?.body !== wire || JSON.parse(wire).model !== model) throw Error('Wire mismatch')
          sent = true
          return fetch(url, options)
        })
        const start = performance.now()
        const result = await adapter.complete(configuration, key, body.messages, body.tools, AbortSignal.timeout(120000), undefined, 'individual-receipts')
        const row = { model, pair: index - 1, layout, first: layout === order[0], trace, bytes: Buffer.byteLength(wire),
          input: result.usage?.prompt_tokens ?? null, hit: result.usage?.cached_prompt_tokens ?? null, output: result.usage?.completion_tokens,
          elapsedMs: Math.round(performance.now() - start), direct: result.calls.length === 0 && !!result.text.trim() }
        samples.push(row)
        appendFileSync(join(directory, 'samples.jsonl'), JSON.stringify(row) + '\n')
      }
    }
    const summary = summarizeBoundaries(samples)
    writeFileSync(join(directory, 'summary.json'), JSON.stringify(summary, null, 2))
    console.info(model, summary.models.at(-1)?.filtered.count, summary.filtered)
  }
}, 9000000)

test.skipIf(process.env.PLIUNA_SKILL_LIVE !== 'paid-prefix')('serial first-dispatch prefix attribution', async () => {
  const profile = process.env.PLIUNA_MODEL_PROFILE
  if (!profile) throw Error('Missing profile')
  const saved = new FileModelStore(profile).load()
  const original = saved.records[0] as SavedConnection | undefined
  if (saved.error || saved.records.length !== 1 || !original?.key || original.configuration.protocol === 'anthropic') throw Error('Requires one configured chat channel')
  const configuration = { ...original.configuration, metadata: undefined, display_name: target, wire_model_id: target }
  const fixture = await capture({ ...saved, records: [{ key: original.key, revision: original.revision, protocol: original.protocol, configuration, roles: [] }] })
  const fresh = process.env.PLIUNA_PREFIX_FRESH === '1'
  const order: (keyof ReturnType<typeof variants>)[] = fresh ? [
    'exact', 'exact', 'history', 'request', 'delivery', 'question', 'message', 'firstTool', 'system',
    'exact', 'message', 'question', 'system', 'delivery', 'firstTool', 'request', 'history',
    'exact', 'delivery', 'firstTool', 'history', 'message', 'system', 'question', 'request', 'exact',
  ] : ['exact', 'exact', 'exact', 'question', 'request', 'history', 'delivery', 'exact', 'lastTool', 'firstTool', 'system', 'exact',
    'system', 'firstTool', 'lastTool', 'exact', 'delivery', 'history', 'request', 'question', 'exact']
  mkdirSync('test-results', { recursive: true })
  const report = join(mkdtempSync('test-results/skill-prefix-'), 'samples.jsonl')
  console.info(report)
  const groups = new Map<string, number>()
  const started = performance.now()
  const fixed = variants(fixture)
  const control = { label: 'exact', body: fixed.exact, pair: undefined }
  const schedule = process.env.PLIUNA_PREFIX_PAIRS === '1' ? [control, control, ...paired(fixed.exact), control]
    : order.map((label, index) => ({ label, body: (fresh ? variants(fixture, index) : fixed)[label], pair: undefined }))
  for (const [index, { label, pair, body }] of schedule.entries()) {
    const start = performance.now()
    let fingerprint: number | null = null, requests = 0
    const adapter = new ChatAdapter(async (url, options) => {
      if (++requests !== 1 || options?.body !== JSON.stringify(body)) throw Error('Wire mismatch')
      const response = await fetch(url, options)
      if (!response.ok) { await response.body?.cancel(); throw Error('HTTP ' + response.status) }
      const text = await response.text()
      for (const line of text.split('\n')) {
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data.startsWith('{')) continue
        const value = JSON.parse(data).system_fingerprint
        if (typeof value === 'string' && value) {
          if (!groups.has(value)) groups.set(value, groups.size + 1)
          fingerprint = groups.get(value)!
          break
        }
      }
      return new Response(text, { headers: { 'content-type': 'text/event-stream' } })
    })
    const { usage } = await adapter.complete(configuration, original.key, body.messages, body.tools, AbortSignal.timeout(120000))
    const row = { index, label, fresh, pair, startMs: Math.round(start - started), elapsedMs: Math.round(performance.now() - start), fingerprint,
      messagePrefix: shared(body.messages, fixed.exact.messages), toolPrefix: shared(body.tools, fixed.exact.tools),
      bytes: Buffer.byteLength(JSON.stringify(body)), input: usage?.prompt_tokens, output: usage?.completion_tokens, hit: usage?.cached_prompt_tokens ?? null }
    appendFileSync(report, JSON.stringify(row) + '\n')
    console.info(index, label, row.hit, row.input)
    if (row.hit === null) throw Error('Missing cache usage')
  }
}, 2600000)

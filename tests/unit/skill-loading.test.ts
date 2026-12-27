import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { ChatAdapter, type ChatMessage, type ToolDefinition } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import { continuousCapacity } from '../../src/runtime/model/capacity'
import { skillPlan, skillPolicyKey, type SkillPolicy } from '../../src/runtime/skills/registry'
import type { HarnessKernel } from '../../src/runtime/harness/kernel'
import type { SegmentLedger } from '../../src/runtime/harness/segments'
import type Database from 'better-sqlite3'
import { runtimeFeatures } from '../../src/runtime/features'
import { SubmissionFixtureStore } from '../helpers/submission-store'
import { frame } from '../helpers/model-server'
import type { BankPage } from '../../src/shared/learning-practice'
import { noteLocation } from '../../src/shared/note-citations'
import { studySectionKey } from '../../src/shared/formatted-content'
import type { StudyTarget } from '../../src/shared/study-home'
import type { SkillRef, SkillPage } from '../../src/shared/skill-package'

type Wire = { messages: ChatMessage[]; tools: ToolDefinition[] }
type Action = { name: string; args: object }
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const names = (body: Wire) => body.tools.map(tool => tool.function.name)
const measure = (body: Wire) => ({
  count: body.tools.length, tools: bytes(body.tools), wire: bytes(body),
  rules: body.messages.filter(message => message.role === 'system').reduce((sum, message) => sum + bytes(message), 0),
  results: body.messages.filter(message => message.role === 'tool').reduce((sum, message) => sum + bytes(message), 0),
})

type Step = Action[] | ((body: Wire) => Action[] | Response | undefined | Promise<Action[] | undefined>)
function fixture(actions: Step[] = [], skillLoading: SkillPolicy = 'legacy', contextTokens = 48000, continuous = false) {
  const bodies: Wire[] = []
  const adapter = new ChatAdapter(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)))
    const step = actions.shift(), round = bodies.length
    const batch = typeof step === 'function' ? await step(bodies.at(-1)!) : step
    if (batch instanceof Response) return batch
    const delta = batch ? { tool_calls: batch.map(({ name, args }, index) => ({ index, id: `call-${round}-${index}`,
      type: 'function', function: { name, arguments: JSON.stringify(args) } })) } : { content: '完成' }
    return new Response(frame(delta) + frame({}, batch ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const root = mkdtempSync(join(tmpdir(), 'pliuna-skill-pilot-'))
  function open(policy: SkillPolicy) {
    const models = new ModelService(adapter)
    models.configure({ type: 'model.configure', configuration: { id: 'pilot', base_url: 'https://example.invalid/v1', wire_model_id: 'fixture',
      context_tokens: contextTokens, compatibility_profile: 'chat-max-tokens' }, api_key: 'synthetic', confirm_memory_only: true })
    return new SubmissionFixtureStore(root, models, { viewReplacement: true, monty: false, skillLoading: policy, contextPolicy: continuous ? 'continuous' : 'legacy' })
  }
  let store = open(skillLoading)
  cleanup.push(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const task = store.create('线性代数').task.id
  const submit = (owner: string, text: string, workspace: object = {}, resource_ids: string[] = []) => store.handle({ type: 'request.submit', task_id: owner, text, model_config_id: 'pilot', resource_ids, import_ids: [],
    learning_workspace: { delivery: 'material', ...workspace } }) as { request_id: string; run_id: string }
  const status = (owner: string, request_id: string) => store.handle({ type: 'request.status', task_id: owner, request_id }) as { run_state: string }
  async function ask(workspace: object = {}, restart: boolean | 'activate_skill' | 'create_quiz' | 'create_flashcard' | 'create_study_plan' | 'publish_learning_pages' = false, text = '解释特征值', resourceIds: string[] = []) {
    const internals = store as unknown as { db: Database.Database; learningHarness: { kernel: HarnessKernel } }
    if (restart) {
      const kernel = internals.learningHarness.kernel, settle = kernel.settleCall.bind(kernel)
      vi.spyOn(kernel, 'settleCall').mockImplementation((...args) => {
        if (args[2].tool === (restart === true ? 'load_skill' : restart) && args[2].status === 'ok') store.close()
        else settle(...args)
      })
    }
    const request = submit(task, text, workspace, resourceIds)
    if (restart) {
      await vi.waitFor(() => expect(internals.db.open).toBe(false))
      store = open('legacy')
    }
    await vi.waitFor(() => expect(store.handle({ type: 'request.status', task_id: task, request_id: request.request_id })).toMatchObject({ run_state: 'completed' }), { timeout: 4000 })
    return bodies
  }
  const bindings = (pattern: string) => (store as unknown as { db: Database.Database }).db.prepare('SELECT body_json FROM harness_bindings WHERE binding_key LIKE ?').pluck().all(pattern) as string[]
  const reopen = (policy: SkillPolicy, window = contextTokens) => { store.close(); contextTokens = window; store = open(policy) }
  return { ask, bodies, bindings, task, submit, status, store: () => store, reopen }
}

const query = { name: 'read_learning_practice', args: { section: 'mistakes' } }
const countMistakes = { name: 'read_review_counts', args: { domain: 'mistakes' } }
const load = { name: 'load_skill', args: { id: 'builtin:practice' } }
const resources = 'builtin:resources'
const combined = { name: 'load_skill', args: { ...load.args, also: [resources] } }
const list = { name: 'list_request_materials', args: {} }
const read = 'read_request_material'
const reference = { name: 'read_skill_resource', args: { ...load.args, path: 'references/records.md' } }
const lastResult = (body: Wire) => JSON.parse(body.messages.at(-1)!.content!)
const methodInput = { skill: { name: 'demo', instructions: 'Ask one question.' } }
const practiceGroups = (...groups: string[]) => ({ name: 'load_skill', args: { ...load.args, groups } })
const item = { label: '第一题', question: '1+1=?', choices: ['1', '2'], correct_choice: 1, solution: 'private-solution' }
const createQuiz = { name: 'create_quiz', args: { title: '加法', questions: [item] } }
const finishQuiz = { ...createQuiz, args: { ...createQuiz.args, after: 'finish' } }
const analytics = { name: 'read_practice_stats', args: {} }

const domain = (id: string, ...groups: string[]) => ({ name: 'load_skill', args: { id: `builtin:${id}`, groups } })
const publishLesson = { name: 'publish_learning_material', args: { title: '矩阵', text: '## 特征值\n\n原始内容' } }
const goal = { name: 'read_study_goal', args: {} }

const deliveries = (body: Wire) => JSON.parse(body.messages.find(message => message.content?.startsWith('{"historical_deliveries":'))?.content ?? '{}').historical_deliveries ?? []

test('M8.3 resumes confirmed quiz and plan identities after restart, without transferring write authority', async () => {
  const steps: Step[] = [[{ ...createQuiz, args: { ...createQuiz.args, after:'continue' } }], [domain('study-plan','authoring')],
    [goal], body => [{ name:'create_study_plan', args:{ date:lastResult(body).data.today, title:'PRIVATE_PLAN' } }]]
  const session = fixture(steps,'progressive',48000,true)
  const bodies = await session.ask({ generate_quiz:true }, 'create_study_plan', '出题并安排复习')
  session.reopen('progressive')
  await session.ask({},false,'继续')
  const next = bodies.at(-1)!
  expect(deliveries(next)).toMatchObject([{ status:'confirmed', results:[{ kind:'quiz', id:expect.any(String), revision:1,
    document_id:expect.any(String), version:expect.any(String) }, { kind:'study-plan', id:expect.any(String), revision:1 }] }])
  expect(names(next)).toEqual(expect.arrayContaining(['read_quiz','list_study_plans','load_skill']))
  expect(names(next)).not.toContain('create_study_plan')
  expect(names(next)).not.toContain('create_quiz')
  expect(JSON.stringify(next.messages)).not.toMatch(/PRIVATE_PLAN|private-solution|correct_choice|quiz_delivery/)
  const { id, revision } = deliveries(next)[0].results[0]
  steps.push([practiceGroups('authoring')], [{ name:'update_quiz', args:{ id, revision, title:'修订', questions:[{ ...item, question:'1 × 2 = ?' }] } }])
  await session.ask({},false,'修改上一份测验')
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ status:'ok', data:{ id, revision:2 } })
  await session.ask()
  expect(deliveries(bodies.at(-1)!)[1].results).toMatchObject([{ kind:'quiz', id, revision:2 }])
})

function manager(session: ReturnType<typeof fixture>) {
  const { workspace_generation } = stamp(session)
  const call = (action: string, fields: object = {}) => session.store().handle({ type: `host.skills.${action}`, ...fields })
  const write = (action: string, fields: object) => call(action, { operation_id: crypto.randomUUID(), workspace_generation, ...fields }) as SkillRef
  const save = (fields: object = {}) => write('save', { name: 'deep-read', description: '精读', instructions: 'PRIVATE_METHOD', ...fields })
  return { call, write, save, list: (fields: object = {}) => call('list', fields) as SkillPage }
}

const activate = { name: 'activate_skill', args: { name: 'deep-read' } }

test('automatic invocation is opt-in, separate from enablement and enforced at admission', async () => {
  const session = fixture(), catalog = manager(session)
  const ref = catalog.save()
  expect(catalog.call('get', ref)).toMatchObject({ trigger: 'manual' })
  expect(() => catalog.save({ name: 'other', trigger: 'bad' })).toThrow()
  expect(() => catalog.save({ name: 'other', migrate: true, trigger: 'auto' })).toThrow()
  await session.ask()
  expect(names(session.bodies[0]!)).not.toContain('activate_skill')
  const auto = catalog.save({ id: ref.id, expected_revision: ref.revision, trigger: 'auto' })
  await expect(session.ask({ skill_refs: [auto] })).rejects.toMatchObject({ code: 'SKILL_UNAVAILABLE' })
  const off = catalog.write('set_enabled', { id: ref.id, expected_revision: auto.revision, enabled: false })
  await session.ask()
  expect(JSON.stringify(session.bodies.at(-1))).not.toMatch(/deep-read|activate_skill/)
  const on = catalog.write('set_enabled', { id: ref.id, expected_revision: off.revision, enabled: true })
  expect(catalog.list({ source: 'user' }).items).toMatchObject([{ trigger: 'auto', enabled: true }])
  const both = catalog.save({ id: ref.id, expected_revision: on.revision, trigger: 'both' })
  await session.ask({ skill_refs: [both] })
  expect(names(session.bodies.at(-1)!)).not.toContain('activate_skill')
  await session.ask({ skill_refs: [{ id: 'builtin:socratic', revision: 1 }] })
  expect(JSON.stringify(session.bodies.at(-1))).not.toMatch(/deep-read|activate_skill|PRIVATE_METHOD/)
})

for (const policy of ['legacy', 'progressive'] as const) test(`auto activation discloses only approved metadata then one method (${policy})`, async () => {
  const session = fixture([[activate]], policy, 48000, policy === 'progressive'), catalog = manager(session)
  catalog.save({ trigger: 'auto', manifest: { name: 'original', 'allowed-tools': 'NO_PERMISSION' } })
  catalog.save({ name: 'private', description: 'HIDDEN_DESCRIPTION', instructions: 'OTHER_METHOD' })
  const bodies = await session.ask({ delivery: 'sidebar' }, policy === 'progressive' ? 'activate_skill' : false, '精读这段话')
  expect(names(bodies[0]!)).toContain('activate_skill')
  expect(JSON.stringify(bodies[0])).toContain('精读')
  expect(JSON.stringify(bodies[0])).toContain('deep-read')
  expect(JSON.stringify(bodies[0])).not.toContain('PRIVATE_METHOD')
  expect(JSON.stringify(bodies)).not.toMatch(/HIDDEN_DESCRIPTION|OTHER_METHOD|NO_PERMISSION/)
  expect(names(bodies[1]!)).not.toContain('activate_skill')
  expect(bodies[1]!.messages.filter(message => message.content?.includes('PRIVATE_METHOD')).map(message => message.role)).toEqual(['user'])
  const messages = bodies[1]!.messages
  const anchors = messages.filter(message => message.content?.startsWith('{"current_input":'))
  expect(anchors).toHaveLength(1)
  expect(messages[messages.indexOf(anchors[0]!) + (policy === 'progressive' ? -1 : 1)]).toMatchObject({ role: 'user', content: '精读这段话' })
  const history = session.store().handle({ type: 'host.messages.page', task_id: session.task })
  expect(history).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ role: 'assistant', automatic_skill: { name: 'deep-read', files: 0 } })]) })
  expect(JSON.stringify(history)).not.toContain('PRIVATE_METHOD')
  await session.ask()
  expect(JSON.stringify(bodies.at(-1))).not.toContain('PRIVATE_METHOD')
  expect(session.bindings('auto-skill:v1')).toHaveLength(1)
})

test('automatic discovery pages the directory without exposing instructions or other skills', async () => {
  const session = fixture([[{ name: 'list_user_skills', args: { offset: 4 } }], [activate]]), catalog = manager(session)
  for (let index = 0; index < 4; index++) catalog.save({ name: `another-${index}`, trigger: 'both', instructions: 'OTHER_BODY' })
  catalog.save({ trigger: 'both', description: '精读'.repeat(300) + 'END_OF_DESCRIPTION' })
  const bodies = await session.ask()
  expect(JSON.stringify(bodies[0])).not.toContain('deep-read')
  expect(lastResult(bodies[1]!)).toMatchObject({ data: { items: [{ name: 'deep-read', description: expect.stringContaining('END_OF_DESCRIPTION') }], next_offset: null } })
  expect(JSON.stringify(bodies[1])).not.toContain('PRIVATE_METHOD')
  expect(JSON.stringify(bodies[2])).toContain('PRIVATE_METHOD')
  expect(JSON.stringify(bodies)).not.toContain('OTHER_BODY')
})

test('automatic activation rejects mixed batches, unapproved names and changed candidates', async () => {
  const actions: Step[] = [], session = fixture(actions), catalog = manager(session)
  const ref = catalog.save({ trigger: 'both' })
  catalog.save({ name: 'private' })
  actions.push([activate, publishLesson], [{ name: 'activate_skill', args: { name: 'private' } }], () => {
    catalog.save({ id: ref.id, expected_revision: ref.revision, trigger: 'both', instructions: 'REPLACED' })
    return [activate]
  })
  await session.ask()
  expect(session.bindings('auto-skill:v1')).toEqual([])
  expect(JSON.stringify(session.bodies)).not.toMatch(/PRIVATE_METHOD|REPLACED/)
  expect(session.store().handle({ type: 'host.learning.materials', task_id: session.task })).toMatchObject({ materials: [] })
})

test('a repeated activation cannot smuggle a publication into the same batch', async () => {
  const session = fixture([[activate], [activate, publishLesson]])
  manager(session).save({ trigger: 'auto' })
  const bodies = await session.ask()
  expect(names(bodies[1]!)).not.toContain('activate_skill')
  expect(names(bodies[1]!)).toContain(publishLesson.name)
  expect(lastResult(bodies[2]!)).toMatchObject({ status: 'invalid', code: 'HARNESS_TOOL_CALL_INVALID' })
  expect(session.store().handle({ type: 'host.learning.materials', task_id: session.task })).toMatchObject({ materials: [] })
})

for (const continuous of [false, true]) test(`revoked skill descriptions disappear from discovery and replay (continuous=${continuous})`, async () => {
  const actions: Step[] = [], session = fixture(actions, 'legacy', 48000, continuous), catalog = manager(session)
  const first = catalog.save({ trigger: 'auto', description: 'FIRST_PRIVATE_DESCRIPTION' })
  for (let index = 0; index < 3; index++) catalog.save({ name: `other-${index}`, trigger: 'both' })
  const late = catalog.save({ name: 'paged', trigger: 'both', description: 'PAGED_PRIVATE_DESCRIPTION' })
  actions.push([{ name: 'list_user_skills', args: { offset: 4 } }], () => {
    catalog.save({ id: first.id, expected_revision: first.revision, trigger: 'manual' })
    return [{ name: 'list_user_skills', args: {} }]
  }, () => {
    catalog.write('delete', { id: late.id, expected_revision: late.revision })
    return [{ name: 'list_user_skills', args: {} }]
  })
  const bodies = await session.ask()
  expect(JSON.stringify(bodies[1])).toContain('FIRST_PRIVATE_DESCRIPTION')
  expect(JSON.stringify(bodies[1])).toContain('PAGED_PRIVATE_DESCRIPTION')
  expect(JSON.stringify(bodies[2])).not.toContain('FIRST_PRIVATE_DESCRIPTION')
  expect(JSON.stringify(bodies[3])).not.toMatch(/FIRST_PRIVATE_DESCRIPTION|PAGED_PRIVATE_DESCRIPTION/)
  expect(JSON.stringify(bodies[3])).toContain('other-0')
})

for (const activated of [false, true]) test(`refreshes discovery when another skill is revoked in the model queue (activated=${activated})`, async () => {
  const session = fixture(activated ? [[activate]] : [], 'legacy', 48000, true), catalog = manager(session)
  catalog.save({ trigger: 'auto' })
  const other = catalog.save({ name: 'other', trigger: 'auto', description: 'REVOKED_DESCRIPTION' })
  const { learningHarness: { segments } } = session.store() as unknown as { learningHarness: { segments: SegmentLedger } }
  const acquire = segments.acquire.bind(segments)
  let revoked = false
  vi.spyOn(segments, 'acquire').mockImplementation(async (...args) => {
    const attempt = await acquire(...args)
    if (!revoked && args[2].resource === 'model' && session.bodies.length === Number(activated)) {
      catalog.write('set_enabled', { id: other.id, expected_revision: other.revision, enabled: false })
      revoked = true
    }
    return attempt
  })
  const bodies = await session.ask()
  expect(revoked).toBe(true)
  expect(bodies).toHaveLength(activated ? 2 : 1)
  const last = bodies.at(-1)!
  expect(JSON.stringify(last)).not.toContain('REVOKED_DESCRIPTION')
  expect(JSON.stringify(last)).toContain(activated ? 'PRIVATE_METHOD' : 'deep-read')
  expect(names(last).includes('activate_skill')).toBe(!activated)
})

test('refreshes tools and withholds earlier discovery receipts if the last candidate changes just before dispatch', async () => {
  const session = fixture([[{ name: 'list_user_skills', args: {} }]], 'legacy', 48000, true)
  const catalog = manager(session), other = catalog.save({ trigger: 'auto', description: 'REVOKED_DESCRIPTION' })
  const { learningHarness: { models } } = session.store() as unknown as { learningHarness: { models: ModelService } }
  const request = models.request.bind(models)
  vi.spyOn(models, 'request').mockImplementationOnce(request).mockImplementationOnce((...args) => {
    catalog.write('delete', { id: other.id, expected_revision: other.revision })
    return request(...args)
  })
  const bodies = await session.ask()
  expect(bodies).toHaveLength(2)
  expect(JSON.stringify(bodies[1])).not.toContain('REVOKED_DESCRIPTION')
  expect(names(bodies[1]!)).not.toContain('activate_skill')
  expect(lastResult(bodies[1]!)).toMatchObject({ code: 'LEARNING_SOURCE_UNAVAILABLE' })
})

for (const paged of [false, true]) test(`keeps a compacted work handoff when an unrelated candidate changes (paged=${paged})`, async () => {
  const steps: Step[] = [[combined], [reference]]
  const session = fixture(steps, 'progressive', 48000, true), catalog = manager(session)
  const { learningHarness: { models } } = session.store() as unknown as { learningHarness: { models: ModelService } }
  const request = models.request.bind(models)
  vi.spyOn(models, 'request').mockImplementationOnce(request).mockImplementationOnce(async (...args) => ({
    ...await request(...args), usage: { prompt_tokens: 43200, completion_tokens: 10 },
  }))
  if (paged) for (let index = 0; index < 4; index++) catalog.save({ name: `first-${index}`, trigger: 'auto' })
  const other = catalog.save({ name: 'other', trigger: 'auto', description: 'REVOKED_DESCRIPTION' })
  steps.push(() => new Response(frame({ content: 'SAVED_HANDOFF' }) + frame({}, 'stop') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } }), () => {
    catalog.write('delete', { id: other.id, expected_revision: other.revision })
    return [query]
  })
  const bodies = await session.ask()
  expect(bodies).toHaveLength(5)
  expect(JSON.stringify(bodies[2])).not.toContain('REVOKED_DESCRIPTION')
  expect(bodies[3]!.messages[1]?.content).toContain('SAVED_HANDOFF')
  expect(bodies[4]!.messages[1]?.content).toContain('SAVED_HANDOFF')
  expect(JSON.stringify(bodies[4])).not.toContain('REVOKED_DESCRIPTION')
  expect(bodies[4]!.messages.filter(message => message.role === 'tool').map(message => message.tool_call_id)).toEqual(['call-2-0', 'call-4-0'])
  expect(lastResult(bodies[4]!).status).toBe('ok')
})

test('discards a handoff that covered a revoked discovery receipt', async () => {
  const steps: Step[] = [[{ name: 'list_user_skills', args: {} }], () => Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 })]
  const session = fixture(steps, 'legacy', 48000, true), catalog = manager(session)
  const other = catalog.save({ trigger: 'auto', description: 'REVOKED_DESCRIPTION'.repeat(50) })
  steps.push(() => new Response(frame({ content: 'REVOKED_HANDOFF' }) + frame({}, 'stop') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } }), () => {
    catalog.write('delete', { id: other.id, expected_revision: other.revision })
    return [query]
  })
  const bodies = await session.ask()
  expect(bodies[3]!.messages[1]?.content).toContain('REVOKED_HANDOFF')
  expect(JSON.stringify(bodies[4])).not.toMatch(/REVOKED_DESCRIPTION|REVOKED_HANDOFF/)
})

function legacyWorkPrefix(session: ReturnType<typeof fixture>, authorization: string, mismatch = false) {
  const { db } = session.store() as unknown as { db: Database.Database }
  const row = db.prepare('SELECT snapshot_id,body FROM work_context_prefix').get() as { snapshot_id: string; body: string }
  const { cursor, summary, sent, identity, transcript, frames, latest } = JSON.parse(row.body)
  const body = JSON.stringify({ authorization, cursor, summary, sent, identity, transcript: mismatch ? '0'.repeat(64) : transcript, frames, latest })
  const checksum = createHash('sha256').update(JSON.stringify([row.snapshot_id, body])).digest('hex')
  db.prepare('UPDATE work_context_prefix SET body=?,checksum=? WHERE snapshot_id=?').run(body, checksum, row.snapshot_id)
}

const summaryReply = (content: string) => new Response(frame({ content }) + frame({}, 'stop') + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } })
const contextRejected = () => Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 })

test('compacts quote-heavy discovery pages without double-encoding tool receipts or sending the skill preview', async () => {
  const pages = Array.from({ length: 7 }, (_, index) => ({ name: 'list_user_skills', args: { offset: index * 4 } }))
  const session = fixture([pages, () => summaryReply('PAGES_HANDOFF')], 'progressive', 24000, true)
  const catalog = manager(session)
  for (let index = 0; index < 28; index++) catalog.save({ name: `json-${index}`, trigger: 'auto',
    description: 'Use for JSON examples like ' + '["a","b"],'.repeat(99) })
  const { learningHarness: { models } } = session.store() as unknown as { learningHarness: { models: ModelService } }
  const request = models.request.bind(models)
  vi.spyOn(models, 'request').mockImplementationOnce(async (...args) => ({
    ...await request(...args), usage: { prompt_tokens: 5500, completion_tokens: 100 },
  }))
  const bodies = await session.ask()
  expect(bodies).toHaveLength(3)
  expect(bodies[1]!.messages.filter(message => message.role === 'tool')).toHaveLength(pages.length)
  expect(bodies[1]!.messages.some(message => message.content?.startsWith('{"available_skills":'))).toBe(false)
  expect(bodies[2]!.messages[1]?.content).toContain('PAGES_HANDOFF')
})

for (const rejected of [false, true]) test(`retries an oversized structured skill checkpoint once without tools (fallback rejected=${rejected})`, async () => {
  const session = fixture([[combined], [reference], contextRejected, rejected ? contextRejected : () => summaryReply('FALLBACK_HANDOFF')],
    'progressive', 48000, true)
  manager(session).save({ trigger: 'auto', description: 'PREVIEW_ONLY' })
  const { learningHarness: { models } } = session.store() as unknown as { learningHarness: { models: ModelService } }
  const request = models.request.bind(models)
  vi.spyOn(models, 'request').mockImplementationOnce(request).mockImplementationOnce(async (...args) => ({
    ...await request(...args), usage: { prompt_tokens: 43200, completion_tokens: 10 },
  }))
  if (rejected) {
    const pending = session.submit(session.task, '解释特征值')
    await vi.waitFor(() => expect(session.status(session.task, pending.request_id)).toMatchObject({ run_reason: 'CONTEXT_BUDGET_EXCEEDED' }))
  } else {
    const bodies = await session.ask()
    expect(bodies[4]!.messages[1]?.content).toContain('FALLBACK_HANDOFF')
  }
  expect(session.bodies).toHaveLength(rejected ? 4 : 5)
  const structured = session.bodies[2]!, fallback = session.bodies[3]!
  expect(structured.tools.length).toBeGreaterThan(0)
  expect(structured.messages.at(-1)?.content).toContain('CONTEXT CHECKPOINT COMPACTION')
  expect(fallback.tools).toBeUndefined()
  expect(fallback.messages).toEqual([
    { role: 'system', content: structured.messages.at(-1)!.content },
    { role: 'user', content: JSON.stringify(structured.messages.slice(1, -1)) },
  ])
  expect(JSON.stringify(fallback)).not.toContain('PREVIEW_ONLY')
})

test('does not bill a second summary when an unseen candidate changes during compaction', async () => {
  const steps: Step[] = [[combined], [reference], contextRejected]
  const session = fixture(steps, 'progressive', 48000, true), catalog = manager(session)
  for (let index = 0; index < 4; index++) catalog.save({ name: `first-${index}`, trigger: 'auto' })
  const late = catalog.save({ name: 'paged', trigger: 'auto' })
  steps.push(() => {
    catalog.write('delete', { id: late.id, expected_revision: late.revision })
    return summaryReply('PAID_HANDOFF')
  })
  const bodies = await session.ask()
  expect(bodies.filter(body => body.messages.some(message => message.content?.includes('CONTEXT CHECKPOINT COMPACTION')))).toHaveLength(1)
  expect(bodies.at(-1)!.messages[1]?.content).toContain('PAID_HANDOFF')
})

for (const rejected of [false, true]) test(`regenerates an in-flight summary if a covered discovery page changes (rejected=${rejected})`, async () => {
  const steps: Step[] = [[0, 4].map(offset => ({ name: 'list_user_skills', args: { offset } }))]
  const session = fixture(steps, 'progressive', 48000, true), catalog = manager(session)
  const { learningHarness: { models } } = session.store() as unknown as { learningHarness: { models: ModelService } }
  const request = models.request.bind(models)
  vi.spyOn(models, 'request').mockImplementationOnce(async (...args) => ({
    ...await request(...args), usage: { prompt_tokens: 43200, completion_tokens: 100 },
  }))
  for (let index = 0; index < 4; index++) catalog.save({ name: `first-${index}`, trigger: 'auto', description: 'x'.repeat(500) })
  const late = catalog.save({ name: 'paged', trigger: 'auto', description: 'REVOKED_PAGE' })
  steps.push(() => {
    catalog.write('delete', { id: late.id, expected_revision: late.revision })
    return rejected ? contextRejected() : summaryReply('STALE_HANDOFF')
  }, () => summaryReply('FRESH_HANDOFF'))
  const bodies = await session.ask()
  expect(JSON.stringify(bodies[1])).toContain('REVOKED_PAGE')
  expect(JSON.stringify(bodies.slice(2))).not.toMatch(/REVOKED_PAGE|STALE_HANDOFF/)
  expect(bodies[3]!.messages[1]?.content).toContain('FRESH_HANDOFF')
})

for (const mismatch of [false, true]) test(`checks a legacy redacted prefix after a second discovery page is revoked (mismatch=${mismatch})`, async () => {
  const steps: Step[] = [[0, 4].map(offset => ({ name: 'list_user_skills', args: { offset } }))]
  const session = fixture(steps, 'legacy', 48000, true), catalog = manager(session)
  const first = catalog.save({ trigger: 'auto', description: 'FIRST_REVOKED' })
  for (let index = 0; index < 3; index++) catalog.save({ name: `other-${index}`, trigger: 'auto' })
  const late = catalog.save({ name: 'paged', trigger: 'auto', description: 'LATE_REVOKED' })
  steps.push(() => {
    catalog.write('delete', { id: first.id, expected_revision: first.revision })
    return [query]
  }, () => {
    legacyWorkPrefix(session, '01111', mismatch)
    catalog.write('delete', { id: late.id, expected_revision: late.revision })
    return [list]
  })
  if (mismatch) {
    const request = session.submit(session.task, '解释特征值')
    await vi.waitFor(() => expect(session.status(session.task, request.request_id)).toMatchObject({ run_reason: 'LEARNING_HISTORY_PREFIX_CHANGED' }))
    expect(session.bodies).toHaveLength(3)
    return
  }
  const bodies = await session.ask()
  expect(JSON.stringify(bodies[2])).not.toContain('FIRST_REVOKED')
  expect(JSON.stringify(bodies[2])).toContain('LATE_REVOKED')
  expect(JSON.stringify(bodies[3])).not.toMatch(/FIRST_REVOKED|LATE_REVOKED/)
})

test('does not promote a legacy summary to a verified handoff by compacting it again', async () => {
  const steps: Step[] = [[combined], [reference], contextRejected, () => summaryReply('LEGACY_DESCRIPTION')]
  const session = fixture(steps, 'progressive', 48000, true), catalog = manager(session)
  const other = catalog.save({ trigger: 'auto', description: 'LEGACY_DESCRIPTION' })
  steps.push(() => {
    legacyWorkPrefix(session, '1')
    return [reference]
  }, contextRejected, () => summaryReply('INHERITED_DESCRIPTION'), () => {
    catalog.write('delete', { id: other.id, expected_revision: other.revision })
    return [query]
  })
  const bodies = await session.ask()
  expect(JSON.stringify(bodies[6])).toContain('LEGACY_DESCRIPTION')
  expect(bodies[7]!.messages[1]?.content).toContain('INHERITED_DESCRIPTION')
  expect(JSON.stringify(bodies[8])).not.toMatch(/LEGACY_DESCRIPTION|INHERITED_DESCRIPTION/)
})

test('only messages delivered after activation carry the automatic skill badge', async () => {
  const progress = { name: 'deliver_learning_reply', args: { delivery: 'sidebar', message_role: 'progress', text: '正在阅读' } }
  const session = fixture([[progress], [activate]])
  const catalog = manager(session), ref = catalog.save({ trigger: 'auto' })
  await session.ask()
  catalog.write('delete', { id: ref.id, expected_revision: ref.revision })
  session.reopen('legacy')
  const page = session.store().handle({ type: 'host.messages.page', task_id: session.task }) as import('../../src/shared/types').TaskMessagePage
  const before = page.items.find(item => item.text === '正在阅读')
  expect(before).toBeDefined()
  expect(before).not.toHaveProperty('automatic_skill')
  expect(page.items.find(item => item.text === '完成')?.automatic_skill).toEqual({ name: 'deep-read', files: 0 })
})

for (const phase of ['acquire', 'dispatch'] as const) test(`revocation during tool ${phase} prevents material publication`, async () => {
  const session = fixture([[activate], [publishLesson]]), catalog = manager(session)
  const ref = catalog.save({ trigger: 'auto' })
  const { learningHarness: { segments, kernel } } = session.store() as unknown as { learningHarness: { segments: SegmentLedger; kernel: HarnessKernel } }
  const revoke = vi.fn(() => catalog.write('set_enabled', { id: ref.id, expected_revision: ref.revision, enabled: false }))
  if (phase === 'acquire') {
    const acquire = segments.acquire.bind(segments)
    vi.spyOn(segments, 'acquire').mockImplementation(async (...args) => {
      const attempt = await acquire(...args)
      if (args[2].resource === 'tool' && session.bodies.length === 2) revoke()
      return attempt
    })
  } else {
    const dispatch = kernel.dispatchOperation.bind(kernel)
    vi.spyOn(kernel, 'dispatchOperation').mockImplementation((...args) => {
      dispatch(...args)
      if (session.bodies.length === 2) revoke()
    })
  }
  const request = session.submit(session.task, '创建讲义')
  await vi.waitFor(() => expect(session.status(session.task, request.request_id).run_state).toMatch(/blocked|failed|cancelled/), { timeout: 4000 })
  expect(revoke).toHaveBeenCalledTimes(1)
  expect(session.store().handle({ type: 'host.learning.materials', task_id: session.task })).toMatchObject({ materials: [] })
})

test('revoking automatic access before the answer prevents publication', async () => {
  const actions: Step[] = [], session = fixture(actions), catalog = manager(session)
  const ref = catalog.save({ trigger: 'both' })
  actions.push([activate], () => {
    catalog.save({ id: ref.id, expected_revision: ref.revision, trigger: 'manual' })
    return [publishLesson]
  })
  const request = session.submit(session.task, '创建讲义')
  await vi.waitFor(() => expect(session.status(session.task, request.request_id).run_state).toMatch(/blocked|failed|cancelled/), { timeout: 4000 })
  expect(session.bodies).toHaveLength(2)
  expect(session.store().handle({ type: 'host.learning.materials', task_id: session.task })).toMatchObject({ materials: [] })
})

test('skill details follow revisions, survive legacy edits and never authorize tools', async () => {
  const session = fixture([], 'progressive'), catalog = manager(session)
  const manifest = { name: 'original', license: 'MIT', metadata: { author: 'Ada' }, compatibility: 'Linux', 'allowed-tools': 'private-tool' }
  const input = { operation_id: crypto.randomUUID(), display_name: '精读课', manifest }
  const first = catalog.save(input)
  expect(catalog.save(input)).toEqual(first)
  expect(catalog.list({ query: '精读课' }).items).toMatchObject([{ ...first, name: 'deep-read', display_name: '精读课' }])
  expect(catalog.list({ query: '/deep' }).items[0]).not.toHaveProperty('manifest')
  const next = catalog.save({ id: first.id, expected_revision: first.revision })
  const off = catalog.write('set_enabled', { id: first.id, expected_revision: next.revision, enabled: false })
  expect(catalog.call('get', off)).toMatchObject({ manifest, display_name: '精读课', enabled: false })
  const on = catalog.write('set_enabled', { id: first.id, expected_revision: off.revision, enabled: true })
  const edited = catalog.save({ id: first.id, expected_revision: on.revision, display_name: '' })
  expect(catalog.call('get', edited)).not.toHaveProperty('display_name')
  expect(catalog.call('get', first)).toMatchObject({ manifest, display_name: '精读课' })
  expect(() => catalog.save({ name: 'invalid', manifest: { name: 'other', metadata: { key: [] } } })).toThrow()
  expect(JSON.stringify((await session.ask({ skill_refs: [edited] }))[0])).not.toContain('private-tool')
  catalog.write('delete', { id: edited.id, expected_revision: edited.revision })
  expect(() => catalog.call('get', first)).toThrow()
})

test('M5 binds one selected method with domain refs, rejects stale edits and revokes disabled methods', async () => {
  const session = fixture([], 'progressive'), catalog = manager(session)
  const operation_id = crypto.randomUUID(), ref = catalog.save({ operation_id })
  expect(catalog.save({ operation_id })).toEqual(ref)
  expect(() => catalog.save({ operation_id, instructions: 'other' })).toThrow()
  expect(() => catalog.save({ workspace_generation: 'another' })).toThrow()
  const bodies = await session.ask({ skill_refs: [ref, { id: 'builtin:lecture', revision: 1 }] })
  expect(names(bodies[0]!)).toContain('content_read')
  expect(bodies[0]!.messages.filter(message => message.content?.includes('PRIVATE_METHOD')).map(message => message.role)).toEqual(['user'])
  await expect(session.ask({ skill_refs: [ref, { id: 'builtin:feynman', revision: 1 }] })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  const edit = { id: ref.id, expected_revision: ref.revision, instructions: 'NEW_METHOD' }
  const edited = catalog.save(edit)
  expect(() => catalog.save(edit)).toThrow()
  expect(catalog.call('get', ref)).toMatchObject({ instructions: 'PRIVATE_METHOD' })
  await expect(session.ask({ skill_refs: [ref] })).rejects.toMatchObject({ code: 'SKILL_REVISION_CONFLICT' })
  catalog.write('set_enabled', { id: ref.id, expected_revision: edited.revision, enabled: false })
  await expect(session.ask({ skill_refs: [edited] })).rejects.toMatchObject({ code: 'SKILL_UNAVAILABLE' })
  await session.ask()
  expect(JSON.stringify(bodies.at(-1))).not.toMatch(/PRIVATE_METHOD|NEW_METHOD/)
})

test('M5 edited resends pin the original version and replay the same admission receipt', async () => {
  const session = fixture([], 'progressive'), catalog = manager(session)
  const ref = catalog.save()
  await session.ask({ skill_refs: [ref] })
  catalog.save({ id: ref.id, expected_revision: ref.revision, instructions: 'NEW_METHOD' })
  const { items } = session.store().handle({ type: 'host.messages.page', task_id: session.task }) as { items: { id: string; role: string }[] }
  const { id } = items.find(item => item.role === 'user')!
  const request_key = crypto.randomUUID()
  const send = () => session.store().handle({ type: 'request.submit', task_id: session.task, text: '换一个问题', model_config_id: 'pilot', request_key,
    resource_ids: [], import_ids: [], learning_workspace: { delivery: 'sidebar' }, reply_intent: { kind: 'edit_resend', parent_message_id: id, base_version_id: id } }) as { request_id: string }
  const request = send()
  await vi.waitFor(() => expect(session.status(session.task, request.request_id).run_state).toBe('completed'))
  expect(send().request_id).toBe(request.request_id)
  expect(JSON.stringify(session.bodies.at(-1))).toContain('PRIVATE_METHOD')
  expect(JSON.stringify(session.bodies.at(-1))).not.toContain('NEW_METHOD')
})

test('M5 deleting an active skill before a model response prevents publication', async () => {
  const actions: Step[] = [], session = fixture(actions, 'progressive'), catalog = manager(session)
  const ref = catalog.save()
  actions.push([domain('lecture', 'authoring')], () => {
    catalog.write('delete', { id: ref.id, expected_revision: ref.revision })
    return [publishLesson]
  })
  const request = session.submit(session.task, '创建讲义', { skill_refs: [ref] })
  await vi.waitFor(() => expect(session.status(session.task, request.request_id).run_state).toMatch(/blocked|failed|cancelled/), { timeout: 4000 })
  expect(session.bodies).toHaveLength(2)
  expect(session.store().handle({ type: 'host.learning.materials', task_id: session.task })).toMatchObject({ materials: [] })
})

test('M5 migration deduplicates concurrent windows and does not resurrect deleted aliases', () => {
  const catalog = manager(fixture())
  const legacy = { name: 'practice', migrate: true }
  const ref = catalog.save(legacy)
  expect(catalog.save(legacy)).toEqual(ref)
  expect(catalog.call('get', ref)).toMatchObject({ name: 'practice-1' })
  expect(() => catalog.save({ ...legacy, package_id: crypto.randomUUID() })).toThrow()
  expect(() => catalog.write('delete', { id: 'builtin:practice', expected_revision: 2 })).toThrow()
  catalog.write('delete', { id: ref.id, expected_revision: ref.revision })
  expect(catalog.save(legacy)).toEqual(ref)
  expect(catalog.list({ source: 'user' }).items).toEqual([])
  expect(() => catalog.call('get', ref)).toThrow()
  expect(() => catalog.call('list', { task_id: 'other' })).toThrow()
})

test('M5 interleaved packages stay isolated, support paged Unicode and withhold scripts without Monty', async () => {
  const session = fixture([], 'progressive'), catalog = manager(session)
  const ids = [crypto.randomUUID(), crypto.randomUUID()]
  const transfer = (id: string, input: object) => session.store().handle({ type: 'host.skill.package', id, ...input })
  for (const id of ids) {
    const files = ['SKILL.md', `scripts/${id}.py`].map(path => ({ path, body: Buffer.from('result = 1').toString('base64') }))
    await transfer(id, { action: 'chunk', index: 0, body: Buffer.from(JSON.stringify(files)).toString('base64') })
  }
  for (const id of ids) await transfer(id, { action: 'preview', count: 1, format: 'folder' })
  const instructions = '📝'.repeat(8192) + '正文'
  const first = catalog.save({ package_id: ids[0], instructions })
  expect(() => catalog.save({ package_id: ids[1] })).toThrow()
  const manifest = { name: 'original', 'allowed-tools': 'run_skill_script' }
  const imported = catalog.save({ package_id: ids[1], name: 'another', manifest })
  const second = catalog.save({ id: imported.id, expected_revision: imported.revision, name: 'another', display_name: '展示' })
  expect(catalog.call('get', second)).toMatchObject({ package_id: ids[1], manifest, display_name: '展示' })
  const pending = crypto.randomUUID()
  await transfer(pending, { action: 'chunk', index: 0, body: 'YQ==' })
  await transfer(pending, { action: 'discard' })
  await expect(transfer(pending, { action: 'preview', count: 1, format: 'folder' })).rejects.toThrow()
  expect(catalog.call('get', first)).toMatchObject({ files: ['SKILL.md', `scripts/${ids[0]}.py`], next_offset: 8192 })
  expect(catalog.call('get', { ...first, offset: 8192 })).toMatchObject({ instructions: '正文', next_offset: null })
  expect(catalog.call('get', second)).toMatchObject({ files: ['SKILL.md', `scripts/${ids[1]}.py`] })
  const bodies = await session.ask({ skill_refs: [second] })
  expect(names(bodies[0]!)).toContain('read_skill_file')
  expect(names(bodies[0]!)).not.toContain('run_skill_script')
  catalog.write('delete', { id: second.id, expected_revision: second.revision })
  await expect(session.ask({ skill_refs: [second] })).rejects.toMatchObject({ code: 'SKILL_UNAVAILABLE' })
})

test('M5 disabled domains leave the discovery index and cannot be loaded; old catalog cursors expire', async () => {
  const session = fixture([[domain('lecture', 'query')]], 'progressive'), catalog = manager(session)
  for (let index = 0; index < 33; index++) catalog.save({ name: `demo-${index}` })
  const page = catalog.list({ query: '精读' })
  expect(page.items).toHaveLength(32)
  expect(catalog.list({ query: '精读', cursor: page.next_cursor }).items).toHaveLength(1)
  catalog.write('set_enabled', { id: 'builtin:lecture', expected_revision: 1, enabled: false })
  expect(() => catalog.list({ query: '精读', cursor: page.next_cursor })).toThrow()
  const bodies = await session.ask()
  expect(JSON.stringify(bodies[0])).not.toContain('builtin:lecture')
  expect(lastResult(bodies[1]!)).toMatchObject({ code: 'SKILL_UNAVAILABLE' })
  expect(names(bodies[1]!)).not.toContain('content_read')
})
const plans = { name: 'list_study_plans', args: {} }
const progress = { name: 'read_study_progress', args: {} }

test('M4 restricts indexed search to request scope and verifies precise lesson citations against the original read', async () => {
  const steps: Step[] = [], session = fixture(steps, 'progressive'), task_id = session.task
  const host = (type: string, fields: object) => session.store().handle({ type, task_id, ...fields })
  const add = async (display_name: string, body: string) => {
    const source = Buffer.from(body)
    const registration = host('material.internal.register', { items: [{ display_name, source: 'text' }] }) as { items: { operation_id: string }[] }
    const { operation_id } = registration.items[0]!
    host('material.internal.begin', { operation_id, byte_length: source.length, media_type: 'text/plain; charset=utf-8' })
    host('material.internal.chunk', { operation_id, offset: 0, data: source.toString('base64') })
    const result = await host('material.internal.finish', { operation_id }) as { resource: { id: string } }
    const id = result.resource.id
    const { resource_ref } = host('host.library', { action: 'get', id }) as { resource_ref: { version: string } }
    return { resource_id: id, version: resource_ref.version }
  }
  const query = '矩阵的特征向量在变换后仍保持共线'
  const source = await add('讲义依据', `背景\n${query}\n结尾`), other = await add('其他', 'PRIVATE')
  await vi.waitFor(() => expect(host('host.library.process', { action: 'search', query })).toMatchObject({ total: 1 }), { timeout: 5000 })
  const search = { name: 'search_request_material', args: { ...source, query } }
  steps.push([{ name: search.name, args: { ...other, query: 'PRIVATE' } }], [search], [{ name: read, args: source }], [domain('lecture', 'authoring')],
    [{ name: publishLesson.name, args: { title: '无效', text: '伪造 [[S999.99]]' } }], () => {
      const passages = lastResult(session.bodies[3]!).data.passage_citations
      const marker = Object.keys(passages).find(key => passages[key] === query)
      return [{ name: publishLesson.name, args: { title: '共线', text: `方向保持共线 ${marker}` } }]
    })
  const bodies = await session.ask({}, false, '按指定资料生成讲义', [source.resource_id])
  expect(names(bodies[0]!)).toEqual(expect.arrayContaining([search.name, read]))
  expect(lastResult(bodies[1]!)).toMatchObject({ code: 'CONTENT_ACCESS_DENIED' })
  expect(lastResult(bodies[2]!)).toMatchObject({ data: { items: [{ text: expect.stringContaining(query) }] } })
  expect(lastResult(bodies[5]!)).toMatchObject({ code: 'LEARNING_SOURCE_UNAVAILABLE' })
  expect(host('host.learning.materials', {})).toMatchObject({ materials: [{ title: '共线', sources: [{ resource_id: source.resource_id, line: 2, end_line: 2 }] }] })
  host('host.library', { action: 'unbind', id: source.resource_id, expected_revision: 1, ...stamp(session) })
  steps.push([domain('resources', 'search')], [search])
  await session.ask()
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ code: 'CONTENT_ACCESS_DENIED' })
})

test('M4 discloses lesson tools only on demand and commits a versioned in-place edit', async () => {
  const steps: Step[] = [[domain('lecture', 'authoring')], [publishLesson]]
  const session = fixture(steps, 'progressive'), bodies = await session.ask()
  expect(names(bodies[0]!).filter(name => /^(content_|publish_learning_material|plan_learning_material|publish_learning_unit|read_study|list_study|search_request)/.test(name))).toEqual([])
  expect(JSON.stringify(bodies[0]!)).not.toContain('When editing existing material')
  expect(names(bodies[1]!)).not.toContain('content_submit')
  const { document: documentId, version } = lastResult(bodies[2]!).data
  const target = { documentId, version, blockId: 'block-1' }
  const edit = { name: 'content_submit', args: { documentId, version, edits: [{ type: 'replace', blockId: target.blockId, body: '## 特征值\n\n修订后的段落' }] } }
  steps.push([domain('lecture', 'editing')], [{ name: 'content_find', args: { documentId, version } }], [{ name: 'content_read', args: target }], [edit])
  await session.ask()
  expect(names(bodies[4]!)).toEqual(expect.arrayContaining(['content_list', 'content_find', 'content_read', 'content_submit', 'content_status']))
  expect(names(bodies[4]!)).not.toContain(publishLesson.name)
  expect(lastResult(bodies.at(-2)!)).toMatchObject({ data: { source: target } })
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ data: { state: 'committed' } })
  const page = session.store().handle({ type: 'host.learning.materials', task_id: session.task }) as { materials: { document_id: string; version: string }[] }
  expect(page.materials).toMatchObject([{ document_id: documentId }])
  expect(page.materials[0]!.version).not.toBe(version)
})

test('continuous replay keeps the original card count when a new query observes a creation', async () => {
  const count = { name: 'read_review_counts', args: { domain: 'flashcards' } }
  const create = { name: 'create_flashcard', args: { front: '1+1', back: '2' } }
  const session = fixture([[domain('flashcards', 'authoring')], [count], [create], [count]], 'progressive', 96000, true)
  const bodies = await session.ask()
  expect(lastResult(bodies[2]!)).toMatchObject({ data: { total: 0 } })
  expect(lastResult(bodies[4]!)).toMatchObject({ data: { total: 1 } })
  expect(bodies[4]!.messages.slice(0, bodies[2]!.messages.length)).toEqual(bodies[2]!.messages)
})

test('M4 ordered publication survives the tool transition and keeps one directory entry', async () => {
  const session = fixture([[domain('lecture', 'ordered')], [{ name: 'plan_learning_material', args: { title: '代数', units: ['矩阵', '向量'] } }],
    [{ name: 'publish_learning_unit', args: { unit: 2, text: '向量' } }], [{ name: 'publish_learning_unit', args: { unit: 1, text: '矩阵' } }]], 'progressive')
  const bodies = await session.ask()
  expect(lastResult(bodies[3]!)).toMatchObject({ data: { accepted: true, unit: 2 } })
  expect(lastResult(bodies[4]!)).toMatchObject({ data: { accepted: true, unit: 1, document: lastResult(bodies[3]!).data.document } })
  expect(session.store().handle({ type: 'host.learning.materials', task_id: session.task })).toMatchObject({ materials: [{ title: '代数' }] })
})

test('M4 real section targets, progress and calendar are read-only; plans follow task and revision', async () => {
  const steps: Step[] = [[domain('lecture', 'authoring')], [publishLesson]]
  const session = fixture(steps, 'progressive'), bodies = await session.ask(), task_id = session.task
  const { document: document_id, version } = lastResult(bodies.at(-1)!).data
  const sections = { name: 'list_study_sections', args: { document_id, version } }
  const loadProgress = domain('study-progress', 'query')
  steps.push([loadProgress], [progress], [sections])
  await session.ask()
  const { today: date, timezone } = lastResult(bodies.at(-2)!).data
  expect(lastResult(bodies.at(-2)!)).toMatchObject({ data: { source: 'measured', progress: { completed: 0, total: 1 } } })
  const ref = lastResult(bodies.at(-1)!).data.items[0].ref as StudyTarget
  const owner = session.store(), reading = { type: 'host.learning.reading', task_id, document_id, version }
  const state = owner.handle({ ...reading, action: 'progress' }) as { revision: number }
  owner.handle({ ...reading, action: 'complete', expected_revision: state.revision, section_key: studySectionKey(ref.block_id, ref.section_key), ...stamp(session) })
  steps.push([loadProgress], [progress], [sections], [{ name: 'read_study_activity', args: { from_date: date, to_date: date } }])
  await session.ask()
  expect(lastResult(bodies.at(-3)!)).toMatchObject({ data: { progress: { completed: 1 } } })
  expect(lastResult(bodies.at(-2)!)).toMatchObject({ data: { items: [{ completed: true, ref }] } })
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ data: { days: [{ date, active_ms: 0 }] } })
  const author = domain('study-plan', 'authoring')
  const create = { name: 'create_study_plan', args: { title: '复习', date, ref, minutes: 20 } }
  steps.push([author], [{ ...create, args: { ...create.args, ref: { ...ref, version: 'stale' } } }], [create], [plans])
  await session.ask()
  expect(lastResult(bodies.at(-3)!)).toMatchObject({ code: 'SOURCE_STALE' })
  const { id, revision } = lastResult(bodies.at(-2)!).data
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ data: { items: [{ id, revision, ref, done: false, task_id }] } })
  const edit = { name: 'update_study_plan', args: { id, revision, patch: { minutes: 35 } } }
  steps.push([author], [edit], [plans], [edit], [edit])
  await session.ask()
  expect(lastResult(bodies.at(-4)!)).toMatchObject({ code: 'STUDY_READ_REQUIRED' })
  expect(lastResult(bodies.at(-2)!)).toMatchObject({ data: { plan: { minutes: 35, done: false, revision: 2, ref } } })
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ code: 'REVISION_CONFLICT' })
  const other = owner.create('其他任务').task.id
  const foreign = owner.handle({ type: 'host.learning.plan', action: 'create', date, timezone, title: '其他', task_id: other, ...stamp(session) }) as { id: string }
  steps.push([author], [plans], [{ ...edit, args: { ...edit.args, id: foreign.id } }])
  await session.ask()
  expect(lastResult(bodies.at(-2)!).data.items).toHaveLength(1)
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ code: 'REVISION_CONFLICT' })
  expect(owner.snapshot(task_id).harness?.plan_revision).toBeGreaterThan(0)
})

test('M4 goal is revision guarded and isolated from other preferences and sidebar writes', async () => {
  const set = { name: 'update_study_goal', args: { revision: 0, daily_minutes: 35 } }
  const group = domain('study-plan', 'goal')
  const steps: Step[] = [[group], [set], [goal], [set], [set]], session = fixture(steps, 'progressive')
  const prefs = () => session.store().handle({ type: 'host.learning.preferences', action: 'get' }) as object
  const before = prefs(), bodies = await session.ask({}, false, '把每日学习目标修改为35分钟')
  expect(lastResult(bodies[2]!)).toMatchObject({ code: 'STUDY_READ_REQUIRED' })
  expect(lastResult(bodies[4]!)).toMatchObject({ data: { revision: 1, daily_minutes: 35 } })
  expect(lastResult(bodies[5]!)).toMatchObject({ code: 'REVISION_CONFLICT' })
  expect(prefs()).toEqual({ ...before, revision: 1, daily_minutes: 35 })
  steps.push([group], [domain('lecture', 'editing')], [domain('lecture', 'ordered')])
  await session.ask({ delivery: 'sidebar' })
  for (const body of bodies.slice(-3)) expect(lastResult(body)).toMatchObject({ code: 'SKILL_GROUP_UNAVAILABLE' })
})

test('M4 recovers a study plan once after commit before settlement', async () => {
  const steps: Step[] = [[domain('study-plan', 'authoring')], [goal], body => [{ name: 'create_study_plan', args: { date: lastResult(body).data.today, title: '复习' } }], [plans]]
  const session = fixture(steps, 'progressive'), bodies = await session.ask({}, 'create_study_plan')
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ data: { items: [{ title: '复习', revision: 1 }] } })
})
function stamp(session: ReturnType<typeof fixture>) {
  const host = session.store().handle({ type: 'host.capabilities' }) as { runtime_epoch: string; workspace_generation: string }
  return { expected_epoch: host.runtime_epoch, workspace_generation: host.workspace_generation, operation_key: crypto.randomUUID() }
}

test.each([false,true])('M3/M8.3 publishes a variant from one verified mistake and converts it once across restart (continuous=%s)', async continuous => {
  const steps: Step[] = [[practiceGroups('authoring', 'query')], [createQuiz], body => [{ name: 'read_quiz', args: { id: lastResult(body).data.id } }]]
  const session = fixture(steps, 'progressive', 48000, continuous), task_id = session.task
  const bodies = await session.ask()
  const question = lastResult(bodies.at(-1)!).data.questions[0].source
  session.store().handle({ type: 'host.learning.practice', action: 'submit', task_id, question, intent_key: crypto.randomUUID(), response: { choice: 0 } })
  const book = () => session.store().handle({ type: 'host.learning.mistake', action: 'list', scope: task_id }) as { items: { id: string; revision: number; prompt: string }[] }
  const before = book(), { id, revision, prompt } = before.items[0]!
  const workspace = { practice: [{ kind: 'mistake', id, question: prompt }] }
  const readOne = { name: 'read_mistake', args: { id } }
  const variant = { name: 'create_quiz', args: { title: '加法变式', based_on: ['mistakes'], questions: [{ ...item, question: '2+3=?', choices: ['4', '5'], solution: '5' }] } }
  if (continuous) {
    steps.push([readOne])
    await session.ask(workspace, false, '读取错题')
    expect(lastResult(bodies.at(-1)!).status).toBe('ok')
  }
  steps.push([practiceGroups('authoring')], [variant], [readOne], [variant])
  await session.ask(workspace, false, '出一道同类练习题')
  expect(lastResult(bodies.at(-3)!)).toMatchObject({ code: 'PRACTICE_HISTORY_REQUIRED' })
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ data: { document: expect.any(String), revision: 1 } })
  const create = { name: 'create_flashcard', args: { front: '加法', back: '2', mistake: { id, revision } } }
  steps.push([domain('flashcards', 'authoring')], [create], [readOne], [create])
  await session.ask(workspace, 'create_flashcard', '把这道错题制卡')
  expect(names(bodies.at(-5)!)).toContain('read_mistake')
  expect(names(bodies.at(-5)!)).not.toContain('create_flashcard')
  expect(lastResult(bodies.at(-3)!)).toMatchObject({ code: 'STUDY_READ_REQUIRED' })
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ data: { mistake: { id, revision } } })
  expect(book()).toEqual(before)
  const page = session.store().handle({ type: 'host.learning.card', action: 'list', task_id }) as { items: unknown[] }
  expect(page.items).toHaveLength(1)
  if (continuous) {
    session.reopen('progressive')
    await session.ask({}, false, '继续')
    const next = bodies.at(-1)!
    expect(deliveries(next).at(-1)).toMatchObject({ results:[{ kind:'flashcard', revision:1 }] })
    expect(names(next)).toEqual(expect.arrayContaining(['read_flashcard','read_mistake']))
    expect(names(next)).not.toContain('change_mistake_state')
    expect(JSON.stringify(next.messages)).not.toMatch(/private-solution|correct_choice/)
  }
  expect(session.store().snapshot(task_id).harness?.review_revision).toBeGreaterThan(0)
  const round = session.store().handle({ type: 'host.learning.card_flow', action: 'open', ...stamp(session) }) as import('../../src/shared/card-flow').FlowSnapshot
  const card = round.current!
  const result = session.store().handle({ type: 'host.learning.card_flow', action: 'rate', task_id, card_id: card.card_id, item_id: card.item_id,
    active_ranges: [], expected_flow_revision: round.flow_revision, expected_revision: card.revision, rating: 3, elapsed_ms: 0, ...stamp(session) }) as import('../../src/shared/card-flow').FlowRateResult
  expect(session.store().handle({ type: 'host.learning.card', action: 'get', task_id, id: card.card_id })).toMatchObject({ due_at: result.formal!.due_at, revision: 2 })
})

test('M8.3 only carries successful groups and never replays prior private tools, disabled groups or resources', async () => {
  const steps: Step[] = [[combined], [query], [domain('study-plan','query')], [goal], [domain('notes','query')],
    [{ name:'read_note', args:{ id:'missing' } }], [list]]
  const session = fixture(steps,'progressive',48000,true)
  const bodies = await session.ask(methodInput)
  manager(session).write('set_enabled', { id:'builtin:practice', expected_revision:2, enabled:false })
  await session.ask()
  const next = bodies.at(-1)!
  expect(names(next)).toContain('read_study_goal')
  for (const name of ['read_note',query.name,list.name,'update_study_goal']) expect(names(next)).not.toContain(name)
  expect(JSON.stringify(next.messages)).not.toMatch(/Ask one question|builtin:practice/)
  await session.ask()
  expect(names(bodies.at(-1)!)).not.toContain('read_study_goal')
})

test('continuous execution retains the recorded delivery when a plan leaves the current timezone', async () => {
  const steps: Step[] = [[domain('study-plan','authoring')], [goal], body => [
    { name:'create_study_plan', args:{ date:lastResult(body).data.today, title:'复习' } }
  ]]
  const session = fixture(steps,'progressive',48000,true)
  const bodies = await session.ask()
  const { db } = session.store() as unknown as { db: Database.Database }
  steps.push(() => {
    db.prepare(`UPDATE study_plans SET timezone=CASE timezone WHEN 'UTC' THEN 'Asia/Shanghai' ELSE 'UTC' END,
      revision=revision+1 WHERE task_id=?`).run(session.task)
    return [{ name:'read_delivery_outcome', args:{} }]
  })
  await session.ask()
  const before = bodies.at(-2)!, after = bodies.at(-1)!
  expect(deliveries(before)[0].results).toMatchObject([{ kind:'study-plan', revision:1 }])
  expect(after.messages.slice(0,before.messages.length)).toEqual(before.messages)
  expect(lastResult(after).status).toBe('ok')
  await session.ask()
  expect(deliveries(bodies.at(-1)!)).toEqual(deliveries(before))
})

test('M8.3 limits delivery lookup to confirmed snapshot data and isolates other threads', async () => {
  const steps: Step[] = [[finishQuiz]]
  const session = fixture(steps,'progressive',48000,true)
  const bodies = await session.ask({ generate_quiz:true })
  const request_id = JSON.parse(bodies[0]!.messages.find(message => message.content?.startsWith('{"current_input":'))!.content!).current_input.request_id
  const lookup = { name:'read_delivery_outcome', args:{ request_id } }
  steps.push([lookup])
  await session.ask()
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ status:'ok', data:{ historical:true, confirmed:[{ kind:'quiz' }] } })
  const store = session.store()
  const capabilities = store.handle({ type:'host.capabilities' }) as { runtime_epoch:string; workspace_generation:string }
  store.handle({ type:'host.messages.thread', task_id:session.task, expected_thread:'default', expected_epoch:capabilities.runtime_epoch,
    workspace_generation:capabilities.workspace_generation, operation_key:crypto.randomUUID() })
  steps.push([lookup])
  await session.ask()
  expect(deliveries(bodies.at(-2)!)).toEqual([])
  expect(names(bodies.at(-2)!)).not.toContain('read_quiz')
  expect(lastResult(bodies.at(-1)!).code).toBe('EXECUTION_FLOW_UNAVAILABLE')
})

test('M8.3 folds optional groups under pressure without losing history or discovery', async () => {
  const session = fixture([[load],[query]],'progressive',48000,true)
  const bodies = await session.ask({},false,'first')
  const base = continuousCapacity({id:'pilot',base_url:'https://example.invalid/v1',wire_model_id:'fixture',compatibility_profile:'chat-max-tokens'},bodies[0]!.messages,bodies[0]!.tools)
  session.reopen('progressive', base.estimated_input + 200)
  await session.ask({},false,'second')
  const next = bodies.at(-1)!
  expect(names(next)).toContain('load_skill')
  expect(names(next)).not.toContain(query.name)
  expect(next.messages.map(message => message.content)).toEqual(expect.arrayContaining(['first','完成','second']))
})

test('M8.3 historical publication does not finish a new quiz request and a revoked domain loses receipts', async () => {
  const steps: Step[] = [[finishQuiz]]
  const session = fixture(steps,'progressive',48000,true)
  const bodies = await session.ask({ generate_quiz:true })
  steps.push([{ name:'finish_work', args:{} }], [finishQuiz])
  await session.ask({ generate_quiz:true },false,'再出一份')
  expect(bodies.at(-1)!.messages.at(-1)!.content).toContain('Quiz not published')
  expect(deliveries(bodies.at(-1)!)).toHaveLength(1)
  manager(session).write('set_enabled', { id:'builtin:practice', expected_revision:2, enabled:false })
  await session.ask()
  expect(deliveries(bodies.at(-1)!)).toEqual([])
  expect(names(bodies.at(-1)!)).not.toContain('read_quiz')
})

test('M8.3 omits orphaned effects and deleted bank objects even when the original calls succeeded', async () => {
  const steps: Step[] = [[createQuiz], [domain('notes','authoring')], [{ name:'create_note', args:{ note:'private notebook text' } }]]
  const session = fixture(steps,'progressive',48000,true)
  const bodies = await session.ask({ generate_quiz:true })
  await session.ask()
  expect(deliveries(bodies.at(-1)!)[0].results).toMatchObject([{ kind:'quiz' },{ kind:'note', revision:1 }])
  expect(JSON.stringify(bodies.at(-1)!.messages)).not.toContain('private notebook text')
  const { db } = session.store() as unknown as { db: Database.Database }
  db.prepare("UPDATE practice_versions SET removed=1 WHERE task_id=? AND kind='quiz'").run(session.task)
  db.prepare("DELETE FROM harness_bindings WHERE binding_key LIKE 'learning-effect:%' AND json_extract(body_json,'$.id') IN (SELECT note_id FROM study_note_links WHERE task_id=?)").run(session.task)
  await session.ask()
  expect(deliveries(bodies.at(-1)!)).toEqual([])
})

test('M3 refuses unselected state changes and sidebar authoring, even with explicit skills', async () => {
  const steps: Step[] = [[domain('mistakes', 'maintenance')]], session = fixture(steps, 'progressive')
  const bodies = await session.ask()
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ code: 'SKILL_GROUP_UNAVAILABLE' })
  steps.push([domain('flashcards', 'authoring')], [domain('notes', 'authoring')])
  await session.ask({ delivery: 'sidebar', skill_refs: [{ id: 'builtin:flashcards', revision: 1 }] })
  for (const body of bodies.slice(-2)) {
    expect(names(body)).toContain('read_flashcard')
    expect(names(body)).not.toContain('create_flashcard')
    expect(lastResult(body)).toMatchObject({ code: 'SKILL_GROUP_UNAVAILABLE' })
  }
})

test('M3 lesson citation resolves through the actual notebook and rejects a stale version', async () => {
  const steps: Step[] = [[domain('lecture', 'authoring')], [{ name: 'publish_learning_material', args: { title: '映射', blocks: [{ kind: 'markdown', text: '# 特征值\n方向保持不变。' }] } }]], session = fixture(steps, 'progressive')
  const bodies = await session.ask()
  steps.push([domain('notes', 'sources', 'authoring')], [{ name: 'list_note_sources', args: { kind: 'lesson' } }], body => {
    const { id, version } = lastResult(body).data.items[0]
    return [{ name: 'read_note_source', args: { kind: 'lesson', id, version, part: 1 } }]
  }, body => [{ name: 'create_note', args: { note: `总结 ${lastResult(body).data.cite}` } }])
  await session.ask()
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ status: 'ok' })
  const saved = session.store().handle({ type: 'host.learning.note', task_id: session.task, action: 'list' }) as { items: { note: string }[] }
  const ref = noteLocation(saved.items[0]!.note.split('](')[1]!.slice(0, -1))!
  const request = { type: 'host.learning.note.assist', action: 'locate', task_id: session.task, expected_epoch: stamp(session).expected_epoch, request_id: crypto.randomUUID(), ref }
  expect(await session.store().handle(request)).toMatchObject({ kind: 'lesson', document_id: ref.id, block_id: 'block-1' })
  steps.push([domain('notes', 'sources')], [{ name: 'read_note_source', args: { ...ref, version: 'stale' } }])
  await session.ask()
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ code: 'NOTE_SOURCE_UNAVAILABLE' })
})

test('M3 card edits retain scheduling and selected mistakes can be reopened but never graded', async () => {
  const steps: Step[] = [], session = fixture(steps, 'progressive'), task_id = session.task
  session.store().handle({ type: 'host.learning.card', action: 'create', task_id, front: 'A', back: 'B', ...stamp(session) })
  const round = session.store().handle({ type: 'host.learning.card_flow', action: 'open', ...stamp(session) }) as import('../../src/shared/card-flow').FlowSnapshot
  const card = round.current!, id = card.card_id
  const result = session.store().handle({ type: 'host.learning.card_flow', action: 'rate', task_id, card_id: id, item_id: card.item_id,
    active_ranges: [], expected_flow_revision: round.flow_revision, expected_revision: card.revision, rating: 1, elapsed_ms: 0, ...stamp(session) }) as import('../../src/shared/card-flow').FlowRateResult
  steps.push([domain('flashcards', 'query', 'analytics', 'authoring')], [{ name: 'review_history', args: { id } }], [{ name: 'read_flashcard', args: { id } }],
    [{ name: 'update_flashcard', args: { id, revision: 2, front: 'A1', back: 'B1' } }], [{ name: 'review_queue', args: { mode: 'weak' } }])
  const bodies = await session.ask()
  expect(lastResult(bodies[2]!)).toMatchObject({ data: { items: [{ rating: 1 }] } })
  expect(lastResult(bodies[4]!)).toMatchObject({ data: { id, revision: 3 } })
  expect(lastResult(bodies[5]!)).toMatchObject({ data: { items: [{ front: 'A1', due_at: result.formal!.due_at }] } })
  steps.push([domain('mistakes', 'query')], [{ name: 'list_mistakes', args: {} }])
  await session.ask()
  const entry = lastResult(bodies.at(-1)!).data.items[0]
  expect(lastResult(bodies.at(-1)!).data).toMatchObject({ scope: 'task', state: 'open', state_counts: { open: 1, mastered: 0, dismissed: 0 } })
  for (const [action, revision, state] of [['dismiss', 1, 'dismissed'], ['reopen', 2, 'open']] as const) {
    steps.push([domain('mistakes', 'maintenance')], [{ name: 'read_mistake', args: { id: entry.id } }], [{ name: 'change_mistake_state', args: { id: entry.id, revision, action } }])
    await session.ask({ practice: [{ kind: 'mistake', id: entry.id, question: entry.prompt }] }, false, action)
    expect(lastResult(bodies.at(-1)!)).toMatchObject({ data: { state } })
    if (action === 'dismiss') {
      const list = { name: 'list_mistakes', args: {} }
      steps.push([domain('mistakes', 'query')], [list], [{ ...list, args: { kind: 'quiz' } }])
      await session.ask()
      expect(lastResult(bodies.at(-2)!).data).toMatchObject({ items: [], state_counts: { open: 0, mastered: 0, dismissed: 1 } })
      expect(lastResult(bodies.at(-1)!).data).toMatchObject({ items: [], state_counts: { open: 0, mastered: 0, dismissed: 0 } })
      steps.push([list])
      await session.ask({ practice: [{ kind: 'mistake', id: entry.id, question: entry.prompt }] })
      expect(lastResult(bodies.at(-1)!).data).toMatchObject({ scope: 'selection', items: [{ id: entry.id }], state_counts: { dismissed: 1 } })
      steps.push([countMistakes])
      await session.ask({ practice: [{ kind: 'mistake', id: entry.id, question: entry.prompt }] })
      expect(lastResult(bodies.at(-1)!).data).toEqual({ scope: 'selection', total: 1, open: 0, dismissed: 1, mastered: 0 })
    }
  }
})

test('M3 saves a verified resource citation, rejects cross-task edits and preserves concurrent changes', async () => {
  const steps: Step[] = [], session = fixture(steps, 'progressive'), task_id = session.task
  const host = (type: string, fields: object) => session.store().handle({ type, task_id, ...fields }) as { items: { operation_id: string }[]; resource: { id: string } }
  const source = Buffer.from('first\nsecond')
  const operation_id = host('material.internal.register', { items: [{ display_name: 'Notes', source: 'text' }] }).items[0]!.operation_id
  host('material.internal.begin', { operation_id, byte_length: source.length, media_type: 'text/plain; charset=utf-8' })
  host('material.internal.chunk', { operation_id, offset: 0, data: source.toString('base64') })
  const resource = (await host('material.internal.finish', { operation_id })).resource.id
  const group = domain('notes', 'query', 'sources', 'authoring')
  steps.push([group], [{ name: 'list_note_sources', args: { kind: 'resource' } }], body => {
    const { id, version } = lastResult(body).data.items[0]
    return [{ name: 'read_note_source', args: { kind: 'resource', id, version, part: 1, line: 2 } }]
  }, body => [{ name: 'create_note', args: { note: `## 笔记\n${lastResult(body).data.cite}` } }])
  const bodies = await session.ask({}, false, '按资料写笔记', [resource])
  expect(lastResult(bodies[3]!)).toMatchObject({ data: { text: 'second' } })
  const citation = noteLocation(lastResult(bodies[3]!).data.cite.split('](')[1].slice(0, -1))!
  host('host.library', { action: 'unbind', id: resource, expected_revision: 1, ...stamp(session) })
  steps.push([group], [{ name: 'read_note_source', args: citation }])
  await session.ask()
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ code: 'CONTENT_ACCESS_DENIED' })
  const { id } = lastResult(bodies[4]!).data, readNote = { name: 'read_note', args: { id } }
  const note = `## 新笔记\n${lastResult(bodies[3]!).data.cite}`
  steps.push([group], [readNote], [{ name: 'update_note', args: { id, revision: 1, note } }], [{ name: 'search_notes', args: { query: '新笔记' } }])
  await session.ask()
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ data: { items: [{ id, revision: 2 }] } })
  steps.push([group], [readNote], () => {
    host('host.learning.note', { action: 'update', ...stamp(session), id, expected_revision: 2, note: '用户刚保存', color: 'b' })
    return [{ name: 'update_note', args: { id, revision: 2, note } }]
  }, [{ name: 'create_note', args: { note: '[fake](note-source:resource/no/no/1/1)' } }])
  await session.ask()
  expect(lastResult(bodies.at(-2)!)).toMatchObject({ code: 'REVISION_CONFLICT' })
  expect(lastResult(bodies.at(-1)!)).not.toMatchObject({ status: 'ok' })
  expect(host('host.learning.note', { action: 'list' })).toMatchObject({ items: [{ note: '用户刚保存', revision: 3 }] })
  const other = session.store().create('其他任务').task.id
  const foreign = session.store().handle({ type: 'host.learning.note', task_id: other, action: 'create', ...stamp(session), note: 'PRIVATE', color: 'y' }) as { id: string }
  steps.push([group], [{ name: 'update_note', args: { id: foreign.id, revision: 1, note: 'overwrite' } }])
  await session.ask()
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ code: 'CONTENT_ACCESS_DENIED' })
})

const quizHistory = ['mistakes', 'attempts', 'reviews'].map(section => ({ name: query.name, args: { section } }))

test('quiz prefetch supplies all sections and accepts a single compact publication without labels', async () => {
  const compact = { question: item.question, choices: item.choices, correct_choice: item.correct_choice }
  const session = fixture([[{ name: 'create_quiz', args: { title: '加法', questions: [compact], after: 'finish' } }]], 'progressive')
  const bodies = await session.ask({ generate_quiz: true }, 'create_quiz')
  expect(bodies).toHaveLength(1)
  const page = { items: [], next_cursor: null }
  expect(JSON.parse(bodies[0]!.messages[1]!.content!).quiz_history).toEqual({ mistakes: page, reviews: page, attempts: page })
  const schema = bodies[0]!.tools.find(tool => tool.function.name === 'create_quiz')!.function.parameters
  expect(schema).toMatchObject({ properties: { based_on: expect.any(Object), after: { enum: ['continue', 'respond', 'finish'] } } })
  const bank = session.store().handle({ type: 'host.learning.bank', task_id: session.task, kind: 'question', action: 'list', cursor: 0 }) as BankPage
  expect(bank.items).toHaveLength(1)
  expect(bank.items[0]!.choices).toEqual(item.choices)
})

test.each(['legacy','progressive'] as const)('flashcard requests save a review card, not a quiz (%s)', async policy => {
  const session = fixture([[{ name:'create_flashcard', args:{ front:'加法', back:'合并数量' } }]],policy)
  expect(() => session.submit(session.task,'练习',{generate_quiz:true,generate_flashcards:true})).toThrow()
  const bodies = await session.ask({generate_flashcards:true},false,'把小测验里的知识点制卡')
  expect(names(bodies[0]!)).toContain('create_flashcard')
  expect(names(bodies[0]!)).not.toContain('create_quiz')
  expect(JSON.stringify(bodies[0]!.messages)).toContain('Flashcard mode')
  expect(lastResult(bodies[1]!).status).toBe('ok')
  expect(session.store().handle({type:'host.learning.card',action:'list',task_id:session.task})).toMatchObject({items:[{front:'加法',back:'合并数量'}]})
  expect(session.store().handle({type:'host.learning.bank',task_id:session.task,kind:'quiz',action:'list',cursor:0})).toMatchObject({items:[]})
})

test('legacy chat offers review tools for flashcards without turning a quiz request into card generation', async () => {
  const session = fixture()
  await session.ask({},false,'请制作三张闪卡')
  expect(names(session.bodies[0]!)).toContain('create_flashcard')
  await session.ask({},false,'给我出一套小测验')
  expect(names(session.bodies.at(-1)!)).not.toContain('create_flashcard')
})

test('quiz omission preserves autonomous skill loading and a second delivery after recovery', async () => {
  const session = fixture([[createQuiz], [domain('flashcards', 'authoring')], [{ name: 'create_flashcard', args: { front: '加法', back: '合并数量' } }]], 'progressive')
  const bodies = await session.ask({ generate_quiz: true }, 'create_quiz', '出题并制作闪卡')
  expect(JSON.stringify(bodies[0]!.messages)).toContain('builtin:flashcards')
  expect(names(bodies[1]!)).toContain('load_skill')
  expect(names(bodies[2]!)).toContain('create_flashcard')
  expect(JSON.parse(bodies[1]!.messages[1]!.content!).quiz_delivery).toContain('Published')
  expect(lastResult(bodies[3]!).status).toBe('ok')
  expect(session.store().handle({ type: 'host.learning.card', action: 'list', task_id: session.task })).toMatchObject({ items: [{ front: '加法' }] })
})

test('quiz can continue into a study plan and recover both writes exactly once', async () => {
  const steps: Step[] = [[{ ...createQuiz, args: { ...createQuiz.args, after: 'continue' } }], [domain('study-plan', 'authoring')],
    [goal], body => [{ name: 'create_study_plan', args: { date: lastResult(body).data.today, title: '复习加法' } }], [plans]]
  const session = fixture(steps, 'progressive')
  const bodies = await session.ask({ generate_quiz: true }, 'create_study_plan', '出题并安排今天的复习计划')
  expect(bodies[2]!.tools.find(tool => tool.function.name === 'create_study_plan')!.function.description).toContain(lastResult(bodies[3]!).data.today)
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ data: { items: [{ title: '复习加法', revision: 1 }] } })
  const bank = session.store().handle({ type: 'host.learning.bank', task_id: session.task, kind: 'quiz', action: 'list', cursor: 0 }) as BankPage
  expect(bank.items).toHaveLength(1)
})

test('quiz revisions are discoverable, reject unchanged writes and allow corrections', async () => {
  let current: { id: string; revision: number }
  const update = (question: string) => [{ name: 'update_quiz', args: { ...current, title: '加法', questions: [{ ...item, question }] } }]
  const session = fixture([[createQuiz], body => {
    const { id, revision } = lastResult(body).data
    current = { id, revision }
    return [{ name: 'select_tools', args: { names: ['update_quiz'] } }]
  }, () => update(item.question), () => update('1 × 2 = ?')], 'progressive')
  const bodies = await session.ask({ generate_quiz: true })
  expect(names(bodies[1]!)).not.toContain('update_quiz')
  expect(lastResult(bodies[1]!).data).toMatchObject({ published: true, question_count: 1 })
  expect(names(bodies[2]!)).toContain('update_quiz')
  expect(lastResult(bodies[3]!).code).toBe('PRACTICE_DUPLICATE')
  expect(lastResult(bodies[4]!).data).toMatchObject({ revision: 2, published: true })
})

test('quiz tools can be expanded, but selection cannot activate an unauthorized skill', async () => {
  const select = (...names: string[]) => ({ name: 'select_tools', args: { names } })
  const session = fixture([[select('create_flashcard')], [select('read_review_counts')], [countMistakes], [select()], [finishQuiz]], 'progressive')
  const bodies = await session.ask({ generate_quiz: true })
  expect(lastResult(bodies[1]!).code).toBe('HARNESS_TOOL_UNAVAILABLE')
  expect(names(bodies[1]!)).not.toContain('create_flashcard')
  expect(names(bodies[2]!)).toContain('read_review_counts')
  expect(lastResult(bodies[3]!).status).toBe('ok')
  expect(names(bodies[4]!)).not.toContain('read_review_counts')
})

test('quiz can reuse bank revisions, verify history and respond with the confirmed receipt', async () => {
  const session = fixture([[query], [{ name: 'create_question', args: { item } }], body => {
    const { id, revision } = lastResult(body).data
    return [{ name: 'create_quiz', args: { title: '复习', questions: [{ id, revision }], based_on: ['mistakes'], after: 'respond' } }]
  }], 'progressive')
  const bodies = await session.ask({ generate_quiz: true }, false, '复用题目并说明理由')
  expect(bodies).toHaveLength(4)
  expect(lastResult(bodies[3]!)).toMatchObject({ harness_delivery_after: { action: 'respond' } })
  expect(names(bodies[3]!)).toContain('load_skill')
  expect(JSON.parse(bodies[3]!.messages.at(-2)!.content!)).toMatchObject({ status: 'ok', data: { document: expect.any(String) } })
})

function addReview(session: ReturnType<typeof fixture>, task_id: string, front: string) {
  session.store().handle({ type: 'host.learning.card', action: 'create', task_id, front, back: 'private-back', ...stamp(session) })
  const round = session.store().handle({ type: 'host.learning.card_flow', action: 'open', ...stamp(session) }) as import('../../src/shared/card-flow').FlowSnapshot
  const card = round.current!
  session.store().handle({ type: 'host.learning.card_flow', action: 'rate', task_id, card_id: card.card_id, item_id: card.item_id,
    active_ranges: [], expected_flow_revision: round.flow_revision, expected_revision: card.revision, rating: 3, elapsed_ms: 0, ...stamp(session) })
}

test('large review history respects model capacity and preserves authorized paging', async () => {
  const session = fixture([[{ name: query.name, args: { section: 'reviews', cursor: 10 } }], [finishQuiz]], 'progressive', 8000)
  addReview(session, session.task, 'oldest')
  for (let index = 0; index < 10; index++) addReview(session, session.task, `${index}-${'复习'.repeat(100)}`)
  const bodies = await session.ask({ generate_quiz: true })
  expect(JSON.parse(bodies[0]!.messages[1]!.content!).quiz_history.reviews).toEqual({ omitted_items: 10, next_cursor: 10 })
  expect(lastResult(bodies[1]!).data).toMatchObject({ items: [{ front: 'oldest' }], next_cursor: null })
  expect(bodies).toHaveLength(2)
})

test('quiz publication ignores unrelated new reviews and isolates other tasks', async () => {
  const steps: Step[] = []
  const session = fixture(steps, 'progressive')
  addReview(session, session.store().create('另一个任务').task.id, 'other-task-review')
  steps.push(() => { addReview(session, session.task, 'same-task-review'); return [finishQuiz] })
  const bodies = await session.ask({ generate_quiz: true })
  expect(bodies).toHaveLength(1)
  expect(JSON.stringify(bodies)).not.toMatch(/other-task-review|private-back/)
  const bank = session.store().handle({ type: 'host.learning.bank', task_id: session.task, kind: 'question', action: 'list', cursor: 0 }) as BankPage
  expect(bank.items).toHaveLength(1)
})

test('compact quiz rejects private answer fields outside the schema and invalid choice indexes', async () => {
  const invalid = (fields: object) => [{ name: 'create_quiz', args: { title: '加法', questions: [{ ...item, ...fields }] } }]
  const session = fixture([invalid({ answer: '2' }), invalid({ correct_choice: 2 }), [finishQuiz]], 'progressive')
  const bodies = await session.ask({ generate_quiz: true })
  expect(lastResult(bodies[1]!).code).toBe('HARNESS_TOOL_ARGUMENTS')
  expect(lastResult(bodies[2]!).code).toBe('PRACTICE_INVALID_QUESTION')
  expect(bodies).toHaveLength(3)
})

test('quiz requests correct a premature text response without replaying the draft or duplicating publication', async () => {
  const draft = () => new Response(frame({ content: 'private-draft' }) + frame({}, 'stop') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  for (const steps of [[draft, quizHistory, [finishQuiz]], [quizHistory, draft, [finishQuiz]]]) {
    const session = fixture(steps, 'progressive')
    const bodies = await session.ask({ generate_quiz: true, stream_reply: true })
    expect(bodies).toHaveLength(3)
    expect(JSON.stringify(bodies)).not.toContain('private-draft')
    expect(JSON.stringify(bodies)).toContain('Quiz not published')
    expect(names(bodies[0]!)).toContain('create_quiz')
    expect(names(bodies[2]!)).toEqual(expect.arrayContaining(['create_quiz', 'read_learning_practice', 'read_work_history', 'load_skill']))
    const page = session.store().handle({ type: 'host.learning.bank', task_id: session.task, kind: 'quiz', action: 'list', cursor: 0 }) as BankPage
    expect(page.items).toHaveLength(1)
  }
})

test('an old quiz cannot satisfy a new request and repeated text stops after one correction', async () => {
  const session = fixture([quizHistory, [finishQuiz]], 'progressive')
  await session.ask({ generate_quiz: true })
  const request = session.submit(session.task, '再出一题', { generate_quiz: true })
  await vi.waitFor(() => expect(session.status(session.task, request.request_id).run_state).toMatch(/blocked|failed/))
  expect(session.bodies).toHaveLength(4)
  expect(names(session.bodies[2]!)).not.toContain('finish_work')
})

test('early finish and empty stop cannot replace a confirmed quiz', async () => {
  const empty = () => new Response(frame({}, 'stop') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  const session = fixture([[{ name: 'finish_work', args: {} }], quizHistory, empty, [finishQuiz]], 'progressive')
  const bodies = await session.ask({ generate_quiz: true })
  expect(JSON.parse(bodies[1]!.messages.filter(message => message.role === 'tool').at(-1)!.content!)).toMatchObject({ code: 'HARNESS_TOOL_UNAVAILABLE' })
  expect(bodies[3]!.messages.at(-1)!.content).toContain('Quiz not published')
  expect(bodies).toHaveLength(4)
})

test('repeated premature finish cannot loop or complete a quiz', async () => {
  const finish = { name: 'finish_work', args: {} }
  const session = fixture([[finish], [finish]], 'progressive')
  const request = session.submit(session.task, '出题', { generate_quiz: true })
  await vi.waitFor(() => expect(session.status(session.task, request.request_id).run_state).toMatch(/blocked|failed/))
  expect(session.bodies).toHaveLength(2)
  expect(session.store().handle({ type: 'host.learning.bank', task_id: session.task, kind: 'quiz', action: 'list', cursor: 0 })).toMatchObject({ items: [] })
})

test('M6 a confirmed standalone quiz ends without a trailing dispatch, including recovery', async () => {
  const material = { name: 'publish_learning_material', args: { title: '测试', blocks: [{ ...item, kind: 'exercise', reveal: 'after_submit' }], after: 'finish' } }
  for (const publish of [finishQuiz, material]) {
    const session = fixture([quizHistory, [publish]], 'progressive')
    const bodies = await session.ask({ generate_quiz: true, ...(publish === material ? { skill_refs: [{ id: resources, revision: 2 }] } : {}) }, publish === finishQuiz ? 'create_quiz' : false)
    expect(bodies).toHaveLength(2)
    expect(bodies[1]!.tools.slice(0, bodies[0]!.tools.length)).toEqual(bodies[0]!.tools)
    const page = session.store().handle({ type: 'host.learning.bank', task_id: session.task, kind: 'question', action: 'list', cursor: 0 }) as BankPage
    expect(page.items).toHaveLength(1)
  }
})

test('M6 mixed quiz batches still return all receipts for review', async () => {
  const bodies = await fixture([quizHistory, [finishQuiz, query]], 'progressive').ask({ generate_quiz: true })
  expect(bodies).toHaveLength(3)
  expect(bodies[2]!.messages.slice(-2).map(message => JSON.parse(message.content!).status)).toEqual(['ok', 'ok'])
})

test('prefetched history permits immediate publication and keeps solutions private', async () => {
  const steps: Step[] = [[{ ...createQuiz, args: { ...createQuiz.args, after: 'continue' } }], body => [{ name: 'read_quiz', args: { id: lastResult(body).data.id } }]]
  const session = fixture(steps, 'progressive')
  const bodies = await session.ask({ generate_quiz: true })
  expect(names(bodies[0]!)).toContain('create_quiz')
  expect(names(bodies[0]!)).not.toContain('publish_learning_material')
  expect(names(bodies[0]!)).not.toContain('delete_quiz')
  expect(lastResult(bodies[1]!)).toMatchObject({ status: 'ok', data: { revision: 1, document: expect.any(String) } })
  const quiz = lastResult(bodies[2]!).data
  expect(quiz.questions[0]).toMatchObject({ question: item.question, reveal: 'after_submit' })
  expect(JSON.stringify(quiz)).not.toMatch(/correct_choice|private-solution/)
  const answer = session.store().handle({ type: 'host.learning.practice', action: 'submit', task_id: session.task,
    question: quiz.questions[0].source, intent_key: crypto.randomUUID(), response: { choice: 0 } })
  expect(answer).toMatchObject({ assessment: { result: 'incorrect' } })
  steps.push([createQuiz])
  await session.ask({ generate_quiz: true })
  const summary = JSON.parse(bodies.at(-1)!.messages[1]!.content!).quiz_history
  expect(summary.mistakes.items).toEqual([{ question: item.question, count: 1 }])
  expect(summary.attempts.items).toEqual([{ question: item.question, result: 'incorrect' }])
  expect(JSON.stringify(summary)).not.toMatch(/private-solution|correct_choice|answer_id|response/)
  steps.push([practiceGroups('analytics')], [analytics], [{ name: analytics.name, args: { until: 1 } }])
  await session.ask()
  expect(lastResult(bodies.at(-2)!)).toMatchObject({ data: { sample: 1, graded: 1, incorrect: 1, accuracy: 0, mistake_count: 1 } })
  expect(lastResult(bodies.at(-1)!)).toMatchObject({ data: { sample: 0, accuracy: null, mistake_count: 0 } })
  expect(session.store().handle({ type: 'host.learning.materials', task_id: session.task })).toMatchObject({ materials: [] })
})

test('M2 versioned bank pins order, rejects stale edits and requires a host decision to retire a quiz', async () => {
  const steps: Step[] = []
  const session = fixture(steps, 'progressive')
  const host = (fields: object) => session.store().handle({ type: 'host.learning.bank', task_id: session.task, ...fields })
  const page = (kind: string) => host({ action: 'list', kind, cursor: 0 }) as BankPage
  const run = async (name: string, args: object, group = 'authoring') => {
    steps.push([practiceGroups(group)], [{ name, args }])
    return lastResult((await session.ask()).at(-1)!)
  }
  const first = (await run('create_question', { item })).data
  expect(first).toEqual({ id: expect.any(String), revision: 1 })
  const second = (await run('create_question', { item: { ...item, question: '2-1=?', correct_choice: 0 } })).data
  const quiz = (await run('create_quiz', { title: '测试', questions: [first, second] })).data
  expect(quiz).toMatchObject({ revision: 1, document: expect.any(String) })
  const updated = (await run('update_question', { ...first, item: { ...item, question: '1×2=?' } })).data
  expect(updated).toEqual({ ...first, revision: 2 })
  expect((await run('update_question', { ...first, item })).code).toBe('REVISION_CONFLICT')
  const next = (await run('update_quiz', { id: quiz.id, revision: 1, title: '新版', questions: [second, updated] })).data
  expect(next).toMatchObject({ id: quiz.id, revision: 2 })
  expect(next.document).not.toBe(quiz.document)
  expect((await run('read_quiz', { id: quiz.id, revision: 1 }, 'query')).data.questions.map((row: typeof item) => row.question)).toEqual([item.question, '2-1=?'])
  expect((await run('read_quiz', { id: quiz.id }, 'query')).data.questions.map((row: typeof item) => row.question)).toEqual(['2-1=?', '1×2=?'])
  expect(page('quiz').items).toHaveLength(1)
  const remove = { id: quiz.id, revision: 2 }
  expect((await run('delete_quiz', remove, 'maintenance')).data.state).toBe('awaiting_user_confirmation')
  const caps = session.store().handle({ type: 'host.capabilities' }) as { runtime_epoch: string; workspace_generation: string }
  const decide = (token: string | null, confirm: boolean) => host({ ...remove, kind: 'quiz', action: 'decide', token, confirm,
    expected_epoch: caps.runtime_epoch, workspace_generation: caps.workspace_generation, operation_key: crypto.randomUUID() })
  const token = page('quiz').items[0]!.token
  expect(token).toBeTruthy()
  expect(decide(token, false)).toMatchObject({ deleted: false })
  await run('delete_quiz', remove, 'maintenance')
  expect(() => decide(token, true)).toThrow()
  expect(decide(page('quiz').items[0]!.token, true)).toMatchObject({ deleted: true })
  expect(page('quiz').items).toEqual([])
  expect(page('question').items).toHaveLength(2)
  expect(session.store().handle({ type: 'host.learning.practice', task_id: session.task, action: 'view', question: {
    document_id: quiz.document, block_id: 'block-1', question_revision: 1 } })).toBeTruthy()
}, 15000)

test('M2 rolls back invalid inline questions and does not accept references from another task', async () => {
  const invalid = { ...item, choices: ['one', ' one '] }
  const session = fixture([[practiceGroups('authoring')], [{ name: 'create_quiz', args: { title: 'bad', questions: [item, invalid] } }],
    [{ name: 'create_quiz', args: { title: 'bad', questions: [item, { id: 'foreign', revision: 1 }] } }]], 'progressive')
  const bodies = await session.ask()
  expect(lastResult(bodies[2]!).code).toBe('PRACTICE_INVALID_QUESTION')
  expect(lastResult(bodies[3]!).code).toBe('PRACTICE_NOT_FOUND')
  expect(session.store().handle({ type: 'host.learning.bank', action: 'list', task_id: session.task, kind: 'question', cursor: 0 })).toMatchObject({ items: [] })
})

test('M2 analytics returns null without grades and sidebar cannot acquire writes', async () => {
  const session = fixture([[practiceGroups('authoring')], [practiceGroups('analytics')], [analytics]], 'progressive')
  const bodies = await session.ask({ delivery: 'sidebar' })
  expect(lastResult(bodies[1]!).code).toBe('SKILL_GROUP_UNAVAILABLE')
  expect(names(bodies[2]!)).not.toContain('create_quiz')
  expect(lastResult(bodies[3]!)).toMatchObject({ data: { source: 'measured', sample: 0, accuracy: null, ratings: [] } })
})

test('M2 recovers a published quiz after settlement interruption without duplicating questions', async () => {
  const session = fixture([[practiceGroups('query', 'authoring')], [createQuiz], [{ name: 'list_quizzes', args: {} }]], 'progressive')
  const bodies = await session.ask({}, 'create_quiz')
  const saved = lastResult(bodies[2]!)
  expect(saved).toMatchObject({ status: 'ok', data: { document: expect.any(String) } })
  expect(lastResult(bodies[3]!)).toMatchObject({ data: { items: [{ id: saved.data.id, document: saved.data.document }] } })
  const page = session.store().handle({ type: 'host.learning.bank', task_id: session.task, kind: 'question', action: 'list', cursor: 0 }) as BankPage
  expect(page.items).toHaveLength(1)
})

test('M2 indexes historical inline exercises without re-publishing or revealing answers', async () => {
  const lesson = { name: 'publish_learning_material', args: { title: '讲义', blocks: [{ kind: 'markdown', text: '导读' },
    { ...item, kind: 'exercise', reveal: 'after_submit' }] } }
  const session = fixture([[domain('lecture', 'authoring')], [lesson], [load], [{ name: 'list_quizzes', args: {} }], body => [
    { name: 'read_quiz', args: { id: lastResult(body).data.items[0].id } }]], 'progressive')
  const bodies = await session.ask()
  const result = lastResult(bodies.at(-1)!).data
  expect(result).toMatchObject({ title: '讲义', questions: [{ question: item.question, source: { block_id: 'block-2', question_revision: 1 } }] })
  expect(JSON.stringify(result)).not.toMatch(/correct_choice|private-solution/)
  const page = session.store().handle({ type: 'host.learning.materials', task_id: session.task }) as { materials: unknown[] }
  expect(page.materials).toHaveLength(1)
})

test('M2 refuses same-round authoring and validates required sections even without the quiz shortcut', async () => {
  const author = practiceGroups('authoring')
  const session = fixture([[author, createQuiz], [author], [{ ...createQuiz, args: { ...createQuiz.args, based_on: ['mistakes'] } }]], 'progressive')
  const bodies = await session.ask()
  expect(names(bodies[1]!)).not.toContain('create_quiz')
  expect(lastResult(bodies[3]!).code).toBe('PRACTICE_HISTORY_REQUIRED')
  expect(session.store().handle({ type: 'host.learning.bank', task_id: session.task, kind: 'quiz', action: 'list', cursor: 0 })).toMatchObject({ items: [] })
})
test('M0 captures the legacy wire baseline without contacting a model', async () => {
  const plain = await fixture().ask()
  const quiz = await fixture([[query]]).ask({ generate_quiz: true })
  const method = await fixture().ask(methodInput)
  expect(plain).toHaveLength(1)
  expect(quiz).toHaveLength(2)
  expect(names(plain[0]!)).toContain(query.name)
  expect(JSON.stringify(method)).toContain('Ask one question.')
  console.info('M0 wire bytes', { plain: plain.map(measure), quiz: quiz.map(measure), method: method.map(measure),
    schemas: Object.fromEntries(plain[0]!.tools.map(tool => [tool.function.name, bytes(tool)])) })
})

test('M1 uses the next catalog for authorized reads and drops activations on the next request', async () => {
  const session = fixture([[{ name: 'list_skills', args: {} }], [load], [reference], [query]], 'progressive')
  const bodies = await session.ask()
  expect(bodies).toHaveLength(5)
  expect(names(bodies[0]!)).not.toContain(query.name)
  expect(names(bodies[0]!)).not.toContain(reference.name)
  expect(lastResult(bodies[1]!)).toMatchObject({ data: { items: [{ id: load.args.id, groups: ['query', 'analytics', 'authoring', 'maintenance'] }, { id: resources, groups: ['search', 'read'] },
    { id: 'builtin:mistakes' }, { id: 'builtin:flashcards' }, { id: 'builtin:notes' }, { id: 'builtin:lecture' }, { id: 'builtin:study-plan' }, { id: 'builtin:study-progress' }] } })
  expect(lastResult(bodies[2]!)).toMatchObject({ status: 'ok', data: { added_groups: ['query'], effective_round: 3 } })
  expect(names(bodies[2]!)).toContain(query.name)
  expect(JSON.stringify(bodies[2]!)).not.toContain('Mistakes are open items')
  expect(lastResult(bodies[3]!).data.content).toContain('Mistakes are open items')
  expect(lastResult(bodies[4]!)).toMatchObject({ status: 'ok', data: { items: [] } })
  expect(JSON.stringify(bodies[4]!).split('Follow next_cursor for more')).toHaveLength(2)
  await session.ask()
  expect(names(bodies.at(-1)!)).not.toContain(query.name)
})

test('M1 rejects a mixed load batch and invalid group without enabling any query', async () => {
  const session = fixture([[load, query], [{ ...load, args: { ...load.args, groups: ['query', 'write'] } }], [query]], 'progressive')
  const bodies = await session.ask()
  expect(bodies[1]!.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content!).status)).toEqual(['invalid', 'invalid'])
  expect(lastResult(bodies[2]!).code).toBe('SKILL_GROUP_UNAVAILABLE')
  expect(lastResult(bodies[3]!).status).toBe('invalid')
  expect(session.bindings('skill:%')).toEqual([])
})

test('M1 reuses the committed activation across a crash before settlement and a host policy change', async () => {
  const session = fixture([[load], [query]], 'progressive')
  const bodies = await session.ask({}, true)
  expect(bodies).toHaveLength(3)
  expect(lastResult(bodies[1]!)).toMatchObject({ status: 'ok', data: { effective_round: 2 } })
  expect(lastResult(bodies[2]!)).toMatchObject({ status: 'ok', data: { items: [] } })
  expect(session.bindings('skill:%')).toHaveLength(1)
})

test('M1 shadow is local only and unknown policies retain legacy behavior', async () => {
  expect(runtimeFeatures({ PLIUNA_SKILL_LOADING: 'unknown' })).toEqual(runtimeFeatures({}))
  expect(runtimeFeatures({ PLIUNA_SKILL_LOADING: 'progressive' }).skillLoading).toBe('progressive')
  const shadow = fixture([], 'shadow')
  const bodies = await shadow.ask()
  expect(bodies).toHaveLength(1)
  expect(bodies[0]!.tools).toEqual((await fixture().ask())[0]!.tools)
  expect(shadow.bindings('skill-shadow:%')).toHaveLength(1)
})

test('an outdated shadow catalog skips measurement without blocking legacy requests', async () => {
  const session = fixture([], 'shadow')
  const { kernel } = (session.store() as unknown as { learningHarness: { kernel: HarnessKernel } }).learningHarness
  const original = kernel.binding.bind(kernel)
  vi.spyOn(kernel, 'binding').mockImplementation((run, key) => key === skillPolicyKey
    ? { policy: 'shadow', revision: 'previous', preload: [] } : original(run, key))
  const bodies = await session.ask()
  expect(bodies[0]!.tools).toEqual((await fixture().ask())[0]!.tools)
  expect(session.bindings('skill-shadow:%')).toEqual([])
})

test('M1 validates host-owned references before admitting any model request', async () => {
  const session = fixture([], 'progressive')
  const ref = { id: load.args.id, revision: 2 }
  await expect(session.ask({ skill_refs: [{ ...ref, revision: 1 }] })).rejects.toMatchObject({ code: 'SKILL_REVISION_CONFLICT' })
  await expect(session.ask({ skill_refs: [{ ...ref, id: 'user:other' }] })).rejects.toMatchObject({ code: 'SKILL_UNAVAILABLE' })
  await expect(session.ask({ skill_refs: [ref], ...methodInput })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  await expect(fixture().ask({ skill_refs: [ref] })).rejects.toMatchObject({ code: 'SKILL_UNAVAILABLE' })
  expect(session.bodies).toHaveLength(0)
  const bodies = await session.ask({ skill_refs: [ref] })
  expect(names(bodies[0]!)).toContain(query.name)
  expect(bodies).toHaveLength(1)
})

test('M1 rejects host paths and repeated loads return no duplicate instructions', async () => {
  const session = fixture([[load], [load], [{ ...reference, args: { ...reference.args, path: '../SKILL.md' } }]], 'progressive')
  const bodies = await session.ask()
  expect(lastResult(bodies[2]!).data.added_groups).toEqual([])
  expect(lastResult(bodies[2]!).data.instructions).toBeUndefined()
  expect(lastResult(bodies[3]!).code).toBe('SKILL_FILE_NOT_FOUND')
  expect(session.bindings('skill:%')).toHaveLength(1)
})

test('M6 returns authorized counts without loading details or changing the request prefix', async () => {
  const countCards = { ...countMistakes, args: { domain: 'flashcards' } }
  const session = fixture([[countMistakes, countCards]], 'progressive')
  const task_id = session.task
  for (const owner of [task_id, session.store().create('其他任务').task.id]) {
    session.store().handle({ type: 'host.learning.card', action: 'create', task_id: owner, front: 'private', back: 'secret', ...stamp(session) })
  }
  const bodies = await session.ask({}, false, '我的错题和闪卡有多少？')
  expect(bodies).toHaveLength(2)
  expect(bodies[0]!.messages[0]!.content).toMatch(/mistakes or flashcards, call read_review_counts directly.*\nOnly for missing tools use load_skill/)
  expect(bodies[1]!.tools).toEqual(bodies[0]!.tools)
  expect(bodies[1]!.messages.slice(0, bodies[0]!.messages.length)).toEqual(bodies[0]!.messages)
  expect(names(bodies[1]!)).not.toContain('list_mistakes')
  expect(names(bodies[1]!)).not.toContain('read_flashcard')
  expect(bodies[1]!.messages.slice(-2).map(message => JSON.parse(message.content!).data)).toEqual([
    { scope: 'task', total: 0, open: 0, mastered: 0, dismissed: 0 }, { scope: 'task', total: 1 },
  ])
  expect(session.bindings('skill:%')).toEqual([])
})

test('M6 rejects disabled or revoked count domains and never accepts a task override', async () => {
  const steps: Step[] = [], session = fixture(steps, 'progressive'), catalog = manager(session)
  const disable = (id: string) => catalog.write('set_enabled', { id, expected_revision: 1, enabled: false })
  disable('builtin:flashcards')
  steps.push([{ ...countMistakes, args: { domain: 'flashcards' } }], [{ ...countMistakes, args: { domain: 'mistakes', task: 'global' } }], () => {
    disable('builtin:mistakes')
    return [countMistakes]
  })
  const bodies = await session.ask()
  expect(bodies[0]!.tools.find(tool => tool.function.name === countMistakes.name)?.function.parameters).toMatchObject({ properties: { domain: { enum: ['mistakes'] } } })
  expect(bodies[0]!.messages[0]!.content).toContain('totals of mistakes, call read_review_counts directly')
  expect(lastResult(bodies[1]!).code).toBe('HARNESS_TOOL_ARGUMENTS')
  expect(lastResult(bodies[2]!).code).toBe('HARNESS_TOOL_ARGUMENTS')
  expect(lastResult(bodies[3]!).code).toBe('SKILL_UNAVAILABLE')
  expect(names(bodies[3]!)).not.toContain(countMistakes.name)
  expect(bodies[3]!.messages[0]!.content).not.toContain(countMistakes.name)
})

test('M1 accounts for the additional natural-language discovery round separately', async () => {
  const text = '分析当前任务的错题'
  const before = await fixture([[query]]).ask({}, false, text)
  const after = await fixture([[load], [query]], 'progressive').ask({}, false, text)
  expect(after).toHaveLength(before.length + 1)
  expect(after[1]!.tools.slice(0, after[0]!.tools.length)).toEqual(after[0]!.tools)
  expect(after[1]!.messages[0]).toEqual(after[0]!.messages[0])
  expect(lastResult(after.at(-1)!)).toEqual(lastResult(before.at(-1)!))
  const preload = await fixture([[query]], 'progressive').ask({ skill_refs: [{ id: load.args.id, revision: 2 }] }, false, text)
  const changes = (steps: Wire[]) => steps.filter((body, index) => index && JSON.stringify(body.tools) !== JSON.stringify(steps[index - 1]!.tools)).length
  expect([changes(before), changes(after), changes(preload)]).toEqual([0, 1, 0])
  expect(preload).toHaveLength(before.length)
  expect(lastResult(preload.at(-1)!)).toEqual(lastResult(before.at(-1)!))
  console.info('M6 preload bytes', preload.map(bytes))
  console.info('Natural query bytes', before.map(bytes), after.map(bytes))
})

test('combines read skills in one operation and restores all groups after a crash', async () => {
  const session = fixture([[combined], [list], [query]], 'progressive')
  const bodies = await session.ask({}, true)
  expect(names(bodies[0]!)).not.toContain(read)
  expect(lastResult(bodies[1]!)).toMatchObject({ data: { skills: [
    { id: load.args.id, added_groups: ['query'] }, { id: resources, added_groups: ['search', 'read'] },
  ] } })
  for (const name of [query.name, list.name, read]) expect(names(bodies[1]!).filter(item => item === name)).toHaveLength(1)
  expect(lastResult(bodies[2]!).status).toBe('ok')
  expect(lastResult(bodies[3]!).status).toBe('ok')
  expect(session.bindings('skill:%')).toHaveLength(3)
  for (const phrase of ['Follow next_cursor for more', 'Use listed material keys']) expect(JSON.stringify(bodies[3]!).split(phrase)).toHaveLength(2)
})

test('does not partially activate on failure and expands resource groups individually', async () => {
  const session = fixture([[{ name: 'load_skill', args: { ...load.args, also: [resources, 'user:foreign'] } }],
    [{ name: 'load_skill', args: { id: resources, groups: ['search'] } }], [{ name: 'load_skill', args: { id: resources, groups: ['read'] } }]], 'progressive')
  const bodies = await session.ask()
  expect(lastResult(bodies[1]!).code).toBe('SKILL_UNAVAILABLE')
  expect(names(bodies[1]!)).not.toContain(list.name)
  expect(names(bodies[2]!)).toContain(list.name)
  expect(names(bodies[2]!)).not.toContain(read)
  expect(names(bodies[3]!)).toContain(read)
  expect(names(bodies[3]!)).not.toContain(query.name)
  expect(lastResult(bodies[3]!).data.instructions).toBeUndefined()
  expect(session.bindings('skill:%')).toHaveLength(2)
})

test('pins catalog cursors to the query and work, including after a thread switch', async () => {
  const page = { name: 'list_skills', args: { limit: 1 } }
  let cursor = ''
  const session = fixture([[page], body => {
    cursor = lastResult(body).data.next_cursor
    return [{ name: page.name, args: { cursor, query: 'other' } }]
  }, () => [{ name: page.name, args: { cursor } }], [load], () => undefined, () => [{ name: page.name, args: { cursor } }]], 'progressive')
  const bodies = await session.ask()
  expect(cursor).toBeTruthy()
  expect(lastResult(bodies[2]!).code).toBe('SKILL_CURSOR_STALE')
  expect(lastResult(bodies[3]!).data.items[0].id).toBe(resources)
  const store = session.store()
  const capabilities = store.handle({ type: 'host.capabilities' }) as { runtime_epoch: string; workspace_generation: string }
  store.handle({ type: 'host.messages.thread', task_id: session.task, expected_thread: 'default', expected_epoch: capabilities.runtime_epoch,
    workspace_generation: capabilities.workspace_generation, operation_key: crypto.randomUUID() })
  await session.ask()
  expect(names(bodies[5]!)).not.toContain(query.name)
  expect(lastResult(bodies[6]!).code).toBe('HARNESS_CURSOR_INVALID')
})

test('overlapping requests on one host isolate activation and a late load after cancellation', async () => {
  let release!: (actions: Action[]) => void
  const waiting = new Promise<Action[]>(resolve => { release = resolve })
  const session = fixture([() => waiting, [list]], 'progressive')
  const other = session.store().create('独立任务').task.id
  const first = session.submit(session.task, '甲', { generate_quiz: true })
  await vi.waitFor(() => expect(session.bodies).toHaveLength(1))
  const second = session.submit(other, '乙', { skill_refs: [{ id: resources, revision: 2 }] })
  try {
    await vi.waitFor(() => expect(session.status(other, second.request_id).run_state).toBe('completed'), { timeout: 3000 })
    expect(names(session.bodies[0]!)).toContain(query.name)
    expect(names(session.bodies[0]!)).not.toContain(read)
    expect(names(session.bodies[1]!)).not.toContain(query.name)
    expect(names(session.bodies[1]!)).toContain(read)
    expect(session.status(session.task, first.request_id).run_state).toBe('running')
    session.store().handle({ type: 'run.cancel', task_id: session.task, run_id: first.run_id })
  } finally { release([combined]) }
  await vi.waitFor(() => expect(session.status(session.task, first.request_id).run_state).toBe('cancelled'))
  await session.ask()
  expect(session.bindings('skill:%')).toHaveLength(4)
  expect(names(session.bodies.at(-1)!)).not.toContain(query.name)
  expect(names(session.bodies.at(-1)!)).not.toContain(read)
})

test('M8 only appends after skill activation, repeated reads and restart', async () => {
  const session = fixture([[load],[query],[combined],[query]],'progressive',48000,true)
  const bodies = await session.ask({},true)
  expect(bodies.length).toBeGreaterThanOrEqual(5)
  for (const [index,body] of bodies.slice(1).entries()) {
    const previous = bodies[index]!.messages
    expect(body.messages.slice(0,previous.length)).toEqual(previous)
  }
})

test('preloads selected materials without rewriting earlier tool receipts', async () => {
  const steps: Step[] = []
  const session = fixture(steps, 'progressive', 13000,true)
  const host = (type: string, fields: object) => session.store().handle({ type, task_id: session.task, ...fields }) as { items: { operation_id: string }[]; resource: { id: string } }
  const source = Buffer.from('M1_SOURCE_MARKER ' + 'a'.repeat(2200))
  const operation_id = host('material.internal.register', { items: [{ display_name: 'Notes', source: 'text' }] }).items[0]!.operation_id
  host('material.internal.begin', { operation_id, byte_length: source.length, media_type: 'text/plain; charset=utf-8' })
  host('material.internal.chunk', { operation_id, offset: 0, data: source.toString('base64') })
  const resource_id = (await host('material.internal.finish', { operation_id })).resource.id
  steps.push([{ name: read, args: { resource_id } }], quizHistory, [{ name: 'read_work_history', args: { cursor: 0 } }], [createQuiz])
  const bodies = await session.ask({ generate_quiz: true }, false, '根据资料出题', [resource_id])
  expect(names(bodies[0]!)).toEqual(expect.arrayContaining([read, query.name]))
  expect(JSON.stringify(lastResult(bodies[1]!))).toContain('M1_SOURCE_MARKER')
  expect(bodies[2]!.messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content!))).toMatchObject([
    { status: 'ok', data:{text:expect.stringContaining('M1_SOURCE_MARKER')} }, ...quizHistory.map(() => ({ status: 'ok', data: { items: [] } })),
  ])
  expect(lastResult(bodies[3]!).data.receipts).toContain('M1_SOURCE_MARKER')
})

test('after provider context rejection summarizes before retrying with active skills', async () => {
  const session = fixture([[combined], [reference], () => Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 })], 'progressive',48000,true)
  const bodies = await session.ask()
  expect(bodies[3]!.messages[0]?.content).toContain('CONTEXT CHECKPOINT COMPACTION')
  const reduced = bodies[4]!
  expect(bytes(reduced)).toBeLessThan(bytes(bodies[2]!))
  expect(JSON.stringify(reduced)).not.toContain('Mistakes are open items')
  for (const phrase of ['Follow next_cursor for more', 'Use listed material keys']) expect(JSON.stringify(reduced).split(phrase)).toHaveLength(2)
  expect(names(reduced)).toContain(query.name)
  expect(names(reduced)).toContain(read)
})

test('M6 keeps shared delivery data before request IDs and growing conversation indexes', async () => {
  const session = fixture([], 'progressive')
  await session.ask()
  await session.ask({}, false, '查询错题')
  const [first, next] = session.bodies
  expect(first!.tools).toEqual(next!.tools)
  expect(first!.messages[0]).toEqual(next!.messages[0])
  expect(JSON.parse(first!.messages.at(-2)!.content!).history_snapshot).toBe('empty')
  expect(JSON.parse(next!.messages.at(-2)!.content!)).not.toHaveProperty('history_snapshot')
  const contexts = session.bodies.map(body => {
    const delivery = JSON.parse(body.messages[1]!.content!).delivery_context
    const origin = JSON.parse(body.messages.at(-2)!.content!).current_input
    expect(delivery).not.toHaveProperty('request_id')
    expect(origin.request_id).toBeTruthy()
    return origin
  })
  expect(contexts[0].request_id).not.toEqual(contexts[1].request_id)
  expect(first!.messages[1]).toEqual(next!.messages[1])
  await session.ask({}, false, '独立问题')
  const indexes = session.bodies.slice(1).map(body => JSON.parse(body.messages[2]!.content!).conversation_index)
  expect(indexes[0].order).toBe('oldest_first')
  expect(indexes[0].items.length).toBeGreaterThan(0)
  expect(indexes[1].items.slice(0, indexes[0].items.length)).toEqual(indexes[0].items)
  expect(next!.messages[2]!.content).toContain('conversation_index')
  expect(next!.messages.at(-1)!.content).toBe('查询错题')
})

test('M6 distinguishes chat defaults from publication permission and ends confirmed sidebar answers once', async () => {
  const answer = { name: 'deliver_learning_reply', args: { delivery: 'sidebar', message_role: 'answer', text: '一次回答', after: 'finish' } }
  const session = fixture([[answer]], 'progressive')
  const bodies = await session.ask()
  expect(bodies).toHaveLength(1)
  expect(JSON.parse(bodies[0]!.messages[1]!.content!).delivery_context).toMatchObject({ default_reply: 'chat', material_publication_allowed: true })
  expect(names(bodies[0]!)).toContain('publish_learning_pages')
  expect(names(bodies[0]!)).not.toContain('finish_work')
  const messages = session.store().handle({ type: 'host.messages.page', task_id: session.task }) as { items: { role: string; text: string }[] }
  expect(messages.items.filter(item => item.role === 'assistant').map(item => item.text)).toEqual(['一次回答'])
  await session.ask({ delivery: 'sidebar' })
  expect(JSON.parse(bodies[1]!.messages[1]!.content!).delivery_context).toMatchObject({ default_reply: 'chat', material_publication_allowed: false })
  expect(names(bodies[1]!)).not.toContain('publish_learning_pages')
  expect(names(bodies[1]!)).not.toContain('finish_work')
})

test('M6 finishes only explicit standalone confirmed pages including after recovery', async () => {
  const pages = [{ slot: 'review', title: '复习', body_markdown: '矩阵' }]
  const name = 'publish_learning_pages'
  const publish = { name, args: { pages, after: 'finish' } }
  for (const restart of [false, name] as const) {
    const session = fixture([[publish]], 'progressive')
    expect(await session.ask({}, restart, '发布页面')).toHaveLength(1)
  }
  for (const batch of [[{ name, args: { pages } }], [{ name, args: { pages, after: 'continue' } }], [publish, countMistakes]]) {
    const bodies = await fixture([batch], 'progressive').ask()
    expect(bodies).toHaveLength(2)
    expect(names(bodies[1]!)).toContain('finish_work')
  }
  const retry = await fixture([[{ name, args: { ...publish.args, pages: [...pages, ...pages] } }], [publish]], 'progressive').ask()
  expect(retry).toHaveLength(2)
  expect(lastResult(retry[1]!).status).toBe('failed')
}, 30000)

test('M6 keeps skill discovery in the shared system prefix across note selections', async () => {
  const session = fixture([], 'progressive')
  await session.ask({ skill_refs: [{ id: 'builtin:notes', revision: 1 }] })
  await session.ask({ notes: [{ id: 'note', text: '复习矩阵', color: 'y' }] })
  expect(session.bodies[0]!.tools).toEqual(session.bodies[1]!.tools)
  const [plain, selected] = session.bodies.map(body => body.messages[0]!.content!)
  expect(plain).toContain('builtin:practice')
  expect(selected).toContain('delivery_context.notes')
  expect(selected!.startsWith(plain!.trimEnd())).toBe(true)
})

test('M6 only offers silent finish after a delivery from the current work', async () => {
  const finish = { name: 'finish_work', args: {} }
  const reply = { name: 'deliver_learning_reply', args: { delivery: 'sidebar', text: '当前回答', message_role: 'answer', after: 'continue' } }
  const bodies = await fixture([[countMistakes], [finish], [reply], [finish]], 'progressive').ask()
  expect(bodies).toHaveLength(4)
  expect(names(bodies[1]!)).not.toContain('finish_work')
  expect(lastResult(bodies[2]!).code).toBe('HARNESS_TOOL_UNAVAILABLE')
  expect(names(bodies[3]!)).toContain('finish_work')
})

test('M6 keeps follow-up history readable without injecting prior text into standalone requests', async () => {
  const steps: Step[] = [], session = fixture(steps, 'progressive')
  await session.ask({}, false, 'SEED_TURN_157')
  steps.push([{ name: 'recall_learning_history', args: {} }])
  const bodies = await session.ask({}, false, '复述上一条问题')
  expect(JSON.parse(bodies[1]!.messages[2]!.content!).conversation_index).toMatchObject({ text_included: false, read_with: 'recall_learning_history', latest_turn_args: {} })
  expect(JSON.stringify(bodies[1]!.messages)).not.toMatch(/SEED_TURN_157|history_snapshot/)
  expect(lastResult(bodies[2]!).data.items).toContainEqual(expect.objectContaining({ text: 'SEED_TURN_157' }))
  expect(lastResult(bodies[2]!).data).toMatchObject({ turn: 'latest', messages_complete: true, older_turns: false })
  expect(JSON.stringify(lastResult(bodies[2]!).data)).not.toContain('next_cursor')
  expect(JSON.stringify((await fixture().ask())[0]!.messages)).not.toContain('history_snapshot')
})

test('M6 retains continuation cursors for long messages and older turns', async () => {
  const steps: Step[] = [], session = fixture(steps, 'progressive')
  await session.ask({}, false, '第一轮')
  await session.ask({}, false, '长消息'.repeat(500))
  steps.push([{ name: 'recall_learning_history', args: {} }])
  const bodies = await session.ask({}, false, '上一轮')
  const turn = lastResult(bodies.at(-1)!).data
  expect(turn).toMatchObject({ messages_complete: false, next_cursor: expect.any(String) })
  expect(turn.items).toContainEqual(expect.objectContaining({ role: 'user', next_cursor: expect.any(String) }))
})

test('M6 rebuilds the shared prefix when a note changes or is removed', async () => {
  const session = fixture([], 'progressive')
  for (const text of ['FIRST_NOTE_BODY', 'UPDATED_NOTE_BODY']) {
    await session.ask({ notes: [{ id: 'same-note', text, color: 'y' }] })
    const delivery = session.bodies.at(-1)!.messages[1]!.content!
    expect(JSON.parse(delivery).delivery_context.notes).toMatchObject([{ id: 'same-note', text }])
    expect(delivery).not.toContain('"request_id"')
  }
  expect(JSON.stringify(session.bodies[1])).not.toContain('FIRST_NOTE_BODY')
  await session.ask()
  expect(JSON.stringify(session.bodies[2])).not.toMatch(/FIRST_NOTE_BODY|UPDATED_NOTE_BODY|same-note/)
})

test('M6 unselected skills cannot change the system prefix, schemas or ordinary wire size', async () => {
  const empty = (await fixture([], 'progressive').ask())[0]!
  const session = fixture([], 'progressive'), catalog = manager(session)
  for (let index = 0; index < 100; index++) {
    const id = crypto.randomUUID()
    const files = ['SKILL.md', `references/unused-${index}.md`].map(path => ({ path, body: Buffer.from('PRIVATE_METHOD'.repeat(1000)).toString('base64') }))
    await session.store().handle({ type: 'host.skill.package', id, action: 'chunk', index: 0, body: Buffer.from(JSON.stringify(files)).toString('base64') })
    await session.store().handle({ type: 'host.skill.package', id, action: 'preview', count: 1, format: 'folder' })
    const ref = catalog.save({ package_id: id, name: `unused-${index}`, instructions: 'PRIVATE_METHOD'.repeat(1000) })
    if (index % 2) catalog.write('set_enabled', { id: ref.id, expected_revision: 1, enabled: false })
  }
  const populated = (await session.ask())[0]!
  expect(populated.messages[0]).toEqual(empty.messages[0])
  expect(populated.tools).toEqual(empty.tools)
  expect(bytes(populated)).toEqual(bytes(empty))
  expect(JSON.stringify(populated)).not.toMatch(/PRIVATE_METHOD|unused-/)
  for (let index = 0; index < 10; index++) await session.ask({}, false, `长会话 ${index} ${'历史'.repeat(500)}`)
  const last = session.bodies.at(-1)!
  expect(last.messages[0]).toEqual(empty.messages[0])
  expect(last.tools).toEqual(empty.tools)
  expect(session.bodies).toHaveLength(11)
  console.info('M6 stable prefix', { ordinary: bytes(empty), populated: bytes(populated), long: bytes(last) })
}, 30000)

test('M6 compacts only optional descriptions before rejecting an oversized protected request', async () => {
  const full = (await fixture([], 'progressive').ask())[0]!
  const limit = bytes({ messages: full.messages, tools: full.tools }) + 256 - 1
  const compact = (await fixture([], 'progressive', limit).ask())[0]!
  expect(bytes(compact)).toBeLessThan(bytes(full))
  expect(compact.tools).toEqual(full.tools)
  expect(compact.messages[0]!.content).toContain('builtin:practice(query,analytics,authoring,maintenance)')
  expect(compact.messages.at(-1)).toEqual(full.messages.at(-1))
  const small = fixture([], 'progressive', limit)
  const request = small.submit(small.task, '用户正文'.repeat(500))
  await vi.waitFor(() => expect(small.status(small.task, request.request_id)).toMatchObject({ run_reason: 'SKILL_CONTEXT_INSUFFICIENT' }))
  expect(small.bodies).toHaveLength(0)
})

test('M6 rollback preserves confirmed content and versions, not active tool grants', async () => {
  const session = fixture([[domain('lecture', 'authoring')], [publishLesson]], 'progressive')
  const ref = manager(session).save()
  await session.ask({ skill_refs: [ref] })
  const materials = () => session.store().handle({ type: 'host.learning.materials', task_id: session.task })
  const original = materials()
  expect(original).toMatchObject({ materials: [expect.objectContaining({ title: publishLesson.args.title })] })
  for (const policy of ['legacy', 'shadow', 'progressive'] as const) {
    session.reopen(policy)
    const count = session.bodies.length
    const body = (await session.ask({ skill_refs: [ref] })).at(-1)!
    expect(session.bodies).toHaveLength(count + 1)
    expect(JSON.stringify(body.messages)).toContain('PRIVATE_METHOD')
    expect(names(body).includes('load_skill')).toBe(policy === 'progressive')
    expect(names(body).includes(publishLesson.name)).toBe(policy !== 'progressive')
    expect(materials()).toEqual(original)
  }
})

test('M6 missing progressive manifest blocks dispatch rather than upgrading a bound work', async () => {
  const session = fixture([], 'progressive')
  const { kernel } = (session.store() as unknown as { learningHarness: { kernel: HarnessKernel } }).learningHarness
  const original = kernel.binding.bind(kernel)
  vi.spyOn(kernel, 'binding').mockImplementation((run, key) => key === skillPolicyKey
    ? { policy: 'progressive', revision: 'removed', preload: [] } : original(run, key))
  const request = session.submit(session.task, '解释')
  await vi.waitFor(() => expect(session.status(session.task, request.request_id)).toMatchObject({ state: 'confirmation_required', code: 'SKILL_RESTORE_BLOCKED' }))
  expect(session.bodies).toHaveLength(0)
})

test('quiz references preload practice once without enabling quiz authoring', () => {
  const practice = [{ kind: 'quiz' }, { kind: 'quiz' }, { kind: 'mistake' }]
  expect(skillPlan('progressive', false, [], false, { practice })).toMatchObject({
    quiz: false, preload: ['builtin:mistakes', 'builtin:practice'],
  })
  expect(skillPlan('progressive', false).preload).toEqual([])
})

test('M1 compares wire costs and preloads explicit quiz requests without routing', async () => {
  const sample = async (policy: SkillPolicy) => {
    const plain = await fixture([], policy).ask()
    const quiz = await fixture([quizHistory, ...(policy === 'progressive' ? [[finishQuiz]] : [])], policy).ask({ generate_quiz: true })
    const method = await fixture([], policy).ask(methodInput)
    expect(quiz).toHaveLength(2)
    expect(names(quiz[0]!)).toContain(query.name)
    if (policy === 'progressive') expect(JSON.stringify(quiz[0]!.messages)).toContain('quiz_history')
    expect(lastResult(quiz[1]!).status).toBe('ok')
    const first = measure(plain[0]!)
    const wire = [...plain, ...quiz, ...method].map(body => measure(body).wire)
    return { first, wire, total: wire.reduce((sum, size) => sum + size, 0) }
  }
  const before = await sample('legacy'), after = await sample('progressive')
  console.info('M1 comparison', { before, after })
  expect(after.first.rules + after.first.tools).toBeLessThan(before.first.rules + before.first.tools)
  expect(after.total).toBeLessThanOrEqual(before.total)
})

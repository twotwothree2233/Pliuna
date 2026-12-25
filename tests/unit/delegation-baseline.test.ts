import { randomUUID } from 'node:crypto'
import { currentInput } from '../helpers/current-input'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { expect, it, vi } from 'vitest'
import { runtimeFeatures } from '../../src/runtime/features'
import { ChatAdapter, type ChatMessage, type Completion } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import { SubmissionFixtureStore as RuntimeStore } from '../helpers/submission-store'
import type { LearningFragment, LearningMaterialPage } from '../../src/shared/learning-presentation'
import type { TaskMessagePage } from '../../src/shared/types'

const baseline = process.env.PLIUNA_DELEGATION_CONTROL_BASELINE === '1'
const call = (name: string, args: object, id = name): Completion => ({ finish: 'tool_calls', text: '', calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
const text = (text: string): Completion => ({ finish: 'stop', text, calls: [] })
const result = (messages: ChatMessage[], id: string) => {
  const message = messages.find(item => item.tool_call_id === id)
  return message ? JSON.parse(message.content!) : undefined
}
const fixtures = {
  question: '冰和水共存时，为什么加热却能暂时保持温度？',
  original: '有 20 枚贴纸，分给 4 个人，每人分到几枚？',
  follow: '同样多的贴纸，改成 5 个人分呢？',
  seed: '准备蒸发和凝结的两段学习材料。',
  edit: '纠正我选中的蒸发段落，不改另一段。',
  delegate: '委派一位助手独立复核 3 除以 12 的百分数，再告诉我结论。',
}
const original = '蒸发时，所有水分子一起离开液面。'
const target = '蒸发时，液面上只有部分水分子能脱离液体。'
const keep = '凝结时，水蒸气变成液态水。'
const privateResult = 'PRIVATE: 3 除以 12 等于 25%。'
type State = { request_id: string; run_id: string; run_state: string }

it('keeps ordinary learning effects stable and hands off ordinary work with fewer tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-delegation-pair-'))
  const adapter = new ChatAdapter(), service = new ModelService(adapter)
  service.configure({ type: 'model.configure', configuration: { id: 'paired-control', base_url: 'https://fixture.invalid/v1',
    wire_model_id: 'fixture', compatibility_profile: 'chat-max-tokens' }, api_key: 'fixture', confirm_memory_only: true })
  const store = new RuntimeStore(root, service, runtimeFeatures({}), undefined, process.execPath)
  try {
    const db = (store as unknown as { db: Database.Database }).db
    const task = store.create('Paired controlled learning').task.id
    const host = <T,>(type: string, data: object = {}) => store.handle({ type, task_id: task, ...data }) as T
    const timeline = () => host<TaskMessagePage>('host.messages.page').items
    const catalog = () => host<LearningMaterialPage>('host.learning.materials').materials
    const fragment = () => host<LearningFragment>('host.learning.fragment', { material_id: catalog()[0]!.document_id })
    const observed: { prompt: string; tools: string[]; action: string[] }[] = []
    const submit = async (value: string, focus?: object) => {
      let driverError: unknown
      const originalComplete = adapter.complete
      adapter.complete = async (...args) => {
        try { return await originalComplete(...args) } catch (error) { driverError = error; throw error }
      }
      try {
        const request = host<State>('request.submit', { request_key: randomUUID(), text: value, model_config_id: 'paired-control', resource_ids: [], import_ids: [],
          learning_workspace: { delivery: 'material', ...(focus ? { focus } : {}) } })
        await vi.waitFor(() => { if (driverError) throw driverError; expect(host<State>('request.status', { request_id: request.request_id }).run_state).toBe('completed') })
        return request
      } finally { adapter.complete = originalComplete }
    }
    adapter.complete = async (_config, _key, messages, tools) => {
      const input = currentInput(messages)
      const parent = Object.values(fixtures).includes(input) ? input : undefined
      const child = messages.some(item => item.role === 'user' && item.content === 'Independently verify 3 divided by 12.')
      const pick = (): Completion => {
        if (child) {
          expect(parent).toBeUndefined()
          expect(tools?.some(item => item.function.name === 'finish_work')).toBe(baseline)
          return baseline ? call('finish_work', { internal_result: privateResult }) : text(privateResult)
        }
        if (parent === fixtures.question) return text('输入的热量用于熔化，冰和水共存时温度可以不变。')
        if (parent === fixtures.original) return text('每人 5 枚贴纸。')
        if (parent === fixtures.follow) {
          if (!result(messages, 'recall_learning_history')) return call('recall_learning_history', { query: '20 枚贴纸' })
          expect(JSON.stringify(result(messages, 'recall_learning_history'))).toContain(fixtures.original)
          return text('还是 20 枚；20 ÷ 5 = 4，每人 4 枚。')
        }
        if (parent === fixtures.seed) return result(messages, 'publish_learning_material') ? call('finish_work', {})
          : call('publish_learning_material', { title: '水的变化', blocks: [{ kind: 'markdown', text: original }, { kind: 'markdown', text: keep }] })
        if (parent === fixtures.edit) {
          const changed = result(messages, 'content_submit')
          if (changed) { expect(changed.status).toBe('ok'); return call('finish_work', {}) }
          const current = fragment(), address = { documentId: current.document_id, version: current.version }, blockId = current.blocks[0]!.id
          const read = result(messages, 'content_read')
          if (!read) return call('content_read', { ...address, blockId })
          expect(JSON.parse(read.data.body).block.text).toBe(original)
          return call('content_submit', { ...address, readRefs: [read.data.readRef], edits: [{ type: 'replace', blockId, body: target }] })
        }
        expect(parent).toBe(fixtures.delegate)
        if (!result(messages, 'register_work')) return call('register_work', { items: [{ key: 'review', instruction: 'Independently verify 3 divided by 12.', grants: [] }] })
        const awaited = result(messages, 'await_work')
        if (!awaited) return call('await_work', { key: 'review' })
        if (baseline && !result(messages, 'work_status')) return call('work_status', { key: 'review' })
        const inbox = messages.filter(item => item.role === 'user' && item.content?.includes('"delegated_attention"'))
          .map(item => JSON.parse(item.content!).delegated_attention).at(-1)
        expect(baseline ? result(messages, 'work_status').data.text : awaited.data.text ?? inbox?.results?.[0].text).toBe(privateResult)
        return text('核对后，不合格率是 25%。')
      }
      const outcome = pick()
      observed.push({ prompt: parent ?? 'child', tools: tools?.map(tool => tool.function.name) ?? [], action: outcome.calls.map(call => call.function.name) })
      return outcome
    }
    const question = await submit(fixtures.question)
    await submit(fixtures.original)
    const follow = await submit(fixtures.follow)
    await submit(fixtures.seed)
    const before = fragment(), edit = await submit(fixtures.edit, { document_id: before.document_id, version: before.version, block_id: before.blocks[0]!.id })
    const after = fragment()
    expect(catalog()).toHaveLength(1)
    expect(after.document_id).toBe(before.document_id)
    expect(after.version).not.toBe(before.version)
    expect(after.blocks.map(item => item.fallback)).toEqual([target, keep])
    expect(after.blocks[1]!.id).toBe(before.blocks[1]!.id)
    const delegated = await submit(fixtures.delegate)
    const replies = (request: State) => timeline().filter(item => item.request_id === request.request_id && item.role === 'assistant')
    expect(replies(question)).toMatchObject([{ delivery: 'learning-sidebar', text: '输入的热量用于熔化，冰和水共存时温度可以不变。' }])
    expect(replies(follow)).toMatchObject([{ delivery: 'learning-sidebar', text: '还是 20 枚；20 ÷ 5 = 4，每人 4 枚。' }])
    expect(replies(edit).map(item => item.delivery)).toEqual(['learning-material'])
    expect(replies(delegated)).toMatchObject([{ delivery: 'learning-sidebar', text: '核对后，不合格率是 25%。' }])
    expect(JSON.stringify(timeline())).not.toContain(privateResult)
    const counters = (run: string) => [
      db.prepare('SELECT count(*) FROM harness_work_inputs i JOIN harness_work w ON w.id=i.work_id WHERE w.run_id=?').pluck().get(run),
      db.prepare('SELECT count(*) FROM harness_work_awaits i JOIN harness_work w ON w.id=i.work_id WHERE w.run_id=?').pluck().get(run),
      db.prepare('SELECT count(*) FROM harness_input_handoffs i JOIN harness_work w ON w.id=i.work_id WHERE w.run_id=?').pluck().get(run),
      db.prepare("SELECT count(*) FROM harness_bindings WHERE run_id=? AND (binding_key LIKE 'work-await-seen:%' OR binding_key LIKE 'work-result:%')").pluck().get(run),
    ]
    for (const request of [question, follow, edit]) expect(counters(request.run_id)).toEqual([0, 0, 0, 0])
    const execution = observed.filter(item => [fixtures.delegate, 'child'].includes(item.prompt))
    expect(execution.flatMap(item => item.action).sort()).toEqual(baseline ? ['await_work', 'finish_work', 'register_work', 'work_status'] : ['await_work', 'register_work'])
    console.info(JSON.stringify({ baseline, delegationTurns: execution.length, delegationCalls: execution.flatMap(item => item.action),
      ordinary: [question, follow, edit].map(item => ({ prompt: timeline().find(message => message.request_id === item.request_id && message.role === 'user')?.text,
        counters: counters(item.run_id), deliveries: replies(item).map(reply => reply.delivery) })), observed, preservedBlock: after.blocks[1]!.fallback }))
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

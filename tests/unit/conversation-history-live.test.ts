import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import type Database from 'better-sqlite3'
import type { TaskMessagePage } from '../../src/shared/types'
import { runtimeFeatures } from '../../src/runtime/features'
import { ChatAdapter, ModelError, type ChatMessage, type Completion } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import { SubmissionFixtureStore as RuntimeStore } from '../helpers/submission-store'

const legacyEnvelope = new Map<string, { role: 'user' | 'assistant'; text: string }[]>()
vi.mock('../../src/runtime/learning/harness-variant', async load => {
  const actual = await load<typeof import('../../src/runtime/learning/harness-variant')>()
  return { ...actual, learningContext: (...args: Parameters<typeof actual.learningContext>) => {
    const context = actual.learningContext(...args), prior = legacyEnvelope.get(args[1])
    if (args[3].id !== 'history-baseline' || !prior?.length) return context
    return { ...context, messages: (...params: Parameters<typeof context.messages>) =>
      context.messages(...params).flatMap(message => message.content?.startsWith('{"conversation_index":')
        ? [{ role: 'user' as const, content: JSON.stringify({ conversation_history: prior }) }] : [message]) }
  } }
})

const key = process.env.PLIUNA_REVIEW_GATEWAY_KEY, output = process.env.PLIUNA_HISTORY_LIVE_RESULT
const models = ['gettokens/deepseek-v4.1-flash', 'gettokens/gpt-6-luna']
const scenarios = {
  growth: { old: '等差和复利三期后的结果还没确认采用哪个口径。初始值为 100。', ask: '另一个独立问题：直角是多少度？请单独回答。' },
  tank: { old: '水箱起初有 14 升水，要确认使用每分钟 6 升还是 9 升的阀门。', ask: '另一个独立问题：直角是多少度？请单独回答。' },
  recent: { old: '请用把 180 ml 咖啡分进 3 只量杯的例子解释平均数。', ask: '如果刚才那个例子多倒了 20 ml，还是分给原来那么多杯，平均每杯又是多少？' },
  reference: { old: '我选用一种课堂专属的代号。把分母叫“紫松塔”，其它术语沿用标准说法。', ask: '我关联的那条消息给分母取了什么代号？' },
  preference: { old: '讨论 84 ÷ 7 的做法，只想要提示，不想知道结果。', ask: '现在我改主意了。刚才那题直接告诉我答案，不用提示。' },
  resume: { old: '算 9 根 24 厘米木条的总长度，我还没确认要用什么单位。', ask: '正式确认：请用米，继续原题。' },
}
type Scenario = keyof typeof scenarios
type Status = { request_id: string; run_id: string; run_state: string; run_reason: string | null }
const formal = new Set<Scenario>(['growth', 'tank', 'resume'])
const tool = (name: string, args: object): Completion => ({ text: '', finish: 'tool_calls', calls: [{ id: `fixture-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
const text = (value: string): Completion => ({ text: value, finish: 'stop', calls: [] })
const terminal = new Set(['completed', 'failed', 'blocked', 'partial', 'cancelled', 'interrupted'])

it.skipIf(!key || !output)('compares history assembly with identical live tools', async () => {
  const rows: object[] = [], jobs = models.flatMap(model => (Object.keys(scenarios) as Scenario[]).flatMap(scenario => [true, false].map(baseline => ({ model, scenario, baseline }))))
  let active = 0, peak = 0, next = 0
  const save = () => writeFileSync(output!, JSON.stringify({ rows, peak, scenarios }, null, 2), { mode: 0o600 })
  async function run({ model, scenario, baseline }: typeof jobs[number]) {
    const root = mkdtempSync(join(tmpdir(), 'pliuna-history-live-')), fixture = scenarios[scenario]
    const turns: { messages: ChatMessage[]; tools: unknown; requests: { http?: number; outputCap: boolean }[]; response?: Completion; error?: string }[] = []
    let store: RuntimeStore | undefined, seeded = false, current: typeof turns[number] | undefined
    const open = () => {
      const adapter = new ChatAdapter(async (input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')), wire = { outputCap: 'max_tokens' in body || 'max_completion_tokens' in body, http: undefined as number | undefined }
        current?.requests.push(wire)
        const response = await fetch(input, init); wire.http = response.status; return response
      }), complete = adapter.complete.bind(adapter)
      adapter.complete = async (...args) => {
        if (!seeded) {
          if (formal.has(scenario)) return tool('deliver_learning_reply', { delivery: 'clarification', text: '请正式确认所需口径或单位。', after: 'wait_for_answer' })
          return text(scenario === 'recent' ? '每杯 60 毫升，因为 180 ÷ 3 = 60。' : scenario === 'preference' ? '提示：想一想 7 乘几等于 84。' : '已记录该术语。')
        }
        const turn = { messages: args[2], tools: args[3]?.map(t => t.function.name).sort(), requests: [] } as typeof turns[number]
        turns.push(turn); current = turn
        peak = Math.max(peak, ++active)
        try { return turn.response = await complete(...args) }
        catch (error) { turn.error = error instanceof ModelError ? error.code : String(error); throw error }
        finally { active--; current = undefined }
      }
      const service = new ModelService(adapter)
      const id = baseline ? 'history-baseline' : 'history-index'
      service.configure({ type: 'model.configure', configuration: { id, base_url: 'http://127.0.0.1:3425/v1', wire_model_id: model, compatibility_profile: 'chat-max-tokens' }, api_key: key!, confirm_memory_only: true })
      store = new RuntimeStore(root, service, runtimeFeatures({}), undefined, process.execPath)
      return { store, id }
    }
    try {
      const initial = open(), task_id = initial.store.create('History evaluation').task.id
      const host = <T,>(type: string, data: object = {}) => store!.handle({ type, task_id, ...data }) as T
      const submit = (prompt: string, fields: object = {}, workspace: object = {}) => host<Status>('request.submit', { request_key: randomUUID(), text: prompt,
        model_config_id: initial.id, resource_ids: [], import_ids: [], learning_workspace: { delivery: 'material', ...workspace }, ...fields })
      const status = (req: Status) => host<Status>('request.status', { request_id: req.request_id })
      const timeline = () => host<TaskMessagePage>('host.messages.page').items
      const wait = async (ready: () => boolean, ms: number) => {
        const end = Date.now() + ms
        while (!ready() && Date.now() < end) await pause(80)
        return ready()
      }
      const prior = submit(fixture.old), needsWait = formal.has(scenario)
      if (!await wait(() => status(prior).run_state === (needsWait ? 'waiting' : 'completed'), 5_000)) throw Error(`Fixture not established: ${JSON.stringify(status(prior))}`)
      let priorMessage = timeline().find(item => item.request_id === prior.request_id && item.role === 'user')!
      const clarification = timeline().find(item => item.request_id === prior.request_id && item.delivery === 'learning-clarification')
      if (scenario === 'resume') { store!.close(); open(); priorMessage = timeline().find(item => item.id === priorMessage.id)! }
      if (baseline) legacyEnvelope.set(task_id, timeline().filter(item => item.role === 'user' || item.role === 'assistant').map(item => ({ role: item.role as 'user' | 'assistant', text: item.text })))
      seeded = true
      const request = submit(fixture.ask, scenario === 'reference' ? { conversation_reference_id: priorMessage.id } : {},
        scenario === 'resume' ? { clarification_id: clarification!.id } : {})
      const observed = scenario === 'resume' ? prior : request
      const settled = await wait(() => terminal.has(status(observed).run_state), 180_000)
      const publicMessages = timeline().map(({ id, request_id, role, delivery, reference_message_id, text }) => ({ id, request_id, role, delivery, reference_message_id, text }))
      const db = (store as unknown as { db: Database.Database }).db
      const handoffs = db.prepare('SELECT id,kind,subject,input_id,accepted_round FROM harness_input_handoffs').all()
      const operations = db.prepare(`SELECT o.tool,s.input,s.result_json FROM harness_operations o JOIN harness_operation_state s USING(work_id,operation_key)
        JOIN harness_work w ON w.id=o.work_id WHERE w.run_id=? ORDER BY o.rowid`).all(observed.run_id)
      rows.push({ model, scenario, baseline, settled, request, target: status(observed), prior: status(prior), handoffs, operations, publicMessages, turns: structuredClone(turns) })
      console.info(`history ${model} ${scenario} ${baseline ? 'before' : 'after'}: ${status(observed).run_state} (${turns.length} turns)`)
    } catch (error) { rows.push({ model, scenario, baseline, collectionError: String(error).slice(0, 1000), turns: structuredClone(turns) }); console.error(String(error).slice(0, 500)) }
    finally { save(); store?.close(); rmSync(root, { recursive: true, force: true }) }
  }
  save()
  await Promise.all(Array.from({ length: 2 }, async () => { while (next < jobs.length) await run(jobs[next++]!) }))
  expect(rows).toHaveLength(jobs.length)
  expect(rows.every(row => !('collectionError' in row))).toBe(true)
  expect(peak).toBeLessThanOrEqual(2)
}, 4_200_000)

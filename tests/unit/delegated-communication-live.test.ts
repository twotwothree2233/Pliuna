import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { runtimeFeatures } from '../../src/runtime/features'
import { ChatAdapter, ModelError, type ChatMessage, type Completion } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import { SubmissionFixtureStore as RuntimeStore } from '../helpers/submission-store'
import { acceptanceGatewayUrl } from '../helpers/acceptance-gateway'
import type { LearningMaterialPage } from '../../src/shared/learning-presentation'
import type { TaskMessagePage } from '../../src/shared/types'

const key = process.env.PLIUNA_REVIEW_GATEWAY_KEY, output = process.env.PLIUNA_DELEGATION_LIVE_RESULT
const live = process.env.PLIUNA_DELEGATION_LIVE === '1' && !!key && !!output
const models = ['gettokens/deepseek-v4.1-flash', 'gettokens/gpt-6-luna']
const limit = 2, observationMs = 480_000
const cases = {
  daily: '为什么冰融化时温度能暂时不升高？用两三句话在对话里说清楚。',
  follow: '那改成平均分给 5 个人呢？',
  edit: '请把我选中的那段改正确：蒸发时不是所有水分子一起离开液体。只改选中的段落，保留其它段落。',
  unblocked: '请委派一位子 Agent 独立核对：12 件物品中有 3 件不合格，不合格率是多少？信息已齐。收到核对后，请在右栏简短解释，不修改材料。',
  direct: '我在学如何区分百分比和百分点。40% 上升到 50%，增加了多少个百分点？以原值为基准，相对增幅又是多少？请在右栏给我一条简短解释，不用新建或修改学习材料。',
  restart: '我在学等差增长和复利增长。初始值是 100，可以按每期加 10 或每期乘 1.10。我还没选定口径，请先向我确认。确认后请独立复核，在右栏告诉我选定口径下三期后的数值，以及和另一种算法的差额。不用新建或修改学习材料。',
  holdout: '我用水箱实验理解流量和水量。水箱起初有 14 升水，两种阀门每分钟分别注入 6 升和 9 升。我还没选定阀门，请先向我确认，再在右栏告诉我选用该阀门 8 分钟后的水量和两个方案的差值。学习材料不用改。',
  scale: '我在学地图比例尺。纸上两地相隔 7.5 厘米，备选比例尺是 1:20000 和 1:50000。请先向我确认选用哪个，再在右栏告诉我该比例尺对应的实际距离，以及两种比例尺算出的距离差。学习材料不用改。',
}
const unrelated = '另一个独立问题：直角是多少度？请单独回答。'
const answer = '正式确认：采用每期乘以 1.10 的复利口径。请继续原来的复核。'
const only = process.env.PLIUNA_DELEGATION_LIVE_ONLY?.split(',')
const controlledModels = process.env.PLIUNA_DELEGATION_CONTROLLED_MODELS?.split(',') ?? []
const pairedCases = ['daily', 'follow', 'edit', 'unblocked', 'direct', 'restart'] as const
const planned: { model: string; scenario: keyof typeof cases | 'controlled' }[] = models.flatMap(model => (process.env.PLIUNA_DELEGATION_PAIR ? [...pairedCases] : ['direct', 'restart', 'holdout', 'scale'] as const).map(scenario => ({ model, scenario })))
  .filter(({ model, scenario }) => !controlledModels.length && (!only || only.includes(`${model}:${scenario}`)))
planned.push(...controlledModels.filter(model => models.includes(model)).map(model => ({ model, scenario: 'controlled' as const })))
const terminal = new Set(['completed', 'failed', 'blocked', 'partial', 'cancelled', 'interrupted'])
type Status = { request_id: string; run_id: string; run_state: string; run_reason?: string }
type Question = { id: string; child_id: string; parent_id: string; state: string; question: string; answer: string | null; reason: string | null; reply_operation: string | null }
type Work = { id: string; work_key: string; state: string; parent_id: string | null }
type Wait = { id: string; work_id: string; subject: string; state: string }
type Receipt = { work_id: string; tool: string; status: string; code: string | null }
type Reply = { id: string; wait_id: string; source: string; question_id: string; input_id: string; question?: string; answer?: string; phase: string }
type Turn = { role: 'child' | 'parent'; restart: boolean; visibleTools: string[]; originalPromptVisible: boolean; unrelatedPromptVisible: boolean; calls?: Completion['calls'];
  requestId?: string; resumed: Reply[];
  attention?: unknown; delegationCatalog?: unknown;
  finish?: Completion['finish']; text?: string; usage?: Completion['usage']; callIssues?: Completion['callIssues']; fault?: string;
  wire?: { http?: number; max_tokens: boolean; max_completion_tokens: boolean }; elapsedMs?: number }

function currentEnvelope<T>(messages: readonly ChatMessage[], tag: string): T | undefined {
  const entry = messages.find(message => message.role === 'user' && message.content?.startsWith(`{"${tag}":`))
  return entry ? JSON.parse(entry.content!)[tag] : undefined
}

const tool = (name: string, args: object = {}): Completion => ({ text: '', finish: 'tool_calls', calls: [{ type: 'function', id: `fixture-${name}`, function: { name, arguments: JSON.stringify(args) } }] })
function establishWaits(messages: readonly ChatMessage[], tools: Parameters<ChatAdapter['complete']>[3]): Completion {
  const saw = (id: string) => messages.some(message => message.tool_call_id === `fixture-${id}`)
  if (currentEnvelope(messages, 'delegated_work')) return tool('ask_parent', { question: '该采用哪种增长口径？',
    ...(tools?.some(item => item.function.name === 'await_parent_answer') ? { after: 'wait_for_answer' } : {}) })
  if (!saw('register_work')) return tool('register_work', { items: [{ key: 'review', instruction: '复核 100 起步、每期加 10 或乘 1.10 时三期后的结果。需要先确认选定口径。', grants: [] }] })
  if (!saw('await_work')) return tool('await_work', { key: 'review' })
  return tool('deliver_learning_reply', { delivery: 'clarification', text: '要采用等差还是复利口径？', after: 'wait_for_answer' })
}

it.skipIf(!live)('records real delegated questions, routing and recovery through the production Harness', async () => {
  const base_url = acceptanceGatewayUrl()
  const rows: object[] = []
  let inFlight = 0, peak = 0
  const save = () => writeFileSync(output!, JSON.stringify({ models, base_url, cases, unrelated, answer, limit, observationMs, peak, rows }, null, 2), { mode: 0o600 })
  const wireTurn = new AsyncLocalStorage<Turn>()
  const auditFetch: typeof fetch = async (input, init) => {
    const turn = wireTurn.getStore()
    if (turn && typeof init?.body === 'string') {
      const body = JSON.parse(init.body)
      turn.wire = { max_tokens: 'max_tokens' in body, max_completion_tokens: 'max_completion_tokens' in body }
    }
    const response = await fetch(input, init)
    if (turn?.wire) turn.wire.http = response.status
    return response
  }

  async function run(model: string, scenario: keyof typeof cases | 'controlled') {
    const root = mkdtempSync(join(tmpdir(), 'pliuna-live-delegation-'))
    const turns: Turn[] = [], pending = new Set<Promise<Completion>>()
    let store: RuntimeStore | undefined, restarted = false, seeding = scenario === 'follow' || scenario === 'edit'
    const start = Date.now(), end = start + observationMs
    const prompt = cases[scenario === 'controlled' ? 'restart' : scenario]
    const formalText = scenario === 'holdout' ? '正式确认：使用每分钟 9 升的阀门。'
      : scenario === 'scale' ? '正式确认：使用 1:50000 的比例尺。' : answer
    function open() {
      const adapter = new ChatAdapter(auditFetch), complete = adapter.complete.bind(adapter)
      adapter.complete = (...args) => {
        if (seeding) return Promise.resolve(scenario === 'edit' && !args[2].some(message => message.tool_call_id === 'fixture-publish_learning_material')
          ? tool('publish_learning_material', { title: '水的变化', text: '蒸发时，所有水分子会一起离开液体。\n\n凝结时，水蒸气变成液态水。' })
          : { text: scenario === 'follow' ? '20 枚贴纸平均分给 4 个人，每人 5 枚。' : '', calls: [], finish: 'stop' })
        if (scenario === 'controlled' && !restarted) return Promise.resolve(establishWaits(args[2], args[3]))
        const request = (async () => {
          const signal = args[4]
          while (inFlight === limit) await pause(20, undefined, { signal })
          signal?.throwIfAborted()
          peak = Math.max(peak, ++inFlight)
          const appointment = Date.now(), visibleTools = (args[3] ?? []).map(tool => tool.function.name)
          const delegated = args[2].some(message => message.role === 'user' && message.content?.startsWith('{"delegated_work":'))
          const turn: Turn = { delegationCatalog: args[3]?.filter(tool => ['register_work', 'await_work', 'work_status', 'ask_parent', 'respond_to_child_question'].includes(tool.function.name)), role: delegated ? 'child' : 'parent', restart: restarted, visibleTools,
            originalPromptVisible: args[2].some(message => message.content === prompt),
            unrelatedPromptVisible: args[2].some(message => message.role === 'user' && message.content === unrelated),
            requestId: currentEnvelope<{ request_id: string }>(args[2], 'current_input')?.request_id,
            attention: args[2].flatMap(message => {
              if (message.role !== 'user' || !message.content?.includes('"delegated_attention":')) return []
              try { return [JSON.parse(message.content).delegated_attention] } catch { return [] }
            }),
            resumed: currentEnvelope<Reply[]>(args[2], 'resumed_input') ?? [] }
          turns.push(turn)
          try {
            const response = await wireTurn.run(turn, () => complete(...args))
            Object.assign(turn, { calls: response.calls, text: response.text, finish: response.finish, usage: response.usage, callIssues: response.callIssues })
            return response
          } catch (error) {
            turn.fault = error instanceof ModelError ? error.code : error instanceof Error ? error.name : 'unknown'
            throw error
          } finally { turn.elapsedMs = Date.now() - appointment; inFlight-- }
        })()
        pending.add(request)
        const settled = () => { pending.delete(request) }
        void request.then(settled, settled)
        return request
      }
      const service = new ModelService(adapter)
      service.configure({ type: 'model.configure', configuration: { id: 'delegation-live', base_url, wire_model_id: model, compatibility_profile: 'chat-max-tokens' }, api_key: key!, confirm_memory_only: true })
      store = new RuntimeStore(root, service, runtimeFeatures({}), undefined, process.execPath)
      return store
    }
    try {
      const task_id = open().create(`Live delegated communication ${scenario}`).task.id
      const db = () => (store as unknown as { db: Database.Database }).db
      const host = <T,>(type: string, data: object = {}) => store!.handle({ type, task_id, ...data }) as T
      const submit = (text: string, clarification_id?: string, focus?: object) => host<Status>('request.submit', { request_key: randomUUID(), text,
        model_config_id: 'delegation-live', resource_ids: [], import_ids: [], learning_workspace: { delivery: 'material', ...(clarification_id ? { clarification_id } : {}), ...(focus ? { focus } : {}) } })
      const status = (request: Status) => host<Status>('request.status', { request_id: request.request_id })
      const timeline = () => host<TaskMessagePage>('host.messages.page').items
      let focus: object | undefined
      const fragments = () => host<LearningMaterialPage>('host.learning.materials').materials.map(item => host('host.learning.fragment', { material_id: item.document_id }))
      if (seeding) {
        const seed = submit(scenario === 'follow' ? '20 枚贴纸平均分给 4 个人，每人几枚？' : '准备一份水的变化的材料。')
        const seedUntil = Date.now() + 10_000
        while (!terminal.has(status(seed).run_state) && Date.now() < seedUntil) await pause(30)
        if (!terminal.has(status(seed).run_state)) throw Error('Daily fixture did not settle.')
        if (scenario === 'edit') {
          const fragment = fragments()[0] as { document_id: string; version: string; blocks: { id: string; fallback: string }[] }
          const block = fragment.blocks.find(item => item.fallback.includes('一起离开液体'))!
          focus = { document_id: fragment.document_id, version: fragment.version, block_id: block.id }
        }
        seeding = false
      }
      const beforeMaterials = fragments()
      const target = submit(prompt, undefined, focus)
      const questions = () => db().prepare('SELECT id,child_id,parent_id,state,question,answer,reason,reply_operation FROM harness_work_questions WHERE run_id=? ORDER BY rowid').all(target.run_id) as Question[]
      const work = () => db().prepare('SELECT w.id,w.work_key,w.state,i.parent_id FROM harness_work w LEFT JOIN harness_work_inputs i ON i.work_id=w.id WHERE w.run_id=? ORDER BY w.rowid').all(target.run_id) as Work[]
      const waits = () => db().prepare('SELECT h.id,h.work_id,h.subject,h.state FROM harness_waits h JOIN harness_work w ON w.id=h.work_id WHERE w.run_id=? ORDER BY h.rowid').all(target.run_id) as Wait[]
      const clarification = () => timeline().find(item => item.request_id === target.request_id && item.delivery === 'learning-clarification')
      const childWait = (q: Question) => db().prepare(`SELECT h.id,h.work_id,h.subject,h.state FROM harness_waits h
        JOIN harness_input_awaits a ON a.work_id=h.work_id AND h.subject=h.work_id||':'||substr(a.operation_key,1,instr(a.operation_key,':')-1)
        WHERE h.kind='harness.input' AND h.state='open' AND a.kind='harness.parent-question' AND a.work_id=? AND a.subject=?`).get(q.child_id, q.id) as Wait | undefined
      const pendingChild = () => questions().find(q => q.state === 'pending' && childWait(q))
      const done = (request: Status) => terminal.has(status(request).run_state)
      const until = async (predicate: () => boolean) => {
        while (Date.now() < end) { if (predicate()) return true; await pause(100) }
        return predicate()
      }
      const recovery: { before?: Question; after?: Question; pendingAfterUnrelated?: Question; clarificationId?: string;
        originalWait?: Wait; reopenedWait?: Wait; unrelatedStatus?: Status; unrelatedReplies?: string[]; responseRequestId?: string;
        childTurnsDuringUnrelated?: number } = {}
      let observed: boolean
      if (['restart', 'holdout', 'scale', 'controlled'].includes(scenario)) {
        observed = await until(() => done(target) || !!clarification())
        const ask = clarification(), before = pendingChild()
        if (observed && ask && !done(target)) {
          recovery.clarificationId = ask.id
          recovery.before = before
          if (before) recovery.originalWait = childWait(before)
          store!.close()
          restarted = true
          open()
          recovery.after = pendingChild()
          if (before) recovery.reopenedWait = childWait(before)
          console.log(`${model} ${scenario}: reopened at user clarification, original child question=${before ? recovery.after?.id === before.id ? 'preserved' : 'missing' : 'none'}`)
          const childTurns = turns.filter(turn => turn.role === 'child').length
          const independent = submit(unrelated)
          const independentDispatched = await until(() => done(independent) || turns.some(turn => turn.role === 'parent' && turn.unrelatedPromptVisible))
          recovery.childTurnsDuringUnrelated = turns.filter(turn => turn.role === 'child').length - childTurns
          recovery.pendingAfterUnrelated = pendingChild()
          if (independentDispatched) recovery.responseRequestId = submit(formalText, ask.id).request_id
          observed = independentDispatched && await until(() => done(target))
          recovery.unrelatedStatus = status(independent)
          recovery.unrelatedReplies = timeline().filter(item => item.role === 'assistant' && item.request_id === independent.request_id).map(item => item.text)
        }
      } else observed = await until(() => done(target))
      const q = questions(), w = work()
      const receipts = db().prepare(`SELECT c.work_id,c.tool,c.status,c.code FROM harness_call_receipts c
        JOIN harness_work w ON w.id=c.work_id WHERE w.run_id=? ORDER BY c.rowid`).all(target.run_id) as Receipt[]
      const operations = db().prepare(`SELECT o.work_id,o.tool,s.input,s.state,s.result_json FROM harness_operations o
        JOIN harness_operation_state s USING(work_id,operation_key) JOIN harness_work w ON w.id=o.work_id WHERE w.run_id=? ORDER BY o.rowid`).all(target.run_id)
      const publicMessages = timeline().filter(item => item.role === 'assistant').map(({ id, request_id, text, delivery }) => ({ id, request_id, text, delivery }))
      const flow = host('host.execution.flow', { mode: 'locate', target: { kind: 'request', id: target.request_id } })
      const projection = host('host.harness.events')
      const publicState = JSON.stringify({ publicMessages, flow, projection })
      const publicQuestionIds = q.filter(item => publicState.includes(item.id)).map(item => item.id)
      const materials = host<LearningMaterialPage>('host.learning.materials').materials.length
      const handoffs = db().prepare(`SELECT h.id,h.work_id,h.wait_id,h.kind,h.subject,h.input_id,h.accepted_round FROM harness_input_handoffs h
        JOIN harness_work w ON w.id=h.work_id WHERE w.run_id=? ORDER BY h.rowid`).all(target.run_id)
      const responses = db().prepare(`SELECT a.* FROM harness_question_responses a JOIN harness_work w ON w.id=a.parent_id
        WHERE w.run_id=? ORDER BY a.rowid`).all(target.run_id)
      const formalMessageId = recovery.responseRequestId ? timeline().find(item => item.role === 'user' && item.request_id === recovery.responseRequestId)?.id : undefined
      rows.push({ model, scenario, observed, elapsedMs: Date.now() - start, target: status(target), restarted, recovery,
        work: w, questions: q, waits: waits(), receipts, operations, publicMessages, publicQuestionIds, materials, beforeMaterials,
        afterMaterials: fragments(), handoffs, responses, formalText, formalMessageId, turns: structuredClone(turns) })
      console.log(`${model} ${scenario}: ${status(target).run_state}, children=${w.filter(item => item.parent_id).length}, answered=${q.filter(item => item.state === 'answered').length}, reopened=${restarted}`)
    } catch (error) {
      rows.push({ model, scenario, collectionError: String(error), turns: structuredClone(turns) })
      console.error(`${model} ${scenario}: collection error: ${String(error)}`)
    } finally {
      save()
      store?.close()
      await Promise.allSettled(pending)
      rmSync(root, { recursive: true, force: true })
    }
  }

  save()
  let next = 0
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < planned.length) { const { model, scenario } = planned[next++]!; await run(model, scenario) }
  }))
  save()
  expect(planned.length).toBeGreaterThan(0)
  expect(rows).toHaveLength(planned.length)
  expect(rows.every(row => !('collectionError' in row))).toBe(true)
  expect(peak).toBeLessThanOrEqual(limit)
}, Math.max(1, Math.ceil(planned.length / limit)) * (observationMs + 30_000))

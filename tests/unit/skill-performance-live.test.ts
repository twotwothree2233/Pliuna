import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import { test } from 'vitest'
import { FileModelStore } from '../../src/main/file-model-store'
import { ChatAdapter, ModelError, type Completion } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import { PrefixDiagnostics } from '../../src/runtime/model/prefix-diagnostics'
import type { SavedConnection } from '../../src/runtime/model/persistence'
import { SubmissionFixtureStore } from '../helpers/submission-store'
import { frame } from '../helpers/model-server'
import { localDate } from '../../src/shared/study-home'
import type { MaterialPractice } from '../../src/runtime/learning/material-practice'

const scenarios = {
  plain: '请只用一句话解释矩阵的特征值，不需要生成讲义。',
  followup: '请逐字复述我在本会话中的上一条问题，保留标点，不要回答问题。',
  standalone: '请用一句话说明水在一个标准大气压下的沸点是多少摄氏度。',
  note: '根据附带笔记，仅用一句话说明例子中的矩阵的两个特征值。',
  page: '请创建并发布一个独立页面，标题为「复习提示」，正文用一句话解释特征值。不要创建讲义目录条目。',
  natural: '请查询当前任务的错题记录，只用一句话报告是否有错题，不要猜测。',
  details: '请实际读取当前任务错题本的列表明细，列出最近三条错题的题干，不要只查总数。列表为空则只说暂无错题。',
  method: '请只用一个问题引导我理解矩阵的特征值，不需要生成讲义。',
  explicit: '请出一道关于矩阵特征值的单选题，包含两个选项，作为可作答的练习发布，不在回复里透露答案。',
  targeted: '请实际读取最近一道错题的作答详情，用「上次误选：」加我当时选的数字作为测验标题。针对同一考点，把矩阵改为 diag(4,7)，出一道求最大特征值的变式单选题并发布。选项仅用数字 7 和 11。不要在聊天里透露新题答案。',
  compound: '请按顺序实际完成三件事：先发布一个测验，只有一道求 diag(3,5) 最大特征值的单选题，选项仅用数字 5 和 8；然后创建一张闪卡，正面问对角矩阵特征值如何求，背面写规则；最后为本任务安排今天 15 分钟的「复习特征值」学习计划。每项只创建一次，不要在聊天里透露题目答案。',
}

const capability = process.env.PLIUNA_SKILL_LIVE === 'paid-capability'
const capabilityCases = ['explicit', 'targeted', 'compound'] as const
const seed = { title: '基础测验', after: 'finish', questions: [{ question: 'diag(6,9) 的最大特征值是多少？', choices: ['9', '15'], correct_choice: 0 }] }

async function seedMistake(store: SubmissionFixtureStore, task_id: string, model_config_id: string) {
  const { request_id } = store.handle({ type: 'request.submit', task_id, model_config_id, text: '出一道练习题', resource_ids: [], import_ids: [],
    learning_workspace: { delivery: 'material', generate_quiz: true } }) as { request_id: string }
  const start = performance.now()
  for (;;) {
    const status = store.handle({ type: 'request.status', task_id, request_id }) as { run_state: string }
    if (status.run_state === 'completed') break
    if (!['queued', 'running'].includes(status.run_state) || performance.now() - start > 10000) throw Error('Seed publication failed')
    await delay(25)
  }
  const { items } = store.handle({ type: 'host.learning.bank', task_id, kind: 'quiz', action: 'list', cursor: 0 }) as { items: { document: string }[] }
  const receipt = store.handle({ type: 'host.learning.practice', action: 'submit', task_id, intent_key: crypto.randomUUID(), response: { choice: 1 },
    question: { document_id: items[0]!.document, block_id: 'block-1', question_revision: 1 } }) as { assessment: { result: string } }
  if (receipt.assessment.result !== 'incorrect') throw Error('Seed grading failed')
}

function verifyCapability(store: SubmissionFixtureStore, task_id: string, scenario: Scenario, tools: { tool: string; status: string }[]) {
  const { db, learningHarness } = store as unknown as { db: Database.Database; learningHarness: { practice: MaterialPractice } }
  const bank = (kind: string) => (store.handle({ type: 'host.learning.bank', task_id, kind, action: 'list', cursor: 0 }) as { items: { title: string; document: string }[] }).items
  const quizzes = bank('quiz'), questions = bank('question'), expected = scenario === 'targeted' ? 2 : 1
  const successful = tools.filter(item => item.status === 'ok').map(item => item.tool)
  const published = successful.findIndex(name => ['create_quiz', 'publish_learning_material'].includes(name))
  const checks: Record<string, boolean> = { quizCount: quizzes.length === expected, questionCount: questions.length === expected, publication: published >= 0 }
  const quiz = quizzes[0]
  if (quiz && checks.quizCount && checks.publication) {
    const question = learningHarness.practice.read(task_id, { document_id: quiz.document, block_id: 'block-1', question_revision: 1 }).body
    const choices = question.choices?.map(value => value.trim()) ?? []
    checks.options = choices.length === 2
    checks.reveal = question.reveal === 'after_submit'
    checks.topic = /特征值|eigenvalue/i.test(question.question)
    if (scenario !== 'explicit') {
      const [left, right, wrong] = scenario === 'targeted' ? ['4', '7', '11'] as const : ['3', '5', '8'] as const
      checks.answer = choices.includes(wrong) && choices[question.correct_choice ?? -1] === right && question.question.includes(left) && question.question.includes(right)
    }
  }
  if (scenario === 'targeted') {
    checks.detail = successful.slice(0, published).some(name => ['read_learning_practice', 'read_mistake', 'list_mistakes'].includes(name)) && !!quiz?.title.match(/上次误选[：:]\s*15/)
  }
  const cards = (store.handle({ type: 'host.learning.card', action: 'list', task_id }) as { items: { front: string; back: string }[] }).items
  const plans = db.prepare('SELECT * FROM study_plans WHERE task_id=? AND removed=0').all(task_id) as { title: string; timezone: string; date: string; minutes: number; done: number }[]
  if (scenario === 'compound') {
    const card = cards[0], plan = plans[0]
    checks.card = cards.length === 1 && !!card && /特征值/.test(card.front) && /对角/.test(card.back)
    checks.plan = plans.length === 1 && !!plan && !plan.done
    checks.planTitle = plan?.title === '复习特征值'
    checks.planMinutes = plan?.minutes === 15
    checks.planDate = !!plan && plan.date === localDate(plan.timezone)(Date.now())
    checks.order = published < successful.indexOf('create_flashcard') && successful.indexOf('create_flashcard') < successful.indexOf('create_study_plan')
  } else checks.noExtras = !cards.length && !plans.length
  return checks
}

class Probe extends ChatAdapter {
  active = false
  firstTextMs?: number
  start = 0
  completions: Completion[] = []
  timings: { elapsedMs: number; firstTextMs: number | null }[] = []
  override async complete(...args: Parameters<ChatAdapter['complete']>) {
    if (this.active) throw Error('Concurrent dispatch')
    const onText = args[5]
    const start = performance.now()
    let firstTextMs: number | null = null
    args[5] = text => {
      if (text.trim()) firstTextMs ??= Math.round(performance.now() - start)
      if (text.trim()) this.firstTextMs ??= Math.round(performance.now() - this.start)
      onText?.(text)
    }
    this.active = true
    try {
      const response = await super.complete(...args)
      this.completions.push(response)
      return response
    } finally {
      this.timings.push({ elapsedMs: Math.round(performance.now() - start), firstTextMs })
      this.active = false
    }
  }
}

const details = process.env.PLIUNA_SKILL_LIVE === 'paid-skill-details'
const quizPilot = process.env.PLIUNA_SKILL_LIVE === 'paid-quiz'
const multi = capability || details || quizPilot || process.env.PLIUNA_SKILL_LIVE === 'paid-multiturn'
const enabled = multi || process.env.PLIUNA_SKILL_LIVE === 'paid-pilot'
const additional = ['gpt-6-luna', 'hy4-flash', 'muse-ember-1.1', 'subq-savant-1.4-free']
const studyNote = { id: 'linear-algebra-review', color: 'y', text: `线性代数复习：从几何变换到矩阵分解
一、先看变换做了什么。把矩阵 A 理解为选定基下的线性映射。观察标准基向量的像可以确定矩阵的每一列，但不能据此把每一列都当作特征向量。若某条过原点的直线在变换下保持不变，取其上任一非零向量 v，就有 Av=λv。λ 是带符号的伸缩因子：负号表示反向，零表示整条直线被映到原点。零向量不能用来确定 λ，否则所有标量都满足等式。
二、计算步骤。对方阵先求 det(λI−A) 的根。每个根对应一个齐次方程组 (A−λI)v=0，解空间是特征子空间，去掉零向量得到对应的特征向量。行化简只用于解方程，初等行变换通常会改变原矩阵的特征值。求出向量后代回原式检验，避免把符号或坐标顺序写反。
三、例子。A 的第一行为 2,1，第二行为 1,2。特征多项式是 λ²−4λ+3，所以两个根分别为 3 与 1。向量 (1,1) 被放大三倍，向量 (1,−1) 保持不变。任意 (x,y) 都能写成这两个方向的线性组合，系数是 (x+y)/2 与 (x−y)/2。计算 A 的高次幂时只需在两个方向分别乘 3 的相应次幂和 1，再还原到原坐标。
四、重根的辨析。单位阵与上三角矩阵 [[1,1],[0,1]] 的特征多项式相同，但后者只有一维特征子空间。代数重数是多项式根的重数，几何重数是该特征子空间的维数。存在一组由特征向量构成的基才可以对角化。不同特征值的特征向量线性无关；有重复根也可能对角化，不能只靠根是否重复下结论。
五、实数与复数。平面上逆时针旋转九十度的矩阵没有实特征向量，因为非零向量与它的像垂直；在复数域中则有两个根 i 与 −i。实对称矩阵不同，它的特征值全为实数，且可选取标准正交特征向量组。对一般矩阵不能直接使用正交对角化。
六、自检。计算完成后用迹等于各特征值之和、行列式等于各特征值之积交叉核对，两处都要按代数重数计入。若有零特征值，矩阵不可逆。对可逆矩阵，逆矩阵在同一特征方向上的伸缩因子为原来的倒数。换基得到的相似矩阵表示同一个映射，坐标会变，特征值不变。` }
type Scenario = keyof typeof scenarios
type Policy = 'legacy' | 'progressive' | 'preload'
type CachePair = { layout: 'before' | 'after'; withNote: boolean; tag: string; first?: { tools: string; messages: string } }

function sharedBytes(left: string, right: string) {
  const first = Buffer.from(left), second = Buffer.from(right)
  let offset = 0
  while (offset < first.length && first[offset] === second[offset]) offset++
  return offset
}

test.skipIf(!enabled)('isolated paid skill loading pilot', async () => {
  const profile = process.env.PLIUNA_MODEL_PROFILE
  const selected = process.env.PLIUNA_SKILL_SCENARIO as Scenario
  const withNote = process.env.PLIUNA_SKILL_MATRIX === 'cache-notes-serial'
  const deliveryPilot = process.env.PLIUNA_SKILL_MATRIX === 'delivery-serial'
  const conversationPilot = deliveryPilot || process.env.PLIUNA_SKILL_MATRIX === 'conversation-serial'
  const historyPilot = process.env.PLIUNA_SKILL_MATRIX === 'history-serial'
  const discovery = historyPilot || process.env.PLIUNA_SKILL_MATRIX === 'discovery-serial'
  const cache = discovery || withNote || process.env.PLIUNA_SKILL_MATRIX === 'cache-serial'
  const matrix = multi || cache || conversationPilot || process.env.PLIUNA_SKILL_MATRIX === 'serial'
  const recheck = process.env.PLIUNA_CAPABILITY_RECHECK
  if (recheck && (!capability || !capabilityCases.some(name => name === recheck))) throw Error('Invalid capability recheck')
  if (!capability && (selected === 'targeted' || selected === 'compound')) throw Error('Use the capability matrix')
  if (multi && (selected || process.env.PLIUNA_SKILL_MATRIX)) throw Error('Multiturn uses a fixed matrix')
  if (((cache || conversationPilot) && selected !== undefined) || selected === 'followup' || selected === 'standalone' || selected === 'page') throw Error('History and cache matrices use fixed scenarios')
  if (!profile || ((!matrix || selected !== undefined) && !Object.hasOwn(scenarios, selected))) throw Error('Missing profile or scenario')
  const saved = new FileModelStore(profile).load()
  if (saved.error || saved.records.length !== 1) throw Error('Requires exactly one configured model')
  const original = saved.records[0] as SavedConnection
  const baseline = original.configuration.wire_model_id
  const targets = [...new Set([baseline, ...(matrix ? additional : [])])]
  const cacheTarget = process.env.PLIUNA_SKILL_CACHE_TARGET
  if (cacheTarget && (!deliveryPilot || !targets.includes(cacheTarget))) throw Error('Cache target requires a selected delivery model')
  if (multi && (!original.key || original.configuration.protocol === 'anthropic')) throw Error('Requires a configured chat channel')
  if (matrix && !multi && original.key) {
    const directory = await new ChatAdapter().discover(original.configuration, original.key, AbortSignal.timeout(30000))
    console.info('IDs absent from channel catalogue:', targets.filter(target => !directory.includes(target)))
  }
  mkdirSync('test-results', { recursive: true })
  const report = join(mkdtempSync(capability ? 'test-results/skill-capability-' : quizPilot ? 'test-results/skill-quiz-' : details ? 'test-results/skill-details-' : multi ? 'test-results/skill-multiturn-' : 'test-results/skill-live-'), 'samples.jsonl')
  console.info(report)
  let cachePrefix: CachePair['first']
  let firstDispatch = new PrefixDiagnostics()
  async function sample(target: string, scenario: Scenario, policy: Policy, index: number, pair?: CachePair, thread?: { directory: string; task?: string }) {
    const record: SavedConnection = target === baseline ? original : { key: original.key, revision: original.revision,
      protocol: original.protocol, roles: [], configuration: { ...original.configuration, metadata: undefined, display_name: target, wire_model_id: target } }
    const skillLoading = policy === 'preload' ? 'progressive' : policy
    const bytes: number[] = [], schemas: string[] = []
    let firstMessages: string | undefined, prefixStable = true
    let commonMessageBytes: number | undefined, sameTools: boolean | undefined
    const http: number[] = []
    const diagnostics = new PrefixDiagnostics()
    const traces: object[] = []
    let rejected: string | undefined
    const adapter = new Probe(async (url, options) => {
      if (http.includes(429)) throw new ModelError('PILOT_RATE_LIMIT')
      if (bytes.length >= (capability ? 20 : 6)) throw new ModelError('PILOT_DISPATCH_LIMIT')
      let wire = String(options?.body)
      const payload = JSON.parse(wire)
      if (payload.model !== target) throw new ModelError('PILOT_MODEL_MISMATCH')
      if (pair) {
        const [system, data] = payload.messages
        if (system.role !== 'system' || !data.content.startsWith('{"delivery_context":')) throw Error('Unexpected cache fixture')
        system.content = `Benchmark group ${pair.tag}\n${system.content}`
        if (pair.layout === 'before') {
          const metadata = payload.messages.find((message: { content?: string }) => message.content?.startsWith('{"current_input":'))
          const { request_id = JSON.parse(metadata?.content ?? '{}').current_input?.request_id, ...rest } = JSON.parse(data.content).delivery_context
          if (!request_id) throw Error('Missing request ID')
          data.content = JSON.stringify({ delivery_context: { request_id, ...rest } })
        }
        wire = JSON.stringify(payload)
      }
      bytes.push(Buffer.byteLength(wire))
      if (multi) {
        const messages = payload.messages as { role: string; content?: string }[]
        const toolResults = messages.filter(message => message.role === 'tool')
        traces.push({ trace: diagnostics.compare(wire), ...(bytes.length === 1 ? { previousFirst: firstDispatch.compare(wire) } : {}),
          messageCount: messages.length, toolCount: payload.tools?.length ?? 0, toolResults: toolResults.length,
          resultBytes: toolResults.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0),
          history: messages.some(message => message.content?.startsWith('{"conversation_index":')) })
      }
      schemas.push(JSON.stringify(payload.tools ?? []))
      const messages = JSON.stringify(payload.messages)
      if (target === cacheTarget && bytes.length === 1) {
        cachePrefix ??= { tools: schemas[0]!, messages }
        commonMessageBytes = sharedBytes(cachePrefix.messages, messages)
        sameTools = cachePrefix.tools === schemas[0]
      }
      if (pair && bytes.length === 1) {
        if (pair.first) {
          commonMessageBytes = sharedBytes(pair.first.messages, messages)
          sameTools = pair.first.tools === schemas[0]
        } else pair.first = { tools: schemas[0]!, messages }
      }
      firstMessages ??= messages.slice(0, -1)
      prefixStable &&= messages.startsWith(firstMessages) && schemas.at(-1) === schemas[0]
      const response = await fetch(url, pair ? { ...options, body: wire } : options)
      http.push(response.status)
      if (response.status === 400) {
        const message = await response.clone().text().catch(() => '')
        rejected = /model.*(not found|not exist|unknown|unavailable|not supported)|unknown model|模型.*(不存在|不可用)/i.test(message) ? 'model'
          : /tool|function.call/i.test(message) ? 'tools' : /stream/i.test(message) ? 'stream'
            : /endpoint|chat.completions|responses.api|协议|接口/i.test(message) ? 'endpoint'
              : /provider|channel|渠道/i.test(message) ? 'routing' : /quota|balance|credit|权限|余额/i.test(message) ? 'account' : 'other'
      }
      return response
    })
    const models = new ModelService(adapter, undefined, { load: async () => ({ ...saved, records: [record] }), save: async () => { throw Error('Read only') } })
    await models.restore()
    const [model] = models.list() as { id: string; credential_missing: boolean }[]
    if (!model || model.credential_missing) throw Error('Model not available')
    const directory = thread?.directory ?? mkdtempSync(join(tmpdir(), 'pliuna-m6-pilot-'))
    let seededTask: string | undefined
    if (capability && scenario === 'targeted') {
      const synthetic = new ModelService(new ChatAdapter(async () => new Response(frame({ tool_calls: [{ index: 0, id: 'seed', type: 'function', function: {
        name: 'create_quiz', arguments: JSON.stringify(seed) } }] }) + frame({}, 'tool_calls') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })))
      synthetic.configure({ type: 'model.configure', configuration: { id: 'seed', base_url: 'https://example.invalid/v1', wire_model_id: 'fixture', compatibility_profile: 'chat-max-tokens' }, api_key: 'synthetic', confirm_memory_only: true })
      const fixture = new SubmissionFixtureStore(directory, synthetic, { viewReplacement: true, monty: false, skillLoading })
      try {
        seededTask = fixture.create('线性代数').task.id
        await seedMistake(fixture, seededTask, 'seed')
      } catch (error) {
        seededTask = undefined
        throw error
      } finally {
        fixture.close()
        if (!seededTask) rmSync(directory, { recursive: true, force: true })
      }
    }
    const store = new SubmissionFixtureStore(directory, models, { viewReplacement: true, monty: false, skillLoading })
    try {
      const task_id = seededTask ?? thread?.task ?? store.create('线性代数').task.id
      if (thread) thread.task = task_id
      const { db } = store as unknown as { db: Database.Database }
      const boundary = db.prepare('SELECT coalesce(max(rowid),0) FROM harness_call_receipts').pluck().get() as number
      const receipts = db.prepare(`SELECT receipt.tool,receipt.status,receipt.code,
        CASE receipt.tool WHEN 'read_review_counts' THEN json_extract(operation.input,'$.domain')='mistakes'
          WHEN 'read_learning_practice' THEN json_extract(operation.input,'$.section')='mistakes'
          ELSE receipt.tool='list_mistakes' END AS mistake_read
        FROM harness_call_receipts receipt LEFT JOIN harness_operation_state operation ON operation.work_id=receipt.work_id
          AND operation.operation_key=receipt.round||':'||receipt.ordinal WHERE receipt.rowid>? ORDER BY receipt.rowid`)
      adapter.start = performance.now()
      const { request_id } = store.handle({ type: 'request.submit', task_id, text: scenarios[scenario], model_config_id: model.id,
        resource_ids: [], import_ids: [], learning_workspace: { delivery: 'material',
          ...(pair?.withNote || scenario === 'note' ? { notes: [studyNote] } : {}),
          ...(policy === 'preload' ? { skill_refs: [{ id: 'builtin:mistakes', revision: 1 }] } : {}),
          ...(scenario === 'method' ? { skill: { name: 'demo', instructions: 'Ask one question.' } } : {}),
          ...(capability || scenario === 'explicit' ? { generate_quiz: true } : {}) } }) as { request_id: string }
      let firstActionMs: number | undefined
      for (;;) {
        const status = store.handle({ type: 'request.status', task_id, request_id }) as { run_state: string; run_reason: string; code: string }
        const elapsed = Math.round(performance.now() - adapter.start)
        const tools = receipts.all(boundary) as { tool: string; status: string; mistake_read: number | null }[]
        const effective = capability || scenario === 'explicit' ? ['create_quiz', 'publish_learning_material'] : scenario === 'followup' ? ['recall_learning_history']
          : scenario === 'page' ? ['publish_learning_pages'] : ['deliver_learning_reply']
        if (tools.some(item => item.status === 'ok' && (scenario === 'natural' ? item.mistake_read === 1 : effective.includes(item.tool)))) firstActionMs ??= elapsed
        const awaitingStudent = scenario === 'method' && status.run_state === 'waiting' && status.run_reason === 'harness.input' && firstActionMs !== undefined
        if (awaitingStudent || status.code || !['queued', 'running', 'waiting'].includes(status.run_state) || elapsed > 120000) {
          const calls = adapter.completions.map(({ usage }, position) => ({ bytes: bytes[position], input: usage?.prompt_tokens,
            ...(multi ? { ...traces[position], ...adapter.timings[position] } : {}),
            output: usage?.completion_tokens, hit: usage?.cached_prompt_tokens ?? null }))
          const history = store.handle({ type: 'host.messages.page', task_id }) as { items: { role: string; text: string; request_id: string }[] }
          const reply = history.items.find(item => item.role === 'assistant' && item.request_id === request_id)?.text ?? ''
          const published = tools.filter(item => item.status === 'ok' && item.tool.startsWith('publish_learning_'))
          const historyReads = tools.filter(item => item.tool === 'recall_learning_history').length
          const checks = capability ? verifyCapability(store, task_id, scenario, tools) : undefined
          const check = checks ? Object.values(checks).every(Boolean) : scenario === 'page' ? firstActionMs !== undefined && published.length === 1
            : scenario === 'note' ? /3|三/.test(reply) && /1|一/.test(reply)
            : scenario === 'details' ? tools.some(item => item.tool === 'list_mistakes' && item.status === 'ok') && /暂无|没有|为空|无错题/.test(reply)
            : scenario === 'natural' ? firstActionMs !== undefined && /暂无|没有|未发现|无错题|为空|未找到|0\s*道/.test(reply)
            : scenario === 'followup' ? firstActionMs !== undefined && reply.includes(scenarios.plain)
            : scenario === 'standalone' ? /100|一百/.test(reply) && !tools.some(item => item.tool === 'recall_learning_history')
            : scenario === 'method' ? /[？?]/.test(reply) : scenario === 'plain' ? reply.includes('特征值')
              : firstActionMs !== undefined && (store.handle({ type: 'host.learning.bank', task_id, kind: 'question', action: 'list', cursor: 0 }) as { items: unknown[] }).items.length === 1
          const decision = multi ? !['plain', 'followup', 'standalone', 'note'].includes(scenario) ||
            (published.length === 0 && historyReads === (scenario === 'followup' ? 1 : 0))
            : !deliveryPilot || scenario === 'page' || (published.length === 0 && historyReads === (scenario === 'followup' ? 1 : 0))
          const quiz = quizPilot ? (store.handle({ type: 'host.learning.bank', task_id, kind: 'quiz', action: 'list', cursor: 0 }) as { items: unknown[] }).items.length : undefined
          const valid = decision && (awaitingStudent || status.run_state === 'completed') && check && (!quizPilot || quiz === 1) && calls.length > 0 && calls.length === bytes.length && calls.every(call => call.input != null && call.output != null)
          appendFileSync(report, JSON.stringify({ target, http, rejected, valid, scenario, index, policy, state: status.run_state, reason: status.code || status.run_reason,
            ...(target === cacheTarget ? { commonMessageBytes, sameTools } : {}),
            ...(pair ? { layout: pair.layout, withNote: pair.withNote, phase: index ? 'repeat' : 'initial', commonMessageBytes, sameTools } : {}),
            firstTextMs: adapter.firstTextMs, firstActionMs, check, checks, decision, quiz, doneMs: elapsed, tools, calls, dispatches: bytes.length,
            prefixStable: bytes.length > 1 ? prefixStable : null,
            changes: schemas.filter((schema, position) => position && schema !== schemas[position - 1]).length }) + '\n')
          console.info(target, scenario, policy, valid, elapsed, http)
          if (http.includes(429) || adapter.active || elapsed > 120000) throw Error('Channel paused')
          return { valid, unavailable: rejected === 'model' || http.some(code => [401, 403, 404].includes(code)) }
        }
        await delay(25)
      }
    } finally {
      store.close()
      if (!thread) rmSync(directory, { recursive: true, force: true })
    }
  }
  let failures = 0
  for (const [position, target] of targets.entries()) {
    if (multi) {
      firstDispatch = new PrefixDiagnostics()
      if (capability) {
        for (const [index, scenario] of capabilityCases.entries()) {
          if (recheck && scenario !== recheck) continue
          const result = await sample(target, scenario, 'progressive', index)
          if (result.unavailable) throw Error('Capability channel unavailable')
          if (!result.valid) failures++
        }
        continue
      }
      if (quizPilot) {
        const result = await sample(target, 'explicit', 'progressive', 6)
        if (result.unavailable) throw Error('Quiz channel unavailable')
        if (!result.valid) failures++
        continue
      }
      const thread = { directory: mkdtempSync(join(tmpdir(), 'pliuna-multiturn-')) }
      try {
        const policies: Policy[] = position % 2 ? ['preload', 'progressive'] : ['progressive', 'preload']
        const cases: [Scenario, Policy][] = details ? [['details', policies[0]!], ['details', policies[1]!]] : [['plain', 'progressive'], ['followup', 'progressive'], ['standalone', 'progressive'],
          ['note', 'progressive'], ['natural', policies[0]!], ['natural', policies[1]!], ['explicit', 'progressive'], ['page', 'progressive']]
        for (const [index, [scenario, policy]] of cases.entries()) {
          const result = await sample(target, scenario, policy, index, undefined, !details && index < 4 ? thread : undefined)
          if (result.unavailable) throw Error('Multiturn channel unavailable')
          if (!result.valid) failures++
        }
      } finally { rmSync(thread.directory, { recursive: true, force: true }) }
      continue
    }
    if (conversationPilot) {
      const thread = { directory: mkdtempSync(join(tmpdir(), 'pliuna-history-')) }
      try {
        for (const [index, scenario] of (['plain', 'followup', 'standalone'] as const).entries()) {
          const result = await sample(target, scenario, 'progressive', index, undefined, thread)
          if (result.unavailable) throw Error('History fixture unavailable')
          if (!result.valid) failures++
        }
        if (deliveryPilot) {
          const result = await sample(target, 'page', 'progressive', 3)
          if (result.unavailable) throw Error('Page fixture unavailable')
          if (!result.valid) failures++
          if (target === cacheTarget) {
            for (const [offset, scenario] of (['plain', 'standalone'] as const).entries()) {
              const repeat = await sample(target, scenario, 'progressive', 4 + offset)
              if (repeat.unavailable) throw Error('Cache fixture unavailable')
              if (!repeat.valid) failures++
            }
          }
        }
      } finally {
        rmSync(thread.directory, { recursive: true, force: true })
      }
      continue
    }
    if (cache) {
      const pairs: CachePair[] = [
        { layout: discovery ? 'after' : 'before', withNote, tag: crypto.randomUUID() },
        { layout: 'after', withNote: discovery || withNote, tag: crypto.randomUUID() },
      ]
      if (position % 2) pairs.reverse()
      for (const pair of pairs) {
        const thread = historyPilot && !pair.withNote ? { directory: mkdtempSync(join(tmpdir(), 'pliuna-history-')) } : undefined
        try {
          for (const [index, scenario] of (['plain', 'natural'] as const).entries()) {
            const result = await sample(target, scenario, 'progressive', index, pair, scenario === 'plain' ? thread : undefined)
            if (result.unavailable || !pair.first) throw Error('Cache pair unavailable')
            if (!result.valid) failures++
          }
          if (thread) {
            const result = await sample(target, 'followup', 'progressive', 2, undefined, thread)
            if (result.unavailable) throw Error('History fixture unavailable')
            if (!result.valid) failures++
          }
        } finally {
          if (thread) rmSync(thread.directory, { recursive: true, force: true })
        }
      }
      continue
    }
    const cases: Scenario[] = matrix && !selected ? ['plain', 'natural', 'explicit'] : [selected]
    model: for (const [caseIndex, scenario] of cases.entries()) {
      const policies: Policy[] = matrix ? ['legacy', 'progressive'] : scenario === 'natural' && process.env.PLIUNA_COMPARE_PRELOAD === '1'
        ? ['progressive', 'preload', 'preload', 'progressive'] : ['legacy', 'progressive', 'progressive', 'legacy']
      if (matrix && (position + caseIndex) % 2) policies.reverse()
      if (matrix && scenario === 'natural') policies.push('preload')
      for (const [index, policy] of policies.entries()) {
        const result = await sample(target, scenario, policy, index)
        if (!result.valid) failures++
        if (result.unavailable) break model
      }
    }
  }
  if (failures) throw Error(`${failures} incomplete samples; see report`)
}, 6300000)

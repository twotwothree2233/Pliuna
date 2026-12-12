import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { LearningSource, MessageRequestState, RecordEntry, RunActivity, Snapshot, TaskMessage, TaskMessagePage, TaskMessageText, TaskUsageSummary } from '../../src/shared/types'
import { baselineRevision, practice, publication } from '../fixtures/learning-harness/baseline-cases'
import { qualificationCases, qualificationPairIds, qualificationPlan, qualificationSupplementPairIds } from '../fixtures/learning-harness/qualification-cases'
import { learningBaselineModel } from '../helpers/learning-baseline-model'

const live = process.env.PLIUNA_LEARNING_BASELINE_LIVE === '1'
const packaged = process.env.PLIUNA_CANDIDATE_EXECUTABLE
const useWeb = process.env.PLIUNA_LEARNING_BASELINE_ENTRY === 'web'
const configuredEngine = process.env.PLIUNA_LEARNING_BASELINE_ENGINE ?? 'legacy'
if (!['legacy', 'harness', 'paired'].includes(configuredEngine)) throw Error('BASELINE_ENGINE_INVALID')
const pair = process.env.PLIUNA_LEARNING_BASELINE_PAIR ?? 'pilot-00'
const frozenLegacyRoot = process.env.PLIUNA_LEARNING_BASELINE_LEGACY_ROOT
const candidateRoot = process.env.PLIUNA_LEARNING_BASELINE_CANDIDATE_ROOT
const requestedBatch = process.env.PLIUNA_LEARNING_QUALIFICATION_BATCH
if (requestedBatch && requestedBatch !== 'a' && requestedBatch !== 'b' && requestedBatch !== 'c') throw Error('LEARNING_QUALIFICATION_INVALID_BATCH')
const qualificationBatch = requestedBatch === 'a' || requestedBatch === 'b' || requestedBatch === 'c' ? requestedBatch : undefined
if (qualificationBatch && (configuredEngine !== 'paired' || !frozenLegacyRoot || !candidateRoot || frozenLegacyRoot === candidateRoot || packaged || useWeb)) {
  throw Error('LEARNING_QUALIFICATION_REQUIRES_TWO_ISOLATED_DESKTOP_BUILDS')
}
const electronPath: string = createRequire(import.meta.url)('electron')
const configurationGroup = { calls: 4, tokens: 48_000 }
const activeStates = new Set(['running', 'waiting', 'closing', 'queued', 'started'])
const terminalStates = new Set(['completed', 'partial', 'blocked', 'failed', 'cancelled', 'interrupted'])
const allowedPublication = new Set(['view.create', 'layout.set'])

interface Limits { calls: number; tokens: number; time_ms: number }
interface RequestState extends MessageRequestState { engine?: string; run_id?: string; run_state?: string; delivery_state?: string; run_reason?: string }
interface Intervention { kind: 'approval' | 'surface_confirmation' | 'cancel_unsettled'; at_ms: number; code?: string }
const capacities: Record<'L01' | 'L03' | 'P04' | 'L06', Limits> = {
  L01: { calls: 4, tokens: 72_000, time_ms: 90_000 },
  L03: { calls: 12, tokens: 280_000, time_ms: 150_000 },
  P04: { calls: 36, tokens: 1_500_000, time_ms: 240_000 },
  L06: { calls: 24, tokens: 720_000, time_ms: 180_000 }
}

async function localhostPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

const diagnosticCases = [
  { id: 'L01', prompt: '请解释数据库事务中原子性和一致性的区别，用银行转账举例。只在聊天里直接作答，无需制作页面。', materials: [] },
  { id: 'L03', prompt: '查读长材料的最后两行，逐字给出最后一行的编号，并引用原文支持上一行的结论。只在聊天中作答。', materials: [
    { name: 'long-baseline.txt', text: '事务笔记：提交前应满足已声明的约束。底稿待续。\n'.repeat(1300) + '末段：写入任一步失败，则整笔转账回滚。\n原文编号：ORCHID-901。\n' }
  ] },
  publication,
  { id: 'L06', prompt: practice.prompt + ' 题目是「什么是原子性？」。', materials: [] }
] as const
const batches = {
  // The first batch exposes every task category and samples distinct topic clusters.
  a: qualificationPairIds.filter((_, i) => [0, 5, 10, 15].includes(i)),
  b: qualificationPairIds.filter((_, i) => ![0, 5, 10, 15].includes(i)),
  c: qualificationSupplementPairIds
}
const samples = qualificationBatch
  ? batches[qualificationBatch].flatMap(pair => qualificationCases(pair).map(scenario => ({ pair, scenario })))
  : diagnosticCases.map(scenario => ({ pair, scenario }))

// Derive execution order from the frozen seed and the preassigned pair ID.
function executionOrder(key: string) {
  let state = 20261201
  for (const char of key) state = Math.imul(state ^ char.charCodeAt(0), 16777619)
  state = (state + 0x6D2B79F5) | 0
  let value = Math.imul(state ^ (state >>> 15), state | 1)
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
  return ((value ^ (value >>> 14)) >>> 0) < 2 ** 31 ? ['legacy', 'harness'] : ['harness', 'legacy']
}

for (const { pair, scenario } of samples) for (const engine of configuredEngine === 'paired' ? executionOrder(`${pair}/${scenario.id}`) : [configuredEngine]) test(`${scenario.id} ${pair} records the ${engine} learning runtime with a fixed live model`, async ({}, testInfo) => {
  test.skip(!live, 'Explicit opt-in required for a real model run')
  test.setTimeout(scenario.id === 'L06' ? 490_000 : 390_000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-learning-baseline-'))
  const legacyRoot = engine === 'legacy' ? frozenLegacyRoot : undefined
  const appRoot = legacyRoot ?? candidateRoot
  const candidateExecutable = appRoot ? undefined : packaged
  let app: ElectronApplication | undefined, relay: Awaited<ReturnType<typeof learningBaselineModel>> | undefined
  const entry = useWeb ? 'web' : 'desktop'
  const facts: Record<string, unknown>[] = []
  const report: Record<string, unknown> = { revision: baselineRevision, revision_scope: 'historical_baseline_reference', pair, engine,
    build: legacyRoot ? 'isolated_legacy_source' : 'current_candidate', scenario: scenario.id, entry, packaged: !!candidateExecutable,
    platform: process.platform, arch: process.arch, inputs: scenario, limits: capacities[scenario.id], facts,
    ...(qualificationBatch ? { plan: qualificationPlan, batch: qualificationBatch, build_id: basename(appRoot!) } : {}),
    approval_policy: 'default; approve allowlisted page creation/layout in isolated publication or practice only' }
  const persist = async () => {
    const output = testInfo.outputPath('learning-live-baseline.json')
    await writeFile(`${output}.pending`, JSON.stringify(report, null, 2), { mode: 0o600 })
    await rename(`${output}.pending`, output)
  }
  try {
    relay = await learningBaselineModel(process.env.PLIUNA_LEARNING_BASELINE_PROFILE ?? join(homedir(), '.pliuna'))
    const provider = relay
    const model_config_id = provider.configuration.id
    const { base_url: _url, ...configuration } = provider.configuration
    report.model = { ...configuration, provider_revision: provider.providerRevision }
    const env = { ...process.env }
    const flags = ['TEST_RUNNER', 'TEST_RUNNER_COLLATOR', 'ENABLE_MONTY', 'ENABLE_VIEW_REPLACEMENT', 'ENABLE_LEARNING_HARNESS', 'ROUTER_TOOLS', 'WORKER_STATIC_DOCUMENTS', 'WEB', 'WEB_PORT']
    for (const prefix of ['PLIUNA', 'TRELLIS']) for (const flag of flags) delete env[`${prefix}_${flag}`]
    const port = useWeb ? await localhostPort() : null
    app = await electron.launch({ executablePath: candidateExecutable || electronPath, ...(appRoot ? { cwd: appRoot } : {}), args: candidateExecutable ? [] : ['.'], env: { ...env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root,
      PLIUNA_ENABLE_LEARNING_HARNESS: engine === 'harness' ? '1' : '0',
      ...(port ? { PLIUNA_WEB: 'desktop', PLIUNA_WEB_PORT: String(port) } : {}) } })
    const desktop = await app.firstWindow()
    let page = desktop
    if (port) {
      const origin = `http://127.0.0.1:${port}/`
      await expect.poll(() => fetch(origin).then(response => response.status).catch(() => 0), { timeout: 15000 }).toBe(200)
      const browserWindow = app.waitForEvent('window')
      await app.evaluate(({ BrowserWindow }, url) => {
        const browser = new BrowserWindow({ show: false, width: 1440, height: 960, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } })
        void browser.loadURL(url)
      }, origin)
      page = await browserWindow
      await expect(page.getByRole('button', { name: '创建第一个任务', exact: true })).toBeVisible()
      expect(await page.evaluate(() => window.pliuna.transport)).toBe('web')
    }
    const call = async <T = unknown,>(request: HostRequest, surface: Page = page): Promise<T> => {
      const result = await surface.evaluate(sendTestRequest, request)
      if (!result.ok) throw Error(result.error.code)
      return result.data as T
    }
    await call({ type: 'model.configure', configuration: provider.configuration, api_key: provider.apiKey, confirm_memory_only: true })
    const probeAttempts = []
    for (let attempt = 0; ; attempt++) {
      const setup = provider.begin(configurationGroup.calls, configurationGroup.tokens)
      let disconnected = false
      try { await call({ type: 'model.test', model_id: model_config_id, role: 'main', confirm_cost: true }) }
      catch (error) {
        const last = setup.exchanges.at(-1)
        disconnected = !!qualificationBatch && attempt === 0 && error instanceof Error && error.message === 'MODEL_TEMPORARY_ERROR'
          && last?.status === null && last.transport_failure === 'ECONNRESET' && last.usage === null
          && setup.exchanges.slice(0, -1).every(item => item.provider_model === provider.providerRevision && item.protocol.done)
        if (!disconnected) throw error
      } finally {
        const observed = setup.snapshot()
        probeAttempts.push(observed)
        report.setup = { ...observed, exchanges: probeAttempts.flatMap(probe => probe.exchanges),
          denied: probeAttempts.reduce((total, probe) => total + probe.denied, 0), attempt_exchange_counts: probeAttempts.map(probe => probe.exchanges.length) }
        provider.end()
        await persist()
      }
      if (disconnected) { await delay(2000); continue }
      if (!setup.exchanges.length || setup.exchanges.some(item => item.provider_model !== provider.providerRevision)) throw Error('BASELINE_MODEL_VERSION_UNVERIFIED')
      break
    }
    const title = `辅学验收 ${scenario.id}`
    await page.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await page.getByLabel('任务名称').fill(title)
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const [{ id: task_id }] = await call<[{ id: string }]>({ type: 'host.tasks' })
    const resource_ids: string[] = []
    if (scenario.materials.length) {
      const paths = await Promise.all(scenario.materials.map(async material => {
        const p = join(root, material.name); await writeFile(p, material.text); return p
      }))
      await app.evaluate(({ dialog }, paths) => {
        dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog
      }, paths)
      const imported = await call<{ items: { operation_id: string }[] }>({ type: 'material.pick', task_id }, desktop)
      for (const { operation_id } of imported.items) {
        const status = () => call<{ state: string; resource: { id: string } }>({ type: 'material.status', task_id, operation_id })
        await expect.poll(async () => (await status()).state, { timeout: 30000 }).toBe('success')
        resource_ids.push((await status()).resource.id)
      }
    }
    const snapshot = () => call<Snapshot>({ type: 'task.snapshot', task_id })
    const messages = () => call<TaskMessagePage>({ type: 'host.messages.page', task_id })
    const fullMessage = async ({ id, text: preview, truncated, kind, created_at, sources }: TaskMessage) => {
      let text = preview
      if (truncated) {
        text = ''
        let cursor: string | null = null
        do {
          const result: TaskMessageText = await call({ type: 'host.messages.read', task_id, message_id: id, ...(cursor ? { cursor } : {}) })
          text += result.text; cursor = result.next_cursor
        } while (cursor)
      }
      const citations = !qualificationBatch ? undefined : await Promise.all((sources ?? []).map(async source => {
        try {
          const result = await call<LearningSource>({ type: 'host.learning.source', task_id, message_id: id, source_key: source.key })
          return { label: result.label, text: result.text, page: result.original_pdf?.page }
        } catch (error) {
          return { label: source.label, unavailable: true, code: error instanceof Error ? error.message : 'UNKNOWN' }
        }
      }))
      return { id, kind, text, created_at, sources, citations }
    }
    const events = async () => {
      const items: Pick<RecordEntry, 'id' | 'kind' | 'created_at'>[] = []
      let cursor: string | null = null
      do {
        const page: { items: typeof items; next_cursor: string | null } = await call({ type: 'task.query', task_id, query: { type: 'list', input: { kind: 'event', limit: 200, ...(cursor ? { cursor } : {}) } } })
        items.push(...page.items); cursor = page.next_cursor
      } while (cursor)
      return items
    }
    const readDetail = async <T,>(kind: 'event' | 'answer', id: string): Promise<T> => {
      type Detail = { data: T | { text: string }; representation?: string; next_cursor: string | null }
      const read = (cursor?: string) => call<Detail>({ type: 'task.query', task_id, query: { type: 'read', input: {
        target: { kind, id }, ...(cursor ? { cursor } : {})
      } } })
      let part = await read()
      if (!part.representation) return part.data as T
      const chunks: string[] = [], cursors = new Set<string>()
      for (;;) {
        if (part.representation !== 'application/json; charset=utf-8' || typeof (part.data as { text?: string }).text !== 'string')
          throw Error('BASELINE_DETAIL_FORMAT_INVALID')
        chunks.push((part.data as { text: string }).text)
        const cursor = part.next_cursor
        if (!cursor) return JSON.parse(chunks.join('')) as T
        if (cursors.has(cursor)) throw Error('BASELINE_DETAIL_CURSOR_REPEATED')
        cursors.add(cursor)
        part = await read(cursor)
      }
    }
    const eventDetail = (event: Pick<RecordEntry, 'id' | 'kind' | 'created_at'>) => readDetail<RecordEntry>('event', event.id)
    const measure = async (turn: string, text: string, allowPublication: boolean, answer_id?: string) => {
      const limit = capacities[scenario.id]
      const intervention: Intervention[] = [], seen = new Set<string>()
      const baselineEvents = new Set((await events()).map(event => event.id))
      const previousUsage = await call<TaskUsageSummary>({ type: 'host.task.usage', task_id })
      const started = performance.now(), elapsed = () => Math.round(performance.now() - started)
      const exchange = provider.begin(limit.calls, limit.tokens, started)
      let firstFeedback: number | null = null, completed: number | null = null, status: RequestState | undefined, stopped: string | null = null, request_id: string | undefined
      const partial: Record<string, unknown> = { turn, text, intervention }; facts.push(partial)
      try {
        const accepted = await call<RequestState & { request_id: string }>({ type: 'request.submit', task_id, text, model_config_id, resource_ids, import_ids: [],
          ...(engine === 'harness' ? { request_key: randomUUID(), ...(answer_id ? { learning_feedback: { answer_id } } : {}) } : {}) })
        request_id = accepted.request_id
        if ((accepted.engine ?? 'legacy') !== engine) throw Error('BASELINE_ENGINE_MISMATCH')
        for (;;) {
          status = await call<RequestState>({ type: 'request.status', task_id, request_id })
          const current = await snapshot()
          const replies = (await messages()).items.filter(message => message.role === 'assistant' && message.request_id === request_id)
          if (firstFeedback === null && (replies.some(message => message.text.trim()) || current.views.length > 0 && allowPublication)) firstFeedback = elapsed()
          for (const pending of current.approvals.filter(item => !seen.has(item.id) && item.validity === 'valid' && item.decision === 'pending' && item.handling === 'awaiting_human')) {
            if (!allowPublication || !pending.summary?.operations?.length || pending.summary.operations.some(operation => !allowedPublication.has(operation))) {
              stopped = 'unexpected_approval'; break
            }
            seen.add(pending.id)
            intervention.push({ kind: 'approval', at_ms: elapsed() })
            await call({ type: 'approval.decide', task_id, approval_id: pending.id, decision: 'approve' })
          }
          for (const update of current.surface_updates.filter(item => !seen.has(item.action_id))) {
            const operations = (update.request as { input?: { operations?: { type: string }[] } } | null)?.input?.operations
            if (!allowPublication || update.reset_requires_confirmation || !operations?.length || operations.some(operation => !allowedPublication.has(operation.type))) {
              stopped = 'unexpected_surface_confirmation'; break
            }
            seen.add(update.action_id)
            const action: Intervention = { kind: 'surface_confirmation', at_ms: elapsed() }; intervention.push(action)
            try { await call({ type: 'surface.respond', task_id, action_id: update.action_id, proceed: true, confirm_discard: false }) }
            catch (error) { action.code = error instanceof Error ? error.message : 'UNKNOWN' }
          }
          const active = current.runs.some(run => activeStates.has(run.state))
          if (!active && (['rejected', 'cancelled', 'confirmation_required'].includes(status.state)
            || status.state === 'started' && (['complete', 'incomplete'].includes(status.delivery_state ?? '')
              || status.delivery_state !== 'open' && terminalStates.has(status.run_state ?? '')))) {
            completed = elapsed(); break
          }
          if (exchange.denied > 0) stopped = 'token_or_dispatch_limit'
          if (!stopped && elapsed() >= limit.time_ms) stopped = 'observation_deadline'
          if (stopped) break
          await delay(250)
        }
      } finally {
        const observed = elapsed()
        provider.end()
        if (stopped && request_id) {
          intervention.push({ kind: 'cancel_unsettled', at_ms: observed })
          await call({ type: 'request.cancel', task_id, request_id }).catch(() => undefined)
        }
        Object.assign(partial, { first_feedback_ms: firstFeedback, terminal_ms: completed, observed_ms: observed, stopped,
          status: status && { state: status.state, run_state: status.run_state, delivery_state: status.delivery_state, code: status.code, run_reason: status.run_reason },
          provider_version_verified: exchange.exchanges.some(item => item.provider_model === provider.providerRevision)
            && exchange.exchanges.filter(item => item.status === 200).every(item => item.provider_model === provider.providerRevision),
          upstream: exchange.snapshot() })
        await persist()
        const current = await snapshot()
        const usage = await call<TaskUsageSummary>({ type: 'host.task.usage', task_id })
        const changes = (await events()).filter(event => !baselineEvents.has(event.id))
        const publicationEvents = await Promise.all(changes.filter(event => event.kind === 'surface.published').map(eventDetail))
        const answerEvents = await Promise.all(changes.filter(event => ['harness.answer', 'runner.answer'].includes(event.kind)).map(eventDetail))
        const rejections = await Promise.all(changes.filter(event => ['model.format.rejected', 'worker.result.rejected', 'runner.plan.admission_rejected', 'runner.composition.blocked'].includes(event.kind)).map(eventDetail))
        const priorAnswerReads = turn === 'feedback' && engine === 'legacy' ? (await Promise.all(changes
          .filter(event => event.kind === 'model.request.evidence').map(eventDetail))).flatMap(event => {
          const entries = event.payload.entries as { read_target?: { kind: string; id: string }; delivery?: { execution: string; delivery: string; truncated: boolean }; read_observation?: unknown }[] | undefined
          return (entries ?? []).filter(entry => entry.read_target?.kind === 'answer' && entry.delivery?.execution === 'success' && entry.delivery.delivery === 'delivered')
            .map(entry => ({ event_id: event.id, answer_id: entry.read_target!.id, truncated: entry.delivery!.truncated, observation: entry.read_observation }))
        }) : undefined
        const shown = (await messages()).items.filter(message => message.role === 'assistant' && message.request_id === request_id)
        const activity = engine === 'harness' && status?.run_id ? await call<RunActivity>({ type: 'host.run.activity', task_id, run_id: status.run_id }) : undefined
        Object.assign(partial, { views: current.views.map(view => ({ id: view.id, revision: view.revision, html: view.bundle.html, forms: view.bundle.forms.length })),
          replies: await Promise.all(shown.map(fullMessage)),
          publications: publicationEvents.map(event => ({ id: event.id, at: event.created_at, views: event.payload.views, learning: event.payload.learning })),
          formal_answers: answerEvents.map(event => ({ id: event.id, at: event.created_at, published_pages: event.payload.published_pages, feedback_for: event.payload.feedback_for })),
          prior_answer_reads: priorAnswerReads,
          format_errors: rejections.map(event => ({ kind: event.kind, code: event.payload.code })),
          recent_tool_errors: activity?.items.filter(item => item.type === 'tool' && item.error).map(item => ({ tool: item.label, code: item.error })),
          host_usage: { dispatched: usage.dispatched_requests - previousUsage.dispatched_requests, reported: usage.reported_requests - previousUsage.reported_requests,
            input: usage.input_tokens - previousUsage.input_tokens, output: usage.output_tokens - previousUsage.output_tokens },
          runs: current.runs.map(({ state, primary_reason }) => ({ state, primary_reason })) })
        await persist()
      }
    }
    await measure('initial', scenario.prompt, scenario.id === 'P04' || scenario.id === 'L06')
    if (scenario.id === 'L01') await measure('followup', 'followup' in scenario ? scenario.followup : '延续刚才的例子：借方扣款后，贷方写入失败，原子性要求发生什么？只在聊天中答复。', false)
    if (scenario.id === 'L06') {
      const available = (await snapshot()).views.find(view => view.bundle.forms.length && view.bundle.behaviors.some(behavior => behavior.type === 'input') && view.bundle.behaviors.some(behavior => behavior.type === 'submit'))
      if (!available) report.practice_submission = 'no_interactive_form_published'
      else {
        const view = page.locator(`#content-${available.id}`)
        await expect(view).toBeVisible()
        const input = view.getByRole('textbox'), submit = view.getByRole('button', { name: /提交/ })
        if (await input.count() !== 1 || await submit.count() !== 1) report.practice_submission = 'form_controls_not_unambiguous'
        else {
          await input.fill('submitted' in scenario ? scenario.submitted : practice.submitted); await submit.click()
          await expect.poll(async () => (await snapshot()).answer_total).toBe(1)
          const answer = (await snapshot()).answers[0]!
          report.practice_answer = { data: await readDetail('answer', answer.id) }
          report.practice_submission = 'formal_answer_recorded'
          await measure('feedback', practice.followup, false, answer.id)
        }
      }
    }
    expect(facts).not.toHaveLength(0)
  } catch (error) {
    report.error = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : 'BASELINE_TEST_ERROR'
    throw error
  } finally {
    report.collection_finished = true
    await persist()
    await app?.close().catch(() => undefined)
    await relay?.close()
    await rm(root, { recursive: true, force: true })
  }
})

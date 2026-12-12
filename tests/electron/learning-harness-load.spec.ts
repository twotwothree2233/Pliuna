import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { createRequire } from 'node:module'
import { Agent } from 'node:http'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { HostResponse, TaskMessagePage } from '../../src/shared/types'
import type { FlowDetail, FlowOverview } from '../../src/shared/execution-flow'
import type { LearningContinuityView } from '../../src/shared/learning-continuity'
import type { LearningFragment, LearningMaterialPage, MaterialQuestion } from '../../src/shared/learning-presentation'
import type { PracticeState } from '../../src/shared/learning-practice'
import { modelServer, textStream, toolStream } from '../helpers/model-server'

const defaults = createRequire(import.meta.url)('../../src/shared/contracts/development-defaults.json') as typeof import('../../src/shared/contracts/development-defaults.json')

// Opt in: this test records an extended multi-client load series, including idle periods.
test('mixed learning drains across one desktop and two local web clients', async ({}, testInfo) => {
  test.skip(process.env.PLIUNA_LEARNING_LOAD !== '1', 'Opt in to the local capacity run')
  const soak = process.env.PLIUNA_LEARNING_LOAD_SOAK === '1'
  const largeWaves = Number(process.env.PLIUNA_LEARNING_LOAD_WAVES ?? (soak ? 12 : 3))
  if (!Number.isInteger(largeWaves) || largeWaves < 1 || largeWaves > 48) throw Error('LEARNING_LOAD_WAVE_COUNT_INVALID')
  test.setTimeout(Math.max(180_000, 80_000 + 13_000 * largeWaves))
  const root = await mkdtemp(join(tmpdir(), 'pliuna-learning-capacity-'))
  const file = join(root, 'end.txt'), tail = 'FINAL_LEARNING_LOAD_MARKER'
  await writeFile(file, 'Synthetic database transaction notes.\n'.repeat(4000) + tail)
  const modeOf = (i: number) => i % 4
  const materials = new Map<number, string>()
  let active = 0, peak = 0, dispatches = 0, hold = false, holdHelp = false, helpActive = false
  const upstream = await modelServer(async ({ body }, response) => {
    const messages = body.messages as { role: string; content: string; tool_call_id?: string }[]
    const user = [...messages].reverse().find(x => x.role === 'user' && /LoadCase \d+/u.test(x.content ?? ''))
    const index = Number(/LoadCase (\d+)/u.exec(user?.content ?? '')?.[1])
    const sidebar = [...messages].reverse().find(x => x.role === 'user' && /^Sidebar delivery \d+$/u.test(x.content ?? ''))?.content
    const last = messages.at(-1), receipt = last?.role === 'tool' ? JSON.parse(last.content) : null
    dispatches++; active++; peak = Math.max(peak, active)
    try {
      await delay(30)
      if (messages.some(message => message.content?.includes('Provide a worked solution for this question.'))) {
        if (last?.tool_call_id === 'private-solution') return textStream(response, '')
        helpActive = true
        try {
          while (holdHelp && !response.destroyed) await delay(20)
          if (!response.destroyed) return toolStream(response, 'deliver_learning_reply', { delivery: 'candidate', text: 'UNRELEASED_OPTIONAL_SOLUTION', finish: true }, '', 'private-solution')
          return
        } finally { helpActive = false }
      }
      while (hold && !response.destroyed) await delay(20)
      if (response.destroyed) return
      if (receipt && !['ok', 'reused'].includes(receipt.status)) throw Error(receipt.code)
      if (sidebar) {
        if (last?.tool_call_id === 'sidebar-progress') return toolStream(response, 'deliver_learning_reply',
          { delivery: 'sidebar', message_role: 'answer', text: `${sidebar} answer` }, '', 'sidebar-answer')
        if (last?.tool_call_id === 'sidebar-answer') return toolStream(response, 'read_delivery_outcome', {}, '', 'sidebar-lookup')
        if (last?.tool_call_id === 'sidebar-lookup') {
          const context = messages.find(item => item.content?.startsWith('{"delivery_context"'))
          expect(receipt?.data).toMatchObject({ request_id: JSON.parse(context!.content).delivery_context.request_id, reply: 'confirmed' })
          const refs = receipt.data.confirmed.map(({ id }: { id: string }) => id)
          expect(refs).toHaveLength(2)
          expect(new Set(refs).size).toBe(2)
          return textStream(response, 'Do not repeat the explicit main reply.')
        }
        return toolStream(response, 'deliver_learning_reply', { delivery: 'sidebar', text: `${sidebar} progress` }, '', 'sidebar-progress')
      }
      const attempt = messages.find(message => message.content?.startsWith('{"original_question"'))
      if (attempt) return JSON.parse(attempt.content).submission === 'not_submitted'
        ? toolStream(response, 'await_learning_answer', {}, '', 'wait-exact-answer')
        : toolStream(response, 'deliver_learning_reply', { delivery: 'practice_feedback', text: 'The debit must roll back.', finish: true }, '', 'give-feedback')
      if (last?.tool_call_id === 'explain' || last?.tool_call_id === 'transfer-question') return toolStream(response, 'finish_work', {})
      const deliver = (text: string) => toolStream(response, 'publish_learning_material', { title: 'Load explanation', text }, '', 'explain')
      if (last?.tool_call_id === 'read-tail' && receipt?.data?.citation) return deliver(`${tail} ${receipt.data.citation}`)
      if (last?.tool_call_id === 'order-units' && receipt?.data?.mode === 'material') return toolStream(response, 'publish_learning_unit', { unit: 2, text: 'Transfer transaction' }, '', 'unit-two')
      if (last?.tool_call_id === 'unit-two' && receipt?.data?.unit === 2) return toolStream(response, 'publish_learning_unit', { unit: 1, text: 'Initial balances' }, '', 'unit-one')
      if (last?.tool_call_id === 'unit-one' && receipt?.data?.unit === 1) return textStream(response, '')
      if (receipt || !Number.isInteger(index)) throw Error(`Unexpected load fixture turn: ${last?.tool_call_id ?? last?.role}`)
      if (modeOf(index) === 0) return deliver('Atomicity means all operations succeed or roll back.')
      if (modeOf(index) === 1) return toolStream(response, 'read_request_material', { resource_id: materials.get(index), tail: true }, '', 'read-tail')
      if (modeOf(index) === 2) return toolStream(response, 'plan_learning_material', { title: 'Load handout', units: ['Starting state', 'After the transaction'] }, '', 'order-units')
      return toolStream(response, 'publish_learning_material', { title: 'Transfer question', blocks: [
        { kind: 'exercise', label: 'Transfer question', question: 'What happens after a failed transfer?' },
      ] }, '', 'transfer-question')
    } finally { active-- }
  })
  const browserConnections = [new Agent({ keepAlive: true }), new Agent({ keepAlive: true })]
  let app: ElectronApplication | undefined
  const report: Record<string, unknown> = { platform: process.platform, arch: process.arch, waves: [], transport: ['desktop', 'web-a', 'web-b'], regularPeak: 32, doublePeak: 64 }
  try {
    const socket = createServer()
    await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve) })
    const webPort = (socket.address() as { port: number }).port
    await new Promise<void>(resolve => socket.close(() => resolve()))
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root, PLIUNA_ENABLE_LEARNING_HARNESS: '1', PLIUNA_ENABLE_LEARNING_MATERIAL_WORKSPACE: '1',
      PLIUNA_WEB: 'desktop', PLIUNA_WEB_PORT: String(webPort) }
    const build = process.env.PLIUNA_LEARNING_LOAD_APP_ROOT
    app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], ...(build ? { cwd: build } : {}), env })
    const desktop = await app.firstWindow()
    const origin = `http://127.0.0.1:${webPort}`
    await expect.poll(() => fetch(origin).then(r => r.status).catch(() => 0)).toBe(200)
    const { request: http } = await import('node:http')
    const web = (request: HostRequest, client: number) => new Promise<HostResponse>((resolve, reject) => {
      const json = JSON.stringify(request)
      const req = http(`${origin}/_pliuna/request`, { method: 'POST', agent: browserConnections[client], headers: {
        Origin: origin, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) } }, res => {
        const parts: Buffer[] = []
        res.on('data', part => parts.push(part)); res.on('error', reject)
        res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString())) } catch (error) { reject(error) } })
      })
      req.on('error', error => reject(new Error(`Web ${client + 1}: ${request.type}; reusedSocket=${req.reusedSocket}; ${error.message}`, { cause: error })))
      req.end(json)
    })
    const send = (request: HostRequest, i = 0) => i % 3 === 0 ? desktop.evaluate(sendTestRequest, request) : web(request, i % 3 - 1)
    const call = async <T>(request: HostRequest, i = 0) => {
      const response = await send(request, i)
      if (!response.ok) throw Error(response.error.code)
      return response.data as T
    }
    const model = 'learning-load'
    await call({ type: 'model.configure', configuration: { id: model, base_url: upstream.url, wire_model_id: 'load-fixture',
      context_tokens: 100000, max_output_tokens: 2048, compatibility_profile: 'chat-max-tokens' }, api_key: 'isolated', confirm_memory_only: true })
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog }, file)
    const epochs = new Map<string, string>()
    const task = async (i: number) => {
      const { task, runtime_epoch } = await call<{ task: { id: string }; runtime_epoch: string }>({ type: 'task.create', title: `Load ${i}` }, i)
      epochs.set(task.id, runtime_epoch); return task.id
    }
    const taskIds: string[] = []
    for (let i = 0; i < 64; ++i) {
      const task_id = await task(i); taskIds.push(task_id)
      if (modeOf(i) !== 1) continue
      const { items: [{ operation_id }] } = await call<{ items: [{ operation_id: string }] }>({ type: 'material.pick', task_id })
      const status = () => call<{ state: string; resource: { id: string } }>({ type: 'material.status', task_id, operation_id }, i)
      await expect.poll(async () => (await status()).state).toBe('success')
      materials.set(i, (await status()).resource.id)
    }
    const proposal = (task_id: string, i: number, wave: string): Extract<HostRequest, { type: 'request.submit' }> => ({ type: 'request.submit', task_id, expected_epoch: epochs.get(task_id)!,
      request_key: randomUUID(), model_config_id: model, import_ids: [], resource_ids: modeOf(i) === 1 ? [materials.get(i)!] : [],
      learning_workspace: { delivery: 'material' },
      text: `${['Explain atomicity.', 'Read the end of the material.', 'Create a handout.', 'Create an interactive exercise.'][modeOf(i)]} LoadCase ${i} wave ${wave}` })
    type Receipt = { request_id: string; run_id: string; engine: string; run_state?: string; run_reason?: string; code?: string }
    const status = (task_id: string, request_id: string, i = 0) => call<Receipt>({ type: 'request.status', task_id, request_id }, i)
    const published = async (task_id: string, request_id: string, client: number) => {
      const { materials } = await call<LearningMaterialPage>({ type: 'host.learning.materials', task_id, request_id }, client)
      expect(materials).toHaveLength(1)
      return call<LearningFragment>({ type: 'host.learning.fragment', task_id, material_id: materials[0]!.document_id }, client)
    }
    const questionFor = async (task_id: string, request_id: string, client: number): Promise<MaterialQuestion> => {
      const fragment = await published(task_id, request_id, client), question = fragment.blocks.find(block => block.kind === 'exercise')
      expect(question).toBeDefined()
      return { document_id: fragment.document_id, block_id: question!.id, question_revision: question!.revision }
    }
    const counts = () => app!.evaluate(({ app }, root) => {
      const Db = process.getBuiltinModule('module')!.createRequire(process.cwd() + '/package.json')('better-sqlite3')
      const db = new Db(root + '/pliuna.sqlite', { readonly: true })
      try {
        const metrics = app.getAppMetrics()
        const runtime = metrics.find(item => item.name === 'Pliuna Runtime' || item.serviceName === 'Pliuna Runtime')
        if (!runtime) throw Error('Runtime process metric missing: ' + JSON.stringify(metrics.map(({ name, serviceName, type }) => ({ name, serviceName, type }))))
        return { runtimePid: runtime.pid, runtimeRssKiB: runtime.memory.workingSetSize, runtimePeakRssKiB: runtime.memory.peakWorkingSetSize,
          attempts: db.prepare("SELECT count(*) FROM harness_attempts WHERE state='active'").pluck().get() as number,
          work: db.prepare("SELECT count(*) FROM harness_work WHERE state='running'").pluck().get() as number,
          waits: db.prepare("SELECT count(*) FROM harness_waits WHERE state='open'").pluck().get() as number }
      } finally { db.close() }
    }, root)
    const parked: { task_id: string; run_id: string; request_id: string; question: MaterialQuestion }[] = []
    for (const index of soak ? [3, 7, 11, 15, 19, 23, 27, 31] : [3]) {
      const task_id = taskIds[index]!
      const form = await call<Receipt>(proposal(task_id, index, 'park'), 1)
      await expect.poll(async () => (await status(task_id, form.request_id)).run_state).toBe('completed')
      const question = await questionFor(task_id, form.request_id, 2)
      const waiting = await call<Receipt>({ ...proposal(task_id, index, 'feedback'), learning_feedback: { material_question: question, intent_key: randomUUID() } }, 2)
      await expect.poll(async () => (await status(task_id, waiting.request_id)).run_state).toBe('waiting')
      parked.push({ task_id, run_id: waiting.run_id, request_id: waiting.request_id, question })
    }
    report.before = await counts()
    const waves = report.waves as unknown[]
    for (const [wave, size] of [4, 8, ...Array<number>(largeWaves).fill(32), 64].entries()) {
      peak = 0; const priorDispatches = dispatches
      const start = performance.now()
      const requests = await Promise.all(taskIds.slice(0, size).map((task_id, i) => call<Receipt>(proposal(task_id, i, `${wave}`), i)))
      expect(requests.every(receipt => receipt.engine === 'harness')).toBe(true)
      const refreshMs: number[] = []
      const refreshDuringLoad = wave % 2 === 1 ? Promise.all(taskIds.slice(0, 3).map(async (task_id, client) => {
        for (let i = 0; i < 3; i++) {
          const started = performance.now()
          const result = await call<FlowOverview>({ type: 'host.execution.flow', task_id, mode: 'overview' }, client)
          refreshMs.push(performance.now() - started)
          const items = Object.values(result.groups).flatMap(group => group.items)
          expect(result.task_id).toBe(task_id)
          expect(items.filter(item => item.request_id === requests[client]!.request_id)).toHaveLength(1)
          expect(items.every(item => !Object.hasOwn(item, 'work'))).toBe(true)
        }
      })) : Promise.resolve()
      const settlements = Promise.all(requests.map(async (receipt, i) => {
        let settled: Receipt | undefined
        await expect.poll(async () => {
          settled = await status(taskIds[i]!, receipt.request_id, i)
          return ['completed', 'partial', 'failed', 'blocked', 'cancelled', 'interrupted'].includes(settled.run_state ?? '')
        }, { timeout: 25_000, intervals: [50, 100, 200] }).toBe(true)
        return { i, ms: Math.round(performance.now() - start), state: settled!.run_state, reason: settled!.run_reason ?? settled!.code }
      }))
      const [finished] = await Promise.all([settlements, refreshDuringLoad])
      const failures = finished.filter(result => result.state !== 'completed')
      if (failures.length) report.failedWave = { wave, failures, drained: await counts() }
      expect(failures).toEqual([])
      const times = finished.map(result => result.ms)
      await expect.poll(async () => await counts()).toMatchObject({ attempts: 0, work: 0, waits: parked.length })
      expect(peak).toBe(defaults.queues.model_active_channel + 1)
      expect(dispatches - priorDispatches).toBe(size / 4 * 11)
      const front = times.filter((_, i) => modeOf(i) < 2).sort((a, b) => a - b)
      const back = times.filter((_, i) => modeOf(i) >= 2)
      const source = await published(taskIds[1]!, requests[1]!.request_id, 2)
      expect(source.blocks[0]?.fallback).toContain(tail)
      const handout = await published(taskIds[2]!, requests[2]!.request_id, 1)
      expect(handout.blocks.map(({ id, title }) => ({ id, title }))).toEqual([
        { id: 'unit-1-block-1', title: 'Starting state' }, { id: 'unit-2-block-1', title: 'After the transaction' },
      ])
      const question = await questionFor(taskIds[3]!, requests[3]!.request_id, 0)
      const drained = await counts()
      // Reconnect between waves instead of reusing sockets at the server's idle cutoff.
      browserConnections.forEach(connection => connection.destroy())
      await delay(soak ? 5000 : 3000)
      const idle = await counts()
      expect(idle.runtimePid).toBe(drained.runtimePid)
      expect(idle.runtimePid).toBe((report.before as { runtimePid: number }).runtimePid)
      waves.push({ size, peak, dispatched: dispatches - priorDispatches, foregroundP95Ms: front[Math.ceil(front.length * .95) - 1],
        backgroundCompleted: back.length, backgroundLastMs: Math.max(...back), drained, idle,
        evidence: { publication: { task_id: taskIds[2], request_id: requests[2]!.request_id, document_id: handout.document_id, block_ids: handout.blocks.map(block => block.id) },
          question: { task_id: taskIds[3], request_id: requests[3]!.request_id, ...question } },
        flow: { reads: refreshMs.length, maxMs: refreshMs.length ? Math.max(...refreshMs) : null } })
    }
    peak = 0
    const sidebarRequests = await Promise.all(taskIds.slice(0, 12).map(async (task_id, i) => ({ task_id, i, receipt: await call<Receipt>({
      ...proposal(task_id, 0, 'sidebar'), learning_workspace: { delivery: 'sidebar' }, text: `Sidebar delivery ${i}`,
    }, i) })))
    const sidebarMessages = await Promise.all(sidebarRequests.map(async ({ task_id, i, receipt }) => {
      const request_id = receipt.request_id
      await expect.poll(async () => (await status(task_id, request_id, i)).run_state, { timeout: 25_000 }).toBe('completed')
      const page = await call<TaskMessagePage>({ type: 'host.messages.page', task_id }, (i + 1) % 3)
      const messages = page.items.filter(item => item.request_id === request_id && item.role === 'assistant')
      expect(messages.map(item => item.text)).toEqual([`Sidebar delivery ${i} progress`, `Sidebar delivery ${i} answer`])
      const flow = await call<FlowDetail>({ type: 'host.execution.flow', task_id, mode: 'locate', target: { kind: 'request', id: request_id } }, (i + 2) % 3)
      expect(flow.request).toMatchObject({ request_id, reply: 'confirmed', delivered: 2 })
      expect(flow.delivery.items.map(item => item.result?.id).sort()).toEqual(messages.map(item => item.id).sort())
      return messages.length
    }))
    expect(peak).toBeGreaterThan(1)
    await expect.poll(counts).toMatchObject({ attempts: 0, work: 0, waits: parked.length })
    report.sidebar = { requests: sidebarRequests.length, peak, confirmedMessages: sidebarMessages.reduce((a, b) => a + b, 0) }
    // A slow optional model call, parked formal feedback, two Web clients reading
    // one local review, and foreground chats all use the same runtime.
    const reviewTask = await task(98), foreignTask = taskIds[0]!
    holdHelp = true
    const topic = await call<Receipt>(proposal(reviewTask, 3, 'review'))
    await expect.poll(async () => (await status(reviewTask, topic.request_id)).run_state).toBe('completed')
    const reviewQuestion = await questionFor(reviewTask, topic.request_id, 1)
    await call({ type: 'host.learning.practice', task_id: reviewTask, question: reviewQuestion, action: 'help', purpose: 'solution', model_config_id: model, prepare: true }, 2)
    await expect.poll(() => helpActive).toBe(true)
    const practice = () => call<PracticeState>({ type: 'host.learning.practice', task_id: reviewTask, question: reviewQuestion, action: 'view' }, 1)
    const { object_id } = await call<{ object_id: string }>({ type: 'host.learning.practice', task_id: reviewTask, question: reviewQuestion, action: 'review' }, 1)
    const operation = { type: 'host.learning.continuity' as const, task_id: reviewTask, action: 'review.schedule' as const,
      expected_epoch: (await call<{ runtime_epoch: string }>({ type: 'task.snapshot', task_id: reviewTask }, 1)).runtime_epoch,
      operation_key: randomUUID(), object_id, label: 'Zero in a scale', due_at: 0 }
    const reviewStart = performance.now()
    const [firstReview, replay] = await Promise.all([call(operation, 1), call(operation, 2)])
    expect(firstReview).toEqual(replay)
    const dueReads = Promise.all([0, 1, 2].map(client => call<LearningContinuityView>({ type: 'host.learning.continuity', task_id: reviewTask, action: 'view' }, client)))
    const firstFeedback = Promise.all([0, 4, 8, 12, 16, 20, 24, 28].map(async i => {
      const started = performance.now(), task_id = taskIds[i]!
      const sent = await call<Receipt>(proposal(task_id, i, 'continuity'), i)
      await expect.poll(async () => (await status(task_id, sent.request_id, i)).run_state, { intervals: [25, 50, 100], timeout: 15_000 }).toBe('completed')
      expect((await published(task_id, sent.request_id, i)).blocks[0]?.fallback).toBe('Atomicity means all operations succeed or roll back.')
      return Math.round(performance.now() - started)
    }))
    const due = await dueReads, reviewMs = Math.round(performance.now() - reviewStart)
    expect(due.every(view => view.reviews.length === 1 && view.reviews[0]?.status === 'due')).toBe(true)
    expect((await call<LearningContinuityView>({ type: 'host.learning.continuity', task_id: foreignTask, action: 'view' }, 2)).reviews).toEqual([])
    const feedbackMs = await firstFeedback
    expect(helpActive).toBe(true)
    expect((await practice()).help?.help.solution).toMatchObject({ state: 'preparing' })
    expect((await practice()).help?.help.solution).not.toHaveProperty('text')
    expect((await counts()).waits).toBe(parked.length)
    await call({ type: 'host.learning.practice', task_id: reviewTask, question: reviewQuestion, action: 'stop' }, 2)
    await expect.poll(() => helpActive).toBe(false)
    await expect.poll(async () => await counts()).toMatchObject({ attempts: 0, work: 0, waits: parked.length })
    expect((await call<LearningContinuityView>({ type: 'host.learning.continuity', task_id: reviewTask, action: 'view' }, 2)).reviews).toHaveLength(1)
    report.continuity = { foregroundMs: feedbackMs, reviewMs, reviewReads: due.length, parked, slowHelpCancelled: true, drained: await counts() }
    // A full unclassified inbox backpressures everyone. Once space is freed,
    // classified background work must leave enough provider capacity for chat.
    const overflowTask = await task(99)
    hold = true
    const backlog = await Promise.all(Array.from({ length: 32 }, (_, i) => send(proposal(overflowTask, 2, `capacity-${i}`), i)))
    const rejected = backlog.filter(item => !item.ok)
    expect(rejected.length).toBeGreaterThan(0)
    expect(rejected.every(item => !item.ok && item.error.code === 'REQUEST_QUEUE_FULL')).toBe(true)
    const queued = backlog.filter(item => item.ok && (item.data as Receipt).run_state === 'queued')
    expect(queued.length).toBeGreaterThanOrEqual(4)
    const accepted = backlog.flatMap(item => item.ok ? [item.data as Receipt] : [])
    const pending = await Promise.all(accepted.map(item => status(overflowTask, item.request_id, 1)))
    expect(pending.filter(item => item.run_state === 'queued')).toHaveLength(defaults.queues.task_pending)
    hold = false
    await Promise.all(accepted.map(item => expect.poll(async () => (await status(overflowTask, item.request_id, 1)).run_state,
      { timeout: 25_000, intervals: [50, 100, 200] }).toBe('completed')))
    const front = await call<Receipt>(proposal(overflowTask, 0, 'released'), 2)
    await expect.poll(async () => (await status(overflowTask, front.request_id, 1)).run_state).toBe('completed')
    await expect.poll(async () => await counts(), { timeout: 25_000 }).toMatchObject({ attempts: 0, work: 0, waits: parked.length })
    report.backpressure = { requests: backlog.length, accepted: accepted.length, rejected: rejected.length, queuedAtLimit: defaults.queues.task_pending,
      acceptedCompleted: accepted.length, foregroundAcceptedAfterDrain: true }
    for (const { task_id, run_id } of parked) await call({ type: 'run.cancel', task_id, run_id }, 1)
    await expect.poll(async () => await counts()).toMatchObject({ attempts: 0, work: 0, waits: 0 })
    report.after = await counts()
    if (soak) {
      await delay(15_000)
      report.afterIdle = await counts()
      expect(report.afterIdle).toMatchObject({ runtimePid: (report.after as { runtimePid: number }).runtimePid, attempts: 0, work: 0, waits: 0 })
    }
  } finally {
    hold = false; holdHelp = false
    await writeFile(testInfo.outputPath('learning-capacity.json'), JSON.stringify(report, null, 2))
    browserConnections.forEach(connection => connection.destroy())
    await app?.close().catch(() => undefined)
    await upstream.close()
    await rm(root, { recursive: true, force: true })
  }
})

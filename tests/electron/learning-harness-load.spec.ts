import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { createRequire } from 'node:module'
import { Agent } from 'node:http'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { HostRequest, HostResponse, Snapshot, TaskMessagePage } from '../../src/shared/types'
import type { FlowOverview } from '../../src/shared/execution-flow'
import { learningPlanStream, modelServer, textStream, toolStream } from '../helpers/model-server'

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
  let active = 0, peak = 0, dispatches = 0, hold = false, holdPublication = false
  const upstream = await modelServer(async ({ body }, response) => {
    const messages = body.messages as { role: string; content: string }[]
    const user = [...messages].reverse().find(x => x.role === 'user' && /LoadCase \d+/u.test(x.content ?? ''))
    const index = Number(/LoadCase (\d+)/u.exec(user?.content ?? '')?.[1])
    const receipt = messages.at(-1)?.role === 'tool' ? JSON.parse(messages.at(-1)!.content) : null
    const publishing = body.tools?.some((tool: { function: { name: string } }) => tool.function.name === 'publish_learning_content')
    dispatches++; active++; peak = Math.max(peak, active)
    try {
      await delay(30)
      while ((hold || holdPublication && publishing) && !response.destroyed) await delay(20)
      if (response.destroyed) return
      if (learningPlanStream(body, response, () => modeOf(index) < 2 ? { mode: 'dialogue' }
        : { mode: 'publication', groups: [{ kind: modeOf(index) === 2 ? 'page' : 'exercise' }] })) return
      if (receipt?.status !== 'ok' && receipt) throw Error(receipt.code)
      if (receipt?.data?.citation) return textStream(response, `${tail} ${receipt.data.citation}`)
      if (receipt || modeOf(index) === 0) return textStream(response, 'Atomicity means all operations succeed or roll back.')
      if (modeOf(index) === 1) return toolStream(response, 'read_request_material', { resource_id: materials.get(index), tail: true })
      return toolStream(response, 'publish_learning_content', { pages: [{ slot: 'page/a', title: 'Load learning example',
        paragraphs: ['Transfer transaction'], ...(modeOf(index) === 3 ? { question: 'What happens after a failed transfer?' } : {}), source_keys: [] }] })
    } finally { active-- }
  })
  const browserConnections = [new Agent({ keepAlive: true }), new Agent({ keepAlive: true })]
  let app: ElectronApplication | undefined
  const report: Record<string, unknown> = { platform: process.platform, arch: process.arch, waves: [], transport: ['desktop', 'web-a', 'web-b'] }
  try {
    const socket = createServer()
    await new Promise<void>((resolve, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', resolve) })
    const webPort = (socket.address() as { port: number }).port
    await new Promise<void>(resolve => socket.close(() => resolve()))
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root, PLIUNA_ENABLE_LEARNING_HARNESS: '1',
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
      req.on('error', reject); req.end(json)
    })
    const send = (request: HostRequest, i = 0) => i % 3 === 0 ? desktop.evaluate(r => window.pliuna.request(r), request) : web(request, i % 3 - 1)
    const call = async <T>(request: HostRequest, i = 0) => {
      const response = await send(request, i)
      if (!response.ok) throw Error(response.error.code)
      return response.data as T
    }
    const model = 'learning-load'
    await call({ type: 'model.configure', configuration: { id: model, base_url: upstream.url, wire_model_id: 'load-fixture',
      context_tokens: 100000, max_output_tokens: 2048, compatibility_profile: 'chat-max-tokens' }, api_key: 'isolated', confirm_memory_only: true })
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog }, file)
    const task = async (i: number) => (await call<{ task: { id: string } }>({ type: 'task.create', title: `Load ${i}` }, i)).task.id
    const taskIds: string[] = []
    for (let i = 0; i < 32; ++i) {
      const task_id = await task(i); taskIds.push(task_id)
      if (modeOf(i) !== 1) continue
      const { items: [{ operation_id }] } = await call<{ items: [{ operation_id: string }] }>({ type: 'material.pick', task_id })
      const status = () => call<{ state: string; resource: { id: string } }>({ type: 'material.status', task_id, operation_id }, i)
      await expect.poll(async () => (await status()).state).toBe('success')
      materials.set(i, (await status()).resource.id)
    }
    const proposal = (task_id: string, i: number, wave: string): Extract<HostRequest, { type: 'request.submit' }> => ({ type: 'request.submit', task_id,
      request_key: randomUUID(), model_config_id: model, import_ids: [], resource_ids: modeOf(i) === 1 ? [materials.get(i)!] : [],
      text: `${['Explain atomicity.', 'Read the end of the material.', 'Create a handout.', 'Create an interactive exercise.'][modeOf(i)]} LoadCase ${i} wave ${wave}` })
    type Receipt = { request_id: string; run_id: string; engine: string; run_state?: string; run_reason?: string; code?: string }
    const status = (task_id: string, request_id: string, i = 0) => call<Receipt>({ type: 'request.status', task_id, request_id }, i)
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
    const parked: { task_id: string; run_id: string }[] = []
    for (const index of soak ? [3, 7, 11, 15, 19, 23, 27, 31] : [3]) {
      const task_id = taskIds[index]!
      const form = await call<Receipt>(proposal(task_id, index, 'park'), 1)
      await expect.poll(async () => (await status(task_id, form.request_id)).run_state).toBe('completed')
      const { views: [view] } = await call<Snapshot>({ type: 'task.snapshot', task_id })
      const waiting = await call<Receipt>({ ...proposal(task_id, index, 'feedback'), learning_feedback: { view_id: view!.id,
        view_revision: view!.revision, form_id: view!.bundle.forms[0]!.id, intent_key: randomUUID() } }, 2)
      await expect.poll(async () => (await status(task_id, waiting.request_id)).run_state).toBe('waiting')
      parked.push({ task_id, run_id: waiting.run_id })
    }
    report.before = await counts()
    const waves = report.waves as unknown[]
    for (const [wave, size] of [4, 8, ...Array<number>(largeWaves).fill(32)].entries()) {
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
      expect(peak).toBe(2)
      const front = times.filter((_, i) => modeOf(i) < 2).sort((a, b) => a - b)
      const back = times.filter((_, i) => modeOf(i) >= 2)
      const history = await call<TaskMessagePage>({ type: 'host.messages.page', task_id: taskIds[1]! }, 2)
      expect(history.items.find(message => message.request_id === requests[1]!.request_id && message.kind === 'harness.answer')?.text).toContain(tail)
      const drained = await counts()
      await delay(soak ? 5000 : 3000)
      const idle = await counts()
      expect(idle.runtimePid).toBe(drained.runtimePid)
      expect(idle.runtimePid).toBe((report.before as { runtimePid: number }).runtimePid)
      waves.push({ size, peak, dispatched: dispatches - priorDispatches, foregroundP95Ms: front[Math.ceil(front.length * .95) - 1],
        backgroundCompleted: back.length, backgroundLastMs: Math.max(...back), drained, idle,
        flow: { reads: refreshMs.length, maxMs: refreshMs.length ? Math.max(...refreshMs) : null } })
    }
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
    for (const item of queued.slice(-4)) if (item.ok)
      await call({ type: 'request.cancel', task_id: overflowTask, request_id: (item.data as Receipt).request_id }, 1)
    holdPublication = true; hold = false
    const front = await call<Receipt>(proposal(overflowTask, 0, 'reserve'), 2)
    expect(['queued', 'running']).toContain((await status(overflowTask, front.request_id, 1)).run_state)
    await expect.poll(async () => (await status(overflowTask, front.request_id, 1)).run_state, { timeout: 25_000 }).toBe('completed')
    holdPublication = false
    await expect.poll(async () => await counts(), { timeout: 25_000 }).toMatchObject({ attempts: 0, work: 0, waits: parked.length })
    report.backpressure = { requests: backlog.length, rejected: rejected.length, foregroundAccepted: true }
    for (const item of parked) await call({ type: 'run.cancel', ...item }, 1)
    await expect.poll(async () => await counts()).toMatchObject({ attempts: 0, work: 0, waits: 0 })
    report.after = await counts()
    if (soak) {
      await delay(15_000)
      report.afterIdle = await counts()
      expect(report.afterIdle).toMatchObject({ runtimePid: (report.after as { runtimePid: number }).runtimePid, attempts: 0, work: 0, waits: 0 })
    }
  } finally {
    hold = false; holdPublication = false
    await writeFile(testInfo.outputPath('learning-capacity.json'), JSON.stringify(report, null, 2))
    browserConnections.forEach(connection => connection.destroy())
    await app?.close().catch(() => undefined)
    await upstream.close()
    await rm(root, { recursive: true, force: true })
  }
})

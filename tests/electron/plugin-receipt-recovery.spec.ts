import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { HostResponse, Snapshot } from '../../src/shared/types'
import type { FlowDetail } from '../../src/shared/execution-flow'
import { pluginReceiptFixture } from '../helpers/plugin-receipt-fixture'
import { modelServer, textStream, toolStream } from '../helpers/model-server'

function businessReceipt(value: unknown) {
  if (!value || typeof value !== 'object') return value
  const { receipt_cleanup: _cleanup, ...receipt } = value as Record<string, unknown>
  return receipt
}

async function receiptExitGateBuild(root: string, ledger: string) {
  const isolated = join(root, 'instrumented-app')
  await mkdir(isolated)
  await cp(resolve('out'), join(isolated, 'out'), { recursive: true })
  await symlink(resolve('node_modules'), join(isolated, 'node_modules'), 'dir')
  await writeFile(join(isolated, 'package.json'), await readFile('package.json'))
  const main = join(isolated, 'out/main'), runtime = join(main, 'runtime.js')
  // Gate only the runtime's final POSIX group probe in this disposable build.
  // Actual plugin startup, receipt RPC and process termination remain unchanged.
  await writeFile(join(main, 'receipt-exit-gate.mjs'), `
import { existsSync, closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
const kill = process.kill.bind(process), ledger = ${JSON.stringify(ledger)};
process.kill = (pid, signal) => {
  if (pid < 0 && signal === 0 && existsSync(join(ledger, (-pid) + '.exit-gate'))) {
    closeSync(openSync(join(ledger, (-pid) + '.exit-probe'), 'a'));
    return true;
  }
  return kill(pid, signal);
};`)
  await writeFile(runtime, `import './receipt-exit-gate.mjs';\n${await readFile(runtime, 'utf8')}`)
  return isolated
}

test('reconciles the original plugin receipt through desktop and agent after process and reply loss', async ({}, info) => {
  test.setTimeout(120_000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-desktop-plugin-receipt-'))
  const fixture = await pluginReceiptFixture(root), model = 'fixed-plugin-receipt-model'
  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(error => error ? reject(error) : resolve(port))
    })
  })
  const origin = `http://127.0.0.1:${port}`
  const crashHost = 'Write before runtime exits', crashPlugin = 'Write before plugin exits', overlap = 'Try one overlapping write',
    nextWrite = 'Write after receipt verification', peerWrite = 'Write for the independent task', peerRead = 'Read with the original plugin', ordinary = 'Explain static friction'
  const { queues: { plugin_receipt_processes: capacity } } = createRequire(import.meta.url)('../../src/shared/contracts/development-defaults.json') as { queues: { plugin_receipt_processes: number } }
  const poolGoals = process.platform === 'win32' ? [] : Array.from({ length: capacity + 1 }, (_, i) => `Check interrupted write ${i + 1}`)
  const poolAgentGoals = poolGoals.slice(0, 2)
  const goals = [crashHost, crashPlugin, overlap, nextWrite, peerWrite, peerRead, ordinary, ...poolGoals]
  let build = '.', exitGate: string | undefined
  let digest = '', writeId = '', readId = '', blocked = '', clarification = '', agentBefore: unknown, agentAfter: unknown
  const operations = new Map<string, string>()
  const poolAgentProofs = new Map<string, unknown>()
  const modelSteps: object[] = []
  const server = await modelServer(({ body }, response) => {
    const last = body.messages.findLast((item: { content?: string }) => !item.content?.startsWith('{"resumed_input"')), user = body.messages.findLast((item: { role: string; content?: string }) => item.role === 'user' &&
      goals.includes(item.content ?? ''))?.content as string
    const data = (id: string) => JSON.parse(body.messages.findLast((item: { tool_call_id?: string }) => item.tool_call_id === id)?.content ?? '{}')
    modelSteps.push({ user, last: last.tool_call_id, ...(last.role === 'tool' ? { receipt: data(last.tool_call_id) } : {}), resumed: body.messages.findLast((item: { content?: string }) => item.content?.startsWith('{"resumed_input"'))?.content })
    if (body.messages.some((item: { content?: string }) => item.content?.startsWith('{"resumed_input"') && item.content.includes('Yes, read the same original receipt.')) && user === crashPlugin) {
      if (last.tool_call_id === 'after-restart') { agentAfter = data('after-restart').data; textStream(response, 'The original receipt is still available.'); return }
      return toolStream(response, 'plugin_status', { operation_id: operations.get(user) }, '', 'after-restart')
    }
    switch (last.tool_call_id) {
      case 'proposal': {
        const result = data('proposal')
        if (user === overlap) { blocked = result.code; return textStream(response, 'The write is still pending.') }
        const operation_id = result.data.operation_id
        operations.set(user, operation_id)
        return toolStream(response, 'await_plugin_approval', { operation_id }, '', 'approval-wait')
      }
      case 'approval-wait': return toolStream(response, 'continue_plugin', { operation_id: operations.get(user) }, '', 'original-dispatch')
      case 'original-dispatch': {
        if (user === crashPlugin) return toolStream(response, 'plugin_status', { operation_id: operations.get(user) }, '', 'agent-receipt')
        if (poolAgentGoals.includes(user)) return toolStream(response, 'plugin_status', { operation_id: operations.get(user) }, '', 'pool-receipt')
        return textStream(response, 'Original write phase complete.')
      }
      case 'pool-receipt': poolAgentProofs.set(user, data('pool-receipt').data); return textStream(response, 'Original receipt checked.')
      case 'agent-receipt':
        agentBefore = data('agent-receipt').data
        return toolStream(response, 'deliver_learning_reply', { delivery: 'clarification', text: 'Check the same receipt after reopening?', after: 'wait_for_answer' }, '', 'park-for-restart')
      case 'park-for-restart':
        clarification = data('park-for-restart').data?.clarification_id ?? clarification
        return textStream(response, '')
      case 'peer-read': return textStream(response, 'Read complete.')
    }
    if (user === ordinary) return textStream(response, 'Static friction prevents sliding until its maximum is reached.')
    if (user === peerRead) return toolStream(response, 'invoke_plugin', { capability: readId, arguments: {} }, '', 'peer-read')
    if ([crashHost, crashPlugin, overlap, nextWrite, peerWrite, ...poolGoals].includes(user)) return toolStream(response, 'invoke_plugin', {
      capability: writeId, arguments: { value: user, hold: user === crashHost || user === crashPlugin || poolGoals.includes(user) },
    }, '', 'proposal')
    return textStream(response, '')
  })
  let app: ElectronApplication | undefined
  let page!: Page, webA!: Page, webB!: Page
  const client = async () => {
    const opened = app!.waitForEvent('window')
    await app!.evaluate(({ BrowserWindow }, url) => { const window = new BrowserWindow({ show: false }); void window.loadURL(url) }, origin)
    const web = await opened
    await web.waitForFunction(() => !!window.pliuna)
    await web.setViewportSize({ width: 1360, height: 880 })
    return web
  }
  const launch = async () => {
    app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: [build], env: {
      ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root, PLIUNA_WEB: 'desktop', PLIUNA_WEB_PORT: String(port),
      PLIUNA_PLUGIN_RECEIPT_PROVIDERS: digest ? JSON.stringify([{ package_digest: digest, capability: 'write' }]) : '',
    } })
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1360, height: 880 })
  }
  const request = (input: HostRequest, from = page) => from.evaluate(sendTestRequest, input) as Promise<HostResponse>
  const call = async <T,>(input: HostRequest, from = page): Promise<T> => {
    const result = await request(input, from)
    if (!result.ok) throw Error(`${input.type}: ${result.error.code} ${result.error.message}`)
    return result.data as T
  }
  const restart = async () => {
    await app!.close(); await launch()
    webA = await client(); webB = await client()
  }
  const ids = async (type: 'execute' | 'lookup', operation?: string) => (await fixture.trace()).filter(row => row.type === type && (!operation || row.operation === operation)).map(row => row.operation)
  const providerReady = (operation: string) => expect.poll(async () => (await fixture.trace()).some(event => event.type === 'callback' && event.operation === operation && event.diagnostic === 'PLUGIN_RECEIPT_CALLBACK_DENIED')).toBe(true)
  const settledEvents = (operation: string) => app!.evaluate((_electron, { root, operation }) => {
    const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3')
    const db = new Database(`${root}/pliuna.sqlite`, { readonly: true })
    try { return { events: Number(db.prepare("SELECT count(*) FROM records WHERE kind='plugin.call.reconciled' AND json_extract(payload_json,'$.call_id')=?").pluck().get(operation)),
      records: Number(db.prepare('SELECT count(*) FROM calls WHERE id=?').pluck().get(operation)), resources: Number(db.prepare('SELECT count(*) FROM resources').pluck().get()) } }
    finally { db.close() }
  }, { root, operation })
  const peek = (task_id: string, operation_id: string) => ({ type: 'plugin.operation.status', task_id, operation_id }) as const
  const readCall = (task_id: string, id: string) => call<{ data: { result_data: unknown } }>({ type: 'task.query', task_id, query: { type: 'read', input: { target: { kind: 'call', id } } } })
  try {
    if (poolGoals.length) build = await receiptExitGateBuild(root, fixture.ledger)
    await launch()
    const task_id = (await call<Snapshot>({ type: 'task.create', title: 'Plugin receipt task' })).task.id
    const peer = (await call<Snapshot>({ type: 'task.create', title: 'Independent receipt task' })).task.id
    const pool = await Promise.all(poolGoals.map(async (goal, i) => ({ goal,
      task: (await call<Snapshot>({ type: 'task.create', title: `Concurrent receipt ${i + 1}` })).task.id })))
    await call({ type: 'model.configure', configuration: { id: model, base_url: server.url, wire_model_id: model, context_tokens: 48000, compatibility_profile: 'chat-max-tokens' },
      api_key: 'synthetic', confirm_memory_only: true, remember_connection: true, confirm_plaintext_storage: true })
    await app!.evaluate(({ dialog }, source) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] }) }, fixture.source)
    digest = (await call<{ digest: string }>({ type: 'plugin.pick' })).digest
    await call({ type: 'plugin.trust', digest, confirm_local_code: true, confirm_cross_task: false })
    for (const task of [task_id, peer, ...pool.map(item => item.task)]) {
      const plan = await call<{ fingerprint: string }>({ type: 'plugin.plan', task_id: task, digest })
      await call({ type: 'plugin.enable', task_id: task, digest, fingerprint: plan.fingerprint, confirm_cross_task: false })
    }
    // Discover IDs through the public directory; contribution labels are fixture-owned.
    const capabilities = await call<{ items: { id: string }[] }>({ type: 'task.query', task_id, query: { type: 'list', input: { kind: 'capability' } } })
    for (const item of capabilities.items.filter(item => item.id.startsWith('plugin:'))) {
      const contract = await call<{ data: { capability: { effect: string } } }>({ type: 'task.query', task_id, query: { type: 'read', input: { target: { kind: 'capability', id: item.id } } } })
      if (contract.data.capability.effect === 'task-write') writeId = item.id
      else if (contract.data.capability.effect === 'read') readId = item.id
    }
    expect(writeId).toContain(digest); expect(readId).toContain(digest)
    await restart()
    const begin = async () => (await call<{ reservation: { token: string } }>({ type: 'maintenance.begin' })).reservation.token
    const point = (await call<{ active: { id: string; database_sha256: string } }>({ type: 'maintenance.create', token: await begin(), inputs_saved: true, replace_id: null })).active
    const submit = (text: string, task = task_id, from = page, clarification_id?: string) => call<{ request_id: string; run_id: string }>({ type: 'request.submit', task_id: task,
      request_key: randomUUID(), text, model_config_id: model, resource_ids: [], import_ids: [],
      ...(clarification_id ? { learning_workspace: { delivery: 'material', clarification_id } } : {}) }, from)
    const state = (request_id: string, task = task_id) => call<{ run_state: string }>({ type: 'request.status', task_id: task, request_id }).then(result => result.run_state)
    const wait = (request_id: string, task = task_id) => expect.poll(() => state(request_id, task)).toBe('completed')
    const approve = async (run_id: string, task = task_id, from = page) => {
      const pending = async () => (await call<Snapshot>({ type: 'task.snapshot', task_id: task }, from)).approvals.find(item => item.run_id === run_id && item.decision === 'pending')
      await expect.poll(pending).toBeDefined()
      await call({ type: 'approval.decide', task_id: task, approval_id: (await pending())!.id, decision: 'approve' }, from)
    }
    const persisted = async (goal: string) => {
      const original = () => fixture.trace().then(rows => rows.find(row => row.type === 'persist' && row.operation === operations.get(goal)))
      await expect.poll(original).toBeDefined()
      return (await original())!
    }
    const openTask = async (from: Page) => {
      const task = from.getByRole('button', { name: /Plugin receipt task/ }).first()
      await task.click()
      await from.getByRole('tab', { name: '执行流程', exact: true }).click()
    }
    const openPending = async (requestId: string, from = page) => {
      await openTask(from)
      const row = from.locator(`[data-flow-request="${requestId}"]`)
      const expand = row.locator('[data-flow-control="expand"]')
      await expect(expand).toBeVisible()
      if (await expand.getAttribute('aria-expanded') !== 'true') await expand.click()
      await row.getByRole('button', { name: '查看原操作', exact: true }).last().click()
      return from.getByRole('dialog', { name: '原操作结果' })
    }
    const initial = await submit(crashHost, task_id, webA); await approve(initial.run_id)
    const h = await persisted(crashHost)
    const oldPid = await app!.evaluate(({ app }) => {
      const runtime = app.getAppMetrics().find(metric => metric.name === 'Pliuna Runtime')
      if (!runtime) throw Error('No host runtime to stop')
      process.kill(runtime.pid, 'SIGKILL')
      return runtime.pid
    })
    await expect.poll(() => app!.evaluate(({ app }, oldPid) => app.getAppMetrics().some(metric => metric.name === 'Pliuna Runtime' && metric.pid !== oldPid), oldPid)).toBe(true)
    await expect.poll(async () => (await request({ type: 'task.snapshot', task_id })).ok).toBe(true)
    const details = await openPending(initial.request_id)
    const check = details.getByRole('button', { name: '核对原插件回执' })
    await check.click()
    await expect(details.getByText('可信来源尚无原回执，可以稍后核对。')).toBeVisible()
    let cancelledLookup: { operation: string; supervisor: number } | undefined
    if (process.platform !== 'win32') {
      await writeFile(fixture.gate(h.operation), '')
      const webDialog = await openPending(initial.request_id, webA)
      const webCheck = webDialog.getByRole('button', { name: '核对原插件回执' })
      await check.click()
      await expect.poll(async () => (await ids('lookup', h.operation)).length).toBe(2)
      await webCheck.click()
      await expect(webDialog.getByRole('button', { name: '正在核对原插件回执…' })).toBeDisabled()
      await details.getByRole('button', { name: '关闭弹窗', exact: true }).click()
      await expect(details).toBeHidden()
      const lookups = (await fixture.trace()).filter(row => row.type === 'lookup' && row.operation === h.operation)
      expect(lookups).toHaveLength(2)
      cancelledLookup = { operation: h.operation, supervisor: lookups[1]!.supervisor! }
      const lookupAlive = () => { try { process.kill(-cancelledLookup!.supervisor, 0); return true } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
        throw error
      } }
      expect(lookupAlive()).toBe(true)
      await webA.reload()
      await expect.poll(lookupAlive).toBe(false)
      expect(await settledEvents(h.operation)).toMatchObject({ events: 0, records: 1 })
      await rm(fixture.gate(h.operation))
    } else await details.getByRole('button', { name: '关闭弹窗', exact: true }).click()
    const collision = await submit(overlap, task_id, webA)
    const peerReadRequest = await submit(peerRead, task_id, webB)
    const other = await submit(ordinary, peer, webA)
    await Promise.all([wait(collision.request_id), wait(peerReadRequest.request_id), wait(other.request_id, peer)])
    expect(blocked).toBe('PLUGIN_OPERATION_PENDING')
    expect(await ids('execute', h.operation)).toEqual([h.operation])
    const restore = (token: string) => ({ type: 'maintenance.restore', token, point_id: point.id, database_sha256: point.database_sha256, inputs_saved: true, confirm_replace_newer_data: true }) as const
    const denied = await begin()
    expect(await request(restore(denied))).toMatchObject({ ok: false, error: { code: 'HARNESS_RESTORE_UNSETTLED' } })
    await call({ type: 'maintenance.cancel', token: denied })
    await fixture.publish(h.operation, await fixture.durable(h.operation))
    const reopened = await openPending(initial.request_id)
    await reopened.getByRole('button', { name: '核对原插件回执' }).click()
    await expect(reopened.getByText('已确认原插件操作成功。')).toBeVisible()
    const hostProof = (await readCall(task_id, h.operation)).data.result_data
    expect(hostProof).toMatchObject({ operation_id: h.operation, execution: 'success', data: { value: crashHost } })
    await reopened.getByRole('button', { name: '关闭弹窗', exact: true }).click()
    const accepted = await submit(nextWrite, task_id, webB); await approve(accepted.run_id); await wait(accepted.request_id)
    expect(await settledEvents(h.operation)).toMatchObject({ events: 1, records: 1 })

    const live = await submit(crashPlugin, task_id, webA); await approve(live.run_id)
    const p = await persisted(crashPlugin)
    await writeFile(fixture.gate(p.operation), '')
    await fixture.publish(p.operation, await fixture.durable(p.operation))
    process.kill(p.pid!, 'SIGKILL')
    await providerReady(p.operation)
    const dialog = await openPending(live.request_id)
    await app!.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as any)._invokeHandlers, original = handlers.get('pliuna:request')
      handlers.set('pliuna:request', async (event: unknown, input: HostRequest, caller: unknown) => {
        const answer = await original(event, input, caller)
        if (input.type === 'plugin.operation.status' && answer.ok) {
          handlers.set('pliuna:request', original)
          return { ok: false, error: { code: 'UNKNOWN_RESULT', message: 'Injected receipt response loss after host settlement' } }
        }
        return answer
      })
    })
    await dialog.getByRole('button', { name: '核对原插件回执' }).click()
    const fromA = call(peek(task_id, p.operation), webA), fromB = call(peek(task_id, p.operation), webB)
    const disjoint = await submit(peerWrite, peer, webB)
    await approve(disjoint.run_id, peer, webB)
    await wait(disjoint.request_id, peer)
    const disjointRead = await submit(peerRead, task_id, webA)
    await wait(disjointRead.request_id)
    const ordinaryDuringLookup = await submit(ordinary, peer, webB)
    await wait(ordinaryDuringLookup.request_id, peer)
    expect(await settledEvents(p.operation)).toMatchObject({ events: 0, records: 1 })
    await rm(fixture.gate(p.operation))
    const [webProof, otherWebProof] = await Promise.all([fromA, fromB])
    expect(businessReceipt(webProof)).toEqual(businessReceipt(otherWebProof))
    expect(webProof).toMatchObject({ operation_id: p.operation, execution: 'success', data: { value: crashPlugin } })
    await expect(dialog.getByRole('alert')).toContainText(/UNKNOWN_RESULT|Injected receipt response loss/)
    await expect.poll(() => businessReceipt(agentBefore)).toEqual(businessReceipt(webProof))
    await expect.poll(() => state(live.request_id)).toBe('waiting')
    const detail = await call<FlowDetail>({ type: 'host.execution.flow', task_id, mode: 'locate', target: { kind: 'request', id: live.request_id } })
    clarification = detail.todo.items.find(item => item.kind === 'clarification')?.id ?? clarification
    expect(clarification).toBeTruthy()
    const settled = await settledEvents(p.operation)
    expect(settled).toMatchObject({ events: 1, records: 1 })
    await restart()
    expect(businessReceipt((await readCall(task_id, p.operation)).data.result_data)).toEqual(businessReceipt(webProof))
    expect(businessReceipt(await call(peek(task_id, p.operation)))).toEqual(businessReceipt(webProof))
    await submit('Yes, read the same original receipt.', task_id, webA, clarification)
    await wait(live.request_id)
    expect(businessReceipt(agentAfter)).toEqual(businessReceipt(webProof))
    expect(await settledEvents(p.operation)).toEqual(settled)
    expect(await ids('lookup', p.operation)).toEqual([p.operation])
    expect(await ids('execute', p.operation)).toEqual([p.operation])
    expect(await ids('execute', h.operation)).toEqual([h.operation])
    if (pool.length) {
      const writes: { goal: string; task: string; request_id: string; run_id: string; operation: string }[] = []
      for (const [i, item] of pool.entries()) {
        const run = await submit(item.goal, item.task, webA); await approve(run.run_id, item.task)
        const original = await persisted(item.goal)
        await writeFile(fixture.gate(original.operation), '')
        await fixture.publish(original.operation, await fixture.durable(original.operation))
        process.kill(original.pid!, 'SIGKILL')
        if (i < poolAgentGoals.length) await providerReady(original.operation)
        else await wait(run.request_id, item.task)
        writes.push({ ...item, ...run, operation: original.operation })
      }
      const [cancelled, otherAgent, ...remaining] = writes, queued = remaining.at(-1)
      if (!cancelled || !otherAgent || !queued) throw Error('The fixture needs two Agent checks and one queued check.')
      const checked = call(peek(cancelled.task, cancelled.operation))
      const admitted = remaining.slice(0, -1)
      const otherReads = admitted.map(item => call(peek(item.task, item.operation), webB))
      // The first two slots belong to Agents; the other clients compete for the rest.
      await Promise.all(admitted.map(item => providerReady(item.operation)))
      otherReads.push(call(peek(queued.task, queued.operation), webB))
      const lookupRows = async () => (await fixture.trace()).filter(row => row.type === 'lookup' && writes.some(item => item.operation === row.operation))
      const active = (pid: number) => { try { process.kill(-pid, 0); return true } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false; throw e } }
      const activeTrees = async () => (await lookupRows()).filter(row => active(row.supervisor!)).length
      const originalGroups = await lookupRows(), peakTrees = await activeTrees()
      expect(originalGroups).toHaveLength(capacity)
      expect(peakTrees).toBe(capacity)
      expect(originalGroups.some(row => row.operation === queued.operation)).toBe(false)
      const group = originalGroups.find(row => row.operation === cancelled.operation)!.supervisor!
      exitGate = join(fixture.ledger, `${group}.exit-gate`)
      await writeFile(exitGate, '')
      await call({ type: 'run.cancel', task_id: cancelled.task, run_id: cancelled.run_id })
      expect(await state(cancelled.request_id, cancelled.task)).toBe('cancelled')
      await rm(fixture.gate(cancelled.operation))
      const proof = await checked
      expect(proof).toMatchObject({ operation_id: cancelled.operation, execution: 'success', receipt_cleanup: 'unconfirmed' })
      await expect.poll(() => readFile(join(fixture.ledger, `${group}.exit-probe`), 'utf8').then(() => true, () => false)).toBe(true)
      const study = await submit(ordinary, peer, webA)
      await wait(study.request_id, peer)
      expect(await ids('lookup', queued.operation)).toEqual([])
      expect(await activeTrees()).toBe(capacity - 1)
      expect(poolAgentProofs.has(cancelled.goal)).toBe(false)
      await rm(fixture.gate(otherAgent.operation))
      await wait(otherAgent.request_id, otherAgent.task)
      expect(poolAgentProofs.get(otherAgent.goal)).toMatchObject({ operation_id: otherAgent.operation, execution: 'success' })
      await providerReady(queued.operation)
      expect(await activeTrees()).toBe(capacity - 1)
      await Promise.all(remaining.map(item => rm(fixture.gate(item.operation))))
      await Promise.all(otherReads)
      const counts = []
      for (const item of writes) {
        const writeCount = await ids('execute', item.operation), lookupCount = await ids('lookup', item.operation)
        const settlement = await settledEvents(item.operation)
        expect(writeCount).toEqual([item.operation]); expect(lookupCount).toEqual([item.operation])
        expect(settlement).toMatchObject({ events: 1, records: 1 })
        counts.push({ operation: item.operation, writes: writeCount.length, lookups: lookupCount.length, settlements: settlement.events })
      }
      expect(await request(restore(await begin()))).toMatchObject({ ok: false, error: { code: 'PLUGIN_RECEIPT_CLEANUP_UNCONFIRMED' } })
      expect(await call({ type: 'maintenance.status' })).toMatchObject({ phase: 'idle' })
      expect(businessReceipt(await call(peek(cancelled.task, cancelled.operation)))).toEqual(businessReceipt(proof))
      await rm(exitGate); exitGate = undefined
      await info.attach('plugin-receipt-capacity-and-cleanup', { contentType: 'application/json', body: JSON.stringify({ peakTrees, capacity, counts,
        cancelledAgent: cancelled.run_id, survivingAgent: otherAgent.run_id, queuedOperation: queued.operation, studyRun: study.run_id }) })
    }
    const result = await call<{ restore: { last: { point_id: string } } }>(restore(await begin()))
    expect(result.restore.last?.point_id).toBe(point.id)
    await info.attach('plugin-recovery-facts', { contentType: 'application/json', body: JSON.stringify({ point: point.id, task_id, peer, operationHostLoss: h.operation,
      operationReplyLoss: p.operation, hostProof, webProof, firstRequest: initial, secondRequest: live, lookup: await ids('lookup'), dispatches: await ids('execute'), settled,
      disjoint, disjointRead, ordinaryDuringLookup, oppositeScopeResult: blocked, cancelledLookup, restore: result.restore }, null, 2) })
  } catch (error) {
    const trace = await fixture.trace()
    await info.attach('plugin-recovery-cut', { contentType: 'application/json', body: JSON.stringify({ modelSteps, trace }, null, 2) })
    throw error
  } finally {
    if (exitGate) await rm(exitGate, { force: true })
    await app?.close().catch(() => {}); await server.close(); await rm(root, { recursive: true, force: true })
  }
})

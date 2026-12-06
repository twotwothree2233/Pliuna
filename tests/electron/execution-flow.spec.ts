import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FlowDetail, FlowOverview } from '../../src/shared/execution-flow'
import type { HostRequest } from '../../src/shared/types'
import { learningPlanStream, modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { closeSettings, openSettings } from '../helpers/settings-ui'

const executablePath: string = createRequire(import.meta.url)('electron')
const invoke = <T,>(page: Page, input: HostRequest) => page.evaluate(async query => {
  const result = await window.pliuna.request(query)
  if (!result.ok) throw Error(`${result.error.code}: ${result.error.message}`)
  return result.data as T
}, input)
const board = (page: Page) => page.getByRole('region', { name: '执行流程', exact: true })
const openBoard = (page: Page) => page.getByRole('tab', { name: '执行流程', exact: true }).click()
const section = (page: Page, name: string) => board(page).getByRole('region', { name: new RegExp(`^${name} `) })
const row = (page: Page, id: string) => board(page).locator(`[data-flow-request="${id}"]`)
const expander = (page: Page, id: string) => row(page, id).locator('[data-flow-control="expand"]')

async function expectWorkspaceReadingWidth(heading: ReturnType<Page['locator']>) {
  await expect.poll(() => heading.evaluate(element => {
    const tabs = document.querySelector('.workspace-tabs')!, panel = element.closest('.workspace-scroll')!
    const inset = parseFloat(getComputedStyle(tabs).paddingLeft)
    const bounds = element.getBoundingClientRect(), left = panel.getBoundingClientRect().left
    return Math.abs(bounds.left - left - inset) <= 1 && Math.abs(bounds.right - left - panel.clientWidth + inset) <= 1
  }), { message: 'The heading should span the workspace reading area' }).toBe(true)
}

async function freePort() {
  const socket = createServer()
  await new Promise<void>((done, reject) => { socket.once('error', reject); socket.listen(0, '127.0.0.1', done) })
  const port = (socket.address() as { port: number }).port
  await new Promise<void>((done, reject) => socket.close(error => error ? reject(error) : done()))
  return port
}

const chooseTask = (page: Page, title: string) => page.locator('.task-row').filter({ hasText: title }).click()
async function openFromMessage(page: Page, text: string) {
  const chat = page.getByRole('region', { name: '请求执行', exact: true })
  if (!(await chat.isVisible())) await page.getByRole('button', { name: '打开Agent 栏' }).click()
  await expect(chat.getByRole('article', { name: '学习请求' }).first()).toBeVisible()
  const message = chat.getByRole('article', { name: '学习请求' }).filter({ hasText: text })
  const older = chat.getByRole('button', { name: '加载更早消息' })
  for (let i = 0; i < 3 && !(await message.isVisible()) && await older.isVisible(); i++) {
    await older.click()
    await expect(chat.getByRole('button', { name: '正在读取…', exact: true })).toHaveCount(0)
  }
  await message.getByRole('button', { name: '执行详情' }).click({ timeout: 5000 })
}

test('the same Harness board works in desktop and Web across concurrency, reconnect and restart', async () => {
  test.setTimeout(90000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-flow-ui-')), model = 'flow-fixture', port = await freePort()
  const first = '第一条：解释读写冲突', second = '第二条：解释超时', publish = '制作两份独立讲义', main = '新版流程验收', idle = '另一个空任务'
  const held = new Map<string, ServerResponse>()
  let publishedOnce = 0
  const provider = await modelServer(({ body }, response) => {
    if (synthetic(body, response) || learningPlanStream(body, response, prompt => prompt === publish
      ? { mode: 'publication', groups: [{ kind: 'page', page_count: 2 }] } : { mode: 'dialogue' })) return
    const prompt = body.messages.findLast((message: { role: string }) => message.role === 'user')?.content ?? ''
    if (prompt === first || prompt === second) { held.set(prompt, response); return }
    if (prompt !== publish || body.messages.at(-1)?.role === 'tool') { textStream(response, '剩余成果未生成。'); return }
    publishedOnce++
    toolStream(response, 'publish_learning_content', { pages: [{ slot: 'page/a', title: '已确认的第一份讲义', paragraphs: ['正式版本的正文。'] }] }, '候选正文只进模型流', 'flow-partial')
  })
  let app: ElectronApplication | undefined, releaseHeld = () => {}
  const origin = `http://127.0.0.1:${port}`
  async function start() {
    app = await electron.launch({ executablePath, args: ['.'], env: { ...process.env, PLIUNA_TEST_DATA: root, PLIUNA_ENABLE_LEARNING_HARNESS: '1',
      PLIUNA_WEB: 'desktop', PLIUNA_WEB_PORT: String(port), ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '' } })
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 960 })
    return page
  }
  try {
    const desktop = await start()
    const call = <T,>(input: HostRequest) => invoke<T>(desktop, input)
    await call({ type: 'model.configure', configuration: { id: model, base_url: provider.url, wire_model_id: 'synthetic-flow', context_tokens: 32768, max_output_tokens: 2048,
      compatibility_profile: 'chat-max-tokens' }, api_key: 'isolated', confirm_memory_only: true })
    async function createTask(title: string, initial: boolean) {
      await desktop.getByRole('button', { name: initial ? '创建第一个任务' : '＋ 新建任务', exact: true }).click()
      await desktop.getByLabel('任务名称').fill(title)
      await desktop.getByRole('button', { name: '创建任务', exact: true }).click()
      await expect(desktop.locator('.task-heading')).toContainText(title)
      return (await call<{ id: string; title: string }[]>({ type: 'host.tasks' })).find(item => item.title === title)!.id
    }
    const task = await createTask(main, true), other = await createTask(idle, false)
    const webEvent = app!.waitForEvent('window')
    await app!.evaluate(({ BrowserWindow }, url) => {
      const window = new BrowserWindow({ show: true, width: 1440, height: 960, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } })
      void window.loadURL(url)
    }, origin)
    const web = await webEvent
    const calls: HostRequest[] = [], errors: string[] = []
    web.on('pageerror', error => errors.push(error.message))
    desktop.on('pageerror', error => errors.push(error.message))
    await expect.poll(() => web.evaluate(() => window.pliuna?.transport)).toBe('web')
    let mode: 'live' | 'hold' | 'offline' | 'error' | 'old' = 'live', concurrentOverview = 0, peakOverview = 0, heldReady = false
    let omitApproval = ''
    let gate = Promise.resolve()
    await web.route(`${origin}/_pliuna/request`, async route => {
      const input = route.request().postDataJSON() as HostRequest
      calls.push(input)
      if (omitApproval && input.type === 'sync.subscribe' && input.task_id === task) {
        const response = await route.fetch(), envelope = await response.json()
        const fromSnapshot = (snapshot: { approvals?: { id: string }[] } | undefined) => {
          if (snapshot?.approvals) snapshot.approvals = snapshot.approvals.filter(item => item.id !== omitApproval)
        }
        fromSnapshot(envelope.data?.snapshot)
        for (const delta of envelope.data?.deltas ?? []) for (const change of delta.changes) fromSnapshot(change.value)
        return route.fulfill({ response, json: envelope })
      }
      if (input.type !== 'host.execution.flow' || input.mode !== 'overview' || input.task_id !== task) return route.continue()
      concurrentOverview++; peakOverview = Math.max(peakOverview, concurrentOverview)
      try {
        if (mode === 'offline') return await route.abort('internetdisconnected')
        if (mode === 'error') return await route.fulfill({ json: { ok: false, error: { code: 'FLOW_READ_FAILED', message: 'fixture' } } })
        const response = await route.fetch()
        if (mode === 'hold') { heldReady = true; await gate }
        else if (mode === 'old') {
          const old = await response.json()
          return await route.fulfill({ json: { ...old, data: { ...old.data, runtime_epoch: 'obsolete-generation' } } })
        }
        await route.fulfill({ response })
      } finally { concurrentOverview-- }
    })
    await chooseTask(desktop, main)
    await chooseTask(web, main)
    await openBoard(web)
    await expect(board(web).getByText('这个任务还没有执行记录。')).toBeVisible()
    for (const name of ['待你处理', '进行中', '最近结束']) await expect(section(web, name)).toBeVisible()
    for (const width of [1880, 390, 1440]) {
      await web.setViewportSize({ width, height: 960 })
      await expectWorkspaceReadingWidth(section(web, '待你处理').getByRole('heading'))
    }
    const firstInput = () => call<{ request_id: string; run_id: string }>({ type: 'request.submit', task_id: task, request_key: randomUUID(), text: first,
      model_config_id: model, resource_ids: [], import_ids: [] })
    const send = (text: string) => call<{ request_id: string; run_id: string }>({ type: 'request.submit', task_id: task, request_key: randomUUID(), text,
      model_config_id: model, resource_ids: [], import_ids: [] })
    const a = await firstInput(), b = await send(second)
    await expect.poll(() => held.size).toBe(2)
    await expect(section(web, '进行中').locator('[data-flow-request]')).toHaveCount(2)
    await expander(web, b.request_id).press('Enter')
    await expect(expander(web, b.request_id)).toBeFocused()
    await expect(row(web, b.request_id)).not.toContainText(/准备学习内容|排版|发布/)
    textStream(held.get(second)!, '第二条正式回复'); held.delete(second)
    await expect(section(web, '最近结束').locator(`[data-flow-request="${b.request_id}"]`)).toBeVisible()
    await expect(expander(web, b.request_id)).toHaveAttribute('aria-expanded', 'true')
    await expect(expander(web, b.request_id)).toBeFocused()
    await expect(section(web, '进行中')).toContainText(first)
    await expect(board(web)).not.toContainText('第二条正式回复')
    const approval = randomUUID(), action = randomUUID()
    omitApproval = approval
    const runtime = (await call<FlowOverview>({ type: 'host.execution.flow', task_id: task, mode: 'overview' })).runtime_epoch
    await app!.evaluate((_electron, input) => {
      const req = process.getBuiltinModule('module')!.createRequire(process.cwd() + '/package.json')
      const Db = req('better-sqlite3'), db = new Db(input.root + '/pliuna.sqlite')
      try {
        const binding = { run_id: input.run.run_id, request_id: input.run.request_id, operation_key: input.action }
        db.transaction(() => {
          db.prepare(`INSERT INTO actions(id,task_id,kind,state,wait_reason,source_json,request_json,commit_valid,created_at)
            VALUES (?,?,'mutation','waiting','approval',?,?,1,?)`).run(input.action, input.task, JSON.stringify({ harness: binding }), '{"type":"task_data.remove"}', new Date().toISOString())
          db.prepare("INSERT INTO approvals VALUES (?,?,'pending','valid','manual','awaiting_human',?,NULL,?)").run(input.approval, input.action, '2200-01-01T00:00:00.000Z',
            JSON.stringify({ task_id: input.task, action_id: input.action, runtime_epoch: input.runtime, harness: binding }))
        })()
      } finally { db.close() }
    }, { root, task, runtime, run: a, approval, action })
    await expect(section(web, '待你处理')).toContainText(first)
    await expect(row(web, a.request_id)).toContainText('项工作正在执行')
    await expect(row(web, a.request_id)).toHaveCount(1)
    await row(web, a.request_id).getByRole('button', { name: '查看审批' }).click()
    const card = web.locator(`#approval-${approval}`)
    await expect(card).toContainText('移除任务数据')
    await app!.evaluate((_electron, input) => {
      const req = process.getBuiltinModule('module')!.createRequire(process.cwd() + '/package.json'), Db = req('better-sqlite3')
      const db = new Db(input.root + '/pliuna.sqlite')
      try { db.prepare('UPDATE approvals SET expires_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z', input.approval) } finally { db.close() }
    }, { root, approval })
    await card.getByRole('button', { name: '批准', exact: true }).click()
    const dialog = web.getByRole('dialog', { name: '待审批操作' })
    await expect(dialog.getByText('该审批已处理、过期或失效。')).toBeVisible()
    await dialog.getByRole('button', { name: '关闭弹窗', exact: true }).click()
    await expect(section(web, '进行中')).toContainText(first)
    await expect(row(web, a.request_id).getByRole('button', { name: '查看审批' })).toHaveCount(0)
    const expiredDecision = await app!.evaluate((_electron, input) => {
      const req = process.getBuiltinModule('module')!.createRequire(process.cwd() + '/package.json'), Db = req('better-sqlite3')
      const db = new Db(input.root + '/pliuna.sqlite')
      try {
        return db.transaction(() => {
          const decision = db.prepare('SELECT decision FROM approvals WHERE id=?').pluck().get(input.approval)
          db.prepare('DELETE FROM approvals WHERE id=?').run(input.approval)
          db.prepare('DELETE FROM actions WHERE id=?').run(input.action)
          return decision as string
        })()
      } finally { db.close() }
    }, { root, approval, action })
    expect(expiredDecision).toBe('pending')
    await expect(row(web, b.request_id).getByRole('button', { name: '查看正式回复' })).toBeEnabled()
    mode = 'offline'
    await expect(board(web).getByText('连接已断开，执行流程尚未更新。')).toBeVisible()
    await expect(row(web, b.request_id).getByRole('button', { name: '查看正式回复' })).toBeDisabled()
    mode = 'error'
    await expect(board(web).getByText('无法读取执行流程，暂保留上次结果。')).toBeVisible()
    mode = 'old'
    await expect(board(web).getByText('正在同步当前工作区…')).toBeVisible()
    await expect(board(web).locator('[data-flow-request]')).toHaveCount(0)
    mode = 'live'; await board(web).getByRole('button', { name: '重新读取' }).click()
    await expect(row(web, b.request_id).getByRole('button', { name: '查看正式回复' })).toBeEnabled()
    expect(peakOverview).toBe(1)
    const beforeHidden = () => calls.filter(input => input.type === 'host.execution.flow' && input.mode === 'overview' && input.task_id === task).length
    await web.getByRole('tab', { name: '内容', exact: true }).click()
    const hidden = beforeHidden()
    await expect.poll(async () => {
      await new Promise(done => setTimeout(done, 1100)); return beforeHidden()
    }).toBe(hidden)
    await openBoard(web)
    mode = 'hold'; gate = new Promise<void>(done => { releaseHeld = done })
    await expect.poll(() => heldReady).toBe(true)
    await chooseTask(web, idle); await openBoard(web)
    await expect(board(web).getByText('这个任务还没有执行记录。')).toBeVisible()
    mode = 'live'; releaseHeld()
    await expect(board(web).locator('[data-flow-request]')).toHaveCount(0)
    expect(calls.some(input => input.type === 'host.execution.flow' && input.task_id === other)).toBe(true)
    expect(calls.every(input => input.type !== 'host.runner.flow')).toBe(true)
    textStream(held.get(first)!, '第一条正式回复'); held.delete(first)
    const p = await send(publish)
    const locate = (page: Page) => invoke<FlowDetail>(page, { type: 'host.execution.flow', task_id: task, mode: 'locate', target: { kind: 'request', id: p.request_id } })
    await expect.poll(async () => (await locate(desktop)).request.state).toBe('partial')
    const formal = (await locate(desktop)).delivery.items.filter(item => item.result?.kind === 'history')
    expect(formal).toHaveLength(1)
    await openBoard(desktop); await expander(desktop, p.request_id).click()
    await expect(row(desktop, p.request_id)).toContainText('部分完成')
    await expect(row(desktop, p.request_id)).toContainText('未交付')
    await expect(board(desktop)).not.toContainText('候选正文只进模型流')
    await desktop.setViewportSize({ width: 1880, height: 960 })
    await expectWorkspaceReadingWidth(section(desktop, '最近结束').getByRole('heading', { name: /^最近结束 / }))
    await row(desktop, p.request_id).getByRole('button', { name: '打开版本 1' }).click()
    await expect(desktop.getByRole('heading', { name: '已确认的第一份讲义', exact: true })).toBeVisible()
    await expectWorkspaceReadingWidth(desktop.locator('.execution-flow-history > header'))
    await desktop.getByRole('button', { name: '返回执行流程' }).click()
    await desktop.setViewportSize({ width: 1440, height: 960 })
    await expect(expander(desktop, p.request_id)).toHaveAttribute('aria-expanded', 'true')
    expect((await call<FlowOverview>({ type: 'host.execution.flow', task_id: task, mode: 'overview' })).groups.ended.items.map(item => item.request_id).sort())
      .toEqual([a, b, p].map(item => item.request_id).sort())
    await openSettings(desktop, '存储与恢复')
    const settings = desktop.getByRole('dialog', { name: '应用设置', exact: true })
    desktop.once('dialog', confirm => confirm.accept())
    await settings.getByRole('button', { name: '创建一致性恢复点', exact: true }).click()
    await expect(settings.getByRole('button', { name: '恢复此点的旧数据', exact: true })).toBeEnabled()
    await closeSettings(desktop)
    let missing!: { request_id: string; run_id: string }
    for (let i = 0; i < 13; i++) {
      const fill = await send(`置于较后的完成请求 ${i}`)
      await expect.poll(async () => (await call<{ run_state: string }>({ type: 'request.status', task_id: task, request_id: fill.request_id })).run_state).toBe('completed')
      missing = fill
    }
    await chooseTask(web, main); await openBoard(web)
    await expect(section(web, '最近结束').getByRole('heading', { name: '最近结束 16' })).toBeVisible()
    await expect(row(web, b.request_id)).toHaveCount(0)
    await openFromMessage(web, second)
    await expect(expander(web, b.request_id)).toHaveAttribute('aria-expanded', 'true')
    await expect(expander(web, b.request_id)).toBeFocused()
    await row(web, b.request_id).getByRole('button', { name: '执行记录', exact: true }).click()
    const record = web.getByRole('dialog', { name: '原执行记录' })
    await expect(record).toBeVisible()
    await record.getByRole('button', { name: '关闭弹窗' }).click()
    await row(web, b.request_id).getByRole('button', { name: '原消息', exact: true }).click()
    await expect(web.getByRole('article', { name: '学习请求' }).filter({ hasText: second })).toBeFocused()
    await row(web, b.request_id).getByRole('button', { name: '查看正式回复' }).click()
    await expect(web.getByRole('main').getByRole('article', { name: 'Agent的消息' }).filter({ hasText: '第二条正式回复' })).toBeFocused()
    expect(errors).toEqual([])
    await openFromMessage(desktop, '置于较后的完成请求 12')
    await expect(expander(desktop, missing.request_id)).toHaveAttribute('aria-expanded', 'true')
    await openSettings(desktop, '存储与恢复')
    desktop.once('dialog', confirm => confirm.accept())
    await settings.getByRole('button', { name: '恢复此点的旧数据', exact: true }).click()
    await expect(settings).toContainText('completed')
    await closeSettings(desktop)
    await expect(board(desktop).getByText('此执行在当前工作区不可用。', { exact: true })).toBeVisible()
    await expect(row(desktop, missing.request_id)).toHaveCount(0)
    expect((await locate(desktop)).delivery.items.filter(item => item.result?.kind === 'history')).toEqual(formal)

    await app!.close()
    const reopened = await start(); await chooseTask(reopened, main); await openBoard(reopened)
    await openFromMessage(reopened, publish)
    await expect(row(reopened, p.request_id).getByRole('button', { name: '打开版本 1' })).toBeVisible()
    expect((await locate(reopened)).delivery.items.filter(item => item.result?.kind === 'history')).toEqual(formal)
    expect(publishedOnce).toBe(1)
  } finally {
    releaseHeld(); for (const response of held.values()) response.destroy()
    await app?.close().catch(() => {})
    await provider.close(); await rm(root, { recursive: true, force: true })
  }
})

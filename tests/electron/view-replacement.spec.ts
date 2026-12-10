import { sendTestRequest } from '../helpers/submission-wire'
import { expectLatestLearningRun, openPublishedContent, reflectionBundle, test } from '../helpers/desktop-learning-model'
import { openTaskRecords } from '../helpers/workspace-ui'
import { closeSettings, configureModel, openSettings, testRole } from '../helpers/settings-ui'
import { _electron as electron, expect, type Dialog } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { createServer } from 'node:net'
import { demoProposal, enableDesktopDemoPlugin } from '../helpers/desktop-plugin'
import type { HostRequest, HostResponse, Snapshot } from '../../src/shared/types'
const electronPath: string = createRequire(import.meta.url)('electron')
interface ReplacementEvidence { actionId: string | null; confirmations: number; queries: string[]; queryAllowed: boolean }
declare global {
  var replacementEvidence: ReplacementEvidence
}

test('recovers accepted and unaccepted form keys after another window replaces the question', async ({}, info) => {
  test.setTimeout(60_000)
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-form-replacement-recovery-'))
  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port
      server.close(error => error ? reject(error) : resolve(port))
    })
  })
  const origin = `http://127.0.0.1:${port}`, model = 'replace-recovery', title = '原交卷换版验收'
  const bundle = structuredClone(reflectionBundle), others = ['second', 'third']
  for (const form of others) {
    bundle.html += `<label for="${form}">${form} input</label><textarea id="${form}"></textarea><button id="${form}-submit" type="button">Submit ${form}</button>`
    if (typeof bundle.state.schema !== 'object' || bundle.state.schema === null || Array.isArray(bundle.state.schema)) throw Error('fixture schema')
    Object.assign(bundle.state.schema.properties!, { [form]: { type: 'string', minLength: 1 } })
    Object.assign(bundle.state.initial!, { [form]: '' })
    bundle.forms.push({ id: form, fields: [`/${form}`] })
    bundle.behaviors.push({ type: 'input', element_id: form, field: `/${form}`, control: 'textarea' }, { type: 'submit', element_id: `${form}-submit`, form_id: form })
  }
  let source: Snapshot | undefined
  const server = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    if (source) {
      const view = source.views[0]!, replacement = structuredClone(view.bundle)
      replacement.html = replacement.html.replace('思考与记录', '改版后的题面')
      return demoProposal(body, response, { operation: 'preserve', text: '新版题面', replacement: {
        view_id: view.id, view_revision: view.revision, state_revision: view.state_revision, bundle: replacement,
      } }, '更换题面完毕')
    }
    if (body.messages.at(-1)?.role === 'tool') return textStream(response, '')
    const filler = Array.from({ length: 10 }, (_, index) => ({ slot: `practice-${index}`, bundle: reflectionBundle, source_keys: [] }))
    return toolStream(response, 'publish_learning_pages', { pages: [{ slot: 'reflection', bundle, source_keys: [] }, ...filler] }, '', 'publish-paginated-forms')
  })
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined
  try {
    app = await electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '',
      PLIUNA_TEST_DATA: directory, PLIUNA_WEB: 'desktop', PLIUNA_WEB_PORT: String(port), PLIUNA_TEST_VIEW_REPLACEMENT: '' } })
    const desktop = await app.firstWindow()
    await desktop.getByRole('button', { name: '创建第一个任务', exact: true }).click(); await desktop.getByLabel('任务名称').fill(title)
    await desktop.getByRole('button', { name: '创建任务', exact: true }).click()
    await configureModel(desktop, { id: model, url: server.url, key: 'isolated', model, context: 32768 })
    await enableDesktopDemoPlugin(app, desktop)
    const call = async <T,>(page: typeof desktop, input: Parameters<typeof sendTestRequest>[0]) => {
      const result = await page.evaluate(sendTestRequest, input)
      if (!result.ok) throw Error(`${result.error.code}: ${result.error.message}`)
      return result.data as T
    }
    const task_id = (await call<{ id: string }[]>(desktop, { type: 'host.tasks' }))[0]!.id
    const snapshot = (page = desktop) => call<Snapshot>(page, { type: 'task.snapshot', task_id })
    const send = (text: string) => call<{ request_id: string }>(desktop, { type: 'request.submit', task_id, text, model_config_id: model, resource_ids: [], import_ids: [] })
    const seed = await send('发布三份表单')
    const status = (request_id: string) => call<{ run_state: string }>(desktop, { type: 'request.status', task_id, request_id })
    await expect.poll(() => status(seed.request_id)).toMatchObject({ run_state: 'completed' })
    const opening = app.waitForEvent('window')
    await app.evaluate(({ BrowserWindow }, url) => { void new BrowserWindow({ width: 1440, height: 960 }).loadURL(url) }, origin)
    const web = await opening
    await web.locator('.task-row').filter({ hasText: title }).click()
    await web.getByRole('tab', { name: '内容', exact: true }).click()
    const sends: Extract<HostRequest, { type: 'answer.submit' }>[] = []
    let failQuery = true, droppedIndependent = false
    await web.route(`${origin}/_pliuna/request`, async route => {
      const wire = route.request().postDataJSON() as HostRequest
      if (wire.type === 'host.learning.answer.retry-status' && failQuery) { failQuery = false; return route.abort('failed') }
      if (wire.type !== 'answer.submit') return route.continue()
      sends.push(wire)
      if (wire.view_id !== initialView.id) {
        if (!droppedIndependent) { droppedIndependent = true; return route.abort('failed') }
        return route.continue()
      }
      if (wire.form_id === 'reflection') expect((await route.fetch()).ok()).toBe(true)
      if (wire.form_id === 'third') return route.continue()
      await route.abort('failed')
    })
    const initialView = (await snapshot()).views.find(view => view.bundle.forms.length === 3)!
    const recovery = web.getByRole('region', { name: '原交卷恢复' })
    const formRecovery = (form: string) => recovery.locator('div.notice').filter({ hasText: new RegExp(`表单 ${form} · v1`) })
    const original = web.locator(`[id="content-${initialView.id}"]`)
    const first = original.getByRole('button', { name: '提交答案', exact: true }), second = web.getByRole('button', { name: 'Submit second', exact: true })
    const third = web.getByRole('button', { name: 'Submit third', exact: true })
    await original.getByLabel('你的想法').fill('宿主已收到第一份')
    await first.click(); await expect(formRecovery('reflection').getByRole('button', { name: '查询已保存作答状态' })).toBeEnabled()
    await expect(second).toBeEnabled(); await web.getByLabel('second input').fill('宿主未收到第二份')
    await second.click(); await expect(formRecovery('second').getByRole('button', { name: '查询已保存作答状态' })).toBeEnabled()
    expect((await snapshot()).answer_total).toBe(1)
    expect(sends).toHaveLength(2)
    await web.getByRole('button', { name: '下一页内容' }).click()
    await expect(web.getByText('第 11–11 项 / 共 11 项')).toBeVisible()
    await expect(original).toHaveCount(0)
    const retry = (form: string) => formRecovery(form).getByRole('button', { name: '用原内容重试' })
    await retry('reflection').click()
    await expect(formRecovery('reflection')).toContainText('未重发')
    expect(sends).toHaveLength(2)
    await retry('reflection').click()
    await expect(recovery).toContainText('已找到原作答')
    expect(sends).toHaveLength(2)
    await web.getByLabel('你的想法').fill('第二页的独立作答')
    await web.getByRole('button', { name: '提交答案', exact: true }).click()
    await expect(retry('reflection')).toBeEnabled()
    await expect(web.getByText('第 11–11 项 / 共 11 项')).toBeVisible()
    await web.getByRole('button', { name: '上一页内容' }).click()
    await expect(web.getByText('第 1–10 项 / 共 11 项')).toBeVisible()
    await retry('reflection').click()
    await expect.poll(async () => (await snapshot()).answer_total).toBe(2)
    expect(sends[3]).toEqual(sends[2])
    await expect(web.getByText('第 1–10 项 / 共 11 项')).toBeVisible()
    await expect(first).toBeEnabled(); await expect(second).toBeDisabled()
    await web.getByRole('tab', { name: '材料', exact: true }).click()
    source = await snapshot()
    const replacement = await send('换成新版题面')
    await desktop.locator('#pane-right .approval-card').getByRole('button', { name: '批准', exact: true }).click()
    await expect.poll(async () => (await snapshot()).approvals.filter(item => item.decision === 'pending').map(item => item.run_id), {
      message: 'The plugin should stage a separate approval for the view replacement',
    }).toContain(null)
    await desktop.locator('#pane-right .approval-card').getByRole('button', { name: '批准', exact: true }).click()
    await expect.poll(() => status(replacement.request_id)).toMatchObject({ run_state: 'completed' })
    await web.getByRole('tab', { name: '内容', exact: true }).click()
    await expect(web.getByRole('heading', { name: '改版后的题面' })).toBeVisible()
    await retry('second').click()
    await expect(formRecovery('second')).toContainText('未重发')
    await expect(retry('second')).toHaveCount(0)
    expect(sends).toHaveLength(4)
    await expect(first).toBeEnabled(); await expect(second).toBeDisabled(); await expect(third).toBeEnabled()
    await web.getByLabel('third input').fill('新版中的独立表单'); await third.click()
    await expect.poll(async () => (await snapshot()).answer_total).toBe(3)
    await expect(first).toBeEnabled(); await expect(second).toBeDisabled()
    await formRecovery('second').getByRole('button', { name: '查询已保存作答状态' }).click()
    await expect(formRecovery('second')).toContainText('暂未查到原请求')
    await formRecovery('second').getByRole('button', { name: '放弃原提交' }).click()
    await expect(second).toBeEnabled()
    expect(sends.map(item => [item.form_id, item.view_revision])).toEqual([['reflection', 1], ['second', 1], ['reflection', 1], ['reflection', 1], ['third', 2]])
    expect((await snapshot()).answer_total).toBe(3)
    const receipts = await Promise.all(sends.map(({ request_key }) => call(web, { type: 'host.learning.request', task_id, request_key })))
    expect(receipts).toMatchObject([{ state: 'answer_accepted' }, { state: 'abandoned' }, { state: 'answer_accepted' }, { state: 'answer_accepted' }, { state: 'answer_accepted' }])
    await info.attach('managed-form-revision-recovery', { contentType: 'application/json', body: JSON.stringify({ task_id, receipts, sends: sends.map(({ request_key, form_id, view_revision }) => ({ request_key, form_id, view_revision })) }) })
  } finally { await app?.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

for (const scenario of ['preserve', 'reset-cancel', 'reset-confirm', 'pending-input', 'lost-response', 'query-unavailable', 'unknown-result', 'unknown-focus-moved'] as const) test('isolated View replacement: ' + scenario, async ({ reflectionModel }) => {
  test.setTimeout(60_000)
  let source: Snapshot
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-view-desktop-'))
  const server = await modelServer(({ body, url }, res) => {
    if (url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"wire-model"}]}'); return }
    if (synthetic(body, res)) return
    const view = source.views[0]!, bundle = structuredClone(view.bundle), reset = scenario.startsWith('reset')
    bundle.html = bundle.html.replace('思考与记录', '新版练习')
    bundle.state.initial = { response: '新初值', prompt: '新版说明' }
    if (reset) bundle.state.compatibility_version = 'new-question-v2'
    demoProposal(body, res, { operation: reset ? 'reset' : 'preserve', text: '新版说明',
      replacement: { view_id: view.id, view_revision: view.revision, state_revision: view.state_revision, bundle } }, 'REPLACEMENT_RUN_ENDED')
  })
  const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...Object.fromEntries(Object.entries(process.env).filter(([key, value]) => value !== undefined && !['PLIUNA_ENABLE_MONTY', 'PLIUNA_ENABLE_VIEW_REPLACEMENT'].includes(key))) as Record<string, string>, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: directory, PLIUNA_TEST_VIEW_REPLACEMENT: '' } })
  let app = await launch()
  try {
    let page = await app.firstWindow()
    await expect(page.getByText('本地运行', { exact: true })).toBeVisible()
    await configureModel(page, { id: 'replace-main', url: server.url, key: 'local-replacement-sentinel', model: 'wire-model', context: 1000000, output: 4096 })
    await openSettings(page)
    await testRole(page, '主模型')
    await closeSettings(page)
    await page.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await page.getByLabel('任务名称').fill('替换草稿验收')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await enableDesktopDemoPlugin(app, page)
    for (let n = 0; n < 2; n++) {
      await reflectionModel(page)
      await page.getByLabel('想从哪里开始？').fill('fixture form ' + n)
      await page.getByRole('button', { name: /发送消息/ }).click()
      await openPublishedContent(page); await expect(page.locator('.managed')).toHaveCount(n + 1)
      await expectLatestLearningRun(page, 'completed')
    }
    const first = page.locator('.managed').nth(0), other = page.locator('.managed').nth(1)
    await first.getByLabel('你的想法').fill('保留的旧答案')
    await other.getByLabel('你的想法').fill('其他 View 不变')
    await expect(first.getByRole('status')).toHaveText('已保存')
    await expect(other.getByRole('status')).toHaveText('已保存')
    await first.getByRole('button', { name: '提交答案', exact: true }).click()
    await expect(first.getByRole('status')).toContainText('提交成功')
    const otherNode = await other.getByLabel('你的想法').elementHandle()
    source = await page.evaluate(async () => {
      const tasks = await window.pliuna.request({ type: 'host.tasks' })
      if (!tasks.ok) throw new Error('tasks unavailable')
      const task = (tasks.data as { id: string }[])[0]!
      const result = await window.pliuna.request({ type: 'task.snapshot', task_id: task.id })
      if (!result.ok) throw new Error('snapshot unavailable')
      return result.data as Snapshot
    })
    await app.evaluate(({ ipcMain }, scenario) => {
      const handlers = (ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, (event: unknown, input: HostRequest) => Promise<HostResponse>> })._invokeHandlers
      const original = handlers.get('pliuna:request')
      if (!original) throw Error('The real IPC request handler is unavailable')
      const evidence: ReplacementEvidence = { actionId: null, confirmations: 0, queries: [], queryAllowed: false }
      globalThis.replacementEvidence = evidence
      handlers.set('pliuna:request', async (event, input) => {
        if (input.type === 'surface.respond') {
          evidence.confirmations++; evidence.actionId = input.action_id
          const response = await original(event, input)
          if (scenario === 'lost-response' || scenario === 'unknown-result' || scenario === 'unknown-focus-moved') return { ok: false, error: { code: 'UNKNOWN_RESULT', message: 'Synthetic lost response' } }
          return response
        }
        if (input.type === 'task.query' && input.query.type === 'read' && input.query.input.target.kind === 'action' && input.query.input.target.id === evidence.actionId) {
          evidence.queries.push(input.query.input.target.id)
          if (!evidence.queryAllowed && scenario === 'query-unavailable') return { ok: false, error: { code: 'CONNECTION_LOST', message: 'Synthetic unavailable query' } }
          if (!evidence.queryAllowed && (scenario === 'unknown-result' || scenario === 'unknown-focus-moved')) return { ok: true, data: { metadata: { state: 'ended', result: 'unknown' }, data: {} } }
        }
        return original(event, input)
      })
    }, scenario)
    const submitted = await page.evaluate(sendTestRequest, { type: 'request.submit' as const, task_id: source.task.id, text: 'replace the first View only',
      model_config_id: 'replace-main', resource_ids: [], import_ids: [] })
    expect(submitted.ok).toBe(true)
    await page.locator('#pane-right .approval-card').getByRole('button', { name: '批准', exact: true }).click()
    await expect(page.getByText('REPLACEMENT_RUN_ENDED', { exact: true })).toBeVisible()
    await expectLatestLearningRun(page, 'completed')
    const continuation = server.exchanges.filter(({ body }) => body?.messages?.at(-1)?.tool_call_id === 'demo-continue').at(-1)
    expect(continuation).toBeDefined()
    expect(JSON.parse(continuation?.body.messages.at(-1).content)).toMatchObject({ status: 'ok', data: { execution: 'success' } })
    const approve = page.getByRole('region', { name: '待审批操作' }).getByRole('button', { name: '批准', exact: true })
    await expect(approve).toBeEnabled()
    const pendingInput = scenario === 'pending-input' || scenario === 'query-unavailable'
    const checksFocus = scenario === 'preserve' || scenario === 'lost-response' || scenario === 'unknown-result' || scenario === 'unknown-focus-moved'
    const waitsForQuery = scenario === 'query-unavailable' || scenario === 'unknown-result' || scenario === 'unknown-focus-moved'
    await approve.evaluate((button, { pendingInput, checksFocus }) => {
      if (pendingInput || checksFocus) {
        const input = document.querySelector('.managed .view-boundary > div')!.shadowRoot!.querySelector<HTMLTextAreaElement>('textarea')!
        if (pendingInput) { input.value = '尚未防抖保存的输入'; input.dispatchEvent(new Event('input', { bubbles: true })) }
        else { input.focus(); input.setSelectionRange(2, 5, 'forward') }
      }
      // Same renderer turn as the local edit or focus, without moving focus to the button.
      (button as HTMLButtonElement).click()
    }, { checksFocus, pendingInput })
    if (scenario.startsWith('reset')) {
      const approval = page.getByRole('region', { name: '待确认草稿', exact: true })
      await expect(approval).toContainText('替换内容并清空草稿')
      await expect(approval.getByRole('button', { name: '批准', exact: true })).toHaveCount(0)
      await approval.getByRole('button', { name: scenario === 'reset-cancel' ? '取消' : '确认清空', exact: true }).click()
    }
    await expect.poll(() => app.evaluate(() => globalThis.replacementEvidence.confirmations)).toBe(1)
    if (waitsForQuery) {
      await expect(page.getByRole('button', { name: '查询原替换结果并同步', exact: true })).toBeVisible()
      expect(await first.locator('[data-view]').evaluate(node => (node as HTMLElement).inert)).toBe(true)
      expect(await page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })))).toBe(true)
      // Electron vetoes unload without a native dialog; clear Playwright's dialog bookkeeping.
      let unloadHandling: Promise<void> | undefined
      const observeUnload = (dialog: Dialog) => {
        unloadHandling = dialog.dismiss().catch(error => {
          if (!String(error).includes('Protocol error (Page.handleJavaScriptDialog): No dialog is showing')) throw error
        })
      }
      page.on('dialog', observeUnload)
      try {
        await app.evaluate(({ app, BrowserWindow }) => new Promise<void>((resolve, reject) => {
          const contents = BrowserWindow.getAllWindows()[0]!.webContents
          const blocked = () => { clearTimeout(timer); resolve() }
          const timer = setTimeout(() => { contents.removeListener('will-prevent-unload', blocked); reject(new Error('Quit was not blocked')) }, 3000)
          contents.once('will-prevent-unload', blocked)
          app.quit()
        }))
        await expect.poll(() => !!unloadHandling).toBe(true)
        await unloadHandling
      } finally { page.removeListener('dialog', observeUnload) }
      expect(page.isClosed()).toBe(false)
      expect(await page.evaluate(async () => (await window.pliuna.request({ type: 'host.tasks' })).ok)).toBe(true)
      const requests = server.exchanges.length
      await app.evaluate(() => { globalThis.replacementEvidence.queryAllowed = true })
      if (scenario === 'unknown-focus-moved') {
        await page.getByRole('searchbox', { name: '筛选任务' }).focus()
        await expect(page.getByRole('searchbox', { name: '筛选任务' })).toBeFocused()
      }
      await page.evaluate(() => { Array.from(document.querySelectorAll('button')).find(button => button.textContent === '查询原替换结果并同步')!.click() })
      await expect(page.getByRole('button', { name: '查询原替换结果并同步', exact: true })).toHaveCount(0)
      expect(await first.locator('[data-view]').evaluate(node => (node as HTMLElement).inert)).toBe(false)
      expect(server.exchanges).toHaveLength(requests)
    }
    await expect(page.getByRole('button', { name: '查询原替换结果并同步', exact: true })).toHaveCount(0)
    if (pendingInput) {
      await expect(page.getByRole('alert').filter({ hasText: '替换未完成：正文或输入版本已变化（VERSION_CONFLICT）' })).toBeVisible()
      expect(await first.locator('[data-view]').evaluate(node => (node as HTMLElement).inert)).toBe(false)
    } else if (scenario === 'lost-response' || scenario === 'unknown-result' || scenario === 'unknown-focus-moved') {
      await expect(page.getByRole('alert').filter({ hasText: /替换未完成|原替换结果|替换结果尚未确认/ })).toHaveCount(0)
    }
    await expect(page.getByRole('region', { name: '待审批操作' })).toHaveCount(0)
    const evidence = await app.evaluate(() => globalThis.replacementEvidence)
    expect(evidence.confirmations).toBe(1)
    expect(evidence.queries).toEqual(Array.from({ length: waitsForQuery ? 2 : pendingInput || scenario === 'lost-response' ? 1 : 0 }, () => evidence.actionId))
    if (checksFocus) {
      if (scenario === 'unknown-focus-moved') await expect(page.getByRole('searchbox', { name: '筛选任务' })).toBeFocused()
      else {
        await expect(first.getByLabel('你的想法')).toBeFocused()
        expect(await first.getByLabel('你的想法').evaluate(node => { const input = node as HTMLTextAreaElement; return [input.selectionStart, input.selectionEnd, input.selectionDirection] })).toEqual([2, 5, 'forward'])
      }
    }
    await expect(first.getByLabel('你的想法')).toHaveValue(scenario === 'reset-confirm' ? '新初值' : pendingInput ? '尚未防抖保存的输入' : '保留的旧答案')
    await expect(first.getByRole('heading', { name: scenario === 'reset-cancel' || pendingInput ? '思考与记录' : '新版练习' })).toBeVisible()
    expect(await otherNode!.evaluate(node => node.isConnected)).toBe(true)
    await expect(other.getByLabel('你的想法')).toHaveValue('其他 View 不变')
    if (scenario === 'preserve' || scenario === 'reset-confirm' || scenario === 'lost-response' || scenario === 'unknown-result' || scenario === 'unknown-focus-moved') {
      const stale = await page.evaluate(async old => window.pliuna.request({ type: 'draft.save', task_id: old.task.id, view_id: old.views[0]!.id, view_revision: old.views[0]!.revision, expected_state_revision: old.views[0]!.state_revision, fields: [{ path: '/response', value: 'stale write' }] }), source)
      expect(stale).toMatchObject({ ok: false, error: { code: 'VERSION_CONFLICT' } })
    }
    await openTaskRecords(page, '作答记录')
    await page.getByText('第 1 次提交').click()
    await expect(page.getByRole('region', { name: '作答记录查看器' }).locator('.record-values').first()).toContainText('保留的旧答案')
    const requests = server.exchanges.length
    await app.close(); app = await launch(); page = await app.firstWindow()
    await page.getByRole('button', { name: /替换草稿验收/ }).click()
    await page.getByRole('tab', { name: '内容', exact: true }).click()
    await expect(page.locator('.managed').first().getByLabel('你的想法')).toHaveValue(scenario === 'reset-confirm' ? '新初值' : pendingInput ? '尚未防抖保存的输入' : '保留的旧答案')
    expect(server.exchanges).toHaveLength(requests)
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

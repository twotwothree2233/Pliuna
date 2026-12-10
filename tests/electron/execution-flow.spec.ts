import { sendTestRequest, type TestHostRequest as HostRequest, type TestHostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FlowDetail, FlowOverview } from '../../src/shared/execution-flow'
import type { Snapshot, TaskMessagePage } from '../../src/shared/types'
import { modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { reflectionBundle } from '../helpers/desktop-learning-model'
import { chooseModel, closeSettings, configureModel, openSettings } from '../helpers/settings-ui'
import { openTaskRecords } from '../helpers/workspace-ui'

const executablePath: string = createRequire(import.meta.url)('electron')
const invoke = <T,>(page: Page, input: HostRequest) => (async (query: TestHostRequest) => {
  const result = await page.evaluate(sendTestRequest, query)
  if (!result.ok) throw Error(`${result.error.code}: ${result.error.message}`)
  return result.data as T
})(input)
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

test('exits an exact form cancelled from the other transport before an ordinary submission', async () => {
  test.setTimeout(60_000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-form-exit-')), port = await freePort()
  const title = '跨端练习取消', model = 'form-exit', origin = `http://127.0.0.1:${port}`
  const provider = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    if (body.messages.some((item: { content?: string }) => item.content?.includes('"submission":"not_submitted"')))
      return toolStream(response, 'await_learning_answer', {}, '', 'wait-for-form')
    if (body.messages.at(-1)?.role === 'tool') return textStream(response, '')
    return toolStream(response, 'publish_learning_pages', { pages: [{ slot: 'reflection', bundle: reflectionBundle, source_keys: [] }] }, '', 'publish-form')
  })
  let app: ElectronApplication | undefined
  try {
    app = await electron.launch({ executablePath, args: ['.'], env: { ...process.env, PLIUNA_TEST_DATA: root, PLIUNA_WEB: 'desktop', PLIUNA_WEB_PORT: String(port), ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '' } })
    const desktop = await app.firstWindow()
    await desktop.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await desktop.getByLabel('任务名称').fill(title)
    await desktop.getByRole('button', { name: '创建任务', exact: true }).click()
    await configureModel(desktop, { id: model, url: provider.url, key: 'isolated', model, context: 32768 })
    const task_id = (await invoke<{ id: string }[]>(desktop, { type: 'host.tasks' }))[0]!.id
    const send = (extra: Partial<Extract<HostRequest, { type: 'request.submit' }>> = {}) => invoke<{ request_id: string; run_id: string }>(desktop, {
      type: 'request.submit', task_id, request_key: randomUUID(), text: '练习', model_config_id: model, resource_ids: [], import_ids: [], ...extra,
    })
    const published = await send()
    await expect.poll(() => invoke(desktop, { type: 'request.status', task_id, request_id: published.request_id })).toMatchObject({ run_state: 'completed' })
    const snapshot = (page: Page) => invoke<{ answer_total: number; views: { id: string; revision: number }[] }>(page, { type: 'task.snapshot', task_id })
    const view = (await snapshot(desktop)).views[0]!
    const opened = app.waitForEvent('window')
    await app.evaluate(({ BrowserWindow }, url) => { void new BrowserWindow({ width: 1440, height: 960 }).loadURL(url) }, origin)
    const web = await opened
    await chooseTask(web, title)
    const sent: HostRequest[] = []
    await web.route(`${origin}/_pliuna/request`, async route => {
      const wire = route.request().postDataJSON() as HostRequest
      if (wire.type === 'answer.submit') sent.push(wire)
      await route.continue()
    })
    for (const [index, opening, cancelling] of [[0, web, desktop], [1, desktop, web]] as const) {
      const intent_key = randomUUID()
      const exercise = await send({ learning_feedback: { intent_key, view_id: view.id, view_revision: view.revision, form_id: reflectionBundle.forms[0]!.id } })
      await openBoard(opening)
      // The pending item remains actionable until the other client cancels it.
      const open = row(opening, exercise.request_id).getByRole('button', { name: '打开原练习', exact: true })
      if (!(await open.isVisible())) await expander(opening, exercise.request_id).click()
      await open.click()
      await expect(opening.getByRole('region', { name: '精确练习' })).toBeVisible()
      await invoke(cancelling, { type: 'run.cancel', task_id, run_id: exercise.run_id })
      await opening.getByLabel('你的想法').fill(`正式尝试 ${index + 1}`)
      const submit = opening.getByRole('button', { name: '提交答案', exact: true })
      await submit.click()
      await expect(opening.getByRole('alert').filter({ hasText: '原练习已关闭，未交卷' })).toBeVisible()
      expect((await snapshot(cancelling)).answer_total).toBe(index)
      await opening.getByRole('button', { name: '退出原练习' }).click()
      expect((await snapshot(cancelling)).answer_total).toBe(index)
      await submit.click()
      await expect.poll(async () => (await snapshot(cancelling)).answer_total).toBe(index + 1)
      if (index === 0) {
        expect(sent).toHaveLength(2)
        expect(sent[0]).toMatchObject({ intent_key })
        expect(sent[1]).not.toHaveProperty('intent_key')
      }
    }
    const ordinary = async (entry: 'tab' | 'record' | 'agent' | 'late') => {
      const intent_key = randomUUID()
      const exercise = await send({ learning_feedback: { intent_key, view_id: view.id, view_revision: view.revision, form_id: reflectionBundle.forms[0]!.id } })
      await openBoard(web)
      const open = row(web, exercise.request_id).getByRole('button', { name: '打开原练习', exact: true })
      if (!(await open.isVisible())) await expander(web, exercise.request_id).click()
      let release: (() => void) | undefined
      const intercept: Parameters<Page['route']>[1] = async route => {
        if ((route.request().postDataJSON() as HostRequest).type !== 'host.views.locate') return route.fallback()
        const response = await route.fetch()
        await new Promise<void>(done => { release = done })
        await route.fulfill({ response })
      }
      const endpoint = `${origin}/_pliuna/request`
      if (entry === 'late') await web.route(endpoint, intercept)
      try {
        await open.click()
        if (entry === 'late') await expect.poll(() => !!release).toBe(true)
        else await expect(web.getByRole('region', { name: '精确练习' })).toBeVisible()
        if (entry === 'agent') {
          await web.getByRole('button', { name: '查看已发布内容', exact: true }).first().click()
          await expect(web.getByRole('region', { name: '精确练习' })).toHaveCount(0)
        }
        if (entry === 'record') {
          await openTaskRecords(web, '作答记录'); await web.getByText('第 1 次提交', { exact: true }).click()
          await web.getByRole('button', { name: '回到当前内容' }).click()
        } else await web.getByRole('tab', { name: '内容', exact: true }).click()
        if (entry === 'late') {
          const response = web.waitForResponse(event => event.url() === endpoint && (event.request().postDataJSON() as HostRequest).type === 'host.views.locate')
          release?.(); await response
        }
        await expect(web.getByRole('region', { name: '精确练习' })).toHaveCount(0)
        const count = sent.length
        await web.getByLabel('你的想法').fill(`普通入口 ${entry}`)
        await web.getByRole('button', { name: '提交答案', exact: true }).click()
        await expect.poll(() => sent.length).toBe(count + 1)
        expect(sent.at(-1)).not.toHaveProperty('intent_key')
        await expect(web.locator('.managed').getByRole('status')).toContainText('提交成功')
      } finally {
        release?.()
        if (entry === 'late') await web.unroute(endpoint, intercept)
        await invoke(desktop, { type: 'run.cancel', task_id, run_id: exercise.run_id })
      }
    }
    for (const entry of ['tab', 'record', 'agent', 'late'] as const) await ordinary(entry)
  } finally { await app?.close(); await provider.close(); await rm(root, { recursive: true, force: true }) }
})

test('opens official form feedback beside the exact submitted answer and retains it after restart', async () => {
  test.setTimeout(60_000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-form-feedback-ui-'))
  const model = 'form-feedback-ui', title = '托管练习反馈验收', answer = '任何一步失败时回滚。'
  const feedback = '你指出了**回滚**，接下来请说明原子性的边界。'
  const hint = '想一想：两次写入之间突然断电会怎样？'
  const bundle = structuredClone(reflectionBundle)
  bundle.state.initial = { response: '', prompt: '解释原子性。' }
  const provider = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    if (body.messages.at(-1)?.role === 'tool') return textStream(response, '')
    if (body.messages.some((message: { content?: string }) => message.content?.includes('"submitted_answer"'))) {
      expect(body.messages.some((message: { content?: string }) => message.content?.includes(answer))).toBe(true)
      return toolStream(response, 'deliver_learning_reply', { delivery: 'practice_feedback', text: feedback }, '', 'official-feedback')
    }
    const prompt = body.messages.findLast((message: { role: string }) => message.role === 'user')?.content ?? ''
    if (prompt === '给我一点提示') {
      expect(body.messages.some((message: { content?: string }) => message.content?.includes('"learning_target"'))).toBe(true)
      expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).not.toContain('read_published_learning_page')
      return textStream(response, hint)
    }
    return toolStream(response, 'publish_learning_pages', { pages: [{ slot: 'reflection', bundle, source_keys: [] }] }, '', 'form-for-feedback')
  })
  const launch = () => electron.launch({ executablePath, args: ['.'], env: { ...process.env, PLIUNA_TEST_DATA: root,
    ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '' } })
  let app: ElectronApplication | undefined
  try {
    app = await launch()
    let page = await app.firstWindow()
    await page.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await page.getByLabel('任务名称').fill(title)
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await configureModel(page, { id: model, url: provider.url, key: 'isolated', model, context: 32768 })
    await chooseModel(page, model)
    const task_id = (await invoke<{ id: string }[]>(page, { type: 'host.tasks' }))[0]!.id
    const send = (text: string) => invoke<{ request_id: string }>(page, { type: 'request.submit', task_id, text,
      request_key: randomUUID(), model_config_id: model, resource_ids: [], import_ids: [] })
    const wait = (request_id: string) => expect.poll(() => invoke(page, { type: 'request.status', task_id, request_id })).toMatchObject({ run_state: 'completed' })
    await wait((await send('制作练习')).request_id)
    await page.getByRole('tab', { name: '内容', exact: true }).click()
    const reply = page.locator('#pane-right')
    await page.getByRole('button', { name: '对这道题提问', exact: true }).click()
    await page.getByLabel('想从哪里开始？').fill('给我一点提示')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(reply.getByText(hint, { exact: true })).toBeVisible()
    await page.getByRole('tab', { name: '内容', exact: true }).click()
    await page.getByLabel('你的想法').fill(answer)
    await expect(page.locator('.managed').getByRole('status')).toHaveText('已保存')
    await page.getByRole('button', { name: '提交答案', exact: true }).click()
    await expect(page.locator('.managed').getByRole('status')).toContainText('提交成功')
    await openTaskRecords(page, '作答记录')
    await page.getByText('第 1 次提交', { exact: true }).click()
    page.once('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '基于已保存作答继续', exact: true }).click()
    await openBoard(page)
    const entry = board(page).locator('[data-flow-request]').filter({ hasText: '请根据原题和正式作答提供反馈' })
    await expect(entry).toContainText('已交付 1 项')
    await entry.locator('[data-flow-control="expand"]').click()
    await entry.getByRole('button', { name: '查看作答反馈', exact: true }).click()
    const assertFeedback = async () => {
      const records = page.getByRole('region', { name: '作答记录查看器' })
      await expect(records.locator('.record-values').first()).toContainText(answer)
      const official = records.getByRole('region', { name: '作答反馈' })
      await expect(official).toContainText('接下来请说明原子性的边界。')
      await expect(official.locator('strong')).toHaveText('回滚')
      await expect(page.locator('#pane-right')).not.toContainText('接下来请说明原子性的边界。')
    }
    await assertFeedback()
    await app.close(); app = await launch(); page = await app.firstWindow()
    await chooseTask(page, title)
    await openTaskRecords(page, '作答记录')
    await page.getByText('第 1 次提交', { exact: true }).click()
    await assertFeedback()
  } finally { await app?.close(); await provider.close(); await rm(root, { recursive: true, force: true }) }
})

for (const timing of ['before opening the other answer', 'another answer in the same history', 'while history is unmounted'] as const) {
  test(`keeps late historical feedback on its original answer: ${timing}`, async () => {
    test.setTimeout(45_000)
    const root = await mkdtemp(join(tmpdir(), 'pliuna-history-feedback-')), model = 'history-feedback', title = '历史反馈归属'
    const provider = await modelServer(({ body }, response) => {
      if (synthetic(body, response)) return
      if (body.messages.at(-1)?.role === 'tool') return textStream(response, '')
      const answer = body.messages.find((item: { content?: string }) => item.content?.includes('"submitted_answer"'))?.content
      if (answer) return toolStream(response, 'deliver_learning_reply', { delivery: 'practice_feedback', text: answer.includes('历史作答甲') ? '只属于甲的反馈。' : '只属于乙的反馈。', finish: true }, '', 'historical-feedback')
      return toolStream(response, 'publish_learning_pages', { pages: [{ slot: 'reflection', bundle: reflectionBundle, source_keys: [] }] }, '', 'history-form')
    })
    let app: ElectronApplication | undefined
    try {
      app = await electron.launch({ executablePath, args: ['.'], env: { ...process.env, PLIUNA_TEST_DATA: root, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '' } })
      const page = await app.firstWindow()
      await page.getByRole('button', { name: '创建第一个任务', exact: true }).click(); await page.getByLabel('任务名称').fill(title)
      await page.getByRole('button', { name: '创建任务', exact: true }).click()
      await configureModel(page, { id: model, url: provider.url, key: 'isolated', model, context: 32768 }); await chooseModel(page, model)
      const task_id = (await invoke<{ id: string }[]>(page, { type: 'host.tasks' }))[0]!.id
      const snapshot = () => invoke<Snapshot>(page, { type: 'task.snapshot', task_id })
      const seed = await invoke<{ request_id: string }>(page, { type: 'request.submit', task_id, text: '发布历史反馈用题', model_config_id: model, resource_ids: [], import_ids: [] })
      await expect.poll(() => invoke(page, { type: 'request.status', task_id, request_id: seed.request_id })).toMatchObject({ run_state: 'completed' })
      const ids = []
      for (const value of ['历史作答甲', '历史作答乙']) {
        const view = (await snapshot()).views[0]!, form = view.bundle.forms[0]!
        const { state_revision } = await invoke<{ state_revision: number }>(page, { type: 'draft.save', task_id, view_id: view.id, view_revision: view.revision,
          expected_state_revision: view.state_revision, fields: [{ path: form.fields[0]!, value }] })
        ids.push((await invoke<{ answer_id: string }>(page, { type: 'answer.submit', task_id, view_id: view.id, view_revision: view.revision,
          expected_state_revision: state_revision, form_id: form.id })).answer_id)
      }
      const oldSlot = `pliuna.learning.submission.v2:${JSON.stringify([(await snapshot()).workspace_generation, task_id, 'historical-feedback'])}`
      await page.evaluate(slot => localStorage.setItem(slot, crypto.randomUUID()), oldSlot)
      await app.evaluate(({ ipcMain }, answerId) => {
        const host = ipcMain as any, handlers = host._invokeHandlers, original = handlers.get('pliuna:request')
        host.historyTest = { sends: [], held: false, returning: false, statusMode: 'hold', statusHeld: false }
        handlers.set('pliuna:request', async (event: unknown, wire: HostRequest) => {
          if (wire.type === 'host.learning.form-feedback.status' && wire.answer_id === answerId) {
            const state = host.historyTest
            if (state.statusMode === 'hold' && !state.statusHeld) {
              const originalStatus = await original(event, wire)
              state.statusHeld = true
              await new Promise<void>(done => { host.releaseStatus = done })
              return originalStatus
            }
            if (state.statusMode === 'offline') return { ok: false, error: { code: 'CONNECTION_LOST', message: 'Status read disconnected' } }
            if (state.statusMode === 'unavailable') return { ok: true, data: null }
          }
          const result = await original(event, wire)
          if (wire.type === 'request.submit' && wire.learning_feedback && 'answer_id' in wire.learning_feedback) {
            const id = wire.learning_feedback.answer_id
            host.historyTest.sends.push([id, wire.request_key])
            if (id === answerId) {
              host.historyTest.held = true
              await new Promise<void>(done => { host.releaseHistory = done })
              host.historyTest.returning = true
            }
          }
          return result
        })
      }, ids[0])
      const mode = (value: string) => app!.evaluate(({ ipcMain }, value) => { (ipcMain as any).historyTest.statusMode = value }, value)
      const releaseStatus = () => app!.evaluate(({ ipcMain }) => (ipcMain as any).releaseStatus?.())
      const release = () => app!.evaluate(({ ipcMain }) => (ipcMain as any).releaseHistory?.())
      const state = () => app!.evaluate(({ ipcMain }) => (ipcMain as any).historyTest as { sends: [string, string][]; held: boolean; returning: boolean })
      const history = page.getByRole('region', { name: '作答记录查看器' })
      const select = (index: number) => history.getByText(`第 ${index} 次提交`, { exact: true }).click()
      const ask = history.getByRole('button', { name: '基于已保存作答继续' })
      await openTaskRecords(page, '作答记录'); await select(1)
      await expect(history.locator('.record-values').first()).toContainText('历史作答甲')
      await expect(history.getByText('正在核对反馈请求状态…', { exact: true })).toBeVisible()
      await expect(history.getByText('尚未请求反馈', { exact: true })).toHaveCount(0)
      await history.getByRole('button', { name: '收起详情' }).click(); await select(2)
      await expect(history.getByText('尚未请求反馈', { exact: true })).toBeVisible()
      await releaseStatus()
      await expect(history.locator('.record-values').first()).toContainText('历史作答乙')
      await history.getByRole('button', { name: '收起详情' }).click()
      await mode('offline'); await select(1)
      await expect(history.getByText('暂时无法核对反馈请求状态。', { exact: true })).toBeVisible()
      await expect(history.getByText('尚未请求反馈', { exact: true })).toHaveCount(0)
      await mode('unavailable')
      await expect(history.getByText('反馈请求状态暂不可用。', { exact: true })).toBeVisible({ timeout: 5000 })
      await expect(history.getByText('尚未请求反馈', { exact: true })).toHaveCount(0)
      await mode('normal')
      await expect(history.getByText('尚未请求反馈', { exact: true })).toBeVisible({ timeout: 5000 })
      expect((await state()).sends).toHaveLength(0)

      const composer = page.getByLabel('想从哪里开始？')
      await composer.fill('右栏独立草稿')
      await expect(ask).toBeEnabled(); page.once('dialog', dialog => dialog.accept()); await ask.click()
      await expect.poll(async () => (await state()).held).toBe(true)
      if (timing === 'while history is unmounted') {
        await page.getByRole('tab', { name: '学习', exact: true }).click(); await expect(history).toHaveCount(0)
        await release(); await expect.poll(async () => (await state()).returning).toBe(true)
        await openTaskRecords(page, '作答记录')
      } else {
        if (timing === 'before opening the other answer') {
          await release(); await expect.poll(async () => (await state()).returning).toBe(true)
          await expect(history.getByText('只属于甲的反馈。')).toBeVisible()
        }
        await history.getByRole('button', { name: '收起详情' }).click()
      }
      await select(2); await expect(history.locator('.record-values').first()).toContainText('历史作答乙')
      await expect(ask).toBeEnabled(); await expect(history.getByRole('button', { name: '核对原请求' })).toHaveCount(0)
      const [, key] = (await state()).sends[0]!
      const originalReceipt = await invoke<{ request_id: string }>(page, { type: 'host.learning.request', task_id, request_key: key })
      if (timing === 'another answer in the same history') await release()
      await expect(history.locator('.record-values').first()).toContainText('历史作答乙')
      await expect(composer).toHaveValue('右栏独立草稿')
      await expect(history.getByText('反馈请求已结束', { exact: false })).toHaveCount(0)
      await expect(history.getByText('只属于甲的反馈。')).toHaveCount(0)
      expect((await state()).sends).toHaveLength(1)
      page.once('dialog', dialog => dialog.accept()); await ask.click()
      await expect(history.getByText('只属于乙的反馈。')).toBeVisible()
      await history.getByRole('button', { name: '收起详情' }).click(); await select(1)
      await expect(history.getByText('只属于甲的反馈。')).toBeVisible()
      await expect(history.getByText('反馈请求已结束', { exact: false })).toBeVisible()
      expect(await invoke(page, { type: 'host.learning.form-feedback.status', task_id, answer_id: ids[0]! })).toMatchObject({ latest_request: { request_id: originalReceipt.request_id, state: 'completed' } })
      if (timing === 'another answer in the same history') {
        await mode('offline')
        await expect(history.getByText('暂时无法核对反馈请求状态。', { exact: true })).toBeVisible({ timeout: 5000 })
        await expect(history.getByText('只属于甲的反馈。')).toBeVisible()
        await expect(history.getByText('尚未请求反馈', { exact: true })).toHaveCount(0)
        await mode('normal')
      }
      expect((await state()).sends.map(([id]) => id)).toEqual(ids)
      expect(await invoke(page, { type: 'host.learning.request', task_id, request_key: key })).toMatchObject({ request_id: originalReceipt.request_id })
    } finally {
      await app?.evaluate(({ ipcMain }) => { (ipcMain as any).releaseHistory?.(); (ipcMain as any).releaseStatus?.() }).catch(() => {})
      await app?.close(); await provider.close(); await rm(root, { recursive: true, force: true })
    }
  })
}

test('shows declared outcome diagnostics beside the same material on desktop and Web reconnect', async () => {
  test.setTimeout(45_000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-declared-flow-ui-')), port = await freePort(), model = 'declared-flow', title = '收尾协议验收'
  const origin = `http://127.0.0.1:${port}`
  let modelCalls = 0
  const provider = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    if (++modelCalls === 1) return toolStream(response, 'publish_learning_material', { title: '正式材料', text: '这里是已经发布的学习正文。' }, '未发布的草稿', 'formal')
    expect(body.messages.some((message: { tool_call_id?: string }) => message.tool_call_id === 'formal')).toBe(true)
    return textStream(response, '')
  })
  let app: ElectronApplication | undefined
  try {
    app = await electron.launch({ executablePath, args: ['.'], env: { ...process.env, PLIUNA_TEST_DATA: root,
      PLIUNA_AGENT_TURN_OUTCOME: 'declared-v1', PLIUNA_WEB: 'desktop', PLIUNA_WEB_PORT: String(port), ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '' } })
    const desktop = await app.firstWindow()
    await invoke(desktop, { type: 'model.configure', configuration: { id: model, base_url: provider.url, wire_model_id: model, context_tokens: 48_000, max_output_tokens: 2048,
      compatibility_profile: 'chat-max-tokens' }, api_key: 'isolated', confirm_memory_only: true })
    await desktop.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await desktop.getByLabel('任务名称').fill(title)
    await desktop.getByRole('button', { name: '创建任务', exact: true }).click()
    await expect(desktop.locator('.task-heading')).toContainText(title)
    const task_id = (await invoke<{ id: string }[]>(desktop, { type: 'host.tasks' }))[0]!.id
    const request = await invoke<{ request_id: string; run_id: string }>(desktop, { type: 'request.submit', task_id, request_key: randomUUID(), text: '生成并介绍材料', model_config_id: model,
      resource_ids: [], import_ids: [], learning_workspace: { delivery: 'material' } })
    await expect.poll(() => invoke(desktop, { type: 'request.status', task_id, request_id: request.request_id })).toMatchObject({ run_state: 'blocked', run_reason: 'HARNESS_OUTCOME_UNDECLARED' })
    const window = app.waitForEvent('window')
    await app.evaluate(({ BrowserWindow }, url) => { void new BrowserWindow({ width: 1440, height: 960 }).loadURL(url) }, origin)
    const web = await window
    const show = async (page: Page) => {
      await openBoard(page)
      const entry = row(page, request.request_id)
      await expect(entry).toHaveCount(1)
      await expect(entry).toContainText('1 项收尾未完成')
      await expect(entry).toContainText('已交付 1 项')
      await expect(entry).not.toContainText(/私有草稿|未发布的草稿|已经发布的学习正文|未发送回复/)
      if (await expander(page, request.request_id).getAttribute('aria-expanded') !== 'true') await expander(page, request.request_id).click()
      await expect(entry.getByRole('button', { name: '查看材料版本' })).toHaveCount(1)
      await expect(entry.getByText('收尾未完成', { exact: true })).toBeVisible()
    }
    await show(desktop)
    await chooseTask(web, title); await show(web)
    await web.reload(); await chooseTask(web, title); await show(web)
    await row(web, request.request_id).getByRole('button', { name: '查看材料版本' }).click()
    await expect(web.getByText('这里是已经发布的学习正文。', { exact: true })).toBeVisible()
    expect(modelCalls).toBe(2)
  } finally { await app?.close(); await provider.close(); await rm(root, { recursive: true, force: true }) }
})

test('the same Harness board works in desktop and Web across concurrency, reconnect and restart', async () => {
  test.setTimeout(90000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-flow-ui-')), model = 'flow-fixture', port = await freePort()
  const first = '第一条：解释读写冲突', second = '第二条：解释超时', publish = '制作一份讲义', main = '新版流程验收', idle = '另一个空任务'
  const quiet = '这次可以安静结束'
  const held = new Map<string, ServerResponse>()
  let publishedOnce = 0
  const provider = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    const prompt = body.messages.findLast((message: { role: string; content?: string }) => message.role === 'user' && [first, second, publish, quiet].includes(message.content ?? ''))?.content ?? ''
    if (prompt === quiet) return textStream(response, '')
    if (prompt === first || prompt === second) { held.set(prompt, response); return }
    if (prompt !== publish || body.messages.some((message: { tool_call_id?: string }) => message.tool_call_id === 'flow-material')) { textStream(response, prompt === publish ? '' : '学习回复'); return }
    publishedOnce++
    toolStream(response, 'publish_learning_material', { title: '已确认的讲义', text: '正式版本的正文。' }, '候选正文只进模型流', 'flow-material')
  })
  let app: ElectronApplication | undefined, routedWeb: Page | undefined, releaseHeld = () => {}
  const origin = `http://127.0.0.1:${port}`
  async function start() {
    app = await electron.launch({ executablePath, args: ['.'], env: { ...process.env, PLIUNA_TEST_DATA: root,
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
    const web = routedWeb = await webEvent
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
        const hiddenApproval = omitApproval
        const response = await route.fetch(), envelope = await response.json()
        const fromSnapshot = (snapshot: { approvals?: { id: string }[] } | undefined) => {
          if (snapshot?.approvals) snapshot.approvals = snapshot.approvals.filter(item => item.id !== hiddenApproval)
        }
        fromSnapshot(envelope.data?.snapshot)
        for (const delta of envelope.data?.deltas ?? []) for (const change of delta.changes) fromSnapshot(change.value)
        return route.fulfill({ response, json: envelope })
      }
      if (input.type !== 'host.execution.flow' || input.mode !== 'overview' || input.task_id !== task) return route.continue()
      concurrentOverview++; peakOverview = Math.max(peakOverview, concurrentOverview)
      try {
        const requestMode = mode
        if (requestMode === 'live') return await route.continue()
        if (requestMode === 'offline') return await route.abort('internetdisconnected')
        if (requestMode === 'error') return await route.fulfill({ json: { ok: false, error: { code: 'FLOW_READ_FAILED', message: 'fixture' } } })
        const snapshot = await (await route.fetch()).json()
        if (requestMode === 'old') return await route.fulfill({ json: { ...snapshot, data: { ...snapshot.data, runtime_epoch: 'obsolete-generation' } } })
        heldReady = true; await gate
        try { await route.fulfill({ json: snapshot }) }
        catch (error) {
          // Switching tasks may cancel the held overview before the delayed reply arrives.
          if (!String(error).includes('Route is already handled!')) throw error
        }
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
      model_config_id: model, resource_ids: [], import_ids: [], ...(text === publish ? { learning_workspace: { delivery: 'material' as const } } : {}) })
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
    omitApproval = ''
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
    expect(calls.every(input => String(input.type) !== 'host.runner.flow')).toBe(true)
    textStream(held.get(first)!, '第一条正式回复'); held.delete(first)
    const p = await send(publish)
    const locate = (page: Page) => invoke<FlowDetail>(page, { type: 'host.execution.flow', task_id: task, mode: 'locate', target: { kind: 'request', id: p.request_id } })
    await expect.poll(async () => (await locate(desktop)).request.state).toBe('completed')
    const formal = (await locate(desktop)).delivery.items.filter(item => item.result?.kind === 'material')
    expect(formal).toHaveLength(1)
    await openBoard(desktop); await expander(desktop, p.request_id).click()
    await expect(row(desktop, p.request_id)).toContainText('已完成')
    await expect(row(desktop, p.request_id)).toContainText('已交付 1 项')
    await expect(board(desktop)).not.toContainText('候选正文只进模型流')
    await desktop.setViewportSize({ width: 1880, height: 960 })
    await expectWorkspaceReadingWidth(section(desktop, '最近结束').getByRole('heading', { name: /^最近结束 / }))
    await row(desktop, p.request_id).getByRole('button', { name: '查看材料版本' }).click()
    await expect(desktop.getByText('正式版本的正文。', { exact: true })).toBeVisible()
    await openBoard(desktop)
    await desktop.setViewportSize({ width: 1440, height: 960 })
    await expect(expander(desktop, p.request_id)).toHaveAttribute('aria-expanded', 'true')
    expect((await call<FlowOverview>({ type: 'host.execution.flow', task_id: task, mode: 'overview' })).groups.ended.items.map(item => item.request_id).sort())
      .toEqual([a, b, p].map(item => item.request_id).sort())
    const originalMaterials = await call({ type: 'host.learning.materials', task_id: task })
    const endedQuietly = await send(quiet)
    await expander(desktop, endedQuietly.request_id).click()
    await expect(row(desktop, endedQuietly.request_id)).toContainText('已结束 · 无正式交付')
    expect((await call<TaskMessagePage>({ type: 'host.messages.page', task_id: task })).items.filter(item => item.request_id === endedQuietly.request_id).map(item => item.role)).toEqual(['user'])
    expect(await call({ type: 'host.learning.materials', task_id: task })).toEqual(originalMaterials)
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
    await expect(section(web, '最近结束').getByRole('heading', { name: '最近结束 17' })).toBeVisible()
    await expect(row(web, b.request_id)).toHaveCount(0)
    await section(web, '最近结束').getByRole('button', { name: '下一页最近结束请求' }).click()
    await expander(web, b.request_id).click()
    await expect(expander(web, b.request_id)).toHaveAttribute('aria-expanded', 'true')
    await row(web, b.request_id).getByRole('button', { name: '执行记录', exact: true }).click()
    const record = web.getByRole('dialog', { name: '原执行记录' })
    await expect(record).toBeVisible()
    await record.getByRole('button', { name: '关闭弹窗' }).click()
    await row(web, b.request_id).getByRole('button', { name: '原消息', exact: true }).click()
    await expect(web.getByRole('article', { name: '学习请求' }).filter({ hasText: second })).toBeFocused()
    await row(web, b.request_id).getByRole('button', { name: '查看正式回复' }).click()
    await expect(web.getByRole('article', { name: 'Agent 消息' }).filter({ hasText: '第二条正式回复' })).toBeFocused()
    expect(errors).toEqual([])
    await expander(desktop, missing.request_id).click()
    await expect(expander(desktop, missing.request_id)).toHaveAttribute('aria-expanded', 'true')
    await openSettings(desktop, '存储与恢复')
    desktop.once('dialog', confirm => confirm.accept())
    await settings.getByRole('button', { name: '恢复此点的旧数据', exact: true }).click()
    await expect(settings).toContainText('completed')
    await closeSettings(desktop)
    await expect(board(desktop).getByText('此执行在当前工作区不可用。', { exact: true })).toBeVisible()
    await expect(row(desktop, missing.request_id)).toHaveCount(0)
    expect((await locate(desktop)).delivery.items.filter(item => item.result?.kind === 'material')).toEqual(formal)

    await web.unrouteAll({ behavior: 'wait' })
    await app!.close()
    const reopened = await start(); await chooseTask(reopened, main); await openBoard(reopened)
    await expander(reopened, p.request_id).click()
    await expect(row(reopened, p.request_id).getByRole('button', { name: '查看材料版本' })).toBeVisible()
    expect((await locate(reopened)).delivery.items.filter(item => item.result?.kind === 'material')).toEqual(formal)
    expect(publishedOnce).toBe(1)
  } finally {
    releaseHeld(); for (const response of held.values()) response.destroy()
    if (routedWeb && !routedWeb.isClosed()) await routedWeb.unrouteAll({ behavior: 'ignoreErrors' })
    await app?.close().catch(() => {})
    await provider.close(); await rm(root, { recursive: true, force: true })
  }
})

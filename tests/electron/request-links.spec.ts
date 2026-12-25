import { sendTestRequest, type TestHostRequest as HostRequest, type TestHostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FlowDetail } from '../../src/shared/execution-flow'
import type { Snapshot } from '../../src/shared/types'
import { inspectRequest } from '../helpers/agent-ui'
import { modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { reflectionBundle } from '../helpers/desktop-learning-model'
import { chooseModel, configureModel } from '../helpers/settings-ui'
import { openWorkspaceTab, openTaskRecords } from '../helpers/workspace-ui'

const executablePath: string = createRequire(import.meta.url)('electron')
const invoke = <T,>(page: Page, input: HostRequest) => (async (query: TestHostRequest) => {
  const result = await page.evaluate(sendTestRequest, query)
  if (!result.ok) throw Error(`${result.error.code}: ${result.error.message}`)
  return result.data as T
})(input)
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
      const open = (await inspectRequest(opening, exercise.request_id)).getByRole('button', { name: '打开原练习', exact: true })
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
      const open = (await inspectRequest(web, exercise.request_id)).getByRole('button', { name: '打开原练习', exact: true })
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
        } else await openWorkspaceTab(web, '内容')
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
    await openWorkspaceTab(page, '内容')
    const reply = page.locator('#pane-right')
    await page.getByRole('button', { name: '对这道题提问', exact: true }).click()
    await page.getByLabel('想从哪里开始？').fill('给我一点提示')
    await page.getByRole('button', { name: '发送消息', exact: true }).click()
    await expect(reply.getByText(hint, { exact: true })).toBeVisible()
    await openWorkspaceTab(page, '内容')
    await page.getByLabel('你的想法').fill(answer)
    await expect(page.locator('.managed').getByRole('status')).toHaveText('已保存')
    await page.getByRole('button', { name: '提交答案', exact: true }).click()
    await expect(page.locator('.managed').getByRole('status')).toContainText('提交成功')
    await openTaskRecords(page, '作答记录')
    await page.getByText('第 1 次提交', { exact: true }).click()
    await page.getByRole('button', { name: '基于已保存作答继续', exact: true }).click()
    const entry = await inspectRequest(page, '请根据原题和正式作答提供反馈')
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
      await expect(ask).toBeEnabled(); await ask.click()
      await expect.poll(async () => (await state()).held).toBe(true)
      if (timing === 'while history is unmounted') {
        await openWorkspaceTab(page, '学习'); await expect(history).toHaveCount(0)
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
      await ask.click()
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

test('opens published material despite an undeclared outcome on desktop and Web reconnect', async () => {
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
      const entry = await inspectRequest(page, request.request_id)
      await expect(entry).not.toContainText(/私有草稿|未发布的草稿|已经发布的学习正文|未发送回复/)
      await expect(entry.getByRole('button', { name: '查看材料版本' })).toHaveCount(1)
      return entry
    }
    await show(desktop)
    await chooseTask(web, title); await show(web)
    await web.reload(); await chooseTask(web, title)
    const entry = await show(web)
    await entry.getByRole('button', { name: '查看材料版本' }).click()
    await expect(web.getByText('这里是已经发布的学习正文。', { exact: true })).toBeVisible()
    expect(modelCalls).toBe(2)
  } finally { await app?.close(); await provider.close(); await rm(root, { recursive: true, force: true }) }
})

test('request links work in desktop and Web across concurrency, reconnect and restart', async () => {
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
  let app: ElectronApplication | undefined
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
      await desktop.getByRole('button', { name: initial ? '创建第一个任务' : '新建任务', exact: true }).click()
      await desktop.getByLabel('任务名称').fill(title)
      await desktop.getByRole('button', { name: '创建任务', exact: true }).click()
      await expect(desktop.locator('.task-heading')).toContainText(title)
      return (await call<{ id: string; title: string }[]>({ type: 'host.tasks' })).find(item => item.title === title)!.id
    }
    const task = await createTask(main, true)
    await createTask(idle, false)
    const webEvent = app!.waitForEvent('window')
    await app!.evaluate(({ BrowserWindow }, url) => {
      const window = new BrowserWindow({ show: true, width: 1440, height: 960, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } })
      void window.loadURL(url)
    }, origin)
    const web = await webEvent
    const errors: string[] = []
    web.on('pageerror', error => errors.push(error.message))
    desktop.on('pageerror', error => errors.push(error.message))
    await expect.poll(() => web.evaluate(() => window.pliuna?.transport)).toBe('web')
    await chooseTask(desktop, main)
    await chooseTask(web, main)
    const firstInput = () => call<{ request_id: string; run_id: string }>({ type: 'request.submit', task_id: task, request_key: randomUUID(), text: first,
      model_config_id: model, resource_ids: [], import_ids: [] })
    const send = (text: string) => call<{ request_id: string; run_id: string }>({ type: 'request.submit', task_id: task, request_key: randomUUID(), text,
      model_config_id: model, resource_ids: [], import_ids: [], ...(text === publish ? { learning_workspace: { delivery: 'material' as const } } : {}) })
    const a = await firstInput(), b = await send(second)
    await expect.poll(() => held.size).toBe(2)
    await expect(web.locator(`.agent-message[data-request-id="${b.request_id}"]`).first()).toContainText(second)
    textStream(held.get(second)!, '第二条正式回复'); held.delete(second)
    await expect(web.locator(`.agent-message[data-request-id="${a.request_id}"]`).first()).toContainText(first)
    await web.reload()
    await chooseTask(web, main)
    textStream(held.get(first)!, '第一条正式回复'); held.delete(first)
    const p = await send(publish)
    const locate = (page: Page) => invoke<FlowDetail>(page, { type: 'host.execution.flow', task_id: task, mode: 'locate', target: { kind: 'request', id: p.request_id } })
    await expect.poll(async () => (await locate(desktop)).request.state).toBe('completed')
    const formal = (await locate(desktop)).delivery.items.filter(item => item.result?.kind === 'material')
    expect(formal).toHaveLength(1)
    const checkLink = async (page: Page) => {
      const entry = await inspectRequest(page, p.request_id)
      await expect(entry.getByRole('button', { name: '查看材料版本' })).toBeVisible()
    }
    await checkLink(desktop)
    await checkLink(web)
    expect(errors).toEqual([])
    await app!.close()
    const reopened = await start()
    await chooseTask(reopened, main)
    await checkLink(reopened)
    expect((await locate(reopened)).delivery.items.filter(item => item.result?.kind === 'material')).toEqual(formal)
    expect(publishedOnce).toBe(1)
  } finally {
    for (const response of held.values()) response.destroy()
    await app?.close().catch(() => {})
    await provider.close(); await rm(root, { recursive: true, force: true })
  }
})

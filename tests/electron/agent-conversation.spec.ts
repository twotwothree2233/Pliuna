import { sendTestRequest, type TestHostRequest as HostRequest, type TestHostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import type { ServerResponse } from 'node:http'
import { openAttachments } from '../helpers/agent-ui'
import { configureModel, chooseModel } from '../helpers/settings-ui'
import { modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import type { RunActivity, Snapshot, TaskMessagePage } from '../../src/shared/types'

import { demoProposal, enableDesktopDemoPlugin } from '../helpers/desktop-plugin'

const executablePath: string = createRequire(import.meta.url)('electron')

test('loading earlier messages and receiving a late reply preserve the reading position', async () => {
  test.setTimeout(90000)
  const first = '先发的请求', late = '先发请求的迟到回复'
  let pending: Parameters<typeof textStream>[0] | undefined
  const server = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    const request = body.messages.findLast((message: { role: string; content?: string }) => message.role === 'user' && (message.content === first || /^独立追问 \d+$/u.test(message.content ?? '')))?.content
    if (request === first) { pending = response; return }
    textStream(response, `答复：${request}。` + '用于保留稳定阅读位置的对话正文。'.repeat(12))
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-history-scroll-')), env = { ...process.env }
  delete env.PLIUNA_TEST_RUNNER; delete env.TRELLIS_TEST_RUNNER
  const app = await electron.launch({ executablePath, args: ['.'], env: { ...env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory } })
  try {
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 800 })
    const call = async <T,>(request: HostRequest): Promise<T> => (async (request: TestHostRequest) => {
      const response = await page.evaluate(sendTestRequest, request)
      if (!response.ok) throw Error(response.error.code)
      return response.data as T
    })(request)
    await configureModel(page, { id: 'history-main', url: server.url, key: 'isolated-history-key', model: 'history-wire', context: 100000, output: 4096 })
    await chooseModel(page, 'history-main')
    const title = '历史阅读定位'
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill(title)
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const task = (await call<{ id: string }[]>({ type: 'host.tasks' }))[0]!.id
    const send = (text: string) => call<{ request_id: string }>({ type: 'request.submit', task_id: task, model_config_id: 'history-main', text, resource_ids: [], import_ids: [] })
    const status = (request_id: string) => call<{ run_id: string; run_state: string }>({ type: 'request.status', task_id: task, request_id })
    const original = await send(first)
    await expect.poll(() => !!pending).toBe(true)
    for (let i = 1; i <= 13; i++) {
      const queued = await send(`独立追问 ${i}`)
      await expect.poll(async () => (await status(queued.request_id)).run_state).toBe('completed')
    }
    await page.reload()
    await page.getByRole('button', { name: new RegExp(title) }).click()
    const chat = page.locator('#pane-right').getByRole('region', { name: '任务对话', exact: true }), scroll = page.locator('#pane-right .agent-state-scroll')
    const older = chat.getByRole('button', { name: '加载更早消息' })
    await expect(older).toBeVisible()
    const firstRow = chat.getByRole('article', { name: '学习请求' }).filter({ hasText: first })
    await expect(firstRow).toHaveCount(0)
    await scroll.evaluate(element => { element.scrollTop = 0 })
    const anchor = chat.locator('article').filter({ has: page.getByText('独立追问 4', { exact: true }) })
    const before = (await anchor.boundingBox())!.y
    await older.click()
    await expect(firstRow).toHaveCount(1)
    await expect.poll(async () => Math.abs((await anchor.boundingBox())!.y - before)).toBeLessThan(2)
    const position = (await anchor.boundingBox())!.y
    const visibleMessage = chat.getByText('独立追问 2', { exact: true })
    await expect(visibleMessage).toBeInViewport()
    const readingPosition = (await visibleMessage.boundingBox())!.y
    textStream(pending!, late); pending = undefined
    await expect(chat).toContainText(late)
    await expect.poll(async () => Math.abs((await visibleMessage.boundingBox())!.y - readingPosition)).toBeLessThan(2)
    await expect.poll(async () => Math.abs((await anchor.boundingBox())!.y - position)).toBeLessThan(2)
    const pageData = await call<TaskMessagePage>({ type: 'host.messages.page', task_id: task })
    const run = (await status(original.request_id)).run_id
    expect(pageData.items.at(-1)).toMatchObject({ text: late, run_id: run })
    const firstMessage = await call<TaskMessagePage>({ type: 'host.messages.page', task_id: task, before: pageData.older_cursor! })
    expect(pageData.items.at(-1)?.reply_to).toBe(firstMessage.items.find(item => item.text === first)?.id)
    const record = await call<RunActivity>({ type: 'host.run.activity', task_id: task, run_id: run })
    expect(record.request).toBe(first)
    expect(record.items).toMatchObject([{ type: 'reply', execution: 'success' }])
  } finally { pending?.destroy(); await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})
test('the Agent pane owns plain replies and input across widths and keeps unsent input', async () => {
  test.setTimeout(90000)
  const pendingResponse: { current: Parameters<typeof textStream>[0] | null } = { current: null }
  const prompts = ['中文组合输入', '读取长回复', '等待回复以检查队列', '同时提交的中文问题']
  const mainReply = '中文回复：原子性关注一起完成，一致性关注业务规则。'
  const server = await modelServer(({ body }, res) => {
    if (synthetic(body, res)) return
    const input = body.messages.findLast((message: { role: string; content: string }) => message.role === 'user' && prompts.includes(message.content))?.content
    if (input === '读取长回复') { textStream(res, '中文解释'.repeat(1800) + '<script>window.AGENT_EXECUTED=true</script>长回复末尾'); return }
    if (input === '等待回复以检查队列') { pendingResponse.current = res; return }
    textStream(res, input === prompts[3] ? '独立请求已完成。' : mainReply)
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-agent-conversation-'))
  const app = await electron.launch({ executablePath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory } })
  try {
    const page = await app.firstWindow(), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewportSize({ width: 1440, height: 960 })
    const agent = page.locator('#pane-right'), center = page.getByRole('main')
    const reply = agent.getByRole('region', { name: '任务对话', exact: true })
    const call = async (request: any): Promise<any> => (async (request: TestHostRequest) => { const response = await page.evaluate(sendTestRequest, request); if (!response.ok) throw Error(response.error.code); return response.data })(request)
    await configureModel(page, { id: 'conversation-main', url: server.url, key: 'isolated-agent-key', model: 'wire-model', context: 100000, output: 2048 })
    await call({ type: 'model.test', model_id: 'conversation-main', role: 'main', confirm_cost: true })
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('Agent 状态栏验收')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const task = (await call({ type: 'host.tasks' }))[0].id
    const input = agent.getByLabel('想从哪里开始？'), send = agent.getByRole('button', { name: '发送消息', exact: true })
    await expect(page.locator('.agent-ready')).toContainText('输入 / 可以调出命令。')
    await expect(page.locator('.agent-state-scroll .run-outcome')).toHaveCount(0)
    await expect(page.getByRole('region', { name: '请求队列', exact: true })).toHaveCount(0)
    await input.fill('中文组合输入')
    await expect(send).toBeEnabled()
    await input.dispatchEvent('compositionstart')
    await input.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true, keyCode: 229 })
    expect((await call({ type: 'request.list', task_id: task })).items).toHaveLength(0)
    await input.dispatchEvent('compositionend')
    await input.press('Control+Enter')
    await expect(agent.getByLabel('想从哪里开始？')).toBeVisible()
    await expect(reply).toContainText('中文回复：原子性')
    await expect(reply.getByRole('article', { name: '学习请求' })).toContainText('中文组合输入')
    await expect(center).not.toContainText('中文回复：原子性')
    await expect(center.getByLabel('想从哪里开始？')).toHaveCount(0)
    const plain = reply.getByRole('article', { name: 'Agent 消息' }).filter({ hasText: mainReply })
    await expect(plain.getByRole('region', { name: '本题补充帮助' })).toHaveCount(0)
    const learner = reply.getByRole('article', { name: '学习请求' }).filter({ hasText: prompts[0]! })
    expect((await learner.boundingBox())!.x).toBeGreaterThan((await plain.boundingBox())!.x)

    await input.fill('打开工具后保留的中文草稿')
    const beforeTools = server.exchanges.length
    await agent.getByRole('button', { name: '更多 Agent 操作' }).click()
    await page.getByRole('menuitem', { name: '任务模型用量' }).click()
    const details = page.getByRole('dialog', { name: '任务模型用量' })
    await expect(details.getByText('单次请求用量')).toHaveCount(0)
    await details.getByRole('button', { name: '关闭弹窗' }).click()
    expect(server.exchanges).toHaveLength(beforeTools)
    const material = join(directory, '中文材料.txt')
    await writeFile(material, '材料正文只在显式读取时使用')
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, material)
    await openAttachments(page)
    await page.getByRole('button', { name: '选择新文件并绑定请求' }).click()
    await page.getByRole('button', { name: '完成选择' }).click()
    await expect(agent.locator('.composer-materials')).toContainText('中文材料.txt')
    await page.locator('#toggle-right').click()
    await expect(agent).toBeHidden()
    await page.locator('#toggle-right').click()
    await expect(input).toHaveValue('打开工具后保留的中文草稿')
    await expect(agent.locator('.composer-materials')).toContainText('中文材料.txt')
    await agent.getByRole('button', { name: '取消绑定 中文材料.txt' }).click()

    const compactHeight = (await input.boundingBox())!.height
    const longDraft = '草稿长段落。\n'.repeat(50)
    await input.fill(longDraft)
    await expect.poll(async () => (await input.boundingBox())!.height).toBeGreaterThan(compactHeight)
    await input.fill(prompts[1]!); await send.click()
    const longReply = reply.getByRole('article', { name: 'Agent 消息' }).filter({ hasText: '长回复末尾' })
    await expect(longReply).toBeAttached()
    await expect(longReply.locator('script')).toHaveCount(0)
    expect(await page.evaluate(() => (window as Window & { AGENT_EXECUTED?: boolean }).AGENT_EXECUTED)).toBeUndefined()
    await expect.poll(async () => (await input.boundingBox())!.height).toBeCloseTo(compactHeight, 0)
    await expect(center).not.toContainText('长回复末尾')
    for (const width of [1440, 720, 390]) {
      await page.setViewportSize({ width, height: 850 })
      const switchToAgent = page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '学习 Agent', exact: true })
      // Narrow navigation is mounted after ResizeObserver reports the new size.
      if (width !== 1440) {
        await expect(page.locator('.shell-bottom')).toBeVisible()
        if (!await agent.isVisible()) await switchToAgent.click()
      }
      await expect(input).toBeVisible()
      await expect(longReply).toBeVisible()
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      expect(await agent.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    }
    await page.setViewportSize({ width: 1440, height: 960 })
    await expect(page.locator('.shell-bottom')).toBeHidden()
    await expect(agent).toBeVisible()
    await input.fill(prompts[2]!)
    await expect(input).toHaveValue(prompts[2]!)
    await expect(send).toBeEnabled()
    await send.click()
    await expect.poll(() => !!pendingResponse.current).toBe(true)
    await input.fill(prompts[3]!); await input.press('Enter')
    await expect(reply).toContainText('独立请求已完成。')
    await expect(reply).toContainText(prompts[2]!)
    await expect(reply).toContainText(prompts[3]!)
    const held = reply.getByRole('article', { name: '学习请求' }).filter({ hasText: prompts[2]! })
    await expect(reply.getByRole('button', { name: '停止本次执行' })).toHaveCount(1)
    await expect(held.getByRole('button', { name: '停止本次执行' })).toBeVisible()
    await agent.getByRole('button', { name: '停止 Agent' }).click()
    await expect(page.getByRole('dialog', { name: '停止当前执行？' })).toHaveCount(0)
    await expect(held).toContainText('本次执行已停止')
    expect(errors).toEqual([])
  } finally { pendingResponse.current?.destroy(); await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

test('Agent activity distinguishes a successful tool, a rejected tool and a plain reply', async () => {
  test.setTimeout(60000)
  const cases = [
    { text: '列出本次材料', tool: 'list_request_materials', input: {}, execution: 'success' },
    { text: '读取不存在的材料', tool: 'read_request_material', input: { resource_id: 'not-a-material' }, execution: 'not_executed' },
    { text: '解释学习间隔' },
  ]
  const receipts = new Map<string, { status: string; code?: string }>()
  const server = await modelServer(({ body }, res) => {
    if (synthetic(body, res)) return
    const messages = body.messages as { role: string; content?: string; tool_call_id?: string }[]
    const current = cases.find(item => item.text === messages.filter(m => m.role === 'user' && cases.some(item => item.text === m.content)).at(-1)?.content)
    if (!current) throw Error('Unrecognized activity fixture request')
    const result = messages.find(m => m.role === 'tool' && m.tool_call_id === 'activity-tool')
    if (current.tool && !result) return toolStream(res, current.tool, current.input, '', 'activity-tool')
    if (result) receipts.set(current.text, JSON.parse(result.content ?? '{}'))
    textStream(res, `回复：${current.text}`)
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-agent-activity-'))
  const app = await electron.launch({ executablePath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory } })
  try {
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 900 })
    const call = <T,>(request: HostRequest) => (async (request: TestHostRequest) => {
      const response = await page.evaluate(sendTestRequest, request)
      if (!response.ok) throw Error(response.error.code)
      return response.data as T
    })(request)
    await configureModel(page, { id: 'activity-main', url: server.url, key: 'isolated-activity-key', model: 'wire-model', context: 100000, output: 2048 })
    await chooseModel(page, 'activity-main')
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('学习计划')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const task = (await call<{id: string}[]>({ type: 'host.tasks' }))[0]!.id
    const agent = page.locator('#pane-right'), chat = agent.getByRole('region', { name: '任务对话' })
    const input = agent.getByLabel('想从哪里开始？'), send = agent.getByRole('button', { name: '发送消息' })
    for (const item of cases) {
      await input.fill(item.text); await send.click()
      await expect(chat.getByText(`回复：${item.text}`, { exact: true })).toBeVisible()
      const messages = await call<TaskMessagePage>({ type: 'host.messages.page', task_id: task })
      const run = messages.items.find(message => message.role === 'user' && message.text === item.text)?.run_id
      expect(run).toBeTruthy()
      const activity = await call<RunActivity>({ type: 'host.run.activity', task_id: task, run_id: run! })
      expect(activity.request).toBe(item.text)
      expect(activity.items.map(({ type, label, execution }) => ({ type, label, execution }))).toEqual([
        ...(item.tool ? [{ type: 'tool', label: item.tool, execution: item.execution }] : []),
        { type: 'reply', label: null, execution: 'success' },
      ])
    }
    expect(receipts.get(cases[0]!.text)?.status).toBe('ok')
    expect(receipts.get(cases[1]!.text)?.code).toEqual(expect.any(String))
    expect(receipts.has(cases[2]!.text)).toBe(false)
    await agent.getByRole('button', { name: '更多 Agent 操作' }).click()
    await expect(agent.getByRole('menuitem', { name: '执行流程' })).toHaveCount(0)
    const menu = agent.getByRole('menu', { name: '更多 Agent 操作' })
    await expect(menu.getByRole('menuitem', { name: /请求队列|本次请求详情/ })).toHaveCount(0)
    await expect(menu.getByRole('menuitem', { name: '任务模型用量' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.getByRole('dialog', { name: '任务模型用量' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(agent.getByRole('button', { name: '更多 Agent 操作' })).toBeFocused()
    await page.keyboard.press('Enter')
    await page.keyboard.press('End')
    await expect(menu.getByRole('menuitem', { name: '学习记录与复习' })).toBeFocused()
    await page.keyboard.press('Enter')
    const learning = page.getByRole('dialog', { name: '学习记录与复习' })
    await learning.getByRole('button', { name: '提示', exact: true }).click()
    await expect(learning.getByRole('button', { name: '提示', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await learning.screenshot({ path: test.info().outputPath('learning.png') })
    await page.keyboard.press('Escape')
    await expect(agent.getByRole('button', { name: '执行详情' })).toHaveCount(0)
    const history = agent.locator('.agent-history').last()
    await history.getByRole('button', { name: '工作过程' }).click()
    await expect(history.getByRole('list', { name: '工作过程' })).toContainText('本次执行已完成')
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

test('a plugin approval stays on its originating message while another Run is stopped', async () => {
  test.setTimeout(90000)
  const alpha = '批准后记录这一项学习进度。', beta = '等待另一条独立回复。'
  const recorded = 'PRIVATE_ALPHA_DATA', complete = '插件操作已完成。'
  let held: ServerResponse | undefined
  const server = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    const current = body.messages.findLast((message: { role: string; content: string }) => message.role === 'user' && [alpha, beta].includes(message.content))?.content
    if (current === alpha) return demoProposal(body, response, { operation: 'create_data', text: recorded }, complete)
    if (current === beta) { held = response; return }
    throw Error('Unrecognized approval fixture request')
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-approval-messages-')), env = { ...process.env }
  delete env.PLIUNA_TEST_RUNNER; delete env.TRELLIS_TEST_RUNNER
  const app = await electron.launch({ executablePath, args: ['.'], env: { ...env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory } })
  try {
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 960 })
    const call = async <T,>(request: HostRequest): Promise<T> => (async (request: TestHostRequest) => {
      const response = await page.evaluate(sendTestRequest, request)
      if (!response.ok) throw Error(response.error.code)
      return response.data as T
    })(request)
    await configureModel(page, { id: 'approval-main', url: server.url, key: 'isolated-approval-key', model: 'approval-wire', context: 100000, output: 4096 })
    await chooseModel(page, 'approval-main')
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('消息审批和独立运行')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const task = (await call<{ id: string }[]>({ type: 'host.tasks' }))[0]!.id
    const snapshot = () => call<Snapshot>({ type: 'task.snapshot', task_id: task })
    const chat = page.locator('#pane-right').getByRole('region', { name: '任务对话', exact: true })
    const row = (text: string) => chat.getByRole('article', { name: '学习请求' }).filter({ hasText: text })
    const send = async (text: string) => {
      await page.getByLabel('想从哪里开始？').fill(text)
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
    }
    await enableDesktopDemoPlugin(app, page)
    await send(alpha)
    const card = row(alpha).locator('.approval-card')
    await expect(card.getByRole('button',{name:'批准',exact:true})).toBeVisible()
    await expect(card).not.toContainText('PRIVATE_ALPHA_DATA')
    const pending = (await snapshot()).approvals.find(p => p.decision === 'pending')!
    await page.locator('#message').fill(beta)
    await page.locator('#message').press('Enter')
    await expect.poll(() => !!held).toBe(true)
    await expect(row(beta).locator('.approval-card')).toHaveCount(0)
    await page.getByRole('button', { name: '停止 Agent', exact: true }).click()
    await expect(row(beta)).toContainText('本次执行已停止')
    await expect(card).toBeVisible()
    await card.getByRole('button',{name:'批准',exact:true}).click()
    await expect.poll(async () => (await snapshot()).approvals.find(p => p.id === pending.id)?.decision).toBe('approve')
    await expect(chat.getByText(new RegExp(complete))).toBeVisible()
    const continuation = server.exchanges.at(-1)?.body.messages.at(-1)
    expect(JSON.parse(continuation.content), continuation.content).toMatchObject({ status: 'ok', data: { execution: 'success', data: { scheduled: true } } })
    await expect.poll(async () => (await snapshot()).task_data.total).toBe(1)
    await expect(row(beta)).toContainText('本次执行已停止')
    await expect(card).toHaveCount(0)
  } finally {
    held?.destroy(); await app.close(); await server.close(); await rm(directory, { recursive: true, force: true })
  }
})

import { sendTestRequest, type TestHostRequest as HostRequest, type TestHostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { RunUsageSummary, Snapshot, TaskMessagePage } from '../../src/shared/types'
import { frame, modelServer, synthetic, toolStream } from '../helpers/model-server'
import { chooseModel } from '../helpers/settings-ui'

test('Agent pane tutoring renders answers, recalls sources, and reveals optional help only on request', async () => {
  test.setTimeout(90000)
  const first = '只给一个初学者提示：事务失败怎么办？', second = '现在直接回答，并查读材料结尾的编号。'
  const afterRestart = '沿用刚才的材料，重述原文编号。', cancellation = '等待取消测试。'
  const firstReply = '提示：看看两次写入是否必须一起完成。', secondReply = '写入失败时需要整体回滚。编号 ORCHID-901。'
  const guidedPrompt = '说明有何差异，只给方向。', guidedHint = '比较两个事件各自包含的范围。', preparedSolution = '用包含关系判定这道题。'
  const guidedFollow = '换一个角度解释这同一道题。', followed = '从集合交集的范围看。'
  const narrowPrompt = '只在窄屏测试发出这一句。', narrowReply = '窄屏答复回到 Agent 对话。'
  const firstWireReply = `### ${firstReply}\n\n1. **检查** $x^2$。\n2. 对比另一种情况。\n\n$$\n\\frac{1}{2}\n$$\n\n| 情况 | 结果 |\n| --- | --- |\n| ${'Example_'.repeat(15)} | 整体回滚 |`
  const preparedEvidence = '失败时应整笔回滚。\n原文编号：ORCHID-901。', preview = '临时取消预览', late = '迟到回复不得发布'
  const usage = { prompt_tokens: 190, completion_tokens: 22 }, model = 'learning-tutoring'
  const dispatched: { request: string; history: string[] }[] = [], errors: string[] = []
  let recalled = false
  let materialId = '', releaseLate: () => void = () => {}
  const server = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    const messages = body.messages as { role: string; content: string | null; tool_call_id?: string }[]
    const known = [first, second, afterRestart, cancellation, narrowPrompt, guidedPrompt, guidedFollow]
    const request = messages.filter(message => message.role === 'user' && known.includes(message.content ?? '')).at(-1)?.content ?? ''
    const toolResult = (id: string) => messages.find(message => message.role === 'tool' && message.tool_call_id === id)
    const finish = (type: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: type }], usage })}\n\n` + 'data: [DONE]\n\n'
    const final = (text: string) => { if (!response.headersSent) response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(frame({ role: 'assistant', content: text }) + finish('stop')) }
    if (messages.some(message => message.role === 'system' && message.content?.includes('Prepare only the named optional help'))) {
      if (toolResult('prepare-solution')) return final('')
      return toolStream(response, 'deliver_learning_reply', { delivery: 'candidate', text: preparedSolution }, '', 'prepare-solution')
    }
    dispatched.push({ request, history: messages.flatMap(message => message.content ?? []) })
    if (request === guidedPrompt) {
      if (toolResult('guided-hint')) return final('')
      return toolStream(response, 'deliver_learning_reply', { delivery: 'sidebar', message_role: 'answer', text: guidedHint, optional_help: ['solution'] }, '', 'guided-hint')
    }
    if (request === guidedFollow) return final(followed)
    if (request === narrowPrompt) return final(narrowReply)
    if (request === first) return final(firstWireReply)
    if (request === cancellation) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(frame({ role: 'assistant', content: preview }))
      releaseLate = () => { if (!response.destroyed) final(late) }
      return
    }
    if ([second, afterRestart].includes(request)) {
      const receipt = toolResult('read-tail')
      if (request === second && !recalled) {
        const recap = toolResult('recall-first')
        if (!recap) { toolStream(response, 'recall_learning_history', {}, '', 'recall-first'); return }
        recalled = recap.content?.includes(firstReply) ?? false
        if (!recalled) errors.push('History did not contain the original reply')
      }
      if (!receipt) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'read-tail', type: 'function', function: { name: 'read_request_material', arguments: JSON.stringify({ resource_id: materialId, tail: true }) } }] }) + finish('tool_calls'))
        return
      }
      const result = JSON.parse(receipt.content ?? '{}')
      if (result.status === 'ok' && result.data?.text.includes(preparedEvidence) && result.data?.citation) { final(`${secondReply} ${result.data.citation}`); return }
      errors.push('The expected tail receipt was not provided')
      final('材料读取失败。'); return
    }
    errors.push('Unexpected request'); final('意外请求。')
  })
  const root = await mkdtemp(join(tmpdir(), 'pliuna-tutoring-'))
  const file = join(root, 'tutoring-long.txt')
  await writeFile(file, '长期材料。\n'.repeat(12000) + preparedEvidence)
  let app: ElectronApplication | undefined, page!: Page, task = ''
  const executable = process.env.PLIUNA_CANDIDATE_EXECUTABLE
  const launch = async () => {
    const env = { ...process.env, PLIUNA_ENABLE_LEARNING_HARNESS: '1', PLIUNA_TEST_DATA: root, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '' }
    app = await electron.launch({ executablePath: executable || createRequire(import.meta.url)('electron'), args: executable ? [] : ['.'], env })
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 960 })
  }
  const call = <T = unknown>(request: HostRequest) => (async (request: TestHostRequest) => {
    const response = await page.evaluate(sendTestRequest, request)
    if (!response.ok) throw Error(`${response.error.code}: ${response.error.message}`)
    return response.data as T
  })(request)
  const configure = () => call({ type: 'model.configure', configuration: { id: model, base_url: server.url, wire_model_id: 'test-learning', context_tokens: 20000, max_output_tokens: 1000, compatibility_profile: 'chat-max-tokens' }, api_key: 'isolated', confirm_memory_only: true })
  const messages = () => call<TaskMessagePage>({ type: 'host.messages.page', task_id: task })
  const snapshot = () => call<Snapshot>({ type: 'task.snapshot', task_id: task })
  const send = (text: string, resource_ids: string[] = []) => call<{ request_id: string; run_id: string }>({ type: 'request.submit', task_id: task, text, request_key: randomUUID(), model_config_id: model, resource_ids, import_ids: [] })
  const state = (request_id: string) => call<{ run_state: string }>({ type: 'request.status', task_id: task, request_id })
  try {
    await launch()
    await configure()
    await page.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await page.getByLabel('任务名称').fill('辅学试点验收')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    task = (await call<{ id: string }[]>({ type: 'host.tasks' }))[0]!.id
    const simple = await send(first)
    await expect.poll(async () => (await state(simple.request_id)).run_state).toBe('completed')
    const formatted = page.locator('#pane-right').getByRole('region', { name: '任务对话' }).locator('.task-reply-markup')
    await expect(formatted.getByRole('heading', { name: firstReply, exact: true })).toBeVisible()
    await expect(formatted.locator('ol strong')).toHaveText('检查')
    await expect(formatted.locator('math[display="block"] mfrac')).toBeVisible()
    const tableScroll = formatted.locator('.formatted-content-scroll').filter({ has: page.getByRole('table') })
    await expect(tableScroll.getByRole('cell', { name: '整体回滚' })).toBeAttached()
    expect(await tableScroll.evaluate(node => node.scrollWidth > node.clientWidth && getComputedStyle(node).overflowX === 'auto')).toBe(true)
    expect(dispatched.filter(item => item.request === first)).toHaveLength(1)
    expect(await call<RunUsageSummary>({ type: 'host.run.usage', task_id: task, run_id: simple.run_id })).toMatchObject({ input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens })
    expect((await snapshot()).views).toEqual([])

    await app!.evaluate(({ dialog }, path) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog }, file)
    const imported = await call<{ items: { operation_id: string }[] }>({ type: 'material.pick', task_id: task })
    const material = () => call<{ state: string; resource: { id: string } }>({ type: 'material.status', task_id: task, operation_id: imported.items[0]!.operation_id })
    await expect.poll(async () => (await material()).state).toBe('success')
    materialId = (await material()).resource.id
    const evidence = await send(second, [materialId])
    await expect.poll(async () => (await state(evidence.request_id)).run_state).toBe('completed')
    expect((await messages()).items.at(-1)?.text).toContain(secondReply)
    const citation = page.getByRole('button', { name: 'tutoring-long.txt', exact: true })
    const original = page.getByRole('region', { name: '引用原文' })
    await citation.scrollIntoViewIfNeeded()
    await citation.focus()
    await expect(page.getByRole('tooltip')).toContainText('ORCHID-901')
    await citation.press('Enter')
    await expect(original).toContainText('原文编号：ORCHID-901。')
    await expect(original.getByRole('button', { name: '关闭原文' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(citation).toBeFocused()
    const session = await page.context().newCDPSession(page)
    const bounds = (await citation.boundingBox())!
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }] })
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await session.detach()
    await expect(original).toContainText('ORCHID-901')
    await original.getByRole('button', { name: '关闭原文' }).click()
    await citation.evaluate(node => node.setAttribute('data-learning-source', 'S999.999'))
    await citation.click()
    await expect(original).toContainText('来源已失效或无法读取。')
    await expect(original).not.toContainText('ORCHID-901')
    expect(dispatched.filter(item => item.request === second)).toHaveLength(3)
    expect(dispatched.filter(item => item.request === second).some(item => item.history.some(x => x.includes(firstReply)))).toBe(true)

    await app!.close(); await launch(); await configure(); await chooseModel(page, model)
    const panel = page.locator('#pane-right').getByRole('region', { name: '任务对话', exact: true })
    if (!(await panel.isVisible())) await page.getByRole('button', { name: /辅学试点验收/ }).click()
    await expect(panel).toContainText(secondReply)
    const restored = await send(afterRestart)
    await expect.poll(async () => (await state(restored.request_id)).run_state).toBe('completed')
    expect((await messages()).items.find(item => item.request_id === restored.request_id && item.role === 'assistant')?.sources).toEqual([{ key: 'S1.1', label: 'tutoring-long.txt' }])
    expect(dispatched.filter(item => item.request === afterRestart)).toHaveLength(2)

    const cancelled = await send(cancellation)
    await expect.poll(() => dispatched.some(i => i.request === cancellation)).toBe(true)
    await expect(panel).not.toContainText(preview)
    await expect(page.locator('#pane-right')).not.toContainText(preview)
    await call({ type: 'run.cancel', task_id: task, run_id: cancelled.run_id })
    releaseLate()
    await expect.poll(async () => (await state(cancelled.request_id)).run_state).toBe('cancelled')
    await expect(panel).not.toContainText(preview)
    expect((await messages()).items.some(item => item.request_id === cancelled.request_id && item.role === 'assistant')).toBe(false)
    const agent = page.locator('#pane-right'), main = page.locator('main')
    const composer = agent.getByLabel('想从哪里开始？'), sendMessage = agent.getByRole('button', { name: '发送消息' })
    await call({ type: 'request.submit', task_id: task, text: guidedPrompt, request_key: randomUUID(), model_config_id: model,
      resource_ids: [], import_ids: [], learning_guidance: { kind: 'new', mode: 'hint' } })
    const guided = panel.getByRole('article', { name: 'Agent 消息' }).filter({ hasText: guidedHint })
    const help = guided.getByRole('region', { name: '本题补充帮助' })
    const solution = help.getByRole('button', { name: '看解法 · 已备好' })
    await expect(solution).toBeVisible()
    await expect(panel).not.toContainText(preparedSolution)
    await expect(main).not.toContainText(guidedHint)
    await expect(main.getByLabel('想从哪里开始？')).toHaveCount(0)
    await help.getByRole('button', { name: '继续辅导' }).click()
    await expect(agent.getByLabel('沿用当前题目')).toHaveValue('')
    await composer.fill(guidedFollow); await sendMessage.click()
    await expect(panel.getByText(followed, { exact: true })).toBeVisible()
    const turns = (await messages()).items
    const origin = turns.find(item => item.text === guidedHint)!
    expect(origin).toMatchObject({ learning_guidance_origin: true, learning_object_id: expect.any(String) })
    expect(turns.find(item => item.text === followed)?.learning_object_id).toBe(origin.learning_object_id)
    await expect(panel.getByRole('region', { name: '本题补充帮助' })).toHaveCount(1)
    await expect(panel).not.toContainText(preparedSolution)

    await page.setViewportSize({ width: 390, height: 800 })
    const switchToAgent = page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '学习 Agent', exact: true })
    await expect(switchToAgent).toHaveAttribute('aria-expanded', 'false')
    await switchToAgent.click()
    await solution.click()
    await expect(help.getByText(preparedSolution, { exact: true })).toBeVisible()
    await expect(main).not.toContainText(preparedSolution)
    expect(await agent.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await help.getByRole('button', { name: '停止本题辅导' }).click()
    await expect(help).toHaveCount(0)
    await expect(guided.getByText(guidedHint, { exact: true })).toBeVisible()
    await composer.fill(narrowPrompt); await sendMessage.click()
    await expect(panel.getByText(narrowReply, { exact: true })).toBeVisible()
    await expect(main).not.toContainText(narrowReply)
    expect((await snapshot()).views).toEqual([])
    expect(errors).toEqual([])

  } finally {
    if (app) await app.close().catch(() => {})
    await server.close(); await rm(root, { recursive: true, force: true })
  }
})

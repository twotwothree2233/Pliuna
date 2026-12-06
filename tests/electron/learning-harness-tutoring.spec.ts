import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HostRequest, RunUsageSummary, Snapshot, TaskMessagePage } from '../../src/shared/types'
import { frame, learningPlanStream, modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'

test('learning pilot answers directly, cites the tail, continues after restart and fences a cancelled draft', async () => {
  test.setTimeout(90000)
  const first = '只给一个初学者提示：事务失败怎么办？', second = '现在直接回答，并查读材料结尾的编号。'
  const afterRestart = '沿用刚才的材料，重述原文编号。', cancellation = '等待取消测试。'
  const firstReply = '提示：看看两次写入是否必须一起完成。', secondReply = '写入失败时需要整体回滚。编号 ORCHID-901。'
  const guidedPrompt = '说明有何差异，只给方向。', guidedHint = '比较两个事件各自包含的范围。', preparedSolution = '用包含关系判定这道题。'
  const narrowPrompt = '只在窄屏测试发出这一句。', narrowReply = '窄屏答复回到学习区。'
  const firstWireReply = `### ${firstReply}\n\n1. **检查** $x^2$。\n2. 对比另一种情况。\n\n$$\n\\frac{1}{2}\n$$\n\n| 情况 | 结果 |\n| --- | --- |\n| ${'Example_'.repeat(15)} | 整体回滚 |`
  const preparedEvidence = '失败时应整笔回滚。\n原文编号：ORCHID-901。', preview = '临时取消预览', late = '迟到回复不得发布'
  const usage = { prompt_tokens: 190, completion_tokens: 22 }, model = 'learning-tutoring'
  const dispatched: { request: string; history: string[] }[] = [], errors: string[] = []
  let materialId = '', releaseLate: () => void = () => {}
  const server = await modelServer(({ body }, response) => {
    const wire = JSON.stringify(body.messages)
    if (wire.includes(guidedPrompt) && wire.includes('Prepare only the named optional help')) { textStream(response, preparedSolution); return }
    if (body.messages.at(-1)?.content === guidedPrompt && body.tools?.some((tool: { function: { name: string } }) => tool.function.name === 'deliver_learning_reply')) {
      toolStream(response, 'deliver_learning_reply', { text: guidedHint, optional_help: ['solution'] }); return
    }
    if (synthetic(body, response) || learningPlanStream(body, response, () => ({ mode: 'dialogue' }))) return
    const messages = body.messages as { role: string; content: string | null }[]
    const request = messages.filter(message => message.role === 'user').at(-1)?.content ?? ''
    dispatched.push({ request, history: messages.flatMap(message => message.content ?? []) })
    const finish = (type: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: type }], usage })}\n\n` + 'data: [DONE]\n\n'
    const final = (text: string) => response.end(frame({ role: 'assistant', content: text }) + finish('stop'))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    if (request === narrowPrompt) { final(narrowReply); return }
    if (request === first) { final(firstWireReply); return }
    if (request === cancellation) {
      response.write(frame({ role: 'assistant', content: preview }))
      releaseLate = () => { if (!response.destroyed) final(late) }
      return
    }
    if ([second, afterRestart].includes(request)) {
      const receipt = messages.find(message => message.role === 'tool')
      if (!receipt) {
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
  const call = <T = unknown>(request: HostRequest) => page.evaluate(async request => {
    const response = await window.pliuna.request(request)
    if (!response.ok) throw Error(`${response.error.code}: ${response.error.message}`)
    return response.data as T
  }, request)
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
    const formatted = page.getByRole('main').getByRole('region', { name: '任务对话' }).locator('.task-reply-markup')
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
    await page.getByRole('button', { name: 'tutoring-long.txt', exact: true }).click()
    await expect(page.getByRole('region', { name: '引用原文' })).toContainText('原文编号：ORCHID-901。')
    expect(dispatched.filter(item => item.request === second)).toHaveLength(2)
    expect(dispatched.find(item => item.request === second)?.history).toContain(firstWireReply)

    await app!.close(); await launch(); await configure()
    const panel = page.getByRole('main').getByRole('region', { name: '任务对话', exact: true })
    if (!(await panel.isVisible())) await page.getByRole('button', { name: /辅学试点验收/ }).click()
    await expect(panel).toContainText(secondReply)
    const restored = await send(afterRestart)
    await expect.poll(async () => (await state(restored.request_id)).run_state).toBe('completed')
    expect((await messages()).items.find(item => item.request_id === restored.request_id && item.role === 'assistant')?.sources).toEqual([{ key: 'S1.1', label: 'tutoring-long.txt' }])
    expect(dispatched.filter(item => item.request === afterRestart)).toHaveLength(2)

    const cancelled = await send(cancellation)
    await expect(panel.getByRole('status').filter({ hasText: '正在准备答复' })).toBeVisible()
    await expect(panel).not.toContainText(preview)
    await expect(page.locator('#pane-right')).not.toContainText(preview)
    await call({ type: 'run.cancel', task_id: task, run_id: cancelled.run_id })
    releaseLate()
    await expect.poll(async () => (await state(cancelled.request_id)).run_state).toBe('cancelled')
    await expect(panel).not.toContainText(preview)
    expect((await messages()).items.some(item => item.request_id === cancelled.request_id && item.role === 'assistant')).toBe(false)
    expect(errors).toEqual([])

    const side = page.locator('#pane-right')
    const ask = page.getByRole('main')
    await expect(side).not.toContainText(secondReply)
    await page.locator('#toggle-right').click()
    await expect(side).toBeHidden()
    await ask.getByRole('button', { name: '换题／开始辅导' }).click()
    await page.getByLabel('新学习问题').selectOption('hint')
    await page.getByLabel('想从哪里开始？').fill(guidedPrompt)
    await page.getByRole('button', { name: '发送消息' }).click()
    await expect(panel.getByText(guidedHint)).toBeVisible()
    await expect(panel.getByRole('button', { name: '看解法 · 已备好' })).toBeVisible()
    await expect(panel).not.toContainText(preparedSolution)
    await panel.getByRole('button', { name: '看解法 · 已备好' }).click()
    await expect(panel.getByText(preparedSolution)).toBeVisible()
    await expect(side).not.toContainText(guidedHint)
    await expect(side).not.toContainText(preparedSolution)
    await expect(side.getByRole('textbox', { includeHidden: true })).toHaveCount(0)
    await panel.getByRole('button', { name: '停止本题辅导' }).click()
    await expect(panel).not.toContainText(preparedSolution)
    await expect(panel.getByText(guidedHint)).toBeVisible()
    await page.setViewportSize({ width: 390, height: 800 })
    await ask.getByLabel('想从哪里开始？').fill(narrowPrompt)
    await ask.getByRole('button', { name: '发送消息' }).click()
    await expect(panel.getByText(narrowReply)).toBeVisible()
    await expect(side).toBeHidden()
  } finally {
    if (app) await app.close().catch(() => {})
    await server.close(); await rm(root, { recursive: true, force: true })
  }
})

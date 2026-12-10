import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { modelServer, synthetic, toolStream, frame } from '../helpers/model-server'
const electronPath: string = createRequire(import.meta.url)('electron')

test('long plaintext selection, independent tail evidence, request accounting and isolated restart reuse', async () => {
  test.setTimeout(90000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-long-material-desktop-')), marker = randomUUID(), text = 'a'.repeat(32999) + '\n' + marker
  const input = join(root, 'synthetic-long.txt'); await writeFile(input, text)
  let resource = '', business = 0, firstRun = true
  const server = await modelServer(({ body }, res) => {
    if (synthetic(body, res)) return
    business++
    const last = body.messages.at(-1)
    if (last.role !== 'tool') {
      if (firstRun) expect(JSON.stringify(body.messages)).not.toContain(marker)
      return toolStream(res, 'read_request_material', { resource_id: resource, ...(firstRun ? {} : { tail: true }) }, '', 'first-material-read')
    }
    const result = JSON.parse(last.content)
    expect(result.status, JSON.stringify(result)).toBe('ok')
    const part = result.data
    if (last.tool_call_id === 'first-material-read' && firstRun) {
      expect(part.start_offset).toBe(0)
      expect(part.text).not.toContain(marker)
      expect(part.next_offset).toBe(part.end_offset)
      return toolStream(res, 'read_request_material', { resource_id: resource, version: part.version, tail: true }, '', 'tail-call')
    }
    expect(part.text).toContain(marker)
    expect(part.next_offset).toBeNull()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(frame({ role: 'assistant', content: 'Read tail evidence: ' + marker }) + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 123, completion_tokens: 7 } })}\n\n` + 'data: [DONE]\n\n')
  })
  const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root, PLIUNA_ENABLE_VIEW_REPLACEMENT: '1' } })
  let app = await launch(), page = await app.firstWindow()
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message))
  const call = async (request: any): Promise<any> => {
    const response = await page.evaluate(sendTestRequest, request)
    if (!response.ok) throw Error(response.error.code)
    return response.data
  }
  try {
    await call({ type: 'model.configure', configuration: { id: 'long-fixture', base_url: server.url, wire_model_id: 'synthetic', context_tokens: 1000000, max_output_tokens: 1024, compatibility_profile: 'chat-max-tokens' }, api_key: 'synthetic-only', confirm_memory_only: true, remember_connection: true, confirm_plaintext_storage: true })
    await call({ type: 'model.test', model_id: 'long-fixture', role: 'main', confirm_cost: true })
    await page.getByRole('button', { name: '创建第一个任务', exact: true }).click(); await page.getByLabel('任务名称').fill('Long material fixture'); await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const task = (await call({ type: 'host.tasks' }))[0].id
    await app.evaluate(({ dialog }, path) => { (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, input)
    const imported = await call({ type: 'material.pick', task_id: task })
    await expect.poll(async () => (await call({ type: 'material.status', task_id: task, operation_id: imported.items[0].operation_id })).state).toBe('success')
    resource = (await call({ type: 'material.status', task_id: task, operation_id: imported.items[0].operation_id })).resource.id
    const request = await call({ type: 'request.submit', task_id: task, text: 'Read the tail marker from the selected long resource; never infer it from history.', model_config_id: 'long-fixture', resource_ids: [resource], import_ids: [] })
    await expect.poll(async () => (await call({ type: 'request.status', task_id: task, request_id: request.request_id })).run_state).toBe('completed')
    expect(business).toBe(3)
    const snapshot = await call({ type: 'task.snapshot', task_id: task }), run = snapshot.runs[0].id
    const before = server.exchanges.length
    await page.getByRole('button', { name: '更多 Agent 操作' }).click()
    await page.getByRole('menuitem', { name: '本次请求详情' }).click()
    await page.getByRole('button', { name: '用量', exact: true }).click()
    const usage = page.getByRole('region', { name: '单次请求用量', exact: true }).first()
    await usage.getByRole('button', { name: '查询单次请求用量', exact: true }).click()
    await expect(usage.locator('details')).toHaveCount(3)
    await usage.locator('summary').last().click(); await expect(usage).toContainText('输入 123 / 输出 7 token')
    await usage.getByRole('button', { name: '查看此请求原用量事件', exact: true }).last().click(); await expect(usage.getByLabel('原用量事件')).toContainText('model.request.accounting')
    await page.getByRole('dialog', { name: '本次请求详情' }).getByRole('button', { name: '关闭弹窗' }).click()
    await page.getByRole('tab', { name: '材料', exact: true }).click()
    const browser = page.getByRole('region', { name: '全部资源分页浏览', exact: true })
    await browser.getByRole('button', { name: '刷新全部资源', exact: true }).click(); await browser.getByLabel('搜索全部资源已加载记录').fill(resource); await browser.locator('.material-list-row .record-row').click()
    await browser.getByRole('button', { name: '来源与记录', exact: true }).click()
    await browser.locator('summary').filter({ hasText: /^正文分段读取$/ }).click()
    const reader = browser.getByRole('region', { name: '正文分段读取', exact: true })
    await reader.getByLabel('每段字符数').fill('32000'); await reader.getByRole('button', { name: '读取选定正文', exact: true }).click(); await expect(reader.getByRole('status')).toContainText('32000 字符')
    await reader.getByRole('button', { name: '读取下一段正文', exact: true }).click(); await expect(reader.locator('pre')).toContainText(marker)
    await reader.getByLabel('每段字符数').fill('32001'); await reader.getByRole('button', { name: '读取选定正文', exact: true }).click(); await expect(reader.getByRole('alert')).toContainText('1–32000')
    expect(server.exchanges).toHaveLength(before)
    await app.close(); app = await launch(); page = await app.firstWindow(); await page.getByRole('button', { name: /Long material fixture/ }).click()
    expect(server.exchanges).toHaveLength(before)
    const restored = await call({ type: 'host.run.accounting', task_id: task, run_id: run })
    expect(restored.requests).toHaveLength(3); expect(restored.requests.at(-1).usage).toEqual({ prompt_tokens: 123, completion_tokens: 7 })
    firstRun = false
    const reuse = await call({ type: 'request.submit', task_id: task, text: 'Read the same existing resource tail again without creating or extracting anything.', model_config_id: 'long-fixture', resource_ids: [resource], import_ids: [] })
    await expect.poll(async () => (await call({ type: 'request.status', task_id: task, request_id: reuse.request_id })).run_state).toBe('completed')
    expect(business).toBe(5)
    expect((await call({ type: 'task.query', task_id: task, query: { type: 'list', input: { kind: 'call' } } })).items).toHaveLength(0)
    expect((await call({ type: 'task.query', task_id: task, query: { type: 'list', input: { kind: 'resource' } } })).items).toHaveLength(1)
    expect(errors).toEqual([])
  } finally { await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(w => w.destroy())).catch(() => {}); await app.close().catch(() => {}); await server.close() }
})

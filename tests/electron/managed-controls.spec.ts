import { sendTestRequest, type TestHostRequest } from '../helpers/submission-wire'
import { randomUUID } from 'node:crypto'
import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { managedControls } from '../helpers/managed-controls'
import { openWorkspaceTab } from '../helpers/workspace-ui'
const electronPath: string = createRequire(import.meta.url)('electron')

test('declared controls: local interactions, field-isolated answers and offline restart', async () => {
  const server = await modelServer(({ body }, res) => {
    if (synthetic(body, res)) return
    if (body.messages.at(-1).role === 'tool') { textStream(res, 'CONTROLS_READY'); return }
    toolStream(res, 'publish_learning_pages', { pages: [{ slot: 'controls', bundle: managedControls() }] })
  })
  const root = await mkdtemp(join(tmpdir(), 'pliuna-controls-'))
  const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root } })
  let app = await launch()
  try {
    let page = await app.firstWindow()
    const call = async (request: TestHostRequest) => { const result = await page.evaluate(sendTestRequest, request); if (!result.ok) throw Error(result.error.code); return result.data as any }
    await call({ type: 'model.configure', configuration: { id: 'controls', base_url: server.url, wire_model_id: 'wire', context_tokens: 100000, max_output_tokens: 8192, compatibility_profile: 'chat-max-tokens' }, api_key: 'synthetic-controls-key', confirm_memory_only: true })
    await call({ type: 'model.test', model_id: 'controls', role: 'main', confirm_cost: true })
    await page.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await page.getByLabel('任务名称').fill('Declared controls')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const task = (await call({ type: 'host.tasks' }))[0]
    await call({ type: 'request.submit', task_id: task.id, request_key: randomUUID(), text: 'Publish controls', model_config_id: 'controls', resource_ids: [], import_ids: [] })
    await expect(page.getByText('CONTROLS_READY', { exact: true })).toBeVisible()
    await openWorkspaceTab(page, '内容')
    const count = server.exchanges.length
    const view = page.locator('.managed')
    await expect(view.getByText('Local details', { exact: true })).toBeHidden()
    await view.getByRole('button', { name: 'Toggle details', exact: true }).click()
    await expect(view.getByText('Local details', { exact: true })).toBeVisible()
    await expect(view.getByText('Local details', { exact: true })).toHaveClass(/highlight/)
    await expect(view.getByLabel('Visible checkbox')).toBeChecked()
    await view.getByLabel('Visible checkbox').uncheck()
    await expect(view.getByText('Local details', { exact: true })).toBeHidden()
    await view.getByLabel('Choice', { exact: true }).selectOption('b')
    await view.getByLabel('Multiple', { exact: true }).selectOption(['x', 'y'])
    await view.getByLabel('Radio B', { exact: true }).check()
    await expect(view.getByLabel('Radio A', { exact: true })).not.toBeChecked()
    await view.getByLabel('Range', { exact: true }).fill('7')
    await expect(view.locator('[id$="-range-text"]')).toHaveText('7')
    const note = view.getByLabel('Note', { exact: true })
    await note.pressSequentially('jk/?')
    await expect(note).toHaveValue('jk/?')
    await note.fill('separate note')
    await expect(view.getByRole('status')).toHaveText('已保存')
    expect(server.exchanges).toHaveLength(count)
    await view.getByRole('button', { name: 'Submit choices', exact: true }).click()
    await expect(view.getByRole('status')).toContainText('提交成功')
    let snapshot = await call({ type: 'task.snapshot', task_id: task.id })
    expect(snapshot.answers[0].value).toEqual({ choice: 'b', multi: ['x', 'y'], radio: 'b', range: 7 })
    await view.getByRole('button', { name: 'Submit note', exact: true }).click()
    await expect.poll(async () => (await call({ type: 'task.snapshot', task_id: task.id })).answer_total).toBe(2)
    snapshot = await call({ type: 'task.snapshot', task_id: task.id })
    expect(snapshot.answers.map((answer: { value: unknown }) => answer.value)).toEqual([
      { choice: 'b', multi: ['x', 'y'], radio: 'b', range: 7 }, { note: 'separate note' }
    ])
    await expect(view.getByRole('status')).toContainText('提交成功')
    await app.close(); app = await launch(); page = await app.firstWindow()
    await page.getByRole('button', { name: /Declared controls/ }).click()
    await openWorkspaceTab(page, '内容')
    await expect(page.getByLabel('Choice', { exact: true })).toHaveValue('b')
    await expect(page.getByLabel('Multiple', { exact: true })).toHaveValues(['x', 'y'])
    await expect(page.getByLabel('Radio B', { exact: true })).toBeChecked()
    await expect(page.getByLabel('Range', { exact: true })).toHaveValue('7')
    await expect(page.locator('[id$="-range-text"]')).toHaveText('7')
    await expect(page.getByLabel('Note', { exact: true })).toHaveValue('separate note')
    expect(server.exchanges).toHaveLength(count)
  } finally {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(w => w.destroy())).catch(() => {})
    await app.close().catch(() => {}); await server.close(); await rm(root, { recursive: true, force: true })
  }
})

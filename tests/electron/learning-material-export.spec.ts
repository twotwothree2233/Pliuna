import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { LearningFragment, LearningMaterialPage } from '../../src/shared/learning-presentation'
import type { HostRequest } from '../../src/shared/types'
import { modelServer, textStream, toolStream } from '../helpers/model-server'

test('exports the fixed, authorized version of a new learning material to standalone HTML', async () => {
  test.setTimeout(60_000)
  const title = 'Offline material', first = 'Publish offline material', revise = 'Revise the first paragraph'
  let target: { documentId: string; version: string; blockId: string }
  let imageKey: string
  const model = await modelServer(({ body }, response) => {
    const last = body.messages.at(-1)
    if (last.role === 'tool') {
      if (last.tool_call_id === 'list-inputs') {
        const items = JSON.parse(last.content).data.items as { display_name: string; material_key: string }[]
        imageKey = items.find(item => item.display_name === 'diagram.png')!.material_key
        return toolStream(response, 'read_request_material', { material_key: items.find(item => item.display_name === 'Source note')!.material_key }, '', 'read-source')
      }
      if (last.tool_call_id === 'read-source') {
        const { source_key } = JSON.parse(last.content).data
        return toolStream(response, 'publish_learning_material', { title, blocks: [
          { kind: 'markdown', text: '## Original explanation\n\nUse $\\frac{x}{2}$. ![Remote description](https://example.invalid/never.png)' },
          { kind: 'table', label: 'Measurements', fallback: 'Read the measured value.', columns: ['Name', 'Value'], rows: [['Distance', '12 cm']] },
          { kind: 'markdown', text: `## Restricted explanation\n\nRESTRICTED_BLOCK [[${source_key}]]`, source_keys: [source_key] },
          { kind: 'image', label: 'Offline diagram', fallback: 'A static diagram.', material_key: imageKey },
          { kind: 'exercise', label: 'Practice', question: 'Find the value of x.', rubric: 'PRIVATE_RUBRIC', solution: 'PRIVATE_SOLUTION' },
          { kind: 'prediction', label: 'Predict', fallback: 'Which will go farther?', choices: [{ label: 'Red', feedback: 'PRIVATE_RED' }, { label: 'Blue', feedback: 'PRIVATE_BLUE' }] },
        ], finish: true }, '', 'publish-doc')
      }
      if (last.tool_call_id === 'read-before-edit') return toolStream(response, 'content_submit', { documentId: target.documentId, version: target.version,
        edits: [{ type: 'replace', blockId: target.blockId, body: '## Revised explanation\n\nThe new text stays in the current version.' }] }, '', 'edit-doc')
      return textStream(response, '')
    }
    const goal = body.messages.findLast((item: { role: string; content?: string }) => item.role === 'user' && [first, revise].includes(item.content ?? ''))?.content
    if (goal === first) return toolStream(response, 'list_request_materials', {}, '', 'list-inputs')
    if (goal === revise) return toolStream(response, 'content_read', target, '', 'read-before-edit')
    textStream(response, '')
  })
  const root = await mkdtemp(join(tmpdir(), 'pliuna-material-export-'))
  const targetFile = join(root, 'offline.html'), withdrawnFile = join(root, 'withdrawn.html'), png = join(root, 'diagram.png')
  await writeFile(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/XK0AAAAASUVORK5CYII=', 'base64'))
  const executablePath = createRequire(import.meta.url)('electron') as string
  const launch = () => electron.launch({ executablePath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root, PLIUNA_WEB: '' } })
  let app: ElectronApplication | undefined
  try {
    app = await launch()
    let page = await app.firstWindow()
    const request = (input: HostRequest) => page.evaluate(r => window.pliuna.request(r), input)
    const call = async <T,>(input: HostRequest) => {
      const result = await request(input)
      if (!result.ok) throw Error(`${input.type}: ${result.error.code} ${result.error.message}`)
      return result.data as T
    }
    await call({ type: 'model.configure', configuration: { id: 'export-test', base_url: model.url, wire_model_id: 'wire', context_tokens: 48_000, compatibility_profile: 'chat-max-tokens' }, api_key: 'synthetic', confirm_memory_only: true })
    await page.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await page.getByLabel('任务名称').fill('Export acceptance')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const { id: task_id } = (await call<{ id: string }[]>({ type: 'host.tasks' }))[0]!
    const library = () => call<{ items: { operation_id: string; state: string; resource: { id: string } }[] }>({ type: 'material.list', task_id })
    await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, png)
    const pick = await call<{ items: { operation_id: string }[] }>({ type: 'material.pick', task_id })
    await expect.poll(async () => (await library()).items.find(item => item.operation_id === pick.items[0]!.operation_id)?.state).toBe('success')
    const text = await call<{ items: { operation_id: string }[] }>({ type: 'material.text', task_id, display_name: 'Source note', text: 'A source for the restricted explanation.' })
    const import_ids = [pick.items[0]!.operation_id, text.items[0]!.operation_id]
    await expect.poll(async () => (await library()).items.filter(item => import_ids.includes(item.operation_id) && item.state === 'success').length).toBe(2)
    const submit = async (text: string, current_material?: { document_id: string; version: string }) => {
      const { request_id } = await call<{ request_id: string }>({ type: 'request.submit', task_id, text, model_config_id: 'export-test', request_key: randomUUID(),
        resource_ids: [], import_ids: current_material ? [] : import_ids, learning_workspace: { delivery: 'material', ...(current_material ? { current_material } : {}) } })
      await expect.poll(async () => (await call<{ run_state: string }>({ type: 'request.status', task_id, request_id })).run_state).toBe('completed')
    }
    const directory = () => call<LearningMaterialPage>({ type: 'host.learning.materials', task_id })
    await submit(first)
    const { document_id, version } = (await directory()).materials[0]!
    const fragment = await call<LearningFragment>({ type: 'host.learning.fragment', task_id, material_id: document_id })
    target = { documentId: document_id, version, blockId: fragment.blocks[0]!.id }
    const modelsAfterPublication = model.exchanges.length

    const panel = () => page.getByRole('dialog', { name: '导出离线材料' })
    const open = async () => {
      await page.getByRole('button', { name: '导出内容', exact: true }).click()
      await expect(panel().getByRole('checkbox', { name: title, exact: true })).toBeChecked()
    }
    const inspect = async (summary: string) => {
      await panel().getByRole('button', { name: '检查当前导出选择' }).click()
      await expect(panel().getByRole('status').filter({ hasText: summary })).toBeVisible()
    }
    const prepare = () => panel().getByRole('button', { name: '固定快照并预览' }).click()
    const save = () => panel().getByRole('button', { name: '选择位置并保存 HTML' }).click()
    const preview = () => page.frameLocator('iframe[title="固定快照离线预览"]')
    const jobs = () => call<{ id: string; phase: string }[]>({ type: 'export.list', task_id })
    await open(); await inspect('完整性检查通过'); await prepare()
    await expect(preview().getByRole('heading', { name: 'Original explanation' })).toBeVisible()
    await expect(preview().getByRole('cell', { name: '12 cm', exact: true })).toBeVisible()
    await expect(preview().locator('math mfrac')).toHaveCount(1)
    await expect(preview().getByRole('img', { name: 'Offline diagram' })).toHaveJSProperty('naturalWidth', 1)
    expect(model.exchanges).toHaveLength(modelsAfterPublication)
    const original = (await jobs())[0]!

    await submit(revise, { document_id, version })
    expect((await directory()).materials[0]!.version).not.toBe(version)
    await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, targetFile)
    await save()
    await expect(panel().getByRole('status').filter({ hasText: '导出状态：saved' })).toBeVisible()
    const html = await readFile(targetFile, 'utf8')
    expect(html).toContain('Original explanation')
    expect(html).not.toMatch(/Revised explanation|PRIVATE_|https:\/\/example\.invalid/)

    const opening = app.waitForEvent('window')
    await app.evaluate(({ BrowserWindow }) => { const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true } }); void w.loadURL('about:blank') })
    const offline = await opening
    const network: string[] = []
    offline.on('request', outgoing => { if (/^https?:/.test(outgoing.url())) network.push(outgoing.url()) })
    await offline.context().setOffline(true)
    await offline.goto(pathToFileURL(targetFile).href)
    await expect(offline.getByRole('heading', { name: 'Original explanation' })).toBeVisible()
    await expect(offline.getByRole('cell', { name: '12 cm', exact: true })).toBeVisible()
    await expect(offline.locator('math mfrac')).toHaveCount(1)
    await expect(offline.getByRole('img', { name: 'Offline diagram' })).toHaveJSProperty('naturalWidth', 1)
    expect(network).toEqual([])
    await offline.context().setOffline(false)
    await (await app.browserWindow(offline)).evaluate(window => window.destroy())

    await panel().getByRole('button', { name: '关闭导出' }).click()
    await open(); await prepare()
    await expect(preview().getByRole('heading', { name: 'Revised explanation' })).toBeVisible()
    await expect(preview().getByRole('heading', { name: 'Restricted explanation' })).toBeVisible()
    await call({ type: 'material.delete', task_id, resource_id: (await library()).items.find(item => item.operation_id === import_ids[1])!.resource.id, confirm: true })
    await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, withdrawnFile)
    await save()
    await expect(panel().getByRole('alert')).toContainText('EXPORT_SOURCE_CHANGED')
    await expect(panel().locator('iframe')).toHaveCount(0)
    await expect(readFile(withdrawnFile)).rejects.toMatchObject({ code: 'ENOENT' })
    await panel().getByRole('button', { name: '取消并释放本次快照' }).click()
    await inspect('存在遗漏，完整导出受阻')
    await expect(panel().getByText(/LEARNING_BLOCK_UNAVAILABLE/)).toBeVisible()
    await prepare()
    await expect(preview().getByRole('heading', { name: 'Revised explanation' })).toBeVisible()
    await expect(preview().getByText('RESTRICTED_BLOCK', { exact: false })).toHaveCount(0)
    await expect(panel().getByRole('button', { name: '选择位置并保存 HTML' })).toBeDisabled()
    const interrupted = (await jobs())[0]!
    await app.close(); app = await launch(); page = await app.firstWindow()
    await expect.poll(jobs).toEqual(expect.arrayContaining([expect.objectContaining({ id: original.id, phase: 'saved' }), expect.objectContaining({ id: interrupted.id, phase: 'interrupted' })]))
  } finally {
    await app?.close().catch(() => {}); await model.close(); await rm(root, { recursive: true, force: true })
  }
})

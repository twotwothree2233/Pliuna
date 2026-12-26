import { showTaskTools, openWorkspaceTab } from '../helpers/workspace-ui'
import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { crc32 } from 'node:zlib'
import type { LearningFragment, LearningFragmentRef, LearningMaterialPage } from '../../src/shared/learning-presentation'
import { modelServer, textStream, toolStream } from '../helpers/model-server'

const pngBytes = () => Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/XK0AAAAASUVORK5CYII=', 'base64')
const launchExportApp = (root: string) => electron.launch({ executablePath: createRequire(import.meta.url)('electron') as string,
  args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root, PLIUNA_WEB: '' } })
const exportClient = (page: () => Page) => {
  const request = (input: HostRequest) => page().evaluate(sendTestRequest, input)
  const call = async <T,>(input: HostRequest) => {
    const result = await request(input)
    if (!result.ok) throw Error(`${input.type}: ${result.error.code} ${result.error.message}`)
    return result.data as T
  }
  return { request, call }
}
async function createExportTask(page: Page, modelUrl: string) {
  const { call } = exportClient(() => page)
  await call({ type: 'model.configure', configuration: { id: 'export-test', base_url: modelUrl, wire_model_id: 'wire', context_tokens: 48_000, compatibility_profile: 'chat-max-tokens' }, api_key: 'synthetic', confirm_memory_only: true })
  await page.getByRole('button', { name: '创建第一个任务', exact: true }).click()
  await page.getByLabel('任务名称').fill('Export acceptance')
  await page.getByRole('button', { name: '创建任务', exact: true }).click()
  return (await call<{ id: string }[]>({ type: 'host.tasks' }))[0]!.id
}
async function materialRequest(page: Page, task_id: string, text: string, import_ids: string[], current_material?: LearningFragmentRef) {
  const { call } = exportClient(() => page)
  const { request_id } = await call<{ request_id: string }>({ type: 'request.submit', task_id, text, model_config_id: 'export-test', request_key: randomUUID(),
    resource_ids: [], import_ids, learning_workspace: { delivery: 'material', ...(current_material ? { current_material } : {}) } })
  await expect.poll(async () => (await call<{ run_state: string }>({ type: 'request.status', task_id, request_id })).run_state).toBe('completed')
}

test('exports the fixed, authorized version of a new learning material to standalone HTML', async ({}, info) => {
  test.setTimeout(60_000)
  const title = 'Offline material', first = 'Publish offline material', revise = 'Revise the first paragraph', older = 'Publish the fixture for a v1 record'
  let target: { documentId: string; version: string; blockId: string }
  let imageKey: string, exerciseId: string
  const model = await modelServer(({ body }, response) => {
    const last = body.messages.at(-1)
    if (body.messages.some((item: { content?: string }) => item.content?.startsWith('{"original_question"'))) {
      if (last.role === 'tool') return textStream(response, '')
      return toolStream(response, 'deliver_learning_reply', { delivery: 'practice_feedback', text: 'PRIVATE_CONFIRMED_FEEDBACK' }, '', 'practice-feedback')
    }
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
        ] }, '', 'publish-doc')
      }
      if (last.tool_call_id === 'publish-doc') return toolStream(response, 'finish_work', {})
      if (last.tool_call_id === 'read-before-edit') return toolStream(response, 'content_submit', { documentId: target.documentId, version: target.version,
        edits: [{ type: 'replace', blockId: target.blockId, body: '## Revised explanation\n\nThe new text stays in the current version.' },
          { type: 'replace', blockId: exerciseId, body: { kind: 'exercise', label: 'Revised exercise', question: 'Find the value of y.' } }] }, '', 'edit-doc')
      return textStream(response, '')
    }
    const goal = body.messages.findLast((item: { role: string; content?: string }) => item.role === 'user' && [first, revise, older].includes(item.content ?? ''))?.content
    if (goal === older) return toolStream(response, 'publish_learning_material', { title: 'V1 forbidden title', text: 'V1_FORBIDDEN_BODY' }, '', 'old-doc')
    if (goal === first) return toolStream(response, 'list_request_materials', {}, '', 'list-inputs')
    if (goal === revise) return toolStream(response, 'content_read', target, '', 'read-before-edit')
    textStream(response, '')
  })
  const root = await mkdtemp(join(tmpdir(), 'pliuna-material-export-'))
  const targetFile = join(root, 'offline.html'), answersFile = join(root, 'answers.html'), withdrawnFile = join(root, 'withdrawn.html'), png = join(root, 'diagram.png')
  await writeFile(png, pngBytes())
  let app: ElectronApplication | undefined
  try {
    app = await launchExportApp(root)
    let page = await app.firstWindow()
    const { request, call } = exportClient(() => page)
    const task_id = await createExportTask(page, model.url)
    const library = () => call<{ items: { operation_id: string; state: string; resource: { id: string } }[] }>({ type: 'material.list', task_id })
    await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, png)
    const pick = await call<{ items: { operation_id: string }[] }>({ type: 'material.pick', task_id })
    await expect.poll(async () => (await library()).items.find(item => item.operation_id === pick.items[0]!.operation_id)?.state).toBe('success')
    const text = await call<{ items: { operation_id: string }[] }>({ type: 'material.text', task_id, display_name: 'Source note', text: 'A source for the restricted explanation.' })
    const import_ids = [pick.items[0]!.operation_id, text.items[0]!.operation_id]
    await expect.poll(async () => (await library()).items.filter(item => import_ids.includes(item.operation_id) && item.state === 'success').length).toBe(2)
    const directory = () => call<LearningMaterialPage>({ type: 'host.learning.materials', task_id })
    await materialRequest(page, task_id, older, [])
    const old = (await directory()).materials[0]!
    await app.evaluate((_electron, { root, request }) => {
      const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3')
      const database = new Database(`${root}/pliuna.sqlite`)
      try { database.prepare('UPDATE harness_runs SET variant_version=1 WHERE request_id=?').run(request) }
      finally { database.close() }
    }, { root, request: old.request_id })
    const oldUnavailable = async () => {
      expect((await directory()).materials.some(item => item.document_id === old.document_id)).toBe(false)
      expect(await request({ type: 'host.learning.fragment', task_id, material_id: old.document_id })).toMatchObject({ ok: false, error: { code: 'CONTENT_ACCESS_DENIED' } })
      expect(await request({ type: 'export.prepare', task_id, answer_ids: [], material_selection: [{ document_id: old.document_id, version: old.version }] })).toMatchObject({ ok: false })
    }
    await oldUnavailable()
    await materialRequest(page, task_id, first, import_ids)
    const { document_id, version } = (await directory()).materials[0]!
    const fragment = await call<LearningFragment>({ type: 'host.learning.fragment', task_id, material_id: document_id })
    target = { documentId: document_id, version, blockId: fragment.blocks[0]!.id }
    const exercise = fragment.blocks.find(block => block.kind === 'exercise')!
    exerciseId = exercise.id
    const question = { document_id, block_id: exercise.id, question_revision: exercise.revision }, intent_key = randomUUID()
    const receipt = await call<{ answer_id: string }>({ type: 'host.learning.practice', task_id, action: 'submit', question, intent_key, response: { text: 'PRIVATE_SUBMITTED_RESPONSE' } })
    await call({ type: 'host.learning.practice', task_id, action: 'draft', question, expected_revision: 0, response: { text: 'PRIVATE_UNSUBMITTED_DRAFT' } })
    const feedback = await call<{ request_id: string }>({ type: 'request.submit', task_id, text: 'Assess the exact answer', model_config_id: 'export-test',
      request_key: randomUUID(), resource_ids: [], import_ids: [], learning_feedback: { intent_key, material_question: question } })
    await expect.poll(async () => (await call<{ run_state: string }>({ type: 'request.status', task_id, request_id: feedback.request_id })).run_state).toBe('completed')
    const answerDirectory = await call<{ items: { id: string }[] }>({ type: 'export.answers', task_id })
    expect(answerDirectory.items).toEqual([expect.objectContaining({ id: receipt.answer_id })])
    const feedbackPage = await call<import('../../src/shared/types').ExportFeedbackPage>({ type: 'export.feedback', task_id, answer_id: receipt.answer_id })
    expect(feedbackPage.items).toEqual([expect.objectContaining({ feedback_id: expect.any(String) })])
    const modelsAfterPublication = model.exchanges.length

    const panel = () => page.getByRole('dialog', { name: '导出离线材料' })
    const open = async () => {
      await showTaskTools(page)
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
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as any)._invokeHandlers, original = handlers.get('pliuna:request')
      let release!: () => void
      const wait = new Promise<void>(resolve => { release = resolve })
      const gate = (ipcMain as any).previewGate = { entered: false, release }
      handlers.set('pliuna:request', async (event: unknown, input: HostRequest) => {
        if (input.type === 'export.preview' && !gate.entered) { gate.entered = true; await wait; handlers.set('pliuna:request', original) }
        return original(event, input)
      })
    })
    await open(); await inspect('完整性检查通过'); await prepare()
    await expect.poll(() => app!.evaluate(({ ipcMain }) => (ipcMain as any).previewGate.entered)).toBe(true)
    await expect(panel().getByRole('button', { name: '选择位置并保存 HTML' })).toBeDisabled()
    await expect(panel().locator('iframe')).toHaveCount(0)
    await app.evaluate(({ ipcMain }) => (ipcMain as any).previewGate.release())
    await expect(preview().getByRole('heading', { name: 'Original explanation' })).toBeVisible()
    await expect(preview().getByRole('cell', { name: '12 cm', exact: true })).toBeVisible()
    await expect(preview().locator('math mfrac')).toHaveCount(1)
    await expect(preview().getByRole('img', { name: 'Offline diagram' })).toHaveJSProperty('naturalWidth', 1)
    expect(model.exchanges).toHaveLength(modelsAfterPublication)
    const original = (await jobs())[0]!

    await materialRequest(page, task_id, revise, [], { document_id, version })
    expect((await directory()).materials[0]!.version).not.toBe(version)
    await writeFile(targetFile, 'PREEXISTING_FILE')
    await app.evaluate(({ dialog }) => {
      dialog.showSaveDialog = async () => ({ canceled: true, filePath: '' })
      dialog.showMessageBox = async () => { throw Error('Unexpected second confirmation') }
    })
    await save()
    await expect(panel().getByRole('button', { name: '选择位置并保存 HTML' })).toBeEnabled()
    expect(await readFile(targetFile, 'utf8')).toBe('PREEXISTING_FILE')
    expect((await jobs()).find(job => job.id === original.id)?.phase).toBe('preview')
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
    await open()
    await panel().getByText('可选：附带已提交作答（已选 0 份）', { exact: true }).click()
    const answerBox = panel().getByRole('checkbox', { name: new RegExp(receipt.answer_id.slice(0, 8)) })
    const feedbackBox = panel().getByRole('radio', { name: /PRIVATE_CONFIRMED_FEEDBACK/ })
    await expect(answerBox).not.toBeChecked()
    await expect(feedbackBox).toHaveCount(0)
    await answerBox.check(); await feedbackBox.check(); await prepare()
    await expect(preview().getByText('Find the value of y.')).toBeVisible()
    await expect(preview().getByText('Find the value of x.')).toBeVisible()
    await expect(preview().getByText('PRIVATE_SUBMITTED_RESPONSE')).toBeVisible()
    await expect(preview().getByText('PRIVATE_CONFIRMED_FEEDBACK')).toBeVisible()
    await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, answersFile)
    await save()
    await expect(panel().getByRole('status').filter({ hasText: '导出状态：saved' })).toBeVisible()
    const answersHtml = await readFile(answersFile, 'utf8')
    expect(answersHtml).toContain('Find the value of x.')
    expect(answersHtml).toContain('PRIVATE_CONFIRMED_FEEDBACK')
    expect(answersHtml).not.toMatch(/PRIVATE_UNSUBMITTED_DRAFT|PRIVATE_RUBRIC|PRIVATE_SOLUTION/)
    await panel().getByRole('button', { name: '关闭导出' }).click()
    await openWorkspaceTab(page, '学习')
    await page.getByLabel('历史题面', { exact: true }).selectOption(String(question.question_revision))
    await page.getByRole('button', { name: '导出这份反馈', exact: true }).click()
    await expect(feedbackBox).toBeChecked()
    await expect(feedbackBox).toHaveAccessibleName(new RegExp(feedbackPage.items[0]!.feedback_id.slice(0, 8)))
    await panel().getByRole('button', { name: '关闭导出' }).click()
    const begin = async () => (await call<{ reservation: { token: string } }>({ type: 'maintenance.begin' })).reservation.token
    const point = (await call<{ active: { id: string; database_sha256: string } }>({ type: 'maintenance.create', token: await begin(), inputs_saved: true, replace_id: null })).active

    await open(); await prepare()
    await expect(preview().getByRole('heading', { name: 'Revised explanation' })).toBeVisible()
    await expect(preview().getByRole('heading', { name: 'Restricted explanation' })).toBeVisible()
    const withdrawn = (await jobs())[0]!
    await call({ type: 'material.delete', task_id, resource_id: (await library()).items.find(item => item.operation_id === import_ids[1])!.resource.id, confirm: true })
    await expect(panel().getByRole('alert')).toContainText('EXPORT_SOURCE_CHANGED')
    await expect(panel().locator('iframe')).toHaveCount(0)
    await expect(panel().getByRole('button', { name: '选择位置并保存 HTML' })).toBeDisabled()
    await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, withdrawnFile)
    expect(await request({ type: 'export.save', task_id, operation_id: withdrawn.id, partial: false })).toMatchObject({ ok: false, error: { code: 'EXPORT_SOURCE_CHANGED' } })
    await expect(readFile(withdrawnFile)).rejects.toMatchObject({ code: 'ENOENT' })
    await panel().getByRole('button', { name: '取消并释放本次快照' }).click()
    await inspect('存在遗漏，完整导出受阻')
    await expect(panel().getByText(/LEARNING_BLOCK_UNAVAILABLE/)).toBeVisible()
    await prepare()
    await expect(preview().getByRole('heading', { name: 'Revised explanation' })).toBeVisible()
    await expect(preview().getByText('RESTRICTED_BLOCK', { exact: false })).toHaveCount(0)
    await expect(panel().getByRole('button', { name: '保存部分 HTML（含遗漏提示）' })).toBeEnabled()
    const interrupted = (await jobs())[0]!
    await app.close(); app = await launchExportApp(root); page = await app.firstWindow()
    await expect.poll(jobs).toEqual(expect.arrayContaining([expect.objectContaining({ id: original.id, phase: 'saved' }), expect.objectContaining({ id: interrupted.id, phase: 'interrupted' })]))
    await call({ type: 'export.cancel', task_id, operation_id: interrupted.id })
    await oldUnavailable()
    const later = await call<{ task: { id: string } }>({ type: 'task.create', title: 'Created after the recovery point' })
    await call({ type: 'maintenance.restore', token: await begin(), point_id: point.id, database_sha256: point.database_sha256, inputs_saved: true, confirm_replace_newer_data: true })
    expect((await call<{ id: string }[]>({ type: 'host.tasks' })).map(task => task.id)).not.toContain(later.task.id)
    await oldUnavailable()
    expect(await call({ type: 'host.learning.practice', task_id, action: 'receipt', question, intent_key })).toMatchObject({ answer_id: receipt.answer_id })
    expect(await call<LearningFragment>({ type: 'host.learning.fragment', task_id, material_id: document_id, version })).toEqual(fragment)
    const restoredJob = await call<{ id: string }>({ type: 'export.prepare', task_id, answer_ids: [], material_selection: [{ document_id, version }] })
    const restoredKey = { task_id, operation_id: restoredJob.id }
    await expect.poll(async () => (await call<{ phase: string }>({ type: 'export.status', ...restoredKey })).phase).toBe('preview')
    const restored = await call<{ html: string }>({ type: 'export.preview', ...restoredKey })
    expect(restored.html).toContain('Original explanation')
    expect(restored.html).not.toMatch(/V1_FORBIDDEN_BODY|Revised explanation/)
    await info.attach('material-restore-identities', { contentType: 'application/json', body: JSON.stringify({ point: point.id, old: old.document_id, document_id, version, answer: receipt.answer_id, export: restoredJob.id }) })
  } finally {
    await app?.close().catch(() => {}); await model.close(); await rm(root, { recursive: true, force: true })
  }
})

test('keeps a frozen version readable when only a later revision used the withdrawn source', async () => {
  const first = 'Publish the independent draft', revise = 'Replace the paragraph with one based on the source'
  let target: { documentId: string; version: string; blockId: string }
  const model = await modelServer(({ body }, response) => {
    const last = body.messages.at(-1)
    if (last.tool_call_id === 'list-inputs') {
      const { material_key } = JSON.parse(last.content).data.items[0]
      return toolStream(response, 'read_request_material', { material_key }, '', 'read-source')
    }
    if (last.tool_call_id === 'read-source') {
      const { source_key } = JSON.parse(last.content).data
      return toolStream(response, 'content_submit', { documentId: target.documentId, version: target.version,
        edits: [{ type: 'replace', blockId: target.blockId, body: { kind: 'markdown', text: `NEW_SOURCED_TEXT [[${source_key}]]`, source_keys: [source_key] } }] }, '', 'edit-doc')
    }
    if (last.tool_call_id === 'publish-doc') return toolStream(response, 'finish_work', {})
    if (last.role === 'tool') return textStream(response, '')
    const goal = body.messages.findLast((item: { role: string; content?: string }) => item.role === 'user' && [first, revise].includes(item.content ?? ''))?.content
    if (goal === first) return toolStream(response, 'publish_learning_material', { title: 'Independent material', blocks: [{ kind: 'markdown', text: 'OLD_INDEPENDENT_TEXT' }] }, '', 'publish-doc')
    if (goal === revise) return toolStream(response, 'list_request_materials', {}, '', 'list-inputs')
    textStream(response, '')
  })
  const root = await mkdtemp(join(tmpdir(), 'pliuna-material-export-historical-'))
  let app: ElectronApplication | undefined
  try {
    app = await launchExportApp(root)
    const page = await app.firstWindow(), { call, request } = exportClient(() => page)
    const task_id = await createExportTask(page, model.url)
    const directory = () => call<LearningMaterialPage>({ type: 'host.learning.materials', task_id })
    const library = () => call<{ items: { operation_id: string; state: string; resource: { id: string } }[] }>({ type: 'material.list', task_id })
    await materialRequest(page, task_id, first, [])
    const { document_id, version } = (await directory()).materials[0]!
    const fragment = () => call<LearningFragment>({ type: 'host.learning.fragment', task_id, material_id: document_id })
    target = { documentId: document_id, version, blockId: (await fragment()).blocks[0]!.id }
    const job = await call<{ id: string }>({ type: 'export.prepare', task_id, answer_ids: [], material_selection: [{ document_id, version }] })
    const jobRequest = { task_id, operation_id: job.id }
    await expect.poll(async () => (await call<{ phase: string }>({ type: 'export.status', ...jobRequest })).phase).toBe('preview')

    const text = await call<{ items: { operation_id: string }[] }>({ type: 'material.text', task_id, display_name: 'New source', text: 'Only the new version uses this source.' })
    const operation = text.items[0]!.operation_id
    const imported = async () => (await library()).items.find(item => item.operation_id === operation)
    await expect.poll(async () => (await imported())?.state).toBe('success')
    await materialRequest(page, task_id, revise, [operation], { document_id, version })
    expect((await fragment()).blocks[0]!.fallback).toContain('NEW_SOURCED_TEXT')
    await call({ type: 'material.delete', task_id, resource_id: (await imported())!.resource.id, confirm: true })
    expect(await request({ type: 'host.learning.fragment', task_id, material_id: document_id })).toMatchObject({ ok: false, error: { code: 'LEARNING_SOURCE_UNAVAILABLE' } })
    const preview = await call<{ html: string }>({ type: 'export.preview', ...jobRequest })
    expect(preview.html).toContain('OLD_INDEPENDENT_TEXT')
    expect(preview.html).not.toContain('NEW_SOURCED_TEXT')
    const targetFile = join(root, 'independent.html')
    await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, targetFile)
    expect(await call({ type: 'export.save', ...jobRequest, partial: false })).toMatchObject({ phase: 'saved' })
    expect(await readFile(targetFile, 'utf8')).toContain('OLD_INDEPENDENT_TEXT')
  } finally {
    await app?.close().catch(() => {}); await model.close(); await rm(root, { recursive: true, force: true })
  }
})

function largePng(value: number) {
  const png = pngBytes(), text = Buffer.alloc(4 * 1024 * 1024 + 256 * 1024, value)
  text.write('Comment\0')
  const chunkBody = Buffer.concat([Buffer.from('tEXt'), text]), length = Buffer.alloc(4), checksum = Buffer.alloc(4)
  length.writeUInt32BE(text.length); checksum.writeUInt32BE(crc32(chunkBody))
  return Buffer.concat([png.subarray(0, -12), length, chunkBody, checksum, png.subarray(-12)])
}

test('reports oversized and unsupported images and saves their text alternatives', async () => {
  const images = [
    { name: 'first.png', body: largePng(65), fallback: 'First image description.' },
    { name: 'second.png', body: largePng(66), fallback: 'Second image description.' },
    { name: 'small.gif', body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'), fallback: 'GIF description.' },
    { name: 'small.webp', body: Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64'), fallback: 'WebP description.' },
  ]
  const model = await modelServer(({ body }, response) => {
    const last = body.messages.at(-1)
    if (last.tool_call_id === 'list-inputs') {
      const items = JSON.parse(last.content).data.items as { display_name: string; material_key: string }[]
      return toolStream(response, 'publish_learning_material', { title: 'Material with images', blocks: [
        { kind: 'markdown', text: 'The explanation remains exportable.' },
        ...images.map(({ name, fallback }) => ({ kind: 'image', label: name, fallback, material_key: items.find(item => item.display_name === name)!.material_key })),
      ] }, '', 'publish-doc')
    }
    if (last.tool_call_id === 'publish-doc') return toolStream(response, 'finish_work', {})
    if (last.role === 'user') return toolStream(response, 'list_request_materials', {}, '', 'list-inputs')
    textStream(response, '')
  })
  const root = await mkdtemp(join(tmpdir(), 'pliuna-material-export-fallbacks-'))
  let app: ElectronApplication | undefined
  try {
    const files = await Promise.all(images.map(async image => { const file = join(root, image.name); await writeFile(file, image.body); return file }))
    app = await launchExportApp(root)
    const page = await app.firstWindow(), { call } = exportClient(() => page)
    const task_id = await createExportTask(page, model.url)
    await app.evaluate(({ dialog }, filePaths) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths }) }, files)
    const pick = await call<{ items: { operation_id: string }[] }>({ type: 'material.pick', task_id })
    const importIds = pick.items.map(item => item.operation_id)
    await expect.poll(async () => (await call<{ items: { operation_id: string; state: string }[] }>({ type: 'material.list', task_id })).items
      .filter(item => importIds.includes(item.operation_id) && item.state === 'success').length).toBe(4)
    await materialRequest(page, task_id, 'Publish a note with the selected images', importIds)
    const { document_id } = (await call<LearningMaterialPage>({ type: 'host.learning.materials', task_id })).materials[0]!
    const live = await call<LearningFragment>({ type: 'host.learning.fragment', task_id, material_id: document_id })
    expect(live.blocks.filter(block => block.kind === 'image' && block.available)).toHaveLength(4)

    await showTaskTools(page)
    await page.getByRole('button', { name: '导出内容', exact: true }).click()
    const panel = page.getByRole('dialog', { name: '导出离线材料' })
    await expect(panel.getByRole('checkbox', { name: 'Material with images' })).toBeChecked()
    await panel.getByRole('button', { name: '检查当前导出选择' }).click()
    await expect(panel.getByRole('status').filter({ hasText: /存在遗漏.*4 项诊断/ })).toBeVisible()
    await expect(panel.getByText(/LEARNING_IMAGE_SIZE_LIMIT/)).toHaveCount(2)
    await expect(panel.getByText(/LEARNING_IMAGE_FORMAT_UNSUPPORTED/)).toHaveCount(2)
    await panel.getByRole('button', { name: '固定快照并预览' }).click()
    const preview = page.frameLocator('iframe[title="固定快照离线预览"]')
    for (const { fallback } of images) await expect(preview.getByText(fallback)).toBeVisible()
    await expect(preview.getByRole('img')).toHaveCount(0)
    const save = panel.getByRole('button', { name: '保存部分 HTML（含遗漏提示）' })
    await expect(save).toBeEnabled()
    const targetFile = join(root, 'fallbacks.html')
    await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, targetFile)
    await save.click()
    await expect(panel.getByRole('status').filter({ hasText: '导出状态：saved' })).toBeVisible()
    const html = await readFile(targetFile, 'utf8')
    expect(html).toContain('The explanation remains exportable.')
    expect(html).toContain('部分导出 · 遗漏清单')
    for (const { fallback } of images) expect(html).toContain(fallback)
  } finally {
    await app?.close().catch(() => {}); await model.close(); await rm(root, { recursive: true, force: true })
  }
})

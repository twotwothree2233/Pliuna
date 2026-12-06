import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HostRequest, HostResponse, Snapshot } from '../../src/shared/types'
import type { PracticeReceipt, PracticeState } from '../../src/shared/learning-practice'
import type { LearningMaterialPage, MaterialQuestion } from '../../src/shared/learning-presentation'
import { modelServer, toolStream, textStream } from '../helpers/model-server'

test('keeps published learning material in the center across desktop and two Web clients', async ({}, info) => {
  test.setTimeout(90000)
  const started = performance.now()
  const root = await mkdtemp(join(tmpdir(), 'pliuna-material-workspace-'))
  const port = await new Promise<number>((resolve, reject) => {
    const server = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number }
      server.close(error => error ? reject(error) : resolve(address.port))
    })
  })
  const origin = `http://127.0.0.1:${port}`
  let release!: () => void
  let revision: { document_id: string; version: string; block_id: string } | undefined
  let applyRevision!: () => void
  const revisionGate = new Promise<void>(resolve => { applyRevision = resolve })
  let relatedRead = false
  let feedbackCalls = 0
  const materialReads: string[] = []
  const observedScopes = new Map<string, string[]>()
  const initial = new Promise<void>(resolve => { release = resolve })
  const upstream = await modelServer(async ({ body }, response) => {
    let input = body.messages.at(-1)?.content as string
    const exercise = body.messages.find((item: { content?: string }) => item.content?.startsWith('{"original_question"'))?.content
    if (exercise) {
      feedbackCalls++
      const answer = JSON.parse(exercise)
      if (body.messages.at(-1)?.tool_call_id === 'practice-feedback') return textStream(response, '')
      if (answer.submission === 'not_submitted') return toolStream(response, 'await_learning_answer', {}, '', 'wait-exact-answer')
      return toolStream(response, 'deliver_learning_reply', { delivery: 'practice_feedback', text: answer.original_question.question.startsWith('Which') ? 'Feedback stays with the original scale.' : 'Your interpretation uses the right comparison.' }, '', 'practice-feedback')
    }
    const prep = body.messages.find((item: { content?: string }) => item.content?.startsWith('{"learning_target"'))?.content
    if (prep && JSON.parse(prep).learning_target === 'hint') return body.messages.at(-1)?.tool_call_id === 'help-candidate' ? textStream(response, '')
      : toolStream(response, 'deliver_learning_reply', { delivery: 'candidate', text: 'Look at one interval at a time.' }, '', 'help-candidate')
    const goal = body.messages.findLast((message: { role: string }) => message.role === 'user')?.content
    if (['First', 'Selected source', '{"learning_goal":null}'].includes(goal) && (body.messages.at(-1)?.role === 'user' ||
      ['list-learning-library', 'read-learning-library'].includes(body.messages.at(-1)?.tool_call_id))) {
      const last = body.messages.at(-1)
      if (last.role === 'user') return toolStream(response, 'list_request_materials', {}, '', 'list-learning-library')
      const receipt = JSON.parse(input)
      expect(receipt.status).toBe('ok')
      if (receipt.data.items) {
        const items = receipt.data.items as { material_key: string; display_name: string }[]
        observedScopes.set(goal, items.map(item => item.display_name).sort())
        const chosen = items.find(item => item.display_name === (goal === 'Selected source' ? 'Second source' : 'Scale notes'))!
        return toolStream(response, 'read_request_material', { material_key: chosen.material_key }, '', 'read-learning-library')
      }
      materialReads.push(receipt.data.text)
      input = goal === '{"learning_goal":null}' ? 'From sources' : goal
    }
    if (input === 'Which example did you mean?') return toolStream(response, 'deliver_learning_reply', { delivery: 'clarification', text: `## Which example?\n\nDo you mean the first or the second example? ${'I can revise either example and preserve the other. '.repeat(5)}The originals are still available.` })
    if (input === 'I do not understand this' && revision) {
      expect(body.messages.some((message: { content?: string }) => message.content?.includes(JSON.stringify(revision)))).toBe(true)
      return toolStream(response, 'deliver_learning_reply', { delivery: 'clarification', text: 'Should I explain here or replace the selected paragraph?', wait_for_answer: true }, '', 'clarification')
    }
    if (revision && body.messages.at(-1)?.tool_call_id === 'clarification') {
      expect(body.tools?.map((tool: { function: { name: string } }) => tool.function.name)).toContain('content_submit')
      expect(body.tools?.map((tool: { function: { name: string } }) => tool.function.name)).not.toContain('plan_learning_delivery')
      return toolStream(response, 'read_learning_clarification', { clarification_id: JSON.parse(input).data.clarification_id }, '', 'exact-answer')
    }
    if (revision && body.messages.at(-1)?.tool_call_id === 'exact-answer') {
      expect(JSON.parse(input).data.answer.text).toBe('Replace that paragraph in the material')
      return toolStream(response, 'content_read', { documentId: revision.document_id, version: revision.version, blockId: revision.block_id }, '', 'read-revision')
    }
    if (revision && ['read-revision', 'commit-revision'].includes(body.messages.at(-1)?.tool_call_id)) {
      const { data } = JSON.parse(input)
      if (data.state === 'committed') return textStream(response, '')
      expect(data.source.blockId).toBe(revision.block_id); relatedRead = true
      await revisionGate
      return toolStream(response, 'content_submit', { documentId: revision.document_id, version: revision.version,
        edits: [{ type: 'replace', blockId: revision.block_id, body: '## Clarified in place\n\nThe new explanation uses $8/20$.' }] }, '', 'commit-revision')
    }
    if (input === 'Publish two receipt targets') return toolStream(response, 'publish_learning_pages', { pages: [
      { slot: 'receipt-one', title: 'First receipt target', body_markdown: 'The first confirmed page.' },
      { slot: 'receipt-two', title: 'Second receipt target', body_markdown: 'The second confirmed page.' },
    ] }, '', 'publish-two')
    if (input === 'Second') return toolStream(response, 'plan_learning_material', { title: 'Second', units: ['Start', 'Continue'] }, '', 'second-plan')
    if (body.messages.at(-1)?.tool_call_id === 'second-plan') return toolStream(response, 'publish_learning_unit', { unit: 2, text: '## Published Second\n\nThe word failed is part of this lesson.' }, '', 'second-unit')
    if (body.messages.at(-1)?.tool_call_id === 'second-unit') return toolStream(response, 'publish_learning_unit', { unit: 1, text: 'Read the origin first.' }, '', 'first-unit')
    if (body.messages.at(-1)?.tool_call_id === 'first-unit') return toolStream(response, 'deliver_learning_reply', { delivery: 'new_material', title: 'Companion', text: 'A separate reference for these scales.' }, '', 'companion')
    if (body.messages.at(-1)?.role === 'tool' && body.messages.at(-1)?.tool_call_id !== 'read-learning-library') return textStream(response, '')
    if (input === 'First') await initial
    if (input === 'Failure') { response.writeHead(401).end(); return }
    toolStream(response, 'deliver_learning_reply', {
      ...(input === 'First' ? { blocks: [
        { kind: 'markdown', text: '## Published First\n\nThe word failed is part of this lesson.' },
        { kind: 'markdown', text: '## Continue reading\n\nThis chapter stays in place.' },
        { kind: 'exercise', label: 'Scale check', question: 'Which interval is wider?', choices: ['The first', 'The second'], reveal: 'after_submit', solution: 'RULED_LINE_PRIVATE_SOLUTION' },
        { kind: 'exercise', label: 'Reasoning check', question: 'Explain how to compare two scales.', solution: 'REASONING_PRIVATE_SOLUTION' },
      ] } : {}),
      title: input, delivery: input === 'Sidebar' ? 'sidebar' : 'new_material', ...(input === 'First' ? {} : { text: input === 'Sidebar' ? 'AUTHORIZED_SIDEBAR' : `## Published ${input}\n\nThe word failed is part of this lesson.` }),
    }, 'DRAFT_NEVER_VISIBLE')
  })
  const model = 'material-workspace-fixture'
  let app: ElectronApplication | undefined
  const env = { ...process.env }
  for (const name of ['PLIUNA', 'TRELLIS']) {
    delete env[`${name}_ENABLE_LEARNING_HARNESS`]
    delete env[`${name}_ENABLE_LEARNING_MATERIAL_WORKSPACE`]
    delete env[`${name}_TEST_RUNNER`]
  }
  const launch = () => electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: {
    ...env,
    PLIUNA_TEST_DATA: root, PLIUNA_WEB: 'desktop', PLIUNA_WEB_PORT: String(port), ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '',
  } })
  const unpack = <T>(response: HostResponse) => { if (!response.ok) throw Error(response.error.code); return response.data as T }
  const web = (input: HostRequest) => fetch(`${origin}/_pliuna/request`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(input) }).then(response => response.json() as Promise<HostResponse>)
  try {
    app = await launch()
    const desktop = await app.firstWindow()
    await desktop.setViewportSize({ width: 1360, height: 880 })
    const client = async () => {
      const ready = app!.waitForEvent('window')
      await app!.evaluate(({ BrowserWindow }, url) => {
        const window = new BrowserWindow({ show: false, width: 1200, height: 820, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } })
        void window.loadURL(url)
      }, origin)
      return ready
    }
    const webA = await client(), webB = await client()
    const transport = async <T>(input: HostRequest, page = desktop) => unpack<T>(await page.evaluate(r => window.pliuna.request(r), input))
    const configure = (page = desktop) => transport({ type: 'model.configure', configuration: { id: model, base_url: upstream.url, wire_model_id: model, compatibility_profile: 'chat-max-tokens', context_tokens: 48000, max_output_tokens: 1800 }, api_key: 'isolated', confirm_memory_only: true }, page)
    await configure()
    await desktop.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await desktop.getByLabel('任务名称').fill('Formal material acceptance')
    await desktop.getByRole('button', { name: '创建任务', exact: true }).click()
    const task_id = (await transport<{ id: string }[]>({ type: 'host.tasks' }))[0]!.id
    const main = desktop.getByRole('main'), right = desktop.locator('#pane-right'), field = right.locator('textarea#message')
    await expect(field).toBeFocused()
    await expect(main.locator('textarea')).toHaveCount(0)
    await expect(main.locator('[data-material-id]')).toHaveCount(0)
    await desktop.getByRole('tab', { name: '材料', exact: true }).click()
    await main.getByRole('button', {name: '粘贴文本'}).click()
    await main.getByLabel('材料名称').fill('Scale notes')
    await main.getByLabel('添加为材料的文本').fill('A reference interval contains eight divisions.')
    await main.getByRole('button', {name: '将文本保存为材料'}).click()
    await expect(main.getByLabel('添加为材料的文本')).toBeHidden()
    const imported = await transport<{ items: { operation_id: string }[] }>({ type: 'material.text', task_id, display_name: 'Second source', text: 'The second scale uses a different origin.' }, webA)
    const library = () => transport<{ items: { display_name: string; state: string; resource: { id: string } }[] }>({ type: 'material.list', task_id }, webB)
    await expect.poll(async () => (await library()).items.filter(item => item.state === 'success').map(item => item.display_name).sort()).toEqual(['Scale notes','Second source'])
    const other = await transport<{ task: { id: string } }>({ type: 'task.create', title: 'Other material library' }, webB)
    await transport({ type: 'material.text', task_id: other.task.id, display_name: 'Other task material', text: 'This material is out of scope.' }, webB)
    await expect(right.getByRole('button', { name: '从资料开始' })).toBeEnabled()
    await field.fill('First'); await right.getByRole('button', { name: '发送消息' }).click()
    const materialQuery = { type: 'host.learning.materials', task_id } as const
    await expect.poll(async () => (await transport<LearningMaterialPage>(materialQuery)).materials.length).toBe(0)
    const make = (text: string, delivery: 'material' | 'sidebar' = 'material'): Extract<HostRequest, { type: 'request.submit' }> => ({ type: 'request.submit', task_id, request_key: randomUUID(), text, model_config_id: model, resource_ids: [], import_ids: [], learning_workspace: { delivery } })
    const later = make('Second'), fail = make('Failure')
    const [accepted, failed] = await Promise.all([transport<{ request_id: string }>(later, webA), transport<{ request_id: string }>(fail, webB)])
    const status = (request_id: string) => transport<{ run_state: string }>({ type: 'request.status', task_id, request_id })
    await expect.poll(async () => (await status(accepted.request_id)).run_state).toBe('completed')
    await expect.poll(async () => (await status(failed.request_id)).run_state).toBe('failed')
    await expect(main.getByRole('heading', { name: 'Published Second' })).toBeVisible()
    const materialLink = (title: string) => right.getByRole('article', { name: '学习材料回执' }).getByRole('button', { name: title, exact: true })
    await expect(right.getByRole('article', { name: '学习材料回执' })).toHaveCount(2)
    await expect(materialLink('Second')).toHaveCount(1)
    await expect(materialLink('Companion')).toHaveCount(1)
    const receipts = (await transport<LearningMaterialPage>(materialQuery)).materials
    for (const title of ['Second', 'Companion']) {
      const document = receipts.find(item => item.title === title)!
      await materialLink(title).click()
      await expect(main.locator(`[data-material-id="${document.document_id}"]`)).toBeFocused()
    }
    await expect(right.getByText('The word failed is part of this lesson.')).toHaveCount(0)
    release()
    await expect(main.getByRole('heading', { name: 'Published First' })).toBeVisible()
    expect(observedScopes.get('First')).toEqual(['Scale notes', 'Second source'])
    expect(materialReads).toEqual(['A reference interval contains eight divisions.'])
    await expect(desktop.getByText('DRAFT_NEVER_VISIBLE')).toHaveCount(0)
    await expect(right.locator('.agent-activity-strip, .agent-state-footer, .agent-tabs')).toHaveCount(0)
    const options = desktop.getByRole('dialog', { name: '回复选项' })
    await right.getByRole('button', { name: '回复选项' }).click()
    await options.getByRole('checkbox', { name: '仅本次在右栏回复' }).check()
    await options.getByRole('button', { name: '完成', exact: true }).click()
    await field.fill('Sidebar'); await right.getByRole('button', { name: '发送消息' }).click()
    await expect(right.getByRole('article', { name: 'Agent 回复' }).getByText('AUTHORIZED_SIDEBAR')).toBeVisible()
    await expect(main.getByText('AUTHORIZED_SIDEBAR')).toHaveCount(0)
    await right.getByRole('button', { name: '回复选项' }).click()
    await expect(options.getByRole('checkbox', { name: '仅本次在右栏回复' })).not.toBeChecked()
    await options.getByRole('button', { name: '完成', exact: true }).click()
    const firstDocument = (await transport<LearningMaterialPage>(materialQuery)).materials.find(item => item.title === 'First')!
    revision = { document_id: firstDocument.document_id, version: firstDocument.version, block_id: 'block-1' }
    const article = main.locator(`[data-material-id="${revision.document_id}"]`), block = article.locator('[data-learning-block="block-1"]')
    await expect(article.getByRole('heading', { name: 'Continue reading' })).toBeVisible()
    const directory = article.getByRole('navigation', { name: '章节目录' }).getByRole('combobox')
    await directory.selectOption('block-2')
    await expect(article.locator('[data-learning-block="block-2"]')).toBeFocused()
    const ambiguous = await transport<{ request_id: string }>(make('Which example did you mean?'), webA)
    await expect.poll(async () => (await status(ambiguous.request_id)).run_state).toBe('completed')
    const clarification = right.getByRole('article', { name: 'Agent 需要确认' })
    await expect(clarification).toContainText('Do you mean the first or the second example?')
    await expect(clarification).not.toContainText('## Which example?')
    const fullClarification = clarification.getByText('The originals are still available.', { exact: false })
    await expect(fullClarification).toBeHidden()
    await clarification.getByText('查看完整澄清', { exact: true }).click()
    await expect(fullClarification).toBeVisible()
    await expect(clarification.getByRole('heading', { name: 'Which example?' })).toBeVisible()
    expect((await transport<LearningMaterialPage>(materialQuery)).materials).toHaveLength(3)
    const stable = await block.getAttribute('id')
    await block.getByRole('button', { name: '追问：Published First' }).click()
    await expect(field).toBeFocused()
    await expect(right.getByText('追问：Published First', { exact: true })).toBeVisible()
    await field.fill('I do not understand this'); await right.getByRole('button', { name: '发送消息' }).click()
    const destinationQuestion = 'Should I explain here or replace the selected paragraph?'
    const destinationCard = right.getByRole('article', { name: 'Agent 需要确认' }).filter({ hasText: destinationQuestion })
    await expect(destinationCard).toBeVisible()
    await expect(main.getByText(destinationQuestion)).toHaveCount(0)
    await expect(block.getByRole('heading', { name: 'Published First' })).toBeVisible()
    await destinationCard.getByRole('button', { name: '回答此问题' }).click()
    await expect(field).toBeFocused()
    await field.fill('Replace that paragraph in the material'); await right.getByRole('button', { name: '发送消息' }).click()
    await expect.poll(() => relatedRead).toBe(true)
    await directory.selectOption('block-2')
    const unchanged = article.locator('[data-learning-block="block-2"]')
    const top = await unchanged.evaluate(node => node.getBoundingClientRect().top)
    applyRevision()
    await expect(block.getByRole('heading', { name: 'Clarified in place' })).toBeVisible()
    await expect(unchanged).toBeFocused()
    expect(Math.abs(await unchanged.evaluate(node => node.getBoundingClientRect().top) - top)).toBeLessThan(3)
    await expect(block).toHaveAttribute('id', stable!)
    await expect(article.getByRole('heading', { name: 'Continue reading' })).toBeVisible()
    await expect(right.getByText('The new explanation uses', { exact: false })).toHaveCount(0)
    await desktop.setViewportSize({ width: 760, height: 760 })
    await desktop.locator('.workspace-mobile-nav').getByRole('button', { name: /Agent/ }).click()
    await expect(field).toBeVisible()
    const send = right.getByRole('button', { name: '从资料开始' })
    await expect(send).toBeInViewport({ ratio: 1 })
    expect(await send.evaluate(button => {
      const bounds = button.getBoundingClientRect(), composer = button.closest('form')!.getBoundingClientRect()
      return bounds.top >= composer.top && bounds.bottom <= composer.bottom && bounds.right <= composer.right
    })).toBe(true)
    await expect(materialLink('First')).toHaveCount(1)
    await materialLink('First').click()
    await expect(article).toBeFocused()
    await desktop.setViewportSize({ width: 1360, height: 880 })
    await transport(make('Publish two receipt targets'), webA)
    const pageReceipts = right.getByRole('article', { name: '发布回执' }).getByRole('button', { name: '查看已发布内容' })
    await expect(pageReceipts).toHaveCount(2)
    await pageReceipts.nth(0).click()
    await expect(main.getByText('The first confirmed page.')).toBeVisible()
    await pageReceipts.nth(1).click()
    await expect(main.getByText('The second confirmed page.')).toBeVisible()
    const explicit = await transport<{ request_id: string }>({ ...make('Selected source'), import_ids: [imported.items[0]!.operation_id] }, webA)
    await expect.poll(async () => (await status(explicit.request_id)).run_state).toBe('completed')
    expect(observedScopes.get('Selected source')).toEqual(['Second source'])
    expect(materialReads.at(-1)).toBe('The second scale uses a different origin.')
    const removed = (await library()).items.find(item => item.display_name === 'Second source')!
    await transport({ type: 'material.delete', task_id, resource_id: removed.resource.id, confirm: true }, webB)
    await right.getByRole('button', { name: '从资料开始' }).click()
    await expect(main.getByRole('heading', { name: 'Published From sources' })).toBeVisible()
    expect(observedScopes.get('{"learning_goal":null}')).toEqual(['Scale notes'])
    const choice: MaterialQuestion = { document_id: firstDocument.document_id, block_id: 'block-3', question_revision: 1 }
    const free = { ...choice, block_id: 'block-4' }
    const practice = (question: MaterialQuestion, page = desktop) => transport<PracticeState>({ type: 'host.learning.practice', task_id, question, action: 'view' }, page)
    const choiceRegion = main.getByRole('region', { name: 'Scale check' })
    const freeRegion = main.getByRole('region', { name: 'Reasoning check' })
    await choiceRegion.getByRole('radio', { name: 'The second' }).check()
    await choiceRegion.getByRole('button', { name: '保存选择' }).click()
    await expect.poll(async () => (await practice(choice, webA)).draft?.response).toEqual({ choice: 1 })
    expect((await practice(choice, webA)).attempts).toHaveLength(0)
    await choiceRegion.getByText('题目帮助').click()
    await expect(choiceRegion.getByRole('button', { name: /看解法/ })).toBeDisabled()
    await choiceRegion.getByRole('button', { name: '看提示' }).click()
    await expect(choiceRegion.getByText('Look at one interval at a time.')).toBeVisible()
    await expect(desktop.getByText('RULED_LINE_PRIVATE_SOLUTION')).toHaveCount(0)
    await freeRegion.getByRole('button', { name: '自由作答' }).click()
    const answerPanel = right.getByRole('region', { name: '自由作答' })
    await answerPanel.getByRole('textbox', { name: '自由作答' }).fill('I compare one marked interval on each scale.')
    await answerPanel.getByRole('button', { name: '保存草稿' }).click()
    await expect.poll(async () => (await practice(free, webB)).draft?.response).toEqual({ text: 'I compare one marked interval on each scale.' })
    await answerPanel.getByRole('button', { name: '就此求助' }).click()
    await expect(freeRegion.getByText('Your interpretation uses the right comparison.')).toBeVisible()
    await expect(right.getByText('Your interpretation uses the right comparison.')).toHaveCount(0)
    await choiceRegion.getByRole('button', { name: '正式提交' }).click()
    await expect(choiceRegion.getByText('Feedback stays with the original scale.')).toBeVisible()
    const waitingKey = randomUUID()
    const waitingInput: HostRequest = { ...make('Assess the exact answer'), request_key: waitingKey, learning_feedback: { intent_key: waitingKey, material_question: free } }
    const waiting = await transport<{ request_id: string }>(waitingInput, webA)
    await expect.poll(async () => (await status(waiting.request_id)).run_state).toBe('waiting')
    const reviewObject = await transport<{ object_id: string }>({ type: 'host.learning.practice', task_id, question: choice, action: 'review' }, webB)
    const scheduleKey = randomUUID()
    const mixed = await Promise.all([
      transport<{ request_id: string }>(make('Foreground while parked'), webB),
      transport({ type: 'host.learning.practice', task_id, question: free, action: 'help', purpose: 'hint', model_config_id: model, prepare: true }, webA),
      transport({ type: 'host.learning.continuity', task_id, action: 'review.schedule', operation_key: scheduleKey, due_at: 0, label: 'Scale check', object_id: reviewObject.object_id }),
    ])
    await expect.poll(async () => (await status(mixed[0].request_id)).run_state).toBe('completed')
    await expect.poll(async () => (await practice(free, webA)).help?.help.hint?.state).toBe('ready')
    expect((await status(waiting.request_id)).run_state).toBe('waiting')
    await transport({ type: 'host.learning.reading', task_id, action: 'save', anchor: { document_id: free.document_id, block_id: free.block_id } })
    await info.attach('mixed-practice-recovery', { contentType: 'application/json', body: JSON.stringify({ task_id, choice, free, mixed, waiting, scheduleKey, choiceState: await practice(choice), reading: await transport({ type: 'host.learning.reading', task_id, action: 'view' }) }, null, 2) })
    const before = await transport<LearningMaterialPage>(materialQuery)
    await info.attach('material-workspace-receipts', { contentType: 'application/json', body: JSON.stringify({ accepted, failed, before }, null, 2) })
    await app.close(); app = await launch()
    await expect.poll(() => web({ type: 'task.snapshot', task_id }).then(response => unpack<Snapshot>(response).task.id)).toBe(task_id)
    expect(unpack<LearningMaterialPage>(await web(materialQuery))).toEqual(before)
    expect(unpack<{ request_id: string }>(await web(later)).request_id).toBe(accepted.request_id)
    expect(unpack<LearningMaterialPage>(await web(materialQuery))).toEqual(before)
    const restored = await app.firstWindow()
    await configure(restored)
    await restored.getByRole('button', { name: 'Formal material acceptance' }).first().click()
    const reopened = restored.getByRole('main').getByRole('region', { name: 'Reasoning check' })
    await expect(reopened).toBeVisible()
    expect(unpack(await web({ type: 'host.learning.reading', task_id, action: 'view' }))).toMatchObject({ document_id: free.document_id, block_id: free.block_id })
    expect(unpack(await web({ type: 'host.learning.continuity', task_id, action: 'status', operation_key: scheduleKey }))).toMatchObject({ state: 'confirmed' })
    // Simulate loss of the reply by consuming no response for the original operation.
    const original: HostRequest = { type: 'host.learning.practice', task_id, question: free, action: 'submit', intent_key: waitingKey, response: { text: 'I compare one marked interval on each scale.' } }
    const dropReply = async (input: HostRequest) => {
      const dropped = await fetch(`${origin}/_pliuna/request`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
      expect(dropped.ok).toBeTruthy(); await dropped.body?.cancel()
    }
    await dropReply(original)
    const receipt = unpack<PracticeReceipt>(await web({ type: 'host.learning.practice', task_id, question: free, action: 'receipt', intent_key: waitingKey }))
    expect(receipt.response).toEqual(original.response)
    expect(unpack(await web(original))).toEqual(receipt)
    await expect.poll(async () => unpack<PracticeState>(await web({ type: 'host.learning.practice', task_id, question: free, action: 'view' })).attempts.filter(attempt => attempt.kind === 'formal' && attempt.feedback).length).toBe(1)
    await expect(reopened.getByText('Your interpretation uses the right comparison.').last()).toBeVisible()
    const reopenedChoice = restored.getByRole('main').getByRole('region', { name: 'Scale check' })
    await expect(reopenedChoice.getByText('Feedback stays with the original scale.')).toBeVisible()
    await expect(restored.getByText('RULED_LINE_PRIVATE_SOLUTION')).toHaveCount(0)
    const confirmed = { type: 'host.learning.practice', task_id, question: free, action: 'view' } as const
    await dropReply(confirmed)
    const callsBeforeRestart = feedbackCalls
    await app.close(); app = await launch()
    await configure(await app.firstWindow())
    const replay = unpack<PracticeState>(await web(confirmed))
    expect(replay.attempts.filter(attempt => attempt.intent_key === waitingKey)).toEqual([expect.objectContaining({ answer_id: receipt.answer_id, request_id: waiting.request_id, feedback: 'Your interpretation uses the right comparison.' })])
    expect(unpack(await web(waitingInput))).toMatchObject({ request_id: waiting.request_id, run_state: 'completed' })
    expect(feedbackCalls).toBe(callsBeforeRestart)
    await info.attach('reconciled-answer', { contentType: 'application/json', body: JSON.stringify({ receipt, confirmedFeedback: replay.attempts.find(attempt => attempt.intent_key === waitingKey), feedbackCalls, elapsedMs: Math.round(performance.now() - started) }, null, 2) })
  } finally { release(); applyRevision(); await app?.close(); await upstream.close(); await rm(root, { recursive: true, force: true }) }
})

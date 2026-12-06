import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Bundle } from '../../src/shared/contracts.generated'
import type { ChapterManifest, ChapterUpdate } from '../../src/shared/contracts.generated'
import type { HostRequest, Snapshot, TaskMessagePage } from '../../src/shared/types'
import { frame, learningPlanStream, modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { practice, publication } from '../fixtures/learning-harness/baseline-cases'
import { chooseModel } from '../helpers/settings-ui'

test('generated handouts render in Web without editing controls in the reading layout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pliuna-learning-sections-')), model = 'local-learning-sections'
  const draft = '不应出现在 Agent 的正文草稿'
  const supplements = '另做两份独立讲义。'
  let turns = 0, retryTools: string[] = []
  const server = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    if (learningPlanStream(body, response, request => request === '再照前一次来。' ? { mode: 'retry_previous' }
      : request === supplements ? { mode: 'publication', groups: [{ kind: 'page', page_count: 2 }], atomic: true }
      : { mode: 'publication', groups: [{ kind: 'page' }] })) return
    if (body.messages.some((item: { role: string; content: string }) => item.role === 'user' && item.content === supplements)) {
      toolStream(response, 'publish_learning_content', { pages: [
        { slot: 'page/a', title: '第一份补充讲义', body_markdown: '## 第一项补充\n\n第一份讲义结尾。' },
        { slot: 'page/b', title: '第二份补充讲义', body_markdown: '## 第二项补充\n\n第二份讲义正文。' },
      ] }); return
    }
    turns++
    if (turns <= 3) {
      if (turns === 3) retryTools = body.tools?.map((tool: { function: { name: string } }) => tool.function.name) ?? []
      textStream(response, `## ${draft}`); return
    }
    toolStream(response, 'publish_learning_content', { pages: [{ slot: 'page/a', title: '强化学习讲义', body_markdown: [
      '## 探索与利用', '', '1. **探索**不确定的动作。', '2. 利用已有信息。', '',
      String.raw`将估计写成 $Q_t(a)$，并用 \(\alpha\) 表示步长。`, '', '$$', String.raw`\frac{1}{n}\sum_{i=1}^n R_i`, '$$', '',
      ...Array.from({ length: 40 }, (_, i) => `学习示例 ${i + 1}。\n`),
      '## 对比方法', '', '| 方法 | 特点 |', '| --- | --- |', '| UCB | 使用奖励上界 |', '', '```python', 'best = max(values)', '```',
    ].join('\n') }] }, draft)
  })
  let app: ElectronApplication | undefined
  try {
    const executable = process.env.PLIUNA_CANDIDATE_EXECUTABLE
    app = await electron.launch({ executablePath: executable || createRequire(import.meta.url)('electron'), args: executable ? [] : ['.'], env: {
      ...process.env, PLIUNA_ENABLE_LEARNING_HARNESS: '1', PLIUNA_TEST_DATA: root, PLIUNA_WEB: '1', PLIUNA_WEB_PORT: '0', ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '',
    } })
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 960 })
    await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:\d+\//)
    const call = <T = unknown>(input: HostRequest) => page.evaluate(async request => {
      const result = await window.pliuna.request(request)
      if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
      return result.data as T
    }, input)
    await call({ type: 'model.configure', configuration: { id: model, base_url: server.url, wire_model_id: 'synthetic-sections', context_tokens: 32768, max_output_tokens: 4096, compatibility_profile: 'chat-max-tokens' }, api_key: 'isolated', confirm_memory_only: true })
    await page.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await page.getByLabel('任务名称').fill('讲义章节验收')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const task_id = (await call<{ id: string }[]>({ type: 'host.tasks' }))[0]!.id
    const send = (text: string) => call<{ request_id: string }>({ type: 'request.submit', task_id, request_key: randomUUID(), text, model_config_id: model, resource_ids: [], import_ids: [] })
    const status = (request_id: string) => call<{ run_state: string; run_reason: string }>({ type: 'request.status', task_id, request_id })
    const panel = page.locator('#pane-right').getByRole('region', { name: '请求执行', exact: true })
    const original = await send('请把这一课整理进内容区，让我之后能打开查阅。')
    await expect.poll(() => status(original.request_id)).toMatchObject({ run_state: 'blocked', run_reason: 'LEARNING_PUBLICATION_TOOL_REQUIRED' })
    await expect(panel).not.toContainText(draft)
    const retry = await send('再照前一次来。')
    await expect.poll(async () => (await status(retry.request_id)).run_state).toBe('completed')
    expect(retryTools).toContain('publish_learning_content')
    await expect(page.getByRole('heading', { name: '探索与利用', exact: true })).toBeVisible()
    await expect(page.getByRole('listitem').filter({ hasText: '探索不确定的动作。' })).toBeVisible()
    const sheet = page.locator('article.formatted-content').filter({ has: page.getByRole('heading', { name: '探索与利用', exact: true }) })
    await expect(sheet.locator('math:not([display])')).toHaveCount(2)
    await expect(sheet.locator('math[display="block"] mfrac')).toBeVisible()
    const directory = page.getByRole('navigation', { name: '章节目录' }).getByRole('combobox')
    await directory.selectOption({ label: '对比方法' })
    await expect(page.getByRole('heading', { name: '对比方法', exact: true })).toBeInViewport()
    await expect(page.getByRole('cell', { name: '使用奖励上界' })).toBeVisible()
    await expect(page.locator('pre code')).toHaveText('best = max(values)')
    await expect(sheet.locator('pre')).toHaveCSS('white-space', 'pre')
    await expect(panel).toContainText('讲义已发布。请在内容区查看。')
    await expect(panel).not.toContainText('探索不确定的动作。')
    await expect(panel).not.toContainText(draft)
    const messages = await call<TaskMessagePage>({ type: 'host.messages.page', task_id })
    expect(messages.items.filter(item => item.role === 'assistant').map(item => item.text)).toEqual(['讲义已发布。请在内容区查看。'])
    await expect(page.getByText('修改正文', { exact: true })).toHaveCount(0)
    const originalView = (await call<Snapshot>({ type: 'task.snapshot', task_id })).views[0]!
    expect(originalView.chapter_manifest?.chapters.map(chapter => chapter.title)).toContain('探索与利用')
    expect(originalView.chapter_manifest?.chapters.map(chapter => chapter.title)).toContain('对比方法')
    expect(turns).toBe(4)
    const addition = await send(supplements)
    await expect.poll(async () => (await status(addition.request_id)).run_state).toBe('completed')
    await expect(page.locator('.managed')).toHaveCount(3)
    await expect(page.locator('.document').locator('.view-meta, .chapter-editor')).toHaveCount(0)
    const firstEnd = page.getByText('第一份讲义结尾。', { exact: true })
    const secondStart = page.getByRole('heading', { name: '第二份补充讲义', exact: true })
    await firstEnd.scrollIntoViewIfNeeded()
    const end = (await firstEnd.boundingBox())!, start = (await secondStart.boundingBox())!
    expect(start.y - end.y - end.height).toBeGreaterThanOrEqual(0)
    expect(start.y - end.y - end.height).toBeLessThan(48)
    await directory.selectOption({ label: '第二项补充' })
    await expect(page.getByRole('heading', { name: '第二项补充', exact: true })).toBeInViewport()
  } finally {
    if (app) await app.close().catch(() => {})
    await server.close(); await rm(root, { recursive: true, force: true })
  }
})

test('two learning pages remain readable and exportable in the desktop legacy entry', async ({}, testInfo) => {
  test.setTimeout(90000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-learning-publication-')), model = 'local-learning-publication'
  const files = publication.materials.map(item => join(root, item.name))
  await Promise.all(files.map((path, index) => writeFile(path, publication.materials[index]!.text)))
  const summary = '1. JSON 使用双引号。\n2. WAL 把更改追加到日志。\n3. 检查点会将更改复制回数据库。'
  const ids: string[] = [], errors: string[] = []
  const targets: string[] = []
  const chatPrompt = '请修改 JSON 讲义的中间段落，在保留中间内容之后加一句。'
  let chatBlock: { documentId: string; version: string; blockId: string } | undefined
  const form = (index: number) => `<div><label for="response">第 ${index + 1} 页笔记</label><textarea id="response"></textarea></div>`
  const bundle = (index: number): Bundle => ({
    profile: 'managed-v1', html: `<article id="sheet"><h1>${publication.expectations.pages[index]}</h1><section><h2>速查要点</h2><p>${publication.materials[index]!.text}</p>${index === 0 ? '<p>逐段验证内容边界。</p>'.repeat(240) : ''}<p>编辑位置一。</p><p>保留中间内容。</p><p>编辑位置二。</p></section>${form(index)}</article>`, css: '',
    state: { schema: { type: 'object', additionalProperties: false, properties: { note: { type: 'string', maxLength: 200 } } }, initial: { note: '' }, compatibility_version: 'notes-v1' },
    forms: [], behaviors: [{ type: 'input', element_id: 'response', field: '/note', control: 'textarea' }], references: [], export: [{ id: 'sheet', category: 'learning', source: { type: 'element', element_id: 'sheet' } }],
  })
  const server = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    if (learningPlanStream(body, response, request => request === publication.prompt
      ? { mode: 'publication', groups: [{ kind: 'page', one_page_per_material: true }], custom_bundle: true, summary: { points: 3 } } : request === chatPrompt && chatBlock
        ? { mode: 'edit', edit_target: { document_id: chatBlock.documentId, version: chatBlock.version, block_ids: [chatBlock.blockId] } }
        : { mode: 'dialogue' })) return
    if (chatBlock && body.tools?.some((tool: { function: { name: string } }) => tool.function.name === 'content_submit') && body.messages.some((item: { role: string; content: string }) => item.role === 'user' && item.content === chatPrompt)) {
      const replies = body.messages.filter((item: { role: string }) => item.role === 'tool')
      if (!replies.length) { toolStream(response, 'content_read', chatBlock, '', 'chat-read'); return }
      const result = JSON.parse(replies.at(-1).content)
      if (replies.length === 1) {
        const { blockId, ...address } = chatBlock
        if (result.data?.body !== '<p>保留中间内容。</p>') errors.push('The chat read was broader than the chosen block')
        toolStream(response, 'content_submit', { ...address, readRefs: [result.data?.readRef], edits: [{ type: 'replace', blockId, body: '<p>保留中间内容。聊天补充句。</p>' }] }, '', 'chat-submit'); return
      }
      if (result.data?.state !== 'committed') errors.push(`The chat edit was not committed: ${JSON.stringify(result)}`)
      textStream(response, '已补充中间段落。'); return
    }
    if (targets.length) {
      const messages = (body.messages as { role: string; content: string }[]).filter(item => item.role === 'tool')
      const results = messages.map(item => JSON.parse(item.content))
      if (results.at(-1)?.data?.state === 'published') { textStream(response, '已更新两处。'); return }
      const reads = results.map(item => item.data?.data ?? item.data).filter(data => targets.includes(data?.node_id))
      if (reads.length < targets.length) { toolStream(response, 'read', { kind: 'content_node', id: targets[reads.length] }, '', `edit-read-${reads.length}`); return }
      toolStream(response, 'call', { capability: 'builtin:content-operations:v1', input_json: JSON.stringify({ operations: reads.map(data => ({ type: 'replace', node_ids: [data.node_id], html: data.html.replace('编辑位置', '已修订位置') })), read_refs: reads.map(data => data.read_ref) }) }, '', 'edit-publish')
      return
    }
    const calls = (items: { id: string; name: string; data: unknown }[]) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(frame({ role: 'assistant', tool_calls: items.map((item, index) => ({ index, id: item.id, type: 'function', function: { name: item.name, arguments: JSON.stringify(item.data) } })) }) + frame({}, 'tool_calls') + 'data: [DONE]\n\n')
    }
    const messages = body.messages as { role: string; content: string; tool_call_id?: string }[]
    const replies = messages.filter(item => item.role === 'tool')
    if (messages[0]?.content?.startsWith('All requested pages are already published.')) {
      const bound = messages.find(message => message.content?.includes('official_page_versions'))
      if (replies.length || JSON.parse(bound?.content ?? '{}').official_page_versions?.length !== 2) errors.push('Summary mixed up projected tools or page receipts')
      textStream(response, summary); return
    }
    if (!replies.length) { calls(ids.map((id, index) => ({ id: `source-${index}`, name: 'read_request_material', data: { resource_id: id } }))); return }
    if (replies.length === 2) {
      const keys = replies.map(reply => JSON.parse(reply.content).data.source_ref.key)
      calls([1, 0].map(index => ({ id: `publish-${index}`, name: 'publish_learning_pages', data: { pages: [{ slot: `page/${index === 0 ? 'a' : 'b'}`, bundle: bundle(index), source_keys: [keys[index]] }] } })))
      return
    }
    if (replies.length !== 4 || replies.some(reply => JSON.parse(reply.content).status !== 'ok')) errors.push('A read or a publication failed')
    textStream(response, summary)
  })
  let app: ElectronApplication | undefined, page!: Page
  const launch = async (pilot: boolean) => {
    const executable = process.env.PLIUNA_CANDIDATE_EXECUTABLE
    app = await electron.launch({ executablePath: executable || createRequire(import.meta.url)('electron'), args: executable ? [] : ['.'], env: {
      ...process.env, PLIUNA_ENABLE_LEARNING_HARNESS: pilot ? '1' : '0', PLIUNA_TEST_DATA: root, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '',
    } })
    page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 960 })
  }
  const call = <T = unknown>(input: HostRequest) => page.evaluate(async request => {
    const result = await window.pliuna.request(request)
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
    return result.data as T
  }, input)
  const configure = () => call({ type: 'model.configure', configuration: { id: model, base_url: server.url, wire_model_id: 'synthetic-publication', context_tokens: 100000, max_output_tokens: 8192, compatibility_profile: 'chat-max-tokens' }, api_key: 'isolated', confirm_memory_only: true })
  try {
    await launch(true)
    await configure()
    await page.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await page.getByLabel('任务名称').fill('新版讲义回退验收')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const task = (await call<{ id: string }[]>({ type: 'host.tasks' }))[0]!.id
    await app!.evaluate(({ dialog }, paths) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: paths })) as typeof dialog.showOpenDialog }, files)
    const { items } = await call<{ items: { operation_id: string }[] }>({ type: 'material.pick', task_id: task })
    for (const item of items) {
      const material = () => call<{ state: string; resource: { id: string } }>({ type: 'material.status', task_id: task, operation_id: item.operation_id })
      await expect.poll(async () => (await material()).state).toBe('success')
      ids.push((await material()).resource.id)
    }
    const accepted = await call<{ request_id: string }>({ type: 'request.submit', task_id: task, request_key: randomUUID(), text: publication.prompt, model_config_id: model, resource_ids: ids, import_ids: [] })
    await expect.poll(async () => (await call<{ run_state: string }>({ type: 'request.status', task_id: task, request_id: accepted.request_id })).run_state).toBe('completed')
    const snapshot = () => call<Snapshot>({ type: 'task.snapshot', task_id: task })
    const before = await snapshot(), messages = await call<TaskMessagePage>({ type: 'host.messages.page', task_id: task })
    const summaries = messages.items.filter(item => item.kind === 'harness.answer' && item.request_id === accepted.request_id)
    expect(summaries.map(item => item.text)).toEqual([summary])
    expect(before.records.filter(event => event.kind === 'surface.published')).toHaveLength(2)
    expect(before.views).toHaveLength(2)
    const formal = await app!.evaluate(({ }, { root, request }) => {
      const Db = process.getBuiltinModule('module')!.createRequire(process.cwd() + '/package.json')('better-sqlite3')
      const db = new Db(root + '/pliuna.sqlite', { readonly: true })
      try {
        return db.prepare(`SELECT e.cursor, d.slot_key, d.business_ref, d.business_version, h.view_id
          FROM harness_runs r JOIN harness_delivery_receipts d ON d.run_id=r.id
          JOIN harness_events e ON e.run_id=r.id AND e.kind='delivery.confirmed' AND e.ref_id=d.business_ref
          LEFT JOIN view_history h ON h.id=d.business_ref WHERE r.request_id=? ORDER BY e.cursor`).all(request) as
          { cursor: number; slot_key: string; business_ref: string; business_version: number; view_id: string | null }[]
      } finally { db.close() }
    }, { root, request: accepted.request_id })
    expect(formal.map(item => item.slot_key).sort()).toEqual(['page/a', 'page/b', 'summary'])
    expect(formal.slice(0, 2).map(item => item.view_id).sort()).toEqual(before.views.map(view => view.id).sort())
    expect(formal.at(-1)).toMatchObject({ slot_key: 'summary', business_ref: summaries[0]!.id })
    await writeFile(testInfo.outputPath('P04-delivery.json'), JSON.stringify({ receipts: formal, summary }, null, 2))
    expect(errors).toEqual([])

    const chatPage = before.views.find(view => view.bundle.html.includes('<h1>JSON</h1>'))!
    const chatManifest = await call<ChapterManifest>({ type: 'chapters.map', task_id: task, view_id: chatPage.id, expected_view_revision: chatPage.revision })
    chatBlock = { documentId: chatPage.id, version: formal.find(item => item.view_id === chatPage.id)!.business_ref,
      blockId: chatManifest.content_tree!.nodes.filter(node => node.kind === 'paragraph').at(-2)!.node_id }
    await page.getByLabel('第 1 页笔记').fill('聊天编辑保留的草稿')
    await expect.poll(async () => (await snapshot()).views.find(view => view.id === chatPage.id)?.draft.note).toBe('聊天编辑保留的草稿')
    const chat = await call<{ request_id: string }>({ type: 'request.submit', task_id: task, request_key: randomUUID(), text: chatPrompt, model_config_id: model, resource_ids: [], import_ids: [] })
    await expect.poll(async () => (await snapshot()).approvals.some(item => item.decision === 'pending')).toBe(true)
    const chatApproval = (await snapshot()).approvals.find(item => item.decision === 'pending')!
    await expect(page.getByText('聊天补充句。', { exact: false })).toHaveCount(0)
    const concurrentPage = (await snapshot()).views.find(view => view.id === chatPage.id)!
    const otherBlock = chatManifest.content_tree!.nodes.filter(node => node.kind === 'paragraph').at(-1)!.node_id
    targets.push(otherBlock)
    const concurrent = await call<ChapterUpdate>({ type: 'chapter.update', task_id: task, update_id: randomUUID(), input_event_id: randomUUID(), view_id: chatPage.id,
      view_revision: concurrentPage.revision, state_revision: concurrentPage.state_revision, region_ids: [otherBlock], model_config_id: model, text: '只修改编辑位置二段落。',
      tree_operations: [{ type: 'replace', node_ids: [otherBlock] }] })
    const concurrentStatus = () => call<ChapterUpdate>({ type: 'chapter.status', task_id: task, update_id: concurrent.update_id })
    await expect.poll(async () => (await concurrentStatus()).action_id).toBeTruthy()
    const legacyApproval = (await snapshot()).approvals.find(item => item.action_id === concurrent.action_id || item.decision === 'pending' && item.id !== chatApproval.id)!
    await call({ type: 'approval.decide', task_id: task, approval_id: legacyApproval.id, decision: 'approve' })
    await expect.poll(async () => (await concurrentStatus()).state).toBe('succeeded')
    targets.length = 0
    const scroll = page.getByRole('tabpanel', { name: '内容', exact: true })
    await page.getByLabel('第 1 页笔记').focus()
    const position = await scroll.evaluate(element => element.scrollTop)
    expect(position).toBeGreaterThan(0)
    await call({ type: 'approval.decide', task_id: task, approval_id: chatApproval.id, decision: 'approve' })
    const newChatApproval = async () => (await snapshot()).approvals.find(item => item.id !== chatApproval.id && item.decision === 'pending' && item.validity === 'valid')
    await expect.poll(async () => (await newChatApproval())?.id).toBeTruthy()
    await call({ type: 'approval.decide', task_id: task, approval_id: (await newChatApproval())!.id, decision: 'approve' })
    await expect.poll(async () => (await call<{ run_state: string }>({ type: 'request.status', task_id: task, request_id: chat.request_id })).run_state).toBe('completed')
    await expect(page.locator(`#content-${chatPage.id}`).getByText('保留中间内容。聊天补充句。', { exact: true })).toBeVisible()
    await expect(page.getByLabel('第 1 页笔记')).toHaveValue('聊天编辑保留的草稿')
    await expect(page.getByLabel('第 1 页笔记')).toBeFocused()
    expect(Math.abs(await scroll.evaluate(element => element.scrollTop) - position)).toBeLessThanOrEqual(24)
    expect(errors).toEqual([])
    const rebuild = await app!.evaluate(({}, { root, task }) => {
      const Db = process.getBuiltinModule('module')!.createRequire(process.cwd() + '/package.json')('better-sqlite3')
      const db = new Db(root + '/pliuna.sqlite', { readonly: true })
      try {
        return db.prepare("SELECT payload_json FROM records WHERE task_id=? AND kind='content.rebuild.metrics' ORDER BY sequence")
          .pluck().all(task).map((raw: string) => JSON.parse(raw)) as { host_read_bytes: number; rebuild_ms: number; heap_delta_bytes: number }[]
      } finally { db.close() }
    }, { root, task })
    expect(rebuild).toHaveLength(2)
    expect(rebuild.every(metric => metric.host_read_bytes > 4_000 && metric.rebuild_ms >= 0)).toBe(true)
    await writeFile(testInfo.outputPath('structured-handout-rebuild.json'), JSON.stringify(rebuild, null, 2))

    await app!.close(); await launch(false)
    if (!(await page.getByRole('heading', { name: 'SQLite WAL', exact: true }).isVisible())) await page.getByRole('button', { name: /新版讲义回退验收/ }).click()
    await expect(page.getByRole('heading', { name: 'SQLite WAL', exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'JSON', exact: true })).toBeVisible()
    await expect(page.getByRole('navigation', { name: '内容目录', exact: true })).toBeVisible()
    expect((await snapshot()).views.map(view => view.id)).toEqual(before.views.map(view => view.id))
    const persisted = await snapshot()
    const manifests = await Promise.all(persisted.views.map(view => call<ChapterManifest>({ type: 'chapters.map', task_id: task, view_id: view.id, expected_view_revision: view.revision })))
    manifests.forEach((manifest, index) => expect(manifest).toMatchObject({ view_id: persisted.views[index]!.id, view_revision: persisted.views[index]!.id === chatPage.id ? 3 : 1, request_id: accepted.request_id }))
    await configure()
    const original = before.views.find(view => view.bundle.html.includes('<h1>JSON</h1>'))!, manifest = manifests.find(item => item.view_id === original.id)!
    const paragraphs = manifest.content_tree!.nodes.filter(node => node.kind === 'paragraph')
    targets.push(paragraphs.at(-3)!.node_id, paragraphs.at(-1)!.node_id)
    await page.getByLabel('第 1 页笔记').fill('仅此页的新笔记')
    await page.getByLabel('第 2 页笔记').fill('另一页的独立草稿')
    await expect.poll(async () => (await snapshot()).views.map(view => view.draft.note)).toEqual(expect.arrayContaining(['仅此页的新笔记', '另一页的独立草稿']))
    const current = (await snapshot()).views.find(view => view.id === original.id)!
    const update = await call<ChapterUpdate>({ type: 'chapter.update', task_id: task, update_id: randomUUID(), input_event_id: randomUUID(), view_id: original.id, view_revision: current.revision, state_revision: current.state_revision, region_ids: [targets[0]!, targets[1]!], model_config_id: model, text: '只修改两处内容，将编辑位置改成已修订位置。', tree_operations: [{ type: 'replace', node_ids: [targets[0]!] }, { type: 'replace', node_ids: [targets[1]!] }] })
    const status = () => call<ChapterUpdate>({ type: 'chapter.status', task_id: task, update_id: update.update_id })
    await expect.poll(async () => {
      const value = await status()
      if (value.state === 'failed') throw Error(JSON.stringify({ reason: value.reason, calls: server.exchanges.slice(-4).map(({ body }) => (body.messages ?? []).slice(-2).map((item: { role: string; content: string }) => ({ role: item.role, content: item.content?.slice(0, 1500) }))) }))
      return value.action_id
    }).toBeTruthy()
    const action = (await status()).action_id
    expect(action).toBeTruthy()
    const approval = (await snapshot()).approvals.find(item => item.action_id === action && item.decision === 'pending')
    expect(approval).toBeDefined()
    const viewElement = page.locator(`#content-${original.id}`)
    await expect(viewElement.getByText('编辑位置一。', { exact: true })).toBeVisible()
    await expect(viewElement.getByText('已修订位置一。', { exact: true })).toHaveCount(0)
    await page.getByLabel('第 1 页笔记').focus()
    await call({ type: 'approval.decide', task_id: task, approval_id: approval!.id, decision: 'approve' })
    await expect.poll(async () => (await status()).state).toBe('succeeded')
    await expect(viewElement.getByText('已修订位置一。', { exact: true })).toBeVisible()
    await expect(viewElement.getByText('已修订位置二。', { exact: true })).toBeVisible()
    await expect(viewElement.getByText('保留中间内容。聊天补充句。', { exact: true })).toBeVisible()
    await expect(page.getByLabel('第 1 页笔记')).toHaveValue('仅此页的新笔记')
    await expect(page.getByLabel('第 1 页笔记')).toBeFocused()
    await expect(page.getByLabel('第 2 页笔记')).toHaveValue('另一页的独立草稿')
    await page.getByRole('button', { name: '导出内容', exact: true }).click()
    await page.getByRole('button', { name: '固定快照并预览', exact: true }).click()
    const preview = page.frameLocator('iframe[title="固定快照离线预览"]')
    await expect(preview.getByRole('heading', { name: 'JSON', exact: true })).toBeVisible()
    await expect(preview.getByRole('heading', { name: 'SQLite WAL', exact: true })).toBeVisible()
  } finally {
    if (app) await app.close().catch(() => {})
    await server.close(); await rm(root, { recursive: true, force: true })
  }
})

test('desktop practice saves an actual answer and sends only the selected frozen submission for feedback', async () => {
  test.setTimeout(90000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-learning-practice-')), model = 'local-learning-practice'
  const received: Record<string, any>[] = []
  let unexpectedAcknowledgements = 0
  const reply = '你正确区分了两个结果。下一步：举例说明第二步失败时该怎么办。'
  const server = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    if (learningPlanStream(body, response, request => request === practice.prompt
      ? { mode: 'publication', groups: [{ kind: 'exercise' }] } : { mode: 'dialogue' })) return
    const last = body.messages.at(-1)
    if (last.role === 'tool') { unexpectedAcknowledgements++; textStream(response, '练习没有提交按钮。'); return }
    if (last.content === practice.prompt) {
      toolStream(response, 'publish_learning_content', { pages: [{ slot: 'page/a', title: '事务练习', paragraphs: ['题干含 <tag> 字样。', String.raw`本题有 $n=2$ 次写入。`], question: practice.question, source_keys: [] }] }, '', 'practice-page'); return
    }
    if (last.content === '在聊天里给我一道原子性练习，先不要给答案。') { textStream(response, '转账先扣款，入账遇到失败。怎样保证这笔事务符合原子性？'); return }
    if (last.content === '请只给一个提示。') { textStream(response, '先想一想两步操作中，第二步可能怎样失败。'); return }
    received.push(JSON.parse(last.content)); textStream(response, reply)
  })
  let app: ElectronApplication | undefined, page!: Page
  const call = <T = unknown>(input: HostRequest) => page.evaluate(async request => {
    const result = await window.pliuna.request(request)
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
    return result.data as T
  }, input)
  try {
    const executable = process.env.PLIUNA_CANDIDATE_EXECUTABLE
    app = await electron.launch({ executablePath: executable || createRequire(import.meta.url)('electron'), args: executable ? [] : ['.'], env: { ...process.env, PLIUNA_ENABLE_LEARNING_HARNESS: '1', PLIUNA_TEST_DATA: root, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '' } })
    page = await app.firstWindow()
    await call({ type: 'model.configure', configuration: { id: model, base_url: server.url, wire_model_id: 'synthetic-practice', context_tokens: 100000, max_output_tokens: 8192, compatibility_profile: 'chat-max-tokens' }, api_key: 'isolated', confirm_memory_only: true })
    await page.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await page.getByLabel('任务名称').fill('练习反馈桌面验收')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const task = (await call<{ id: string }[]>({ type: 'host.tasks' }))[0]!.id
    await chooseModel(page, model)
    const state = async (text: string) => {
      const accepted = await call<{ request_id: string }>({ type: 'request.submit', task_id: task, request_key: randomUUID(), text, model_config_id: model, resource_ids: [], import_ids: [] })
      await expect.poll(async () => (await call<{ run_state: string }>({ type: 'request.status', task_id: task, request_id: accepted.request_id })).run_state).toBe('completed')
    }
    const snapshot = () => call<Snapshot>({ type: 'task.snapshot', task_id: task })
    const messages = async () => (await call<TaskMessagePage>({ type: 'host.messages.page', task_id: task })).items.map(item => item.text)
    await state('在聊天里给我一道原子性练习，先不要给答案。')
    expect(await messages()).toContain('转账先扣款，入账遇到失败。怎样保证这笔事务符合原子性？')
    expect((await snapshot()).views).toHaveLength(0)
    await state(practice.prompt)
    expect(await messages()).toContain('练习已发布。请在练习页填写并提交。')
    expect(unexpectedAcknowledgements).toBe(0)
    const input = page.getByLabel(practice.question, { exact: true })
    await expect(page.locator('article.formatted-content math')).toBeVisible()
    await expect(input).toBeEditable()
    await expect(page.getByText('题干含 <tag> 字样。', { exact: true })).toBeVisible()
    const questionHtml = (await snapshot()).views[0]!.bundle.html
    await expect(page.getByText(practice.submitted, { exact: true })).toHaveCount(0)
    await state('请只给一个提示。')
    expect(await messages()).toContain('先想一想两步操作中，第二步可能怎样失败。')
    await input.fill(practice.submitted)
    await expect(page.locator('.managed').getByRole('status')).toHaveText('已保存')
    expect((await snapshot()).answer_total).toBe(0)
    await page.getByRole('button', { name: '提交练习', exact: true }).click()
    await expect(page.locator('.managed').getByRole('status')).toContainText('提交成功')
    await input.fill(practice.draft)
    await expect(page.locator('.managed').getByRole('status')).toHaveText('已保存')
    await page.getByRole('tab', { name: '记录', exact: true }).click()
    await page.getByRole('button', { name: '作答记录', exact: true }).click()
    await page.getByRole('button', { name: /第 1 次提交/ }).click()
    await expect(page.getByRole('article', { name: '全部作答全文', exact: true }).getByText(practice.submitted, { exact: true })).toBeVisible()
    page.once('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '基于已保存作答继续', exact: true }).click()
    await expect.poll(messages).toContain(reply)
    expect(received).toEqual([expect.objectContaining({ submitted_answer: { response: practice.submitted }, frozen_question: expect.objectContaining({ html: questionHtml, view_revision: 1 }) })])
    expect((await snapshot()).answer_total).toBe(1)
    const target = join(root, 'selected-answers.html')
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog }, target)
    await page.getByRole('button', { name: '导出内容', exact: true }).click()
    const prepare = () => page.getByRole('button', { name: '固定快照并预览', exact: true }).click()
    const offline = page.frameLocator('iframe[title="固定快照离线预览"]')
    await prepare()
    await expect(offline.getByText(practice.question, { exact: true })).toBeVisible()
    await expect(offline.getByText(practice.submitted)).toHaveCount(0)
    await expect(offline.getByText(reply)).toHaveCount(0)
    await page.getByRole('button', { name: '取消并释放本次快照', exact: true }).click()
    await page.getByText('可选：附带已提交作答', { exact: false }).click()
    await expect(page.getByRole('checkbox', { name: '附带此作答的反馈' })).toBeDisabled()
    await page.getByRole('checkbox', { name: /原题版本绑定/ }).check()
    await page.getByRole('checkbox', { name: '附带此作答的反馈' }).check()
    await prepare()
    await expect(offline.getByText(reply)).toBeVisible()
    await expect(offline.getByText(practice.draft)).toHaveCount(0)
    await page.getByRole('button', { name: '选择位置并保存 HTML', exact: true }).click()
    await expect(page.getByRole('status').filter({ hasText: '导出状态：saved' })).toBeVisible()
    expect(await readFile(target, 'utf8')).toContain(reply)
    await page.getByRole('button', { name: '关闭导出', exact: true }).click()
    const { views: [view] } = await snapshot(), intent_key = randomUUID()
    const waiting = await call<{ request_id: string }>({ type: 'request.submit', task_id: task, request_key: randomUUID(),
      text: '等我提交这一题，再给反馈。', model_config_id: model, resource_ids: [], import_ids: [],
      learning_feedback: { view_id: view!.id, view_revision: view!.revision, form_id: view!.bundle.forms[0]!.id, intent_key } })
    await page.getByRole('tab', { name: '执行流程', exact: true }).click()
    const pending = page.locator(`[data-flow-request="${waiting.request_id}"]`)
    await pending.getByRole('button', { name: '打开原练习' }).click()
    const submitPractice = page.getByRole('button', { name: '提交练习', exact: true })
    await expect(input).toBeEditable()
    await input.fill('按流程打开后提交的原题答案。'); await submitPractice.click()
    await expect(page.locator('.managed').getByRole('status')).toContainText('提交成功')
    await expect.poll(async () => (await call<{ run_state: string }>({ type: 'request.status', task_id: task, request_id: waiting.request_id })).run_state).toBe('completed')
    await input.fill('随后提交的新答案使用自己的编号。'); await submitPractice.click()
    await expect(page.locator('.managed').getByRole('status')).toContainText('提交成功')
    expect((await snapshot()).answer_total).toBe(3)
    expect(received.at(-1)?.submitted_answer).toEqual({ response: '按流程打开后提交的原题答案。' })
    await call({ type: 'task.stop', task_id: task })
    await expect.poll(async () => (await snapshot()).task.state).toBe('stopped')
  } finally {
    if (app) await app.close().catch(() => {})
    await server.close(); await rm(root, { recursive: true, force: true })
  }
})

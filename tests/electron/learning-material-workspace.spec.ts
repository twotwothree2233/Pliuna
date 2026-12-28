import { inspectRequest } from '../helpers/agent-ui'
import { openWorkspaceTab } from '../helpers/workspace-ui'
import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HostResponse, Snapshot } from '../../src/shared/types'
import type { PracticeReceipt, PracticeState } from '../../src/shared/learning-practice'
import type { LearningFragment, LearningMaterialPage, MaterialQuestion } from '../../src/shared/learning-presentation'
import type { FlowDetail } from '../../src/shared/execution-flow'
import { annotationProjection } from '../../src/runtime/learning/annotation-projection'
import { anchorFor, type Annotation, type Resolution } from '../../src/shared/annotations'
import { currentInput, frame, modelServer, toolStream, textStream } from '../helpers/model-server'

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
  let revision: { document_id: string; version: string; block_id: string; fragment_id?: string } | undefined
  let applyRevision!: () => void
  const revisionGate = new Promise<void>(resolve => { applyRevision = resolve })
  let relatedRead = false
  let feedbackCalls = 0
  const quietAnswer = 'This answer is kept even if the turn finishes quietly.'
  let quietRequests = 0
  const sidebarPracticeAnswer = 'This answer receives a sidebar reply.'
  const sidebarPracticeReply = 'Agent reply for the sidebar-only practice.'
  const failedPracticeAnswer = 'This answer survives a provider failure.'
  let releasePracticeReply!: () => void
  const practiceReplyGate = new Promise<void>(resolve => { releasePracticeReply = resolve })
  const practiceCalls = { sidebar: 0, failed: 0 }
  const feedbackGates = new Map<string, { entered: boolean; wait: Promise<void>; release(): void }>()
  let releaseAdmission!: () => void
  const admissionGate = new Promise<void>(done => { releaseAdmission = done })
  let revisedExercise: { documentId: string; version: string; blockId: string } | undefined
  let submittedMaterial: string | undefined
  let cancelStarted = false
  let releaseCancelled!: () => void
  const cancelledGate = new Promise<void>(resolve => { releaseCancelled = resolve })
  let insertTarget: { documentId: string; version: string; blockId: string } | undefined
  let insertReceipt: unknown, precommitStarted = false, precommitRestarted = false, releasePrecommit!: () => void
  const precommitGate = new Promise<void>(resolve => { releasePrecommit = resolve })
  const materialReads: string[] = []
  const observedScopes = new Map<string, string[]>()
  const initial = new Promise<void>(resolve => { release = resolve })
  let secondUnitWaiting = false, releaseSecondUnit!: () => void
  const secondUnitGate = new Promise<void>(resolve => { releaseSecondUnit = resolve })
  const sidebarInput = `Sidebar\n\n${'Keep all of my request in the conversation. '.repeat(26)}\n\nEnd of my request.`
  const sidebarAnswer = `AUTHORIZED_SIDEBAR\n\n${'Compare the marked intervals before comparing the total lengths. '.repeat(18)}\n\nEnd of the Agent response.`
  const upstream = await modelServer(async ({ body }, response) => {
    const goal = currentInput(body.messages)
    const resumedInput = body.messages.findLast((item: { content?: string }) => item.content?.startsWith('{"resumed_input"'))
    const lastTurnMessage = body.messages.findLast((item: { role:string }) => item.role === 'tool') ?? {role:'user',content:goal}
    let input = lastTurnMessage?.content as string
    if (input?.startsWith('Hold feedback admission ')) { await admissionGate; return textStream(response, '') }
    const exercise = body.messages.find((item: { content?: string }) => item.content?.startsWith('{"original_question"'))?.content
    if (exercise) {
      feedbackCalls++
      const answer = JSON.parse(exercise)
      if (lastTurnMessage?.tool_call_id === 'practice-feedback') return textStream(response, '')
      if (answer.submission === 'not_submitted') return toolStream(response, 'await_learning_answer', {}, '', 'wait-exact-answer')
      const matrix = body.messages.findLast((item: { role: string; content?: string }) => item.role === 'user' && item.content?.startsWith('Feedback matrix: '))?.content?.slice(17)
      const gate = matrix && feedbackGates.get(matrix)
      if (gate) {
        gate.entered = true; await gate.wait
        if (response.destroyed) return
        if (matrix === 'quiet') return textStream(response, '')
        if (matrix === 'sidebar') return textStream(response, 'Sidebar only in the feedback matrix.')
        return toolStream(response, 'deliver_learning_reply', { delivery: 'practice_feedback', text: `Confirmed matrix feedback: ${matrix}.`, finish: true }, '', 'practice-feedback')
      }
      if (matrix === 'confirm after config') return textStream(response, 'Confirmed queue request replied only in the sidebar.')
      const submitted = answer.submitted_answer?.text ?? answer.submitted_answer
      if (submitted === quietAnswer && ++quietRequests === 1) return textStream(response, '')
      if (submitted === sidebarPracticeAnswer) {
        practiceCalls.sidebar++
        await practiceReplyGate
        return textStream(response, sidebarPracticeReply)
      }
      if (submitted === failedPracticeAnswer) { practiceCalls.failed++; response.writeHead(401).end(); return }
      return toolStream(response, 'deliver_learning_reply', { delivery: 'practice_feedback', ...(answer.submission === 'submitted' && !answer.original_question.choices ? { attempt_result: 'partial' } : {}), text: answer.original_question.question.startsWith('Which') ? 'Feedback stays with the original scale.' : 'Your interpretation uses the right comparison.' }, '', 'practice-feedback')
    }
    const prep = body.messages.find((item: { content?: string }) => item.content?.startsWith('{"learning_target"'))?.content
    if (prep && JSON.parse(prep).learning_target === 'hint') return lastTurnMessage?.tool_call_id === 'help-candidate' ? textStream(response, '')
      : toolStream(response, 'deliver_learning_reply', { delivery: 'candidate', text: 'Look at one interval at a time.' }, '', 'help-candidate')
    if (revisedExercise && goal === 'Revise the matrix question') {
      if (lastTurnMessage?.tool_call_id === 'rewrite-matrix-question') return textStream(response, '')
      if (lastTurnMessage?.tool_call_id === 'read-matrix-question') return toolStream(response, 'content_submit', {
        documentId: revisedExercise.documentId, version: revisedExercise.version, readRefs: [JSON.parse(input).data.readRef], edits: [{
          type: 'replace', blockId: revisedExercise.blockId, body: { kind: 'exercise', label: 'Revised reasoning check', question: 'What changed in this version?' },
        }],
      }, '', 'rewrite-matrix-question')
      return toolStream(response, 'content_read', revisedExercise, '', 'read-matrix-question')
    }
    if (['First', 'Selected source', '{"action":"continue_task"}'].includes(goal) && (lastTurnMessage?.role === 'user' ||
      ['list-learning-library', 'read-learning-library'].includes(lastTurnMessage?.tool_call_id))) {
      const last = lastTurnMessage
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
      input = goal === '{"action":"continue_task"}' ? 'Next step' : goal
    }
    if (input === 'Which example did you mean?') return toolStream(response, 'deliver_learning_reply', { delivery: 'clarification', text: `## Which example?\n\nDo you mean the first or the second example? ${'I can revise either example and preserve the other. '.repeat(5)}The originals are still available.` })
    if (input === 'Wait for a section choice across restart') return toolStream(response, 'deliver_learning_reply', {
      delivery: 'clarification', text: 'Which section should we revisit after reopening?', after: 'wait_for_answer',
    }, '', 'restart-clarification')
    if (lastTurnMessage?.tool_call_id === 'restart-clarification') {
      const { resumed_input } = JSON.parse(resumedInput?.content ?? '{}')
      expect(resumed_input).toEqual([expect.objectContaining({ answer: 'The second section, please.', phase: 'current' })])
      return textStream(response, 'We can revisit the second section now.')
    }
    if (input === 'Only inspect the material list') return toolStream(response, 'content_list', {}, '', 'inspection-only')
    if (input === 'Publish before the closing summary') return toolStream(response, 'publish_learning_material', { title: 'Already readable', text: 'A confirmed body before the summary.' }, '', 'before-summary')
    if (lastTurnMessage?.tool_call_id === 'before-summary') { response.writeHead(401).end(); return }
    if (lastTurnMessage?.tool_call_id === 'inspection-only') {
      expect(JSON.parse(input).status).toBe('ok')
      return textStream(response, '')
    }
    if (input === 'I do not understand this' && revision) {
      submittedMaterial = JSON.parse(body.messages.find((message: { content?: string }) => message.content?.startsWith('{"delivery_context"'))?.content ?? '{}').delivery_context?.current_material?.document_id
      const context = body.messages.find((message: { content?: string }) => message.content?.startsWith('{"delivery_context"'))
      expect(JSON.parse(context.content).delivery_context.selected_paragraph).toMatchObject(revision)
      return toolStream(response, 'deliver_learning_reply', { delivery: 'clarification', text: 'Should I explain here or replace the selected paragraph?', after: 'wait_for_answer' }, '', 'clarification')
    }
    if (revision && lastTurnMessage?.tool_call_id === 'clarification') {
      expect(resumedInput?.content).toContain('Replace that paragraph in the material')
      expect(body.tools?.map((tool: { function: { name: string } }) => tool.function.name)).toContain('content_submit')
      expect(body.tools?.map((tool: { function: { name: string } }) => tool.function.name)).not.toContain('plan_learning_delivery')
      return toolStream(response, 'read_learning_clarification', { clarification_id: JSON.parse(input).data.clarification_id }, '', 'exact-answer')
    }
    if (revision && lastTurnMessage?.tool_call_id === 'exact-answer') {
      expect(JSON.parse(input).data.answer.text).toBe('Replace that paragraph in the material')
      return toolStream(response, 'content_read', { documentId: revision.document_id, version: revision.version, blockId: revision.block_id, fragmentId: revision.fragment_id }, '', 'read-revision')
    }
    if (revision && ['read-revision', 'commit-revision'].includes(lastTurnMessage?.tool_call_id)) {
      const { data } = JSON.parse(input)
      if (data.state === 'committed') return textStream(response, '')
      expect(data.source.blockId).toBe(revision.block_id); relatedRead = true
      expect(data.body).toBe('The word failed is part of this lesson.')
      await revisionGate
      return toolStream(response, 'content_submit', { documentId: revision.document_id, version: revision.version,
        readRefs: [data.readRef], edits: [{ type: 'replace_fragment', blockId: revision.block_id, fragmentId: revision.fragment_id, body: 'The new explanation uses $8/20$.' }] }, '', 'commit-revision')
    }
    if (input === 'Publish two receipt targets') return toolStream(response, 'publish_learning_pages', { pages: [
      { slot: 'receipt-one', title: 'First receipt target', body_markdown: 'The first confirmed page.' },
      { slot: 'receipt-two', title: 'Second receipt target', body_markdown: 'The second confirmed page.' },
    ] }, '', 'publish-two')
    if (input === 'Cancelled material') {
      cancelStarted = true
      await cancelledGate
      return toolStream(response, 'publish_learning_material', { title: 'Cancelled', text: 'Never published.' })
    }
    if (insertTarget && input === 'Add a worked note to the first section') return toolStream(response, 'content_read', insertTarget, '', 'read-insertion')
    if (insertTarget && lastTurnMessage?.tool_call_id === 'read-insertion') {
      const { data } = JSON.parse(input), section = JSON.parse(data.body).sections[0]
      expect(section.title).toBe('Continue reading')
      return toolStream(response, 'content_submit', { documentId: insertTarget.documentId, version: insertTarget.version,
        readRefs: [data.readRef], edits: [{ type: 'insert', positionRef: data.positions.find((item: { context: { boundary?: { id: string; type: string } } }) =>
          item.context.boundary?.id === section.id && item.context.boundary?.type === 'section-end').positionRef, body: '## Inserted checkpoint\n\nWorked note: $3/8$.' }] }, '', 'commit-insertion')
    }
    if (lastTurnMessage?.tool_call_id === 'commit-insertion') {
      insertReceipt = JSON.parse(input)
      return textStream(response, '')
    }
    if (insertTarget && input === 'Restart before this edit') return toolStream(response, 'content_read', insertTarget, '', 'read-before-restart')
    if (insertTarget && lastTurnMessage?.tool_call_id === 'read-before-restart') {
      if (precommitRestarted) return textStream(response, '')
      const target = insertTarget
      precommitStarted = true
      await precommitGate
      return toolStream(response, 'content_submit', { documentId: target.documentId, version: target.version,
        edits: [{ type: 'replace', blockId: target.blockId, body: 'Unconfirmed text must never arrive late.' }] }, '', 'late-before-restart')
    }
    if (input === 'Publish sourced directory example') return toolStream(response, 'list_request_materials', {}, '', 'list-withdrawal')
    if (lastTurnMessage?.tool_call_id === 'list-withdrawal') {
      const items = JSON.parse(input).data.items as { display_name: string; material_key: string }[]
      return toolStream(response, 'read_request_material', { material_key: items.find(item => item.display_name === 'Withdrawable source')!.material_key }, '', 'read-withdrawal')
    }
    if (lastTurnMessage?.tool_call_id === 'read-withdrawal') {
      const { source_key } = JSON.parse(input).data
      return toolStream(response, 'publish_learning_material', { title: 'Withdrawable lesson', blocks: [
        { kind: 'markdown', text: 'Opening paragraph before the first heading.\n\n'.repeat(36) + '## Restricted chapter\n\nThis should disappear on withdrawal.', source_keys: [source_key] },
      ] }, '', 'publish-withdrawal')
    }
    if (input === 'Publish directory pagination examples') {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(frame({ role: 'assistant', tool_calls: Array.from({ length: 22 }, (_, index) => ({ index, id: `older-${index}`, type: 'function', function: {
        name: 'publish_learning_material', arguments: JSON.stringify({ publication_key: `sample-${index}`, title: index < 2 ? 'Same title' : `Sample ${index}`, text: `Document body ${index}.` }),
      } })) }) + frame({}, 'tool_calls') + 'data: [DONE]\n\n')
      return
    }
    if (input === 'Second') return toolStream(response, 'plan_learning_material', { title: 'Second', units: ['Start', 'Continue'] }, '', 'second-plan')
    if (lastTurnMessage?.tool_call_id === 'second-plan') return toolStream(response, 'publish_learning_unit', { unit: 2, text: '## Published Second\n\nThe word failed is part of this lesson.' }, '', 'second-unit')
    if (lastTurnMessage?.tool_call_id === 'second-unit') {
      secondUnitWaiting = true
      await secondUnitGate
      return toolStream(response, 'publish_learning_unit', { unit: 1, text: 'Read the origin first.' }, '', 'first-unit')
    }
    if (lastTurnMessage?.tool_call_id === 'first-unit') return toolStream(response, 'publish_learning_material', { publication_key: 'companion', title: 'Companion', text: 'A separate reference for these scales.' }, '', 'companion')
    if (lastTurnMessage?.role === 'tool' && lastTurnMessage?.tool_call_id !== 'read-learning-library') return textStream(response, '')
    if (input === 'First') await initial
    if (input === 'Failure') { response.writeHead(401).end(); return }
    if (input === sidebarInput) {
      expect(body.tools?.map((tool: { function: { name: string } }) => tool.function.name)).toContain('content_submit')
      return textStream(response, sidebarAnswer)
    }
    toolStream(response, 'publish_learning_material', {
      ...(input === 'First' ? { blocks: [
        { kind: 'markdown', text: '## Published First\n\nThe word failed is part of this lesson.\n\nThis neighboring paragraph stays exactly as written.' },
        { kind: 'markdown', text: '## Continue reading\n\nThis chapter stays in place.\n\n### Compare two scales\n\nA worked example.\n\n```md\n## Not a section\n```\n\n## Again\n\nFirst duplicate heading.\n\n## Again\n\nSecond duplicate heading.' },
        { kind: 'exercise', label: 'Scale check', question: 'Which interval is wider?', choices: ['The first', 'The second'], reveal: 'after_submit', solution: 'RULED_LINE_PRIVATE_SOLUTION' },
        { kind: 'exercise', label: 'Reasoning check', question: 'Explain how to compare two scales.', solution: 'REASONING_PRIVATE_SOLUTION' },
      ] } : {}),
      title: input, ...(input === 'First' ? {} : { text: `## Published ${input}\n\nThe word failed is part of this lesson.` }),
    }, 'DRAFT_NEVER_VISIBLE')
  })
  const model = 'material-workspace-fixture'
  let app: ElectronApplication | undefined
  const launch = () => electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: {
    ...process.env,
    PLIUNA_TEST_DATA: root, PLIUNA_WEB: 'desktop', PLIUNA_WEB_PORT: String(port), ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '',
  } })
  const unpack = <T>(response: HostResponse) => { if (!response.ok) throw Error(response.error.code); return response.data as T }
  const callWeb = async <T,>(input: HostRequest) => unpack<T>(await web(input))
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
    const transport = async <T>(input: HostRequest, page = desktop) => unpack<T>(await page.evaluate(sendTestRequest, input))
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
    await openWorkspaceTab(desktop, '材料')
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
    await expect(right.getByRole('button', { name: '启动 Agent' })).toBeEnabled()
    await field.fill('First'); await right.getByRole('button', { name: '发送消息' }).click()
    const materialQuery = { type: 'host.learning.materials', task_id } as const
    await expect.poll(async () => (await transport<LearningMaterialPage>(materialQuery)).materials.length).toBe(0)
    const make = (text: string, delivery: 'material' | 'sidebar' = 'material'): Extract<HostRequest, { type: 'request.submit' }> & { request_key: string } => ({ type: 'request.submit', task_id, request_key: randomUUID(), text, model_config_id: model, resource_ids: [], import_ids: [], learning_workspace: { delivery } })
    const later = make('Second'), fail = make('Failure')
    const [accepted, failed] = await Promise.all([transport<{ request_id: string }>(later, webA), transport<{ request_id: string }>(fail, webB)])
    const status = (request_id: string) => transport<{ run_state: string }>({ type: 'request.status', task_id, request_id })
    await expect.poll(() => secondUnitWaiting).toBe(true)
    const confirmedPages = await Promise.all([desktop, webA, webB].map(page => transport<LearningMaterialPage>(materialQuery, page)))
    const partial = confirmedPages[0]!.materials[0]!
    expect(partial).toMatchObject({ title: 'Second', request_id: accepted.request_id, published_units: 1, required_units: 2 })
    for (const page of confirmedPages) expect(page).toEqual({ materials: [partial], next_before: null })
    const materialLink = (title: string) => right.getByRole('article', { name: '学习材料回执' }).getByRole('button', { name: title, exact: true })
    await materialLink('Second').click()
    const partialReceipt = await materialLink('Second').elementHandle()
    if (!partialReceipt) throw new Error('The partial material receipt was not rendered')
    const secondArticle = main.locator(`[data-material-id="${partial.document_id}"]`)
    const firstUnit = secondArticle.locator('[data-learning-block="unit-1-block-1"]')
    const secondUnit = secondArticle.locator('[data-learning-block="unit-2-block-1"]')
    await expect(secondUnit).toBeFocused()
    await app.evaluate(({ ipcMain }, document) => {
      const host = ipcMain as any, handlers = host._invokeHandlers, invoke = handlers.get('pliuna:request')
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      host.releaseNewMaterialFragment = release
      handlers.set('pliuna:request', async (event: unknown, input: HostRequest) => {
        if (input.type === 'host.learning.fragment' && 'material_id' in input && input.material_id === document) await gate
        return invoke(event, input)
      })
    }, partial.document_id)
    releaseSecondUnit()
    await expect.poll(async () => (await status(accepted.request_id)).run_state).toBe('completed')
    await expect.poll(async () => (await status(failed.request_id)).run_state).toBe('failed')
    await expect.poll(() => partialReceipt.evaluate(button => button.isConnected)).toBe(false)
    await expect(materialLink('Second')).toHaveCount(1)
    await materialLink('Second').click()
    await expect(firstUnit).toHaveCount(0)
    await app.evaluate(({ ipcMain }) => (ipcMain as any).releaseNewMaterialFragment())
    await expect(firstUnit).toBeFocused()
    await expect(right.getByRole('article', { name: '学习材料回执' })).toHaveCount(2)
    await expect(materialLink('Second')).toHaveCount(1)
    await expect(materialLink('Companion')).toHaveCount(1)
    const receipts = (await transport<LearningMaterialPage>(materialQuery)).materials
    expect(receipts.find(item => item.document_id === partial.document_id)).toMatchObject({ published_units: 2, required_units: 2, version: expect.not.stringMatching(partial.version) })
    await info.attach('material-publication-barrier', { contentType: 'application/json', body: JSON.stringify({ partial, complete: receipts.find(item => item.document_id === partial.document_id), readers: ['desktop', 'webA', 'webB'] }) })
    for (const title of ['Second', 'Companion']) {
      const document = receipts.find(item => item.title === title)!
      await materialLink(title).click()
      const opened = main.locator(`[data-material-id="${document.document_id}"]`)
      await expect(title === 'Second' ? opened.locator('[data-learning-block="unit-1-block-1"]') : opened).toBeFocused()
      await expect(main.locator('[data-material-id]')).toHaveCount(1)
      if (title === 'Second') {
        await expect(main.getByRole('heading', { name: 'Published Second' })).toBeVisible()
        await expect(main.getByText('Read the origin first.', { exact: true })).toBeVisible()
        const fragment = await transport<LearningFragment>({ type: 'host.learning.fragment', task_id, material_id: document.document_id }, webB)
        expect(fragment.blocks.map(block => [block.title, block.fallback])).toEqual([
          ['Start', 'Read the origin first.'], ['Continue', '## Published Second\n\nThe word failed is part of this lesson.'],
        ])
      }
    }
    await expect(right.getByText('The word failed is part of this lesson.')).toHaveCount(0)
    release()
    await materialLink('First').click()
    await expect(main.getByRole('heading', { name: 'Published First' })).toBeVisible()
    expect(await materialLink('First').evaluate(link => {
      const receipt = link.closest('article')!
      const secondRequest = [...receipt.parentElement!.querySelectorAll('article[data-author="user"]')].find(row => row.querySelector('.task-reply-text')?.textContent === 'Second')
      return Boolean(secondRequest && secondRequest.compareDocumentPosition(receipt) & Node.DOCUMENT_POSITION_FOLLOWING)
    })).toBe(true)
    expect(observedScopes.get('First')).toEqual(['Scale notes', 'Second source'])
    expect(materialReads).toEqual(['A reference interval contains eight divisions.'])
    await expect(desktop.getByText('DRAFT_NEVER_VISIBLE')).toHaveCount(0)
    await expect(right.locator('.agent-activity-strip, .agent-state-footer, .agent-tabs')).toHaveCount(0)
    await expect(right.getByRole('button', { name: '开始辅导', exact: true })).toHaveCount(0)
    await expect(right.getByRole('button', { name: '回复选项' })).toHaveCount(0)
    await field.focus()
    await expect(field).toBeFocused()
    const materialsBeforeReply = await transport<LearningMaterialPage>(materialQuery)
    await field.fill(sidebarInput); await right.getByRole('button', { name: '发送消息' }).click()
    const request = right.getByRole('article', { name: '学习请求' }).filter({ hasText: 'End of my request.' })
    const reply = right.getByRole('article', { name: 'Agent 消息' }).filter({ hasText: 'AUTHORIZED_SIDEBAR' })
    await expect(request).toBeVisible()
    await expect(reply.getByText('End of the Agent response.')).toBeVisible()
    const requestBox = (await request.boundingBox())!, replyBox = (await reply.boundingBox())!
    expect(requestBox.x).toBeGreaterThan(replyBox.x)
    expect(requestBox.x + requestBox.width).toBeGreaterThan(replyBox.x + replyBox.width)
    expect(replyBox.y).toBeGreaterThan(requestBox.y)
    await expect(right.locator('.agent-message > header, .agent-message details')).toHaveCount(0)
    await expect(main.getByText('AUTHORIZED_SIDEBAR')).toHaveCount(0)
    expect(await transport<LearningMaterialPage>(materialQuery)).toEqual(materialsBeforeReply)
    const firstDocument = (await transport<LearningMaterialPage>(materialQuery)).materials.find(item => item.title === 'First')!
    revision = { document_id: firstDocument.document_id, version: firstDocument.version, block_id: 'block-1' }
    const article = main.locator(`[data-material-id="${revision.document_id}"]`), block = article.locator('[data-learning-block="block-1"]')
    await expect(article.getByRole('heading', { name: 'Continue reading' })).toBeVisible()
    const progressHost = await transport<{ workspace_generation: string; runtime_epoch: string }>({ type: 'host.capabilities' }, webA)
    const originalLesson = await transport<LearningFragment>({ type: 'host.learning.fragment', task_id, material_id: firstDocument.document_id }, webA)
    const projection = annotationProjection(originalLesson)
    const anchor = anchorFor(projection, { block_id: 'block-1', offset: projection.text.indexOf('This neighboring') }, { block_id: 'block-2', offset: 16 })!
    expect(anchor.quote).toContain('Continue reading')
    const annotationBase = { type: 'host.learning.annotation', task_id } as const
    const annotationKey = () => ({ ...annotationBase, operation_key: randomUUID(), expected_epoch: progressHost.runtime_epoch, workspace_generation: progressHost.workspace_generation })
    const mark = { ...annotationKey(), action: 'create', anchor, color: 'g', note: 'first' } as const
    await expect(transport({ ...mark, anchor: { ...anchor, quote: 'forged' } }, webA)).rejects.toThrow('SOURCE_STALE')
    const createdMark = await transport<{ annotation: Annotation }>(mark, webA)
    expect(await transport(mark, webB)).toEqual(createdMark)
    const markId = createdMark.annotation.id
    const changeMark = { ...annotationKey(), action: 'update', id: markId, expected_revision: 1, patch: { note: 'another window' } } as const
    expect(await transport(changeMark, webB)).toMatchObject({ revision: 2 })
    await expect(transport({ ...changeMark, ...annotationKey(), patch: { note: 'stale' } }, webA)).rejects.toThrow('REVISION_CONFLICT')
    expect(await transport({ ...annotationBase, action: 'list', color: 'g', has_note: true }, webA)).toMatchObject({ items: [{ id: markId, note: 'another window' }] })
    const cardKey = () => ({ operation_key: randomUUID(), expected_epoch: progressHost.runtime_epoch, workspace_generation: progressHost.workspace_generation })
    const draftCard = { annotation_id: markId, revision: 2, front: 'What is the reference?', back: anchor.quote }
    const commitCard = { type: 'host.learning.card', task_id, action: 'commit', items: [draftCard], ...cardKey() } as const
    await expect(transport({ ...commitCard, items: [draftCard, { ...draftCard, revision: 1 }] }, webA)).rejects.toThrow('REVISION_CONFLICT')
    expect(await transport({ ...annotationBase, action: 'list', has_card: true }, webB)).toMatchObject({ items: [] })
    const createdCards = await transport<{ card_ids: string[] }>({ ...commitCard, items: [draftCard] }, webA)
    expect(await transport({ ...commitCard, items: [draftCard] }, webB)).toEqual(createdCards)
    expect(await transport({ ...annotationBase, action: 'list', has_card: true }, webB)).toMatchObject({ items: [{ id: markId, card_ids: createdCards.card_ids }] })
    const flow = 'host.learning.card_flow'
    const ticket = await transport<import('../../src/shared/card-flow').FlowSnapshot>({ type: flow, action: 'open', ...cardKey() }, webA)
    expect(await transport({ type: flow, action: 'get' }, webB)).toMatchObject({ current: { item_id: ticket.current!.item_id } })
    const score = { type: flow, action: 'rate', task_id, expected_flow_revision: ticket.flow_revision, item_id: ticket.current!.item_id,
      card_id: ticket.current!.card_id, expected_revision: 1, rating: 1, elapsed_ms: 0, active_ranges: [], ...cardKey() } satisfies HostRequest
    const outcomes = await Promise.allSettled([transport(score, webA), transport({ ...score, ...cardKey() }, webB)])
    expect(outcomes.filter(outcome => outcome.status === 'fulfilled')).toHaveLength(1)
    expect(String(outcomes.find(outcome => outcome.status === 'rejected')?.reason)).toContain('REVISION_CONFLICT')
    expect(await transport({ type: 'host.learning.review', action: 'history', task_id, card_id: score.card_id }, webB)).toMatchObject({ items: [{ item_id: score.item_id, rating: 1 }] })
    const progressQuery = { type: 'host.learning.reading', action: 'progress', task_id, document_id: firstDocument.document_id, version: firstDocument.version } as const
    const sectionKey = (name: string) => article.getByRole('heading', { name, exact: true }).evaluate(node =>
      JSON.stringify([node.closest<HTMLElement>('[data-learning-block]')!.dataset.learningBlock, node.getAttribute('data-learning-section')]))
    const changedKey = await sectionKey('Published First'), unchangedKey = await sectionKey('Continue reading')
    const complete = { ...progressQuery, action: 'complete', section_key: changedKey, expected_revision: 0, operation_key: randomUUID(),
      expected_epoch: progressHost.runtime_epoch, workspace_generation: progressHost.workspace_generation } as const
    expect(await transport(progressQuery, webB)).toMatchObject({ total: 5, revision: 0, completed_keys: [] })
    const completionReceipt = await transport(complete, webA)
    expect(completionReceipt).toMatchObject({ revision: 1, completed_keys: [changedKey] })
    expect(await transport(complete, webB)).toEqual(completionReceipt)
    const concurrent = { ...complete, section_key: unchangedKey, operation_key: randomUUID() }
    await expect(transport(concurrent, webB)).rejects.toThrow('REVISION_CONFLICT')
    expect(await transport({ ...concurrent, expected_revision: 1 }, webB)).toMatchObject({ revision: 2, completed_keys: [changedKey, unchangedKey] })
    expect(await transport({ ...complete, operation_key: randomUUID(), expected_revision: 2 }, webA)).toMatchObject({ revision: 2 })
    const directory = main.getByRole('navigation', { name: '学习材料目录' })
    const currentFirst = directory.getByRole('button', { name: 'First', exact: true })
    await materialLink('First').click()
    const lessonProgress = main.locator('.shell-tabs > .task-progress')
    await expect(lessonProgress).toHaveText('40%')
    await expect(lessonProgress.getByRole('progressbar')).toHaveAccessibleName('已完成 2 / 5 节')
    const continueReading = directory.getByRole('button', { name: 'Continue reading', exact: true })
    const nestedChapter = directory.getByRole('button', { name: 'Compare two scales', exact: true })
    const expandChapter = directory.getByRole('button', { name: '展开：Continue reading', exact: true })
    const collapseChapter = directory.getByRole('button', { name: '折叠：Continue reading', exact: true })
    await expect(nestedChapter).toBeHidden()
    await expandChapter.focus(); await expandChapter.press('Enter')
    await expect(collapseChapter).toHaveAttribute('aria-expanded', 'true')
    await nestedChapter.click()
    await expect(article.getByRole('heading', { name: 'Compare two scales' })).toBeFocused()
    await expect(article.getByRole('heading', { name: 'Compare two scales' })).toBeInViewport()
    await expect(nestedChapter).toHaveAttribute('aria-current', 'location')
    expect(await article.getByRole('heading', { name: 'Compare two scales' }).evaluate(heading =>
      heading.getBoundingClientRect().top >= heading.closest('.learning-scroll')!.getBoundingClientRect().top)).toBe(true)
    const scrollArea = main.locator('.material-layout > .learning-scroll')
    await scrollArea.hover()
    await desktop.mouse.wheel(0, -2000)
    await expect(directory.getByRole('button', { name: 'Published First', exact: true })).toHaveAttribute('aria-current', 'location')
    await expect(lessonProgress).toHaveText('40%')
    expect(await transport(progressQuery, webB)).toMatchObject({ revision: 2, completed_keys: [changedKey, unchangedKey] })
    await nestedChapter.click()
    const readerWidth = () => main.locator('.material-layout > .learning-scroll').evaluate(reader => reader.clientWidth)
    const splitWidth = await readerWidth()
    await main.getByRole('button', { name: '收起目录', exact: true }).press('Enter')
    await expect(directory).toBeHidden()
    const showDirectory = main.getByRole('button', { name: '展开目录', exact: true })
    await expect(showDirectory).toBeFocused()
    expect(await readerWidth()).toBeGreaterThan(splitWidth)
    await showDirectory.press('Enter')
    await expect(directory).toBeVisible()
    await expect(nestedChapter).toHaveAttribute('aria-current', 'location')
    await collapseChapter.click(); await expect(nestedChapter).toBeHidden()
    await continueReading.focus(); await continueReading.press('Enter')
    await expect(article.getByRole('heading', { name: 'Continue reading' })).toBeFocused()
    const duplicates = directory.getByRole('button', { name: 'Again', exact: true })
    await expect(duplicates).toHaveCount(2)
    for (const index of [0, 1]) {
      await duplicates.nth(index).click()
      await expect(article.getByRole('heading', { name: 'Again', exact: true }).nth(index)).toBeFocused()
    }
    await expect(directory.getByRole('button', { name: 'Not a section' })).toHaveCount(0)
    const ambiguous = await transport<{ request_id: string }>(make('Which example did you mean?'), webA)
    await expect.poll(async () => (await status(ambiguous.request_id)).run_state).toBe('completed')
    const clarification = right.getByRole('article', { name: 'Agent 需要确认' })
    await expect(clarification).toContainText('Do you mean the first or the second example?')
    await expect(clarification).not.toContainText('## Which example?')
    const fullClarification = clarification.getByText('The originals are still available.', { exact: false })
    await expect(fullClarification).toBeVisible()
    await expect(clarification.getByRole('heading', { name: 'Which example?' })).toBeVisible()
    expect((await transport<LearningMaterialPage>(materialQuery)).materials).toHaveLength(3)
    const stable = await block.getAttribute('id')
    const selected = block.getByText('The word failed is part of this lesson.', { exact: true })
    revision!.fragment_id = await selected.getAttribute('data-learning-edit-fragment') ?? undefined
    expect(revision!.fragment_id).toBe('paragraph:3')
    await expect(block.getByText(/^(追问这段|补充材料)$/)).toHaveCount(0)
    await selected.click({ button: 'right' })
    await desktop.getByRole('menuitem', { name: '引用', exact: true }).click()
    await expect(field).toBeFocused()
    await expect(right.locator('.passage-chip').getByText('Published First · 第 3 行', { exact: true })).toBeVisible()
    await field.fill('I do not understand this'); await right.getByRole('button', { name: '发送消息' }).click()
    const destinationQuestion = 'Should I explain here or replace the selected paragraph?'
    const destinationCard = right.getByRole('article', { name: 'Agent 需要确认' }).filter({ hasText: destinationQuestion })
    await expect(destinationCard).toBeVisible()
    expect(submittedMaterial).toBe(firstDocument.document_id)
    await expect(main.getByText(destinationQuestion)).toHaveCount(0)
    await expect(block.getByRole('heading', { name: 'Published First' })).toBeVisible()
    await destinationCard.getByRole('button', { name: '回答此问题' }).click()
    await expect(field).toBeFocused()
    await field.fill('Replace that paragraph in the material'); await right.getByRole('button', { name: '发送消息' }).click()
    await expect.poll(() => relatedRead).toBe(true)
    await continueReading.click()
    const unchanged = article.getByRole('heading', { name: 'Continue reading' })
    const top = await unchanged.evaluate(node => node.getBoundingClientRect().top)
    applyRevision()
    await expect(block.getByText('The new explanation uses', { exact: false })).toBeVisible()
    const revisedFirst = (await transport<LearningMaterialPage>(materialQuery)).materials.find(item => item.document_id === firstDocument.document_id)!
    await expect(transport({ ...complete, operation_key: randomUUID(), expected_revision: 2 }, webB)).rejects.toThrow('SOURCE_STALE')
    expect(await transport({ ...progressQuery, version: revisedFirst.version }, webA)).toMatchObject({ revision: 2, completed_keys: [unchangedKey] })
    await expect(lessonProgress).not.toHaveText('40%')
    await expect(transport({ ...mark, ...annotationKey() }, webB)).rejects.toThrow('SOURCE_STALE')
    const relocation = await transport<Resolution>({ ...annotationBase, action: 'resolve', id: markId, target_version: revisedFirst.version }, webB)
    expect(relocation.state).toBe('exact')
    expect(await transport({ ...annotationBase, action: 'get', id: markId }, webA)).toMatchObject({ revision: 2, anchor })
    expect(await transport({ ...annotationKey(), action: 'reanchor', id: markId, expected_revision: 2, anchor: relocation.candidates[0]! }, webA))
      .toMatchObject({ revision: 3, annotation: { note: 'another window', anchor: { version: revisedFirst.version, quote: anchor.quote } } })
    await expect(block.getByRole('heading', { name: 'Published First' })).toBeVisible()
    await expect(block.getByText('This neighboring paragraph stays exactly as written.', { exact: true })).toBeVisible()
    await expect(unchanged).toBeFocused()
    expect(Math.abs(await unchanged.evaluate(node => node.getBoundingClientRect().top) - top)).toBeLessThan(3)
    await expect(block).toHaveAttribute('id', stable!)
    await expect(article.getByRole('heading', { name: 'Continue reading' })).toBeVisible()
    await expect(right.getByText('The new explanation uses', { exact: false })).toHaveCount(0)
    const tasksOpen = await desktop.locator('#toggle-left').getAttribute('aria-expanded')
    await desktop.setViewportSize({ width: 680, height: 760 })
    await desktop.locator('.shell-bottom').getByRole('button', { name: /Agent/ }).click()
    await expect(field).toBeVisible()
    expect(await right.locator('.agent-state-scroll[data-agent-view="chat"]').evaluate(thread => thread.scrollWidth <= thread.clientWidth)).toBe(true)
    const send = right.getByRole('button', { name: '启动 Agent' })
    await expect(send).toBeInViewport({ ratio: 1 })
    expect(await send.evaluate(button => {
      const bounds = button.getBoundingClientRect(), composer = button.closest('form')!.getBoundingClientRect()
      return bounds.top >= composer.top && bounds.bottom <= composer.bottom && bounds.right <= composer.right
    })).toBe(true)
    await field.fill('Draft stays in the Agent panel')
    await expect(materialLink('First')).toHaveCount(1)
    await materialLink('First').click()
    await expect(block).toBeFocused()
    await expect(block.getByText('The new explanation uses', { exact: false })).toBeVisible()
    await desktop.setViewportSize({ width: 500, height: 760 })
    const toggle = main.getByRole('button', { name: '目录', exact: true })
    await expect(toggle).toBeVisible(); await expect(directory).toBeHidden()
    await toggle.click(); await expect(directory).toBeVisible()
    await main.getByRole('button', { name: '收起目录', exact: true }).click()
    await expect(directory).toBeHidden()
    await toggle.click()
    await duplicates.nth(0).click()
    await expect(directory).toBeHidden()
    await expect(article.getByRole('heading', { name: 'Again', exact: true }).nth(0)).toBeFocused()
    await desktop.setViewportSize({ width: 1360, height: 880 })
    await expect(field).toHaveValue('Draft stays in the Agent panel')
    await expect(desktop.locator('#toggle-left')).toHaveAttribute('aria-expanded', tasksOpen!)
    await field.clear()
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
    await right.getByRole('button', { name: '启动 Agent' }).click()
    await materialLink('Next step').click()
    await expect(main.getByRole('heading', { name: 'Published Next step' })).toBeVisible()
    await currentFirst.click()
    expect(observedScopes.get('{"action":"continue_task"}')).toEqual(['Scale notes'])
    const choice: MaterialQuestion = { document_id: firstDocument.document_id, block_id: 'block-3', question_revision: 1 }
    const free = { ...choice, block_id: 'block-4' }
    const practice = (question: MaterialQuestion, page = desktop) => transport<PracticeState>({ type: 'host.learning.practice', task_id, question, action: 'view' }, page)
    const choiceRegion = main.getByRole('region', { name: 'Scale check' })
    const freeRegion = main.getByRole('region', { name: 'Reasoning check' })
    await choiceRegion.getByRole('radio', { name: 'The second' }).check()
    await choiceRegion.getByRole('button', { name: '保存选择' }).click()
    await expect.poll(async () => (await practice(choice, webA)).draft?.response).toEqual({ choice: 1 })
    expect((await practice(choice, webA)).attempts).toHaveLength(0)
    await choiceRegion.getByRole('radio', { name: 'The first' }).check()
    await materialLink('Next step').click(); await currentFirst.click()
    await expect(choiceRegion.getByRole('radio', { name: 'The first' })).toBeChecked()
    await choiceRegion.getByRole('radio', { name: 'The second' }).check()
    await choiceRegion.getByText('题目帮助').click()
    await expect(choiceRegion.getByRole('button', { name: /看解法/ })).toBeDisabled()
    await choiceRegion.getByRole('button', { name: '看提示' }).click()
    await expect(choiceRegion.getByText('Look at one interval at a time.')).toBeVisible()
    await expect(desktop.getByText('RULED_LINE_PRIVATE_SOLUTION')).toHaveCount(0)
    await freeRegion.getByRole('button', { name: '自由作答' }).click()
    const answerPanel = right.getByRole('region', { name: '自由作答' })
    const freeDraft = 'I compare one marked interval on each scale.'
    await answerPanel.getByRole('textbox', { name: '自由作答' }).fill(freeDraft)
    await answerPanel.getByRole('button', { name: '返回提问' }).click()
    await freeRegion.getByRole('button', { name: '自由作答' }).click()
    await expect(answerPanel.getByRole('textbox', { name: '自由作答' })).toHaveValue(freeDraft)
    await answerPanel.getByRole('button', { name: '保存草稿' }).click()
    await expect.poll(async () => (await practice(free, webB)).draft?.response).toEqual({ text: 'I compare one marked interval on each scale.' })
    await answerPanel.getByRole('button', { name: '就此求助' }).click()
    await expect(freeRegion.getByText('Your interpretation uses the right comparison.')).toBeVisible()
    await expect(right.getByText('Your interpretation uses the right comparison.')).toHaveCount(0)
    await choiceRegion.getByRole('button', { name: '正式提交' }).click()
    await expect(choiceRegion.getByText('Feedback stays with the original scale.')).toBeVisible()
    const freeAnswer = 'Compare the distance between two marked ticks.', nextDraft = 'A new attempt, after the earlier answer.'
    await app.evaluate(({ ipcMain }, freeAnswer) => {
      const handlers = (ipcMain as any)._invokeHandlers, send = handlers.get('pliuna:request')
      handlers.set('pliuna:request', async (event: unknown, input: HostRequest) => {
        const reply = await send(event, input)
        if (input.type === 'request.submit' && input.learning_feedback && 'response' in input.learning_feedback
          && input.learning_feedback.response && 'text' in input.learning_feedback.response && input.learning_feedback.response.text === freeAnswer) {
          handlers.set('pliuna:request', send)
          await new Promise<void>(resolve => { (ipcMain as any).releaseFreePracticeReply = resolve })
        }
        return reply
      })
    }, freeAnswer)
    const freeInput = answerPanel.getByRole('textbox', { name: '自由作答' })
    await freeInput.fill(freeAnswer)
    await answerPanel.getByRole('button', { name: '正式提交' }).click()
    const releaseFree = () => app!.evaluate(({ ipcMain }) => (ipcMain as any).releaseFreePracticeReply?.())
    try {
      await expect.poll(() => app!.evaluate(({ ipcMain }) => Boolean((ipcMain as any).releaseFreePracticeReply))).toBe(true)
      await freeInput.fill(nextDraft)
      await choiceRegion.getByRole('radio', { name: 'The first' }).check()
    } finally { await releaseFree() }
    await expect(answerPanel).toContainText('已确认提交。')
    await expect(freeInput).toHaveValue(nextDraft)
    await expect(choiceRegion.getByRole('radio', { name: 'The first' })).toBeChecked()
    await expect.poll(async () => (await practice(free)).attempts.filter(item => item.kind === 'formal')).toEqual([
      expect.objectContaining({ answer_id: expect.any(String), response: { text: freeAnswer }, assessment: expect.objectContaining({ result: 'partial' }), feedback: 'Your interpretation uses the right comparison.' }),
    ])
    const [matrixAnswer] = (await practice(free)).attempts.filter(item => item.kind === 'formal')
    const matrixAttempt = async (client = desktop) => (await practice(free, client)).attempts.filter(item => item.answer_id === matrixAnswer!.answer_id)
    const feedbackRequest = async (name: string, client: typeof webA) => {
      let release!: () => void
      const gate = { entered: false, wait: new Promise<void>(done => { release = done }), release: () => release() }
      feedbackGates.set(name, gate)
      const receipt = await transport<{ request_id: string; run_id: string }>({ ...make(`Feedback matrix: ${name}`),
        learning_feedback: { material_question: free, intent_key: matrixAnswer!.intent_key, answer_id: matrixAnswer!.answer_id! } }, client)
      await expect.poll(() => gate.entered).toBe(true)
      return { ...receipt, release: gate.release }
    }
    const matrixCard = freeRegion.locator('.material-exercise-attempt').filter({ hasText: freeAnswer })
    const older = await feedbackRequest('older', webA), newer = await feedbackRequest('newer', webB)
    await expect(matrixCard).toContainText('反馈请求处理中')
    await expect(matrixCard).toContainText(matrixAnswer!.feedback!)
    newer.release(); await expect.poll(async () => (await status(newer.request_id)).run_state).toBe('completed')
    older.release(); await expect.poll(async () => (await status(older.request_id)).run_state).toBe('completed')
    expect(await matrixAttempt()).toMatchObject([{ assessment: { result: 'partial', reason: 'Confirmed matrix feedback: newer.' } }])
    for (const mode of ['sidebar', 'quiet', 'cancel'] as const) {
      const next = await feedbackRequest(mode, webA)
      await expect.poll(() => matrixAttempt(webB)).toEqual([expect.objectContaining({ request_id: next.request_id, in_progress: true,
        feedback_request_id: newer.request_id, feedback: 'Confirmed matrix feedback: newer.' })])
      if (mode === 'cancel') await transport({ type: 'run.cancel', task_id, run_id: next.run_id }, webB)
      next.release()
      await expect.poll(() => matrixAttempt(webB)).toEqual([expect.objectContaining({ request_id: next.request_id, in_progress: false,
        state: mode === 'cancel' ? 'cancelled' : 'completed', feedback_request_id: newer.request_id, feedback: 'Confirmed matrix feedback: newer.' })])
    }
    const held = await Promise.all(Array.from({ length: 8 }, (_, index) => transport<{ request_id: string; run_id: string }>(make(`Hold feedback admission ${index}`, 'sidebar'))))
    await expect.poll(async () => (await Promise.all(held.map(row => status(row.request_id)))).every(row => row.run_state === 'running')).toBe(true)
    const needsConfirmation = async (name: string) => {
      const input = { ...make(`Feedback matrix: ${name}`), learning_feedback: { material_question: free, intent_key: matrixAnswer!.intent_key, answer_id: matrixAnswer!.answer_id! } }
      const receipt = await transport<{ request_id: string }>(input, webA)
      await transport({ type: 'approval.configure', mode: 'manual', model_id: '', confirm_external_processing: false })
      await expect.poll(() => matrixAttempt()).toEqual([expect.objectContaining({ latest_request: { request_id: receipt.request_id,
        state: 'confirmation_required', reason: 'REQUEST_CONFIGURATION_CHANGED' }, feedback_request_id: newer.request_id })])
      await expect(matrixCard).toContainText('反馈请求待本人确认')
      await expect(matrixCard).toContainText('Confirmed matrix feedback: newer.')
      await matrixCard.getByRole('button', { name: '查看待确认反馈请求' }).click()
      const queue = desktop.getByRole('dialog', { name: '请求需要确认' })
      await expect(queue).toContainText(receipt.request_id)
      return { queue, receipt, input }
    }
    const cancelledRequest = await needsConfirmation('cancel while queued')
    await cancelledRequest.queue.getByRole('button', { name: '取消未启动请求' }).click()
    await expect.poll(async () => (await matrixAttempt())[0]?.latest_request).toMatchObject({ request_id: cancelledRequest.receipt.request_id, state: 'cancelled' })
    await cancelledRequest.queue.getByRole('button', { name: '关闭弹窗' }).click()
    await expect(matrixCard).toContainText('反馈请求已取消')
    const confirmedRequest = await needsConfirmation('confirm after config')
    await confirmedRequest.queue.getByRole('button', { name: '仅用成功材料继续' }).click()
    for (const row of held) await transport({ type: 'run.cancel', task_id, run_id: row.run_id })
    releaseAdmission()
    await expect.poll(async () => (await matrixAttempt())[0]?.latest_request).toMatchObject({ request_id: confirmedRequest.receipt.request_id, state: 'completed' })
    await confirmedRequest.queue.getByRole('button', { name: '关闭弹窗' }).click()
    expect(await transport(confirmedRequest.input, webB)).toMatchObject({ request_id: confirmedRequest.receipt.request_id })
    await expect(right.getByText('Sidebar only in the feedback matrix.', { exact: true })).toBeVisible()
    await expect(right.getByText('Confirmed queue request replied only in the sidebar.', { exact: true })).toBeVisible()
    await expect(freeRegion.getByText('Confirmed queue request replied only in the sidebar.', { exact: true })).toHaveCount(0)
    expect(await matrixAttempt()).toMatchObject([{
      latest_request: { request_id: confirmedRequest.receipt.request_id, state: 'completed' }, feedback_request_id: newer.request_id,
    }])
    expect((await practice(free)).attempts.filter(item => item.kind === 'formal')).toHaveLength(1)
    await info.attach('parallel-feedback-confirmation', { contentType: 'application/json', body: JSON.stringify({ older: older.request_id, newer: newer.request_id, answer: await matrixAttempt(), sends: feedbackGates.size }) })
    const waitingKey = randomUUID()
    const waitingInput: HostRequest = { ...make('Assess the exact answer'), request_key: randomUUID(), learning_feedback: { intent_key: waitingKey, material_question: free } }
    const waiting = await transport<{ request_id: string }>(waitingInput, webA)
    await expect.poll(async () => (await status(waiting.request_id)).run_state).toBe('waiting')
    const reviewObject = await transport<{ object_id: string }>({ type: 'host.learning.practice', task_id, question: choice, action: 'review' }, webB)
    const scheduleKey = randomUUID()
    const mixed = await Promise.all([
      transport<{ request_id: string }>(make('Foreground while parked'), webB),
      transport({ type: 'host.learning.practice', task_id, question: free, action: 'help', purpose: 'hint', model_config_id: model, prepare: true }, webA),
      transport({ type: 'host.learning.continuity', task_id, action: 'review.schedule', expected_epoch: (await transport<{ runtime_epoch: string }>({ type: 'task.snapshot', task_id })).runtime_epoch,
        operation_key: scheduleKey, due_at: 0, label: 'Scale check', object_id: reviewObject.object_id }),
    ])
    await expect.poll(async () => (await status(mixed[0].request_id)).run_state).toBe('completed')
    await expect.poll(async () => (await practice(free, webA)).help?.help.hint?.state).toBe('ready')
    expect((await status(waiting.request_id)).run_state).toBe('waiting')
    await transport({ type: 'host.learning.reading', task_id, action: 'save', anchor: { document_id: free.document_id, block_id: free.block_id } })
    await info.attach('mixed-practice-recovery', { contentType: 'application/json', body: JSON.stringify({ task_id, choice, free, mixed, waiting, scheduleKey, choiceState: await practice(choice), reading: await transport({ type: 'host.learning.reading', task_id, action: 'view' }) }, null, 2) })
    const cancelled = await transport<{ request_id: string; run_id: string }>(make('Cancelled material'), webB)
    await expect.poll(() => cancelStarted).toBe(true)
    await transport({ type: 'run.cancel', task_id, run_id: cancelled.run_id }, webA)
    releaseCancelled()
    await expect.poll(async () => (await status(cancelled.request_id)).run_state).toBe('cancelled')
    expect((await transport<LearningMaterialPage>(materialQuery)).materials.some(item => item.request_id === cancelled.request_id)).toBe(false)
    const manifest = { type: 'host.learning.fragment', task_id, material_id: firstDocument.document_id } as const
    const baseline = await transport<LearningFragment>(manifest, webB)
    insertTarget = { documentId: baseline.document_id, version: baseline.version, blockId: 'block-2' }
    const insert = make('Add a worked note to the first section')
    let inserted: { request_id: string; run_id: string } | undefined
    let loseReply!: () => void
    const inFlight = new Promise<void>(resolve => { loseReply = resolve })
    await webA.route('**/_pliuna/request', async route => {
      const input = route.request().postDataJSON() as HostRequest
      if (input.type !== 'request.submit' || input.request_key !== insert.request_key) return route.continue()
      const reply = await route.fetch()
      inserted = unpack(await reply.json())
      await inFlight
      await route.abort('connectionreset')
    })
    const lost = webA.evaluate(sendTestRequest, insert).catch(() => null)
    let insertedFragment: LearningFragment, insertionFlow: FlowDetail
    try {
      await expect.poll(() => !!inserted).toBe(true)
      await expect.poll(async () => (await status(inserted!.request_id)).run_state).toBe('completed')
      insertedFragment = await transport<LearningFragment>(manifest, webB)
      expect(insertedFragment.version).not.toBe(baseline.version)
      expect(insertedFragment.blocks.map(block => block.id)).toEqual(baseline.blocks.map(block => block.id))
      expect(insertedFragment.blocks.filter(block => block.id !== 'block-2')).toEqual(baseline.blocks.filter(block => block.id !== 'block-2'))
      const source = baseline.blocks[1]!.fallback, boundary = source.indexOf('## Again')
      expect(insertedFragment.blocks[1]!.fallback).toBe(source.slice(0, boundary) + '\n\n## Inserted checkpoint\n\nWorked note: $3/8$.\n\n' + source.slice(boundary))
      expect(insertReceipt).toMatchObject({ status: 'ok', data: { state: 'committed', document: { documentId: baseline.document_id }, edits: ['insert'] } })
      insertionFlow = await transport<FlowDetail>({ type: 'host.execution.flow', mode: 'locate', task_id, target: { kind: 'request', id: inserted!.request_id } }, webB)
      expect(insertionFlow.delivery.items.filter(item => item.confirmed)).toHaveLength(1)
      expect(insertionFlow.delivery.items[0]?.result).toMatchObject({ kind: 'material', document_id: baseline.document_id, version: insertedFragment.version, block_id: 'block-2' })
      await expect(article.getByText('Worked note:', { exact: false })).toBeVisible()
      await expect(article.locator('[data-learning-block="block-2"] math')).toHaveCount(1)
      await expect(directory.locator(`[data-material-entry="${baseline.document_id}"]`)).toHaveCount(1)
    } finally { loseReply() }
    expect((await lost)?.ok ?? false).toBe(false)
    await webA.unroute('**/_pliuna/request')
    const checkpoint = directory.getByRole('button', { name: 'Inserted checkpoint', exact: true })
    await checkpoint.click()
    await expect(checkpoint).toHaveAttribute('aria-current', 'location')
    const reading = () => transport<{ document_id: string; block_id?: string; section_key?: string }>({ type: 'host.learning.reading', task_id, action: 'view' })
    const checkpointAnchor = { document_id: baseline.document_id, block_id: 'block-2',
      section_key: await article.getByRole('heading', { name: 'Inserted checkpoint' }).getAttribute('data-learning-section') }
    await expect.poll(reading).toMatchObject(checkpointAnchor)
    const oldReceipt = await inspectRequest(desktop, firstDocument.request_id)
    await oldReceipt.getByRole('button', { name: '查看材料版本' }).click()
    const receiptArticle = desktop.locator(`[data-material-id="${baseline.document_id}"]`)
    await expect(receiptArticle.getByRole('heading', { name: 'Published First' })).toBeVisible()
    await expect(receiptArticle.getByText('Worked note:', { exact: false })).toHaveCount(0)
    await directory.getByRole('button', { name: 'Continue reading', exact: true }).click()
    await expect(receiptArticle.getByRole('heading', { name: 'Continue reading' })).toBeFocused()
    await expect(receiptArticle.getByText('Worked note:', { exact: false })).toHaveCount(0)
    expect(await reading()).toMatchObject(checkpointAnchor)
    await currentFirst.click()
    await expect(receiptArticle.getByText('Worked note:', { exact: false })).toBeVisible()
    await expect(receiptArticle.getByRole('heading', { name: 'Inserted checkpoint' })).toBeFocused()
    const historicalBlock = await transport<{ text: string }>({ type: 'host.learning.block', task_id, material_id: baseline.document_id,
      document_id: baseline.document_id, version: baseline.version, block_id: 'block-2' }, webB)
    expect(historicalBlock.text).not.toContain('Worked note:')
    await expect(materialLink('First')).toHaveCount(1)
    await materialLink('First').click()
    await expect(receiptArticle.locator('[data-learning-block="block-2"]')).toBeFocused()
    await expect(receiptArticle.getByText('Worked note:', { exact: false })).toBeVisible()
    const revisedReceipt = await inspectRequest(desktop, inserted!.request_id)
    await revisedReceipt.getByRole('button', { name: '查看材料版本' }).click()
    await expect(receiptArticle.getByText('Worked note:', { exact: false })).toBeVisible()
    await expect(desktop.locator(`[data-material-entry="${baseline.document_id}"]`)).toHaveCount(1)
    const secondInDirectory = directory.getByRole('button', { name: 'Second', exact: true })
    await secondInDirectory.click()
    await expect(main.getByRole('heading', { name: 'Published Second' })).toBeVisible()
    await expect.poll(reading).toMatchObject({ document_id: await secondInDirectory.getAttribute('data-material-entry') })
    await desktop.getByRole('button', { name: 'Other material library' }).first().click()
    await desktop.getByRole('button', { name: 'Formal material acceptance' }).first().click()
    await expect(main.getByRole('heading', { name: 'Published Second' })).toBeVisible()
    insertTarget = { ...insertTarget, version: insertedFragment.version }
    const precommitInput = make('Restart before this edit')
    const precommit = await transport<{ request_id: string }>(precommitInput, webB)
    await expect.poll(() => precommitStarted).toBe(true)
    expect(await transport<LearningFragment>(manifest)).toEqual(insertedFragment)
    const waitingClarification = await transport<{ request_id: string }>(make('Wait for a section choice across restart'), webB)
    await expect.poll(async () => (await status(waitingClarification.request_id)).run_state).toBe('waiting')
    await transport({ type: 'host.learning.reading', task_id, action: 'save', anchor: { document_id: free.document_id, block_id: free.block_id } })
    const before = await transport<LearningMaterialPage>(materialQuery)
    await info.attach('material-workspace-receipts', { contentType: 'application/json', body: JSON.stringify({ accepted, failed, before }, null, 2) })
    await app.close(); precommitRestarted = true; releasePrecommit(); app = await launch()
    await expect.poll(() => web({ type: 'task.snapshot', task_id }).then(response => unpack<Snapshot>(response).task.id)).toBe(task_id)
    expect(unpack<LearningMaterialPage>(await web(materialQuery))).toEqual(before)
    const reopenedEpoch = (await callWeb<Snapshot>({ type: 'task.snapshot', task_id })).runtime_epoch
    expect(unpack<{ request_id: string }>(await web({ ...later, expected_epoch: reopenedEpoch })).request_id).toBe(accepted.request_id)
    expect(await callWeb<LearningFragment>(manifest)).toEqual(insertedFragment)
    expect(await callWeb({ type: 'host.learning.request', task_id, request_key: insert.request_key, expected_epoch: reopenedEpoch })).toMatchObject({ request_id: inserted!.request_id, run_state: 'completed' })
    expect(await callWeb({ ...insert, expected_epoch: reopenedEpoch })).toMatchObject({ request_id: inserted!.request_id, run_state: 'completed' })
    const recoveredFlow = await callWeb<FlowDetail>({ type: 'host.execution.flow', mode: 'locate', task_id, target: { kind: 'request', id: inserted!.request_id } })
    expect(recoveredFlow.delivery).toEqual(insertionFlow.delivery)
    await info.attach('material-insertion-recovery', { contentType: 'application/json', body: JSON.stringify({ inserted, precommit, baseline, insertedFragment, insertReceipt, completedDelivery: recoveredFlow.delivery }, null, 2) })
    expect(unpack<LearningMaterialPage>(await web(materialQuery))).toEqual(before)
    const restored = await app.firstWindow()
    await configure(restored)
    await restored.getByRole('button', { name: 'Formal material acceptance' }).first().click()
    const restoredRight = restored.locator('#pane-right')
    const restoredQuestion = restoredRight.getByRole('article', { name: 'Agent 需要确认' }).filter({ hasText: 'Which section should we revisit after reopening?' })
    await restoredQuestion.getByRole('button', { name: '回答此问题' }).click()
    await restoredRight.locator('textarea').fill('The second section, please.')
    await restoredRight.getByRole('button', { name: '发送消息' }).click()
    await expect(restoredRight.getByText('We can revisit the second section now.', { exact: true })).toHaveCount(1)
    await expect(restored.getByRole('main').getByText('We can revisit the second section now.', { exact: true })).toHaveCount(0)
    await expect.poll(async () => (await callWeb<{ run_state: string }>({ type: 'request.status', task_id, request_id: waitingClarification.request_id })).run_state).toBe('completed')
    const pendingEdit = await callWeb<{ state: string; run_state: string; code: string }>({ type: 'request.status', task_id, request_id: precommit.request_id })
    if (pendingEdit.state === 'confirmation_required') {
      expect(pendingEdit.run_state).toBe('queued')
      await callWeb({ type: 'request.resolve', task_id, request_id: precommit.request_id, model_config_id: model, use_successful: false, replacements: [], confirm: true })
    }
    await expect.poll(() => callWeb<{ run_state: string }>({ type: 'request.status', task_id, request_id: precommit.request_id }).then(result => result.run_state), { message: JSON.stringify(pendingEdit) }).toMatch(/^(completed|interrupted|cancelled|failed)$/)
    const precommitFlow = await callWeb<FlowDetail>({ type: 'host.execution.flow', mode: 'locate', task_id, target: { kind: 'request', id: precommit.request_id } })
    expect(precommitFlow.delivery.items.filter(item => item.confirmed)).toHaveLength(0)
    // A background Web view can restore its reading anchor before it gets its full height.
    await restored.setViewportSize({ width: 1360, height: 130 })
    await restored.getByRole('button', { name: 'Formal material acceptance' }).first().dispatchEvent('click')
    const reopened = restored.getByRole('main').getByRole('region', { name: 'Reasoning check' })
    await expect(reopened).toBeAttached()
    await restored.setViewportSize({ width: 1360, height: 880 })
    await expect(reopened).toBeVisible()
    await expect.poll(() => restored.locator('.shell-grid').evaluate(workspace => {
      const frame = workspace.getBoundingClientRect()
      return ['#pane-left', 'main', '#pane-right'].map(selector => {
        const pane = workspace.querySelector(selector)!.getBoundingClientRect()
        return [Math.round(pane.top - frame.top), Math.round(frame.bottom - pane.bottom)]
      })
    })).toEqual([[0, 0], [0, 0], [0, 0]])
    expect(unpack(await web({ type: 'host.learning.reading', task_id, action: 'view' }))).toMatchObject({ document_id: free.document_id, block_id: free.block_id })
    // Simulate loss of the reply by consuming no response for the original operation.
    const expected_epoch = (unpack<{ runtime_epoch: string }>(await web({ type: 'task.snapshot', task_id }))).runtime_epoch
    expect(unpack(await web({ type: 'host.learning.continuity', task_id, action: 'status', expected_epoch, operation_key: scheduleKey }))).toMatchObject({ state: 'confirmed' })
    const original = { type: 'host.learning.practice', task_id, question: free, action: 'submit', expected_epoch, request_key: waitingKey, intent_key: waitingKey, response: { text: 'I compare one marked interval on each scale.' } } as const
    const dropReply = async (input: HostRequest) => {
      const dropped = await fetch(`${origin}/_pliuna/request`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
      expect(dropped.ok).toBeTruthy(); await dropped.body?.cancel()
    }
    await dropReply(original)
    const receipt = unpack<PracticeReceipt>(await web({ type: 'host.learning.practice', task_id, question: free, action: 'receipt', expected_epoch, intent_key: waitingKey }))
    expect(receipt.response).toEqual(original.response)
    expect(unpack(await web(original))).toEqual(receipt)
    await expect.poll(async () => unpack<PracticeState>(await web({ type: 'host.learning.practice', task_id, question: free, action: 'view' })).attempts.filter(attempt => attempt.intent_key === waitingKey && attempt.feedback).length).toBe(1)
    await expect(reopened.getByText('Your interpretation uses the right comparison.').last()).toBeVisible()
    const reopenedChoice = restored.getByRole('main').getByRole('region', { name: 'Scale check' })
    await expect(reopenedChoice.getByText('Feedback stays with the original scale.')).toBeVisible()
    await expect(restored.getByText('RULED_LINE_PRIVATE_SOLUTION')).toHaveCount(0)
    const reopenedFree = restored.getByRole('main').getByRole('region', { name: 'Reasoning check' })
    await reopenedFree.getByRole('button', { name: /自由作答/ }).click()
    const restoredAnswer = restored.getByRole('region', { name: '自由作答' })
    await restoredAnswer.getByRole('textbox', { name: '自由作答' }).fill(quietAnswer)
    await restoredAnswer.getByRole('button', { name: '正式提交', exact: true }).click()
    const quiet = reopenedFree.locator('.material-exercise-attempt').filter({ hasText: quietAnswer })
    await expect(quiet).toContainText('反馈请求已结束，没有就地反馈。')
    expect(quietRequests).toBe(1)
    const quietState = async () => unpack<PracticeState>(await web({ type: 'host.learning.practice', task_id, question: free, action: 'view' })).attempts
      .filter(item => 'text' in item.response && item.response.text === quietAnswer)
    const [quietOriginal] = await quietState()
    await quiet.getByRole('button', { name: '请求原作答反馈', exact: true }).click()
    await expect(quiet.getByLabel('作答反馈', { exact: true })).toContainText('Your interpretation uses the right comparison.')
    expect(await quietState()).toEqual([expect.objectContaining({ answer_id: quietOriginal!.answer_id, intent_key: quietOriginal!.intent_key })])
    expect(quietRequests).toBe(2)
    const confirmed = { type: 'host.learning.practice', task_id, question: free, action: 'view' } as const
    await dropReply(confirmed)
    const callsBeforeRestart = feedbackCalls
    await app.close(); app = await launch()
    await configure(await app.firstWindow())
    const replay = unpack<PracticeState>(await web(confirmed))
    expect(replay.attempts.filter(attempt => attempt.intent_key === waitingKey)).toEqual([expect.objectContaining({ answer_id: receipt.answer_id, request_id: waiting.request_id, feedback: 'Your interpretation uses the right comparison.' })])
    expect(replay.attempts.filter(attempt => attempt.kind === 'formative')).toEqual([expect.objectContaining({
      response: { text: freeDraft }, feedback: 'Your interpretation uses the right comparison.',
    })])
    expect(replay.attempts.filter(attempt => attempt.answer_id === matrixAnswer!.answer_id)).toEqual([expect.objectContaining({
      feedback: 'Confirmed matrix feedback: newer.', feedback_request_id: newer.request_id,
    })])
    expect(replay.attempts.filter(attempt => attempt.feedback_request_id === newer.request_id)).toHaveLength(1)
    const { runtime_epoch: lastEpoch, workspace_generation: lastWorkspace } = await callWeb<Snapshot>({ type: 'task.snapshot', task_id })
    expect(unpack(await web({ ...waitingInput, expected_epoch: lastEpoch }))).toMatchObject({ request_id: waiting.request_id, run_state: 'completed' })
    expect(feedbackCalls).toBe(callsBeforeRestart)
    const lastDesktop = await app.firstWindow()
    await lastDesktop.setViewportSize({ width: 1360, height: 880 })
    const lastWeb = await client()
    await lastWeb.setViewportSize({ width: 1360, height: 880 })
    const openTask = (page = lastWeb) => page.getByRole('button', { name: 'Formal material acceptance' }).first().click()
    await Promise.all([openTask(lastDesktop), openTask()])
    const paging = await callWeb<{ request_id: string }>({ ...make('Publish directory pagination examples'), expected_epoch: lastEpoch })
    // This fixture commits 22 independent pages before the model can close the turn.
    await expect.poll(async () => (await callWeb<{ run_state: string }>({ type: 'request.status', task_id, request_id: paging.request_id })).run_state, { timeout: 20_000 }).toBe('completed')
    for (const page of [lastDesktop, lastWeb]) {
      const paged = page.getByRole('navigation', { name: '学习材料目录' })
      if (await page.getByRole('button', { name: '目录', exact: true }).isVisible()) await page.getByRole('button', { name: '目录', exact: true }).click()
      await paged.getByRole('button', { name: '更早的学习材料' }).click()
      const same = paged.getByRole('button', { name: 'Same title', exact: true })
      await expect(same).toHaveCount(2)
      const ids = await same.evaluateAll(items => items.map(item => item.getAttribute('data-material-entry')))
      expect(new Set(ids).size).toBe(2)
      for (const index of [0, 1]) {
        if (!(await paged.isVisible())) await page.getByRole('button', { name: '目录', exact: true }).click()
        await same.nth(index).click()
        await expect(page.locator('[data-material-id]')).toHaveCount(1)
        await expect(page.locator('[data-material-id]')).toHaveAttribute('data-material-id', ids[index]!)
        await expect(page.getByText(`Document body ${1 - index}.`, { exact: true })).toBeVisible()
      }
    }
    const importedForWithdrawal = await callWeb<{ items: { operation_id: string }[] }>({ type: 'material.text', task_id, display_name: 'Withdrawable source', text: 'Source that will be removed.',
      registration: { batch_id: `material-v2:${randomUUID()}`, expected_epoch: lastEpoch, workspace_generation: lastWorkspace! } })
    const withdrawalOp = importedForWithdrawal.items[0]!.operation_id
    const withdrawalSource = async () => (await callWeb<{ items: { state: string; operation_id: string; resource: { id: string } }[] }>({ type: 'material.list', task_id })).items.find(item => item.operation_id === withdrawalOp)
    await expect.poll(async () => (await withdrawalSource())?.state).toBe('success')
    const publishedForWithdrawal = await callWeb<{ request_id: string }>({ ...make('Publish sourced directory example'), expected_epoch: lastEpoch, import_ids: [withdrawalOp] })
    const withdrawalState = () => callWeb<{ run_state: string; run_reason?: string }>({ type: 'request.status', task_id, request_id: publishedForWithdrawal.request_id })
    await expect.poll(async () => (await withdrawalState()).run_state).toMatch(/^(completed|failed)$/)
    const withdrawalOutcome = await withdrawalState()
    const withdrawalTurns = upstream.exchanges.slice(-6).map(({ body }) => {
      const item = body?.messages?.at(-1)
      return { role: item?.role, id: item?.tool_call_id, ...(item?.role === 'tool' ? { receipt: item.content } : {}) }
    })
    expect(withdrawalOutcome.run_state, JSON.stringify({ reason: withdrawalOutcome.run_reason, turns: withdrawalTurns })).toBe('completed')
    const lastMain = lastDesktop.getByRole('main')
    const lastDirectory = lastMain.getByRole('navigation', { name: '学习材料目录' })
    await lastDirectory.getByRole('button', { name: 'Withdrawable lesson', exact: true }).click()
    await lastDirectory.getByRole('button', { name: 'Restricted chapter', exact: true }).click()
    await expect(lastMain.getByRole('heading', { name: 'Restricted chapter' })).toBeFocused()
    await expect.poll(async () => callWeb({ type: 'host.learning.reading', task_id, action: 'view' })).toMatchObject({ block_id: 'block-1', section_key: expect.stringContaining('Restricted chapter') })
    await lastMain.locator('.learning-scroll:visible').evaluate(area => {
      area.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
      area.scrollTop = 100
    })
    await expect(lastMain.getByRole('heading', { name: 'Restricted chapter' })).not.toBeInViewport()
    await expect.poll(async () => {
      const anchor = await callWeb<{ block_id?: string; section_key?: string }>({ type: 'host.learning.reading', task_id, action: 'view' })
      return [anchor.block_id, anchor.section_key ?? null]
    }).toEqual(['block-1', null])
    await lastDesktop.reload(); await openTask(lastDesktop)
    await expect(lastMain.getByRole('heading', { name: 'Restricted chapter' })).toBeVisible()
    await expect(lastMain.getByText('Opening paragraph before the first heading.', { exact: true }).first()).toBeInViewport()
    const deliveries = async (id: string) => (await callWeb<FlowDetail>({ type: 'host.execution.flow', task_id, mode: 'locate', target: { kind: 'request', id } })).delivery.items
    const materials = async (id: string) => (await deliveries(id)).filter(item => item.result?.kind === 'material')
    expect(await materials(publishedForWithdrawal.request_id)).toHaveLength(1)
    await callWeb({ type: 'material.delete', task_id, resource_id: (await withdrawalSource())!.resource.id, confirm: true })
    expect(await materials(publishedForWithdrawal.request_id)).toHaveLength(0)
    expect(await deliveries(publishedForWithdrawal.request_id)).toContainEqual(expect.objectContaining({ confirmed: true }))
    await expect(lastMain.getByRole('heading', { name: 'Restricted chapter' })).toHaveCount(0)
    await expect(lastDirectory.getByRole('button', { name: 'Withdrawable lesson', exact: true })).toHaveCount(0)
    await expect(lastMain.getByRole('status').filter({ hasText: '这份材料已不可用' })).toBeVisible()
    expect(await callWeb({ type: 'host.learning.reading', task_id, action: 'view' })).toBeNull()
    await lastDirectory.getByRole('button', { name: '更早的学习材料' }).click()
    await lastDirectory.getByRole('button', { name: 'First', exact: true }).click()
    await expect(lastMain.getByRole('region', { name: 'Reasoning check' })).toBeVisible()
    expect(await callWeb<LearningFragment>(manifest)).toEqual(insertedFragment)
    const readOnly = await callWeb<{ request_id: string }>({ ...make('Only inspect the material list', 'sidebar'), expected_epoch: lastEpoch })
    await expect.poll(async () => (await callWeb<{ run_state: string }>({ type: 'request.status', task_id, request_id: readOnly.request_id })).run_state).toBe('completed')
    expect(await deliveries(readOnly.request_id)).toHaveLength(0)
    const confirmedThenFailed = await callWeb<{ request_id: string }>({ ...make('Publish before the closing summary'), expected_epoch: lastEpoch })
    await expect.poll(async () => (await callWeb<{ run_state: string }>({ type: 'request.status', task_id, request_id: confirmedThenFailed.request_id })).run_state).toBe('failed')
    expect(await materials(confirmedThenFailed.request_id)).toHaveLength(1)
    await info.attach('reconciled-answer', { contentType: 'application/json', body: JSON.stringify({ receipt, confirmedFeedback: replay.attempts.find(attempt => attempt.intent_key === waitingKey), feedbackCalls, elapsedMs: Math.round(performance.now() - started) }, null, 2) })

    const lastExercise = lastMain.getByRole('region', { name: 'Reasoning check' })
    await lastExercise.getByRole('button', { name: /自由作答/ }).click()
    const lastAnswer = lastDesktop.getByRole('region', { name: '自由作答' })
    const submitPractice = async (answer: string) => {
      await lastAnswer.getByRole('textbox', { name: '自由作答' }).fill(answer)
      await lastAnswer.getByRole('button', { name: '正式提交', exact: true }).click()
      return lastExercise.locator('.material-exercise-attempt').filter({ hasText: answer })
    }
    const sidebarOnly = await submitPractice(sidebarPracticeAnswer)
    await expect(sidebarOnly.getByRole('status')).toContainText('反馈请求处理中')
    await expect(sidebarOnly.getByRole('button', { name: '请求原作答反馈' })).toHaveCount(0)
    releasePracticeReply()
    await expect(lastDesktop.locator('#pane-right').getByText(sidebarPracticeReply, { exact: true })).toBeVisible()
    await expect(sidebarOnly.getByRole('status')).toContainText('反馈请求已结束，没有就地反馈')
    await expect(lastMain.getByText(sidebarPracticeReply, { exact: true })).toHaveCount(0)
    const failedPractice = await submitPractice(failedPracticeAnswer)
    await expect(failedPractice.getByRole('status')).toContainText('反馈请求失败，没有就地反馈')
    await expect(failedPractice.getByRole('button', { name: '请求原作答反馈' })).toBeEnabled()
    const attempts = (await callWeb<PracticeState>(confirmed)).attempts.filter(item => 'text' in item.response && [sidebarPracticeAnswer, failedPracticeAnswer].includes(item.response.text))
    expect(attempts.map(({ state, answer_id, in_progress, feedback }) => ({ state, answer_id, in_progress, feedback }))).toEqual([
      { state: 'failed', answer_id: expect.any(String), in_progress: false, feedback: undefined },
      { state: 'completed', answer_id: expect.any(String), in_progress: false, feedback: undefined },
    ])
    expect(practiceCalls).toEqual({ sidebar: 1, failed: 1 })
    await info.attach('practice-feedback-outcomes', { contentType: 'application/json', body: JSON.stringify({ attempts, practiceCalls, quietRequests, originalQuietAnswer: quietOriginal?.answer_id }) })
    revisedExercise = { documentId: free.document_id, version: (await callWeb<LearningFragment>(manifest)).version, blockId: free.block_id }
    const revisionRequest = await callWeb<{ request_id: string }>({ ...make('Revise the matrix question'), expected_epoch: lastEpoch,
      learning_workspace: { delivery: 'material', focus: { document_id: free.document_id, version: revisedExercise.version, block_id: free.block_id } } })
    await expect.poll(async () => (await callWeb<{ run_state: string }>({ type: 'request.status', task_id, request_id: revisionRequest.request_id })).run_state).toBe('completed')
    const revisionTwo = await callWeb<PracticeState>({ ...confirmed, question: { ...free, question_revision: 2 } })
    expect(revisionTwo).toMatchObject({ current: true, history: [1], attempts: [] })
    expect(await callWeb<PracticeState>(confirmed)).toMatchObject({ current: false, attempts: expect.arrayContaining([
      expect.objectContaining({ answer_id: matrixAnswer!.answer_id, feedback_request_id: newer.request_id }),
      expect.objectContaining({ kind: 'formative', feedback: 'Your interpretation uses the right comparison.' }),
    ]) })
  } finally { release(); releaseSecondUnit(); applyRevision(); releaseCancelled(); releasePrecommit(); releasePracticeReply(); releaseAdmission(); for (const gate of feedbackGates.values()) gate.release(); await app?.close(); await upstream.close(); await rm(root, { recursive: true, force: true }) }
})

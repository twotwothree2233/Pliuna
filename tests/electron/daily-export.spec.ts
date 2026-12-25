import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { LearningFragment, LearningMaterialPage } from '../../src/shared/learning-presentation'
import type { PracticeReceipt, PracticeState } from '../../src/shared/learning-practice'
import { currentInput, modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'

const executablePath: string = createRequire(import.meta.url)('electron')

test('daily learning keeps the lesson, local edit and exact practice receipt after restart', async () => {
  const title = 'Daily ratios', create = 'Create my lesson', revise = 'Explain the comparison in place'
  let edit: { documentId: string; version: string; blockId: string }
  const server = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    const tail = body.messages.at(-1)
    const last = tail.role === 'tool' ? tail : {content:currentInput(body.messages)}
    if (process.env.PLIUNA_SKILL_LOADING === 'progressive' && (last.content === create || last.content === revise)) {
      const group = last.content === create ? 'authoring' : 'editing'
      return toolStream(response, 'load_skill', { id: 'builtin:lecture', groups: [group] }, '', `daily-${group}`)
    }
    if (last.tool_call_id === 'daily-material') return toolStream(response, 'finish_work', {})
    if (last.tool_call_id === 'daily-read') {
      expect(JSON.parse(last.content).data.source.blockId).toBe(edit.blockId)
      return toolStream(response, 'content_submit', { documentId: edit.documentId, version: edit.version,
        edits: [{ type: 'replace', blockId: edit.blockId, body: '## Compare the ratios\n\nUse a common denominator.' }] }, '', 'daily-edit')
    }
    if (last.role === 'tool' && !['daily-authoring', 'daily-editing'].includes(last.tool_call_id)) return textStream(response, '')
    if (body.messages.some((item: { content?: string }) => item.content?.startsWith('{"original_question"'))) {
      return toolStream(response, 'deliver_learning_reply', { delivery: 'practice_feedback', text: 'You compared equal sized parts.' }, '', 'daily-feedback')
    }
    if (last.content === revise || last.tool_call_id === 'daily-editing') return toolStream(response, 'content_read', edit, '', 'daily-read')
    if (last.content === create || last.tool_call_id === 'daily-authoring') return toolStream(response, 'publish_learning_material', { title, blocks: [
      { kind: 'markdown', text: '## Read the ratios\n\nStart with two fractions.' },
      { kind: 'markdown', text: '## Compare the ratios\n\nCompare their values.' },
      { kind: 'exercise', label: 'Daily check', question: 'Which is larger, 1/2 or 1/3?', choices: ['1/2', '1/3'] },
      { kind: 'exercise', label: 'Explain your comparison', question: 'Why?', reveal: 'after_submit', solution: 'Three sixths exceed two sixths.' },
    ] }, '', 'daily-material')
    textStream(response, '')
  })
  const root = await mkdtemp(join(tmpdir(), 'pliuna-daily-learning-'))
  const launch = () => electron.launch({ executablePath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root } })
  let app = await launch(), page = await app.firstWindow()
  const call = async <T,>(input: HostRequest) => {
    const result = await page.evaluate(sendTestRequest, input)
    if (!result.ok) throw Error(`${input.type}: ${result.error.code} ${result.error.message}`)
    return result.data as T
  }
  try {
    await call({ type: 'model.configure', configuration: { id: 'daily', base_url: server.url, wire_model_id: 'wire', context_tokens: 48000, compatibility_profile: 'chat-max-tokens' }, api_key: 'synthetic', confirm_memory_only: true })
    await call({ type: 'model.test', model_id: 'daily', role: 'main', confirm_cost: true })
    const task_id = (await call<{ task: { id: string } }>({ type: 'task.create', title: title + ' workspace' })).task.id
    const open = () => page.locator('button.task-row').filter({ hasText: 'Daily ratios workspace' }).click()
    await page.reload(); await open()
    const submit = async (text: string) => {
      const request_key = randomUUID()
      const run = await call<{ request_id: string; run_id: string }>({ type: 'request.submit', task_id, request_key, text, model_config_id: 'daily', resource_ids: [], import_ids: [], learning_workspace: { delivery: 'material' } })
      await expect.poll(async () => (await call<{ run_state: string }>({ type: 'request.status', task_id, request_id: run.request_id })).run_state).toBe('completed')
      return { ...run, request_key }
    }
    const directory = () => call<LearningMaterialPage>({ type: 'host.learning.materials', task_id })
    const original = await submit(create)
    const [before] = (await directory()).materials
    expect(before).toMatchObject({ title, request_id: original.request_id })
    const fragment = () => call<LearningFragment>({ type: 'host.learning.fragment', task_id, material_id: before!.document_id })
    const first = await fragment()
    edit = { documentId: first.document_id, version: first.version, blockId: first.blocks[1]!.id }
    const chapter = () => page.getByRole('navigation', { name: '学习材料目录' }).getByRole('button', { name: 'Compare the ratios', exact: true })
    await chapter().click()
    await expect(page.getByRole('heading', { name: 'Compare the ratios' })).toBeFocused()
    const modified = await submit(revise)
    const [after] = (await directory()).materials
    expect((await directory()).materials).toHaveLength(1)
    expect(after).toMatchObject({ document_id: first.document_id, request_id: original.request_id })
    expect(after!.version).not.toBe(first.version)
    await expect(page.getByText('Use a common denominator.')).toBeVisible()
    const question = { document_id: first.document_id, block_id: first.blocks[2]!.id, question_revision: first.blocks[2]!.revision }
    const practice = () => call<PracticeState>({ type: 'host.learning.practice', task_id, question, action: 'view' })
    const exercise = () => page.getByRole('region', { name: 'Daily check' })
    await exercise().getByRole('radio', { name: '1/2', exact: true }).check()
    await exercise().getByRole('button', { name: '正式提交' }).click()
    await expect.poll(async () => (await practice()).attempts).toEqual([expect.objectContaining({ answer_id: expect.any(String), response: { choice: 0 } })])
    const [attempt] = (await practice()).attempts
    const receipt = () => call<PracticeReceipt>({ type: 'host.learning.practice', task_id, question, action: 'receipt', intent_key: attempt!.intent_key })
    const saved = await receipt()
    expect(saved).toMatchObject({ answer_id: attempt!.answer_id, question, response: { choice: 0 } })
    const free = { ...question, block_id: first.blocks[3]!.id, question_revision: first.blocks[3]!.revision }
    const freeRegion = () => page.getByRole('region', { name: 'Explain your comparison' })
    await freeRegion().getByText('题目帮助').click()
    await expect(freeRegion().getByRole('button', { name: /看解法/ })).toBeDisabled()
    for (let index = 0; index <= 8; index++) {
      const run = await call<{ request_id: string }>({ type: 'request.submit', task_id, model_config_id: 'daily', resource_ids: [], import_ids: [],
        text: `Compare step ${index}`, learning_feedback: { material_question: free, intent_key: randomUUID(),
          ...(index ? { formative: true as const } : { response: { text: 'I used sixths.' } }) } })
      await expect.poll(async () => (await call<{ run_state: string }>({ type: 'request.status', task_id, request_id: run.request_id })).run_state).toBe('completed')
    }
    await expect(freeRegion().getByRole('button', { name: '看解法', exact: true })).toBeEnabled()
    await app.close(); app = await launch(); page = await app.firstWindow(); await open()
    await expect(page.getByText('Use a common denominator.')).toBeVisible()
    await expect(freeRegion().getByText('I used sixths.')).toHaveCount(0)
    await freeRegion().getByRole('button', { name: '查看更早作答' }).click()
    await expect(freeRegion().getByText('I used sixths.')).toBeVisible()
    await expect(freeRegion().getByLabel('作答反馈', { exact: true })).toContainText('You compared equal sized parts.')
    await freeRegion().getByRole('button', { name: '查看较新作答' }).click()
    await expect(freeRegion().getByText('Compare step 8')).toBeVisible()
    expect((await directory()).materials).toEqual([after])
    await chapter().click()
    await expect(chapter()).toHaveAttribute('aria-current', 'location')
    expect(await receipt()).toEqual(saved)
    for (const run of [original, modified]) expect(await call({ type: 'host.learning.request', task_id, request_key: run.request_key })).toMatchObject({ request_id: run.request_id, run_id: run.run_id, run_state: 'completed' })
  } finally {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(window => window.destroy())).catch(() => {})
    await app.close().catch(() => {}); await server.close(); await rm(root, { recursive: true, force: true })
  }
})

import { inspectRequest } from '../helpers/agent-ui'
import { openWorkspaceTab } from '../helpers/workspace-ui'
import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostResponse, LearningFormFeedbackPage, Snapshot, TaskMessagePage } from '../../src/shared/types'
import type { LearningContinuityReceipt, LearningContinuityView } from '../../src/shared/learning-continuity'
import type { GuidanceState } from '../../src/shared/learning-guidance'
import type { LearningMaterialPage, MaterialQuestion } from '../../src/shared/learning-presentation'
import type { PracticeState } from '../../src/shared/learning-practice'
import { modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { reflectionBundle } from '../helpers/desktop-learning-model'
import { chooseModel } from '../helpers/settings-ui'

test('chat tutoring restores its review and exact form feedback after lost receipts and restart', async ({}, info) => {
  test.setTimeout(90_000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-continuity-'))
  const topic = '为什么基准在原点？', added = '另一个对象：测量距离。'
  const hint = '检查刻度的起点。', original = '原点是约定的基准位置。', secret = '隐藏解法不会投影到原题之外。'
  const transfer = '地图上的码头标为零。往东两格的位置怎么记？说明你的选择。'
  const attempt = '在码头右侧两格。', attemptFeedback = '你从同一基准开始计数。'
  const formalPrompt = '生成可提交的原题。', question = '用自己的话解释计数的基准。', response = '从选定的零点计数。', draftOnly = '仅保存为草稿的内容。'
  const formalFeedback = '这条反馈对应正式提交的基准题。'
  const waitPrompt = '等我正式提交，然后只反馈原题。'
  const exercisePrompt = '在学习材料里放一道练习。'
  const feedbackInputs: unknown[] = []
  const upstream = await modelServer(({ body }, res) => {
    if (synthetic(body, res)) return
    const entries = body.messages as { role: string; content?: string; tool_call_id?: string }[]
    const known = [topic, attempt, added, formalPrompt, waitPrompt, exercisePrompt]
    const current = entries.filter(item => item.role === 'user' && known.includes(item.content ?? '')).at(-1)?.content
    const receipt = (id: string) => {
      const result = entries.find(item => item.role === 'tool' && item.tool_call_id === id)
      return result && JSON.parse(result.content ?? '{}')
    }
    if (entries.some(item => item.role === 'system' && item.content?.includes('Use deliver_learning_reply with candidate'))) {
      if (receipt('prep')) return textStream(res, '')
      const target = entries.find(item => item.role === 'user' && item.content?.startsWith('{"learning_target"'))?.content
      const purpose = target && JSON.parse(target).learning_target
      return toolStream(res, 'deliver_learning_reply', { delivery: 'candidate', text: purpose === 'transfer' ? transfer : purpose === 'hint' ? hint : secret }, '', 'prep')
    }
    if (current === exercisePrompt) {
      if (receipt('exercise')) return textStream(res, '')
      return toolStream(res, 'publish_learning_material', { title: '基准练习', blocks: [{ kind: 'exercise', label: '原练习', question }] }, '', 'exercise')
    }
    if (current === topic) {
      if (receipt('explain')) return textStream(res, '')
      return toolStream(res, 'deliver_learning_reply', { text: original, delivery: 'sidebar', message_role: 'answer', optional_help: ['solution'] }, '', 'explain')
    }
    if (current === attempt) {
      if (receipt('feedback-chat')) return textStream(res, '')
      return toolStream(res, 'deliver_learning_reply', { text: attemptFeedback, delivery: 'sidebar', message_role: 'answer', attempt_result: 'correct' }, '', 'feedback-chat')
    }
    if (current === added) return textStream(res, '用单位比较距离。')
    if (current === formalPrompt) {
      if (receipt('form')) return textStream(res, '正式题已发布。')
      const bundle = structuredClone(reflectionBundle)
      bundle.html = bundle.html.replace('<p id="prompt"></p>', `<p id="prompt">${question}</p>`)
      bundle.state.initial = { response: '', prompt: question }
      return toolStream(res, 'publish_learning_pages', { pages: [{ slot: 'reflection', bundle, source_keys: [] }] }, '', 'form')
    }
    if (current === waitPrompt || body.tools?.some((tool: { function: { name: string } }) => tool.function.name === 'read_learning_attempt')) {
      if (receipt('feedback-form')) return textStream(res, '')
      const submitted = receipt('form-submitted')?.data ?? receipt('form-initial')?.data
      if (submitted?.submission === 'submitted') {
        feedbackInputs.push(submitted)
        return toolStream(res, 'deliver_learning_reply', { delivery: 'practice_feedback', text: formalFeedback }, '', 'feedback-form')
      }
      if (receipt('await-form')) return toolStream(res, 'read_learning_attempt', {}, '', 'form-submitted')
      if (submitted?.submission === 'not_submitted') return toolStream(res, 'await_learning_answer', {}, '', 'await-form')
      return toolStream(res, 'read_learning_attempt', {}, '', 'form-initial')
    }
    throw Error('Unrecognized continuity fixture request')
  })
  let app: ElectronApplication | undefined, page!: Page, task = '', port = '0'
  const model = 'lean-continuity-fixture'
  async function start() {
    app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: {
      ...process.env, PLIUNA_TEST_DATA: root, PLIUNA_WEB: '1', PLIUNA_WEB_PORT: port, PLIUNA_ENABLE_LEARNING_HARNESS: '1', ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '',
    } })
    page = await app.firstWindow()
    await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:\d+\//u)
    port = new URL(page.url()).port
    await page.setViewportSize({ width: 1400, height: 900 })
    await call({ type: 'model.configure', configuration: { id: model, base_url: upstream.url, wire_model_id: model, compatibility_profile: 'chat-max-tokens', context_tokens: 24000, max_output_tokens: 2400 }, api_key: 'isolated', confirm_memory_only: true })
  }
  const send = (request: HostRequest) => page.evaluate(sendTestRequest, request)
  async function call<T = unknown>(request: HostRequest): Promise<T> {
    const result = await send(request)
    if (!result.ok) throw Error(`${result.error.code}: ${result.error.message}`)
    return result.data as T
  }
  const submit = (text: string, fields?: Partial<Extract<HostRequest, { type: 'request.submit' }>>) => call<{ request_id: string; run_id: string }>({ type: 'request.submit', task_id: task, text,
    request_key: randomUUID(), model_config_id: model, import_ids: [], resource_ids: [], ...fields })
  const state = (request_id: string) => call<{ run_state: string; run_reason: string | null }>({ type: 'request.status', task_id: task, request_id })
  const history = () => call<LearningContinuityView>({ type: 'host.learning.continuity', task_id: task, action: 'view' })
  const agent = () => page.locator('#pane-right')
  const content = () => agent().getByRole('region', { name: '任务对话', exact: true })
  const panel = () => page.getByRole('dialog', { name: '学习记录与复习', exact: true })
  async function openPanel() {
    await agent().getByRole('button', { name: '更多 Agent 操作' }).click()
    await agent().getByRole('menuitem', { name: '学习记录与复习' }).click()
    await expect(panel()).toBeVisible()
  }
  const dueNow = () => call<GuidanceState>({ type: 'host.learning.guidance', task_id: task })
  const messages = () => call<TaskMessagePage>({ type: 'host.messages.page', task_id: task })
  async function dropAfterCommit(matches: (request: any) => boolean, error?: Extract<HostResponse, { ok: false }>['error']) {
    const capture: { input?: HostRequest; result?: HostResponse } = {}
    await page.route('**/_pliuna/request', async route => {
      const input = route.request().postDataJSON()
      if (capture.input || !matches(input)) return route.fallback()
      capture.input = input
      capture.result = await (await route.fetch()).json()
      if (error) await route.fulfill({ status: 500, json: { ok: false, error } })
      else await route.abort('connectionreset')
    })
    return capture
  }

  try {
    await start(); await chooseModel(page, model)
    await page!.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await page!.getByLabel('任务名称').fill('接续与回执验收')
    await page!.getByRole('button', { name: '创建任务', exact: true }).click()
    task = (await call<{ id: string }[]>({ type: 'host.tasks' }))[0]!.id
    await submit(topic, { learning_guidance: { kind: 'new', mode: 'explain' } })
    await expect(content()).toContainText(original)
    expect((await call<Snapshot>({ type: 'task.snapshot', task_id: task })).views).toEqual([])
    const object_id = (await dueNow()).id
    await expect(content()).toContainText(original)
    await expect.poll(async () => (await dueNow()).help.solution?.state).toBe('ready')
    await expect(content()).not.toContainText(secret)
    expect((await history()).reviews).toEqual([])
    for (const action of ['resume.save', 'self-assess'] as const) {
      const saving = action === 'resume.save'
      const dropped = await dropAfterCommit(input => input.type === 'host.learning.continuity' && input.action === action)
      await content().getByRole('button', { name: saving ? '保存续学点' : '记录自评', exact: true }).click()
      const draft = content().getByLabel(saving ? '续学备注' : '我理解了什么、哪里还有疑问')
      await draft.fill(saving ? '从零点继续' : '已理解零点的含义')
      await content().getByRole('button', { name: '确认保存', exact: true }).click()
      await expect.poll(() => dropped.result?.ok).toBe(true)
      await expect(content().getByRole('button', { name: '核对原操作' })).toBeEnabled()
      if (saving) await draft.fill('更新后的草稿')
      await openPanel()
      await panel().getByRole('button', { name: '核对原操作' }).click()
      await expect(panel()).toContainText('原操作已确认。')
      await panel().getByRole('button', { name: '关闭弹窗' }).click()
      if (saving) {
        await expect(draft).toHaveValue('更新后的草稿')
        await content().getByRole('button', { name: '取消', exact: true }).click()
      } else {
        await expect(content().getByRole('button', { name: '确认保存', exact: true })).toHaveCount(0)
        await expect(content()).not.toContainText('操作结果未知')
      }
    }
    await expect.poll(async () => (await history()).resume?.note).toBe('从零点继续')
    const newQuestion = content().getByRole('button', { name: '试一道新题', exact: true })
    await newQuestion.click()
    await expect(content()).toContainText(transfer)
    await expect(content()).not.toContainText(secret)
    await content().getByRole('button', { name: '返回原解释' }).click()
    await expect(content()).not.toContainText(transfer)
    await content().getByRole('button', { name: '查看新题' }).click()
    const discardedAttempt = await dropAfterCommit(input => input.type === 'request.submit' && input.learning_guidance?.attempt === 'transfer')
    await content().getByRole('button', { name: '提交新题尝试' }).click()
    await content().getByLabel('这次尝试').fill(attempt)
    await content().getByLabel('选择的方法（可选）').fill('零点作为参考')
    await content().getByRole('button', { name: '返回原解释' }).click()
    await content().getByRole('button', { name: '查看新题' }).click()
    await expect(content().getByLabel('这次尝试')).toHaveValue(attempt)
    await expect(content().getByLabel('选择的方法（可选）')).toHaveValue('零点作为参考')
    await content().getByRole('button', { name: '发送并获取反馈' }).click()
    await content().getByRole('button', { name: '核对原尝试' }).click()
    await expect(content()).toContainText('尝试已发送；反馈会回到这条作答。')
    expect(discardedAttempt.result?.ok).toBe(true)
    await expect.poll(async () => (await history()).facts[0]).toMatchObject({ kind: 'transfer', response: attempt, help: [], feedback_id: expect.any(String), result: 'correct' })

    await content().getByRole('button', { name: '安排复习' }).click()
    await content().getByLabel('复习主题').fill('复习零点')
    await content().getByLabel('复习时间').fill('2024-01-01T09:00')
    let delayedSchedule: HostRequest | undefined
    await page.route('**/_pliuna/request', async route => {
      const input = route.request().postDataJSON()
      if (delayedSchedule || input.type !== 'host.learning.continuity' || input.action !== 'review.schedule') return route.fallback()
      delayedSchedule = input
      await route.abort('connectionreset')
    })
    await content().getByRole('button', { name: '确认保存', exact: true }).click()
    await content().getByRole('button', { name: '核对原操作' }).click()
    await expect(content()).toContainText('暂未查到回执')
    await expect(content().getByRole('button', { name: '确认保存', exact: true })).toBeDisabled()
    await content().getByRole('button', { name: '放弃原操作' }).click()
    await expect(content().getByRole('button', { name: '确认保存', exact: true })).toBeEnabled()
    expect(await send(delayedSchedule!)).toMatchObject({ ok: false, error: { code: 'LEARNING_OPERATION_CONFLICT' } })
    expect((await history()).reviews).toEqual([])
    const lostPlan = await dropAfterCommit(input => input.type === 'host.learning.continuity' && input.action === 'review.schedule',
      { code: 'WEB_REQUEST_FAILED', requestDispatch: 'unknown', message: 'Query the original request.' })
    await content().getByRole('button', { name: '确认保存', exact: true }).click()
    await expect.poll(() => lostPlan.result?.ok).toBe(true)
    await expect(content().getByRole('button', { name: '确认保存', exact: true })).toBeDisabled()
    await expect(content().getByRole('button', { name: '核对原操作' })).toBeEnabled()
    expect((await history()).reviews).toMatchObject([{ object_id, status: 'due', revision: 1 }])
    await content().getByRole('button', { name: '停止本题辅导' }).click()
    await expect.poll(async () => (await history()).reviews.length).toBe(1)
    const changed = await submit(added, { learning_guidance: { kind: 'new', mode: 'explain' } })
    await expect.poll(async () => (await state(changed.request_id)).run_state).toBe('completed')

    const built = await submit(formalPrompt)
    await expect.poll(() => state(built.request_id)).toMatchObject({ run_state: 'completed', run_reason: null })
    const { views: [view] } = await call<Snapshot>({ type: 'task.snapshot', task_id: task })
    const form = view!.bundle.forms[0]!, identity = { view_id: view!.id, view_revision: view!.revision, form_id: form.id, intent_key: randomUUID() }
    const draft = (text: string, expected_state_revision: number) => call<{ state_revision: number }>({ type: 'draft.save', task_id: task,
      view_id: identity.view_id, view_revision: identity.view_revision, expected_state_revision, fields: [{ path: form.fields[0]!, value: text }] })
    const firstDraft = await draft(draftOnly, view!.state_revision)
    const parked = await submit(waitPrompt, { learning_feedback: identity })
    await expect.poll(async () => (await state(parked.request_id)).run_state).toBe('waiting')
    expect(feedbackInputs).toHaveLength(0)
    await app!.close(); await start()
    if (!(await content().isVisible())) await page.getByRole('button', { name: /接续与回执验收/ }).click()
    await openPanel()
    await panel().getByRole('button', { name: '核对原操作' }).click()
    const previousPlan = lostPlan.input!
    if (previousPlan.type !== 'host.learning.continuity' || previousPlan.action !== 'review.schedule') throw Error('Missing original review request')
    expect(await send(previousPlan)).toMatchObject({ ok: false, error: { code: 'WORKSPACE_CHANGED' } })
    const { runtime_epoch } = await call<Snapshot>({ type: 'task.snapshot', task_id: task })
    expect(await call({ ...previousPlan, expected_epoch: runtime_epoch })).toEqual(lostPlan.result?.ok ? lostPlan.result.data : undefined)
    await expect(panel()).toContainText('原操作已确认。')
    await expect(panel().getByText('复习零点', { exact: true })).toHaveCount(1)
    const noteSave = await dropAfterCommit(input => input.type === 'host.learning.continuity' && input.action === 'resume.save')
    await panel().getByRole('button', { name: '编辑备注' }).click()
    const note = panel().getByLabel('续学备注')
    await note.fill('已提交的备注')
    await panel().getByRole('button', { name: '保存备注' }).click()
    await expect.poll(() => noteSave.result?.ok).toBe(true)
    await note.fill('待保存的新备注')
    await panel().getByRole('button', { name: '核对原操作' }).click()
    await expect(note).toHaveValue('待保存的新备注')
    await panel().getByRole('button', { name: '保存备注' }).click()
    await expect(note).toHaveCount(0)
    await expect.poll(async () => (await history()).resume?.note).toBe('待保存的新备注')
    const reschedule = await dropAfterCommit(input => input.type === 'host.learning.continuity' && input.action === 'review.reschedule')
    await panel().getByRole('button', { name: '改期' }).click()
    await panel().getByLabel('复习时间').fill('2024-01-02T09:00')
    await panel().getByRole('button', { name: '保存新时间' }).click()
    await expect.poll(() => reschedule.result?.ok).toBe(true)
    await panel().getByRole('button', { name: '核对原操作' }).click()
    await expect(panel().getByLabel('复习时间')).toHaveCount(0)
    await expect.poll(async () => (await history()).reviews[0]?.revision).toBe(2)
    await panel().getByRole('button', { name: '改期' }).click()
    await panel().getByLabel('复习时间').fill('2024-01-03T09:00')
    const peerTime = Date.parse('2024-01-04T09:00')
    await call({ type: 'host.learning.continuity', task_id: task, action: 'review.reschedule', expected_epoch: runtime_epoch,
      operation_key: randomUUID(), plan_id: (await history()).reviews[0]!.id, revision: 2, due_at: peerTime })
    await expect(panel()).toContainText('复习安排已更新')
    await expect(panel().getByRole('button', { name: '保存新时间' })).toBeDisabled()
    await expect(panel().getByLabel('复习时间')).toHaveValue('2024-01-03T09:00')
    await panel().getByRole('button', { name: '改期' }).click()
    await expect(panel().getByLabel('复习时间')).toHaveValue('2024-01-04T09:00')
    const recall = await dropAfterCommit(input => input.type === 'host.learning.continuity' && input.action === 'review.recall')
    await panel().getByRole('button', { name: '先回忆' }).click()
    await expect(panel()).not.toContainText(original)
    await panel().getByLabel('先回忆，再对照').fill('看刻度的零点。')
    await panel().getByRole('button', { name: '记录回忆并对照' }).click()
    await expect.poll(() => recall.result?.ok).toBe(true)
    await panel().getByLabel('先回忆，再对照').fill('另外检查方向。')
    await panel().getByRole('button', { name: '核对原操作' }).click()
    await expect(panel()).toContainText(original)
    await expect(panel().getByLabel('未提交的补充')).toHaveValue('另外检查方向。')
    await expect(panel().getByRole('button', { name: '记录回忆并对照' })).toHaveCount(0)
    expect((await history()).facts.filter(fact => fact.kind === 'recall')).toMatchObject([{ response: '看刻度的零点。' }])
    for (const recovery of ['same-panel', 'reopen', 'reload']) {
      if (recovery !== 'same-panel') await openPanel()
      const resume = await dropAfterCommit(input => input.type === 'host.learning.continuity' && input.action === 'resume.open')
      await panel().getByRole('button', { name: '回到续学点' }).click()
      await expect.poll(() => resume.result?.ok).toBe(true)
      await expect(panel().getByRole('button', { name: '核对原操作' })).toBeEnabled()
      if (recovery !== 'same-panel') {
        await panel().getByRole('button', { name: '关闭弹窗' }).click()
        if (recovery === 'reload') {
          await page.reload()
          if (!(await content().isVisible())) await page.getByRole('button', { name: /接续与回执验收/ }).click()
        }
        await openPanel()
      }
      if (recovery === 'reopen') {
        let release!: () => void, pending = false
        const gate = new Promise<void>(resolve => { release = resolve })
        await page.route('**/_pliuna/request', async route => {
          const input = route.request().postDataJSON()
          if (input.type !== 'host.learning.materials' || !input.request_id || pending) return route.fallback()
          pending = true
          await gate
          await route.fulfill({ response: await route.fetch() })
        })
        try {
          await panel().getByRole('button', { name: '核对原操作' }).click()
          await expect.poll(() => pending).toBe(true)
          await panel().getByRole('button', { name: '关闭弹窗' }).click()
          await openWorkspaceTab(page, '材料')
        } finally { release() }
        await openPanel()
        await expect(panel().getByRole('button', { name: '核对原操作' })).toBeEnabled()
        await expect(page.locator('#tab-resources')).toHaveAttribute('aria-selected', 'true')
      }
      await panel().getByRole('button', { name: '核对原操作' }).click()
      await expect(panel()).toBeHidden()
      await expect(content().getByRole('article', { name: '学习请求' }).filter({ hasText: topic })).toBeFocused()
    }
    await expect(content()).toContainText(original)
    await expect(content()).not.toContainText(secret)
    await expect.poll(async () => (await dueNow()).id).toBe(object_id)
    await expect.poll(async () => (await state(parked.request_id)).run_state).toBe('waiting')

    await openPanel()
    const removed = await dropAfterCommit(input => input.type === 'host.learning.continuity' && input.action === 'resume.open')
    await panel().getByRole('button', { name: '回到续学点' }).click()
    await expect.poll(() => removed.result?.ok).toBe(true)
    await call({ type: 'host.learning.continuity', task_id: task, action: 'resume.remove', expected_epoch: runtime_epoch, operation_key: randomUUID() })
    await panel().getByRole('button', { name: '核对原操作' }).click()
    await expect(panel()).toContainText('续学点已变化或不可用')
    await expect(panel().getByRole('button', { name: '回到续学点' })).toHaveCount(0)
    await panel().getByRole('button', { name: '关闭弹窗' }).click()

    const secondDraft = await draft(response, firstDraft.state_revision)
    const row = await inspectRequest(page, parked.request_id)
    await row.getByRole('button', { name: '打开原练习', exact: true }).click()
    await expect(page.getByLabel('你的想法')).toHaveValue(response)
    const answers: Extract<HostRequest, { type: 'answer.submit' }>[] = []
    let accepted: HostResponse | undefined
    await page.route('**/_pliuna/request', async route => {
      const input = route.request().postDataJSON()
      if (input.type !== 'answer.submit' || answers.length >= 2 || answers.some(answer => answer.request_key === input.request_key)) return route.continue()
      answers.push(input)
      if (answers.length === 2) accepted = await (await route.fetch()).json()
      await route.abort('connectionreset')
    })
    const submitAnswer = page.getByRole('button', { name: '提交答案', exact: true })
    await submitAnswer.click()
    await expect(page.getByRole('button', { name: '放弃原提交', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: '放弃原提交', exact: true }).click()
    await expect(submitAnswer).toBeEnabled()
    expect(await send(answers[0]!)).toMatchObject({ ok: false, error: { code: 'HARNESS_REQUEST_ABANDONED' } })
    expect((await state(parked.request_id)).run_state).toBe('waiting')
    await submitAnswer.click()
    await expect(page.getByRole('button', { name: '查询已保存作答状态', exact: true })).toBeEnabled()
    expect(accepted?.ok).toBe(true)
    const answer = answers[1]!, request_key = answer.request_key!
    expect(answer).toMatchObject({ ...identity, expected_state_revision: secondDraft.state_revision })
    expect(request_key).not.toBe(answers[0]!.request_key)
    await page.getByRole('button', { name: '查询已保存作答状态', exact: true }).click()
    await expect(page.locator('.managed').getByRole('status')).toContainText('已同步保存状态')
    const confirmed = await call<{ answer_id: string }>({ type: 'answer.status', task_id: task, request_key })
    expect(await call(answer)).toEqual(confirmed)
    await expect.poll(async () => (await state(parked.request_id)).run_state).toBe('completed')
    await expect(agent()).not.toContainText(formalFeedback)
    const feedback = await call<LearningFormFeedbackPage>({ type: 'host.learning.form-feedback', task_id: task, answer_id: confirmed.answer_id })
    expect(feedback.text).toBe(formalFeedback)
    expect(feedbackInputs).toEqual([expect.objectContaining({ submitted_answer: { response }, original_question: expect.objectContaining({ view_revision: view!.revision, html: expect.stringContaining(question) }) })])
    expect(JSON.stringify(feedbackInputs)).not.toContain(draftOnly)
    expect((await messages()).items.filter(item => item.request_id === parked.request_id && item.role === 'assistant')).toHaveLength(1)
    expect((await call<Snapshot>({ type: 'task.snapshot', task_id: task })).answer_total).toBe(1)
    const prior = (await history()).reviews[0]!
    const expected_epoch = (await call<Snapshot>({ type: 'task.snapshot', task_id: task })).runtime_epoch
    const move = { type: 'host.learning.continuity' as const, task_id: task, action: 'review.reschedule' as const, expected_epoch, operation_key: randomUUID(), plan_id: prior.id, revision: prior.revision, due_at: Date.now() + 60_000 }
    const moved = await call<LearningContinuityReceipt>(move)
    expect(await call(move)).toEqual(moved)
    expect(await send({ type: 'host.learning.continuity', task_id: task, action: 'review.open', plan_id: prior.id, revision: prior.revision, mode: 'direct' })).toMatchObject({ ok: false, error: { code: 'LEARNING_REVIEW_CHANGED' } })
    await call({ type: 'host.learning.continuity', task_id: task, action: 'review.cancel', plan_id: prior.id, revision: prior.revision + 1, expected_epoch, operation_key: randomUUID() })
    expect((await history()).reviews).toMatchObject([{ revision: prior.revision + 2, status: 'cancelled', available: true }])
    expect((await history()).facts.map(fact => fact.kind).sort()).toEqual(['formal', 'recall', 'self-assessment', 'transfer'])
    const published = await submit(exercisePrompt, { learning_workspace: { delivery: 'material' } })
    await expect.poll(async () => (await state(published.request_id)).run_state).toBe('completed')
    const catalog = () => call<LearningMaterialPage>({ type: 'host.learning.materials', task_id: task })
    const material = (await catalog()).materials[0]!
    const practice = { type: 'host.learning.practice' as const, task_id: task, question: { document_id: material.document_id, block_id: 'block-1', question_revision: 1 } }
    const candidate_id = randomUUID()
    await call({ ...practice, action: 'help', purpose: 'transfer', operation_key: candidate_id, model_config_id: model })
    await expect.poll(async () => (await call<PracticeState>({ ...practice, action: 'view' })).help?.help.transfer?.state).toBe('opened')
    const variant = await call<{ question: MaterialQuestion }>({ ...practice, action: 'transfer.open', candidate_id })
    const reviewed = await call<{ object_id: string }>({ ...practice, ...variant, action: 'review' })
    const command = { type: 'host.learning.continuity' as const, task_id: task, expected_epoch, object_id: reviewed.object_id }
    await call({ ...command, action: 'review.schedule', label: '变式复习', due_at: 0, operation_key: randomUUID() })
    const future = Date.now() + 86400000
    for (let i = 1; i <= 40; i++) await call({ ...command, action: 'review.schedule', label: `后续计划 ${i}`, due_at: future + i, operation_key: randomUUID() })
    await call({ ...command, action: 'resume.save', note: '回到变式', operation_key: randomUUID() })
    await app!.close(); await start()
    await page.getByRole('button', { name: /接续与回执验收/ }).first().click()
    await openPanel()
    const plan = panel().getByRole('listitem').filter({ hasText: '变式复习' })
    await expect(plan).toContainText('待复习')
    await panel().getByRole('button', { name: '加载更多复习安排' }).click()
    const last = panel().getByRole('listitem').filter({ hasText: '后续计划 40' })
    await last.getByRole('button', { name: '取消复习' }).click()
    await last.getByRole('button', { name: '移除记录' }).click()
    await expect(last).toHaveCount(0)
    await plan.getByRole('button', { name: '直接查看' }).click()
    await plan.getByRole('button', { name: '定位原题' }).click()
    const exercise = page.locator('#learning-panel').getByRole('region', { name: '变式练习' })
    await expect(exercise).toContainText(transfer)
    expect((await catalog()).materials.map(entry => entry.document_id)).toEqual([material.document_id])
    await openWorkspaceTab(page, '内容')
    let releaseSave!: () => void
    const saved = new Promise<void>(resolve => { releaseSave = resolve })
    await page.route('**/_pliuna/request', async route => {
      if (route.request().postDataJSON().type === 'draft.save') await saved
      await route.continue()
    })
    try {
      await page.getByLabel('你的想法').fill('尚未保存的输入')
      const navigation = page.getByRole('navigation', { name: '主导航' })
      await navigation.getByRole('button', { name: '概览', exact: true }).click()
      await expect(page.getByRole('alert').filter({ hasText: '存在未保存或冲突输入' })).toBeVisible()
      await expect(navigation.getByRole('button', { name: '学习', exact: true })).toHaveAttribute('aria-current', 'page')
      await expect(page.getByLabel('你的想法')).toHaveValue('尚未保存的输入')
      await openPanel()
      const dropped = await dropAfterCommit(input => input.type === 'host.learning.continuity' && input.action === 'resume.open')
      await panel().getByRole('button', { name: '回到续学点' }).click()
      await expect.poll(() => dropped.result?.ok).toBe(true)
      await panel().getByRole('button', { name: '核对原操作' }).click()
      await expect(panel()).toContainText('请再次核对')
      await expect(page.locator('#tab-surface')).toHaveAttribute('aria-selected', 'true')
    } finally { releaseSave() }
    await expect(page.locator('.managed').getByRole('status')).toContainText('已保存')
    await panel().getByRole('button', { name: '核对原操作' }).click()
    await expect(panel()).toBeHidden()
    await expect(exercise).toBeVisible()
    const restoredEpoch = (await call<Snapshot>({ type: 'task.snapshot', task_id: task })).runtime_epoch
    const continuity = { type: 'host.learning.continuity' as const, task_id: task, expected_epoch: restoredEpoch }
    await call({ ...continuity, action: 'resume.save', object_id, note: '旧对话', operation_key: randomUUID() })
    await openPanel()
    const delayed = await dropAfterCommit(input => input.type === 'host.learning.continuity' && input.action === 'resume.open')
    await panel().getByRole('button', { name: '回到续学点' }).click()
    await expect.poll(() => delayed.result?.ok).toBe(true)
    let releaseLookup!: () => void, lookingUp = false
    const delayedLookup = new Promise<void>(resolve => { releaseLookup = resolve })
    await page.route('**/_pliuna/request', async route => {
      const input = route.request().postDataJSON()
      if (input.type !== 'host.learning.materials' || !input.request_id || lookingUp) return route.fallback()
      lookingUp = true
      await delayedLookup
      await route.fulfill({ response: await route.fetch() })
    })
    try {
      await panel().getByRole('button', { name: '核对原操作' }).click()
      await expect.poll(() => lookingUp).toBe(true)
      await panel().getByRole('button', { name: '关闭弹窗' }).click()
      await page.locator(`[data-material-entry="${material.document_id}"]`).click()
    } finally { releaseLookup() }
    await openPanel()
    await expect(panel().getByRole('button', { name: '核对原操作' })).toBeEnabled()
    await expect(page.locator(`[data-material-entry="${material.document_id}"]`)).toHaveAttribute('aria-current', 'page')
    await panel().getByRole('button', { name: '核对原操作' }).click()
    await expect(panel()).toBeHidden()

    const formRequest = await submit(added, { learning_guidance: { kind: 'new', mode: 'hint', question: {
      view_id: identity.view_id, revision: identity.view_revision, form_id: identity.form_id,
    } } })
    await expect.poll(async () => (await state(formRequest.request_id)).run_state).toBe('completed')
    const formObject = (await dueNow()).id
    await call({ ...continuity, action: 'review.schedule', object_id: formObject, label: '复习原表单', due_at: 0, operation_key: randomUUID() })
    const excerpt = '只恢复选中的刻度说明。', prefix = '无关前文。', body = `${prefix}${excerpt}无关后文。`
    await call({ type: 'material.text', task_id: task, display_name: '刻度说明.txt', text: body })
    const imported = async () => (await call<{ items: { display_name: string; resource?: { id: string } }[] }>({ type: 'material.list', task_id: task }))
      .items.find(item => item.display_name === '刻度说明.txt')?.resource?.id
    await expect.poll(imported).toBeTruthy()
    const source = { resource_id: (await imported())!, version: createHash('sha256').update(body).digest('hex'), start: Buffer.byteLength(prefix), end: Buffer.byteLength(prefix + excerpt) }
    const sourceRequest = await submit(added, { learning_guidance: { kind: 'new', mode: 'explain', source } })
    await expect.poll(async () => (await state(sourceRequest.request_id)).run_state).toBe('completed')
    await call({ ...continuity, action: 'resume.save', object_id: (await dueNow()).id, note: '选段', operation_key: randomUUID() })
    await app!.close(); await start()
    if (!(await content().isVisible())) await page.getByRole('button', { name: /接续与回执验收/ }).click()
    await openPanel()
    await panel().getByRole('button', { name: '回到续学点' }).click()
    const sourcePanel = page.getByRole('region', { name: '续学原文' })
    await expect(sourcePanel).toContainText('刻度说明.txt')
    await expect(sourcePanel).toContainText(excerpt)
    await expect(sourcePanel).not.toContainText('无关')
    await openPanel()
    const originalForm = panel().getByRole('listitem').filter({ hasText: '复习原表单' })
    await originalForm.getByRole('button', { name: '直接查看' }).click()
    await originalForm.getByRole('button', { name: '定位原题' }).click()
    await expect(page.getByRole('button', { name: '提交答案', exact: true })).toBeFocused()
    await expect(page.getByRole('region', { name: '精确练习' })).toHaveCount(0)
    expect((await call<Snapshot>({ type: 'task.snapshot', task_id: task })).answer_total).toBe(1)
    await info.attach('form-and-continuity-submission', { contentType: 'application/json', body: JSON.stringify({
      abandoned_key: answers[0]!.request_key, accepted_key: request_key, intent_key: identity.intent_key,
      ui_submit_attempts: answers.length, explicit_late_probe: 1, feedback_inputs: feedbackInputs.length,
      transfer_request_key: discardedAttempt.input && 'request_key' in discardedAttempt.input ? discardedAttempt.input.request_key : null,
    }) })
  } finally { await app?.close().catch(() => {}); await upstream.close(); await rm(root, { recursive: true, force: true }) }
})

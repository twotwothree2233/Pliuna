import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { expectLatestLearningRun, openPublishedContent, reflectionBundle, test } from '../helpers/desktop-learning-model'
import { closeSettings, configureModel, openSettings } from '../helpers/settings-ui'
import { _electron as electron, expect } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import type { MaterialActivity, MaterialRegistration, Snapshot } from '../../src/shared/types'
import { modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { openTaskRecords } from '../helpers/workspace-ui'
const electronPath: string = createRequire(import.meta.url)('electron')

for (const boundary of ['answer-before', 'answer-after', 'feedback-before', 'feedback-after'] as const) {
  test(`preserves original identity after killing the built runtime: ${boundary}`, async ({}, info) => {
    test.setTimeout(45_000)
    const directory = await mkdtemp(join(tmpdir(), 'pliuna-desktop-hard-practice-'))
    const feedback = boundary.startsWith('feedback'), committed = boundary.endsWith('after'), model = 'hard-practice'
    let providerEntered = false
    const upstream = await modelServer(({ body }, reply) => {
      if (synthetic(body, reply)) return
      const ctx = body.messages.some((item: { content?: string }) => item.content?.includes('"submitted_answer"'))
      if (!ctx) return body.messages.at(-1)?.role === 'tool' ? textStream(reply, '')
        : toolStream(reply, 'publish_learning_pages', { pages: [{ slot: 'question', bundle: reflectionBundle }] }, '', 'hard-practice-seed')
      providerEntered = true
      if (committed && body.messages.at(-1)?.role !== 'tool') return toolStream(reply, 'deliver_learning_reply', { delivery: 'practice_feedback', text: 'Confirmed hard-stop feedback.' }, '', 'hard-practice-confirm')
    })
    const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory } })
    let app = await launch(), page = await app.firstWindow()
    const title = `Hard practice ${boundary}`
    try {
      async function call<T>(input: HostRequest) {
        const reply = await page.evaluate(sendTestRequest, input)
        if (!reply.ok) throw Error(reply.error.code)
        return reply.data as T
      }
      const { task } = await call<Snapshot>({ type: 'task.create', title }), task_id = task.id
      await configureModel(page, { id: model, url: upstream.url, key: 'isolated', model, context: 32768 })
      await page.locator('.task-row').filter({ hasText: title }).click()
      const { request_id } = await call<{ request_id: string }>({ type: 'request.submit', task_id, text: 'Publish a managed question.', model_config_id: model, resource_ids: [], import_ids: [] })
      await expect.poll(() => call({ type: 'request.status', task_id, request_id })).toMatchObject({ run_state: 'completed' })
      await page.getByRole('tab', { name: '内容', exact: true }).click()
      await page.getByLabel('你的想法').fill('Saved response before interruption.')
      await expect(page.locator('.managed').getByRole('status')).toHaveText('已保存')
      const submit = page.getByRole('button', { name: '提交答案', exact: true })
      const snapshot = () => call<Snapshot>({ type: 'task.snapshot', task_id })
      if (feedback) { await submit.click(); await expect.poll(async () => (await snapshot()).answer_total).toBe(1) }
      await app.evaluate(({ ipcMain }, mode) => {
        const host = ipcMain as any, handlers = host._invokeHandlers, original = handlers.get('pliuna:request')
        host.hardPractice = { sends: [], ready: false }
        handlers.set('pliuna:request', async (event: unknown, input: HostRequest) => {
          const matches = mode.startsWith('feedback') ? input.type === 'request.submit' && input.learning_feedback : input.type === 'answer.submit'
          if (!matches) return original(event, input)
          host.hardPractice.sends.push(input)
          if (mode !== 'answer-before') {
            const result = await original(event, input)
            if (!result.ok) return result
          }
          host.hardPractice.ready = true
          return new Promise<void>(done => { host.hardPractice.release = done }).then(() => ({ ok: false, error: { code: 'UNKNOWN_RESULT', requestDispatch: 'unknown', message: 'Lost original response' } }))
        })
      }, boundary)
      const sent = () => app.evaluate(({ ipcMain }) => (ipcMain as any).hardPractice as { sends: { request_key: string }[]; ready: boolean })
      const answerId = feedback ? (await snapshot()).answers[0]!.id : ''
      const status = () => call<import('../../src/shared/types').LearningFormFeedbackStatus>({ type: 'host.learning.form-feedback.status', task_id, answer_id: answerId })
      if (feedback) {
        await openTaskRecords(page, '作答记录'); await page.getByText('第 1 次提交', { exact: true }).click()
        page.once('dialog', dialog => dialog.accept())
        await page.getByRole('button', { name: '基于已保存作答继续' }).click()
        await expect.poll(() => providerEntered).toBe(true)
        await expect.poll(async () => !!(await status()).feedback).toBe(committed)
      } else await submit.click()
      await expect.poll(async () => (await sent()).ready).toBe(true)
      const originalSends = (await sent()).sends
      const key = originalSends[0]!.request_key, before = await snapshot()
      const observed = feedback ? await status() : null
      const oldPid = await app.evaluate(({ app }) => {
        const runtime = app.getAppMetrics().find(metric => metric.name === 'Pliuna Runtime')!
        process.kill(runtime.pid, 'SIGKILL'); return runtime.pid
      })
      await expect.poll(() => app.evaluate(({ app }, pid) => app.getAppMetrics().some(metric => metric.name === 'Pliuna Runtime' && metric.pid !== pid), oldPid)).toBe(true)
      await expect.poll(async () => (await snapshot()).runtime_epoch).not.toBe(before.runtime_epoch)
      expect((await sent()).sends).toEqual(originalSends)
      // Close the old window without settling its deliberately lost response.
      await app.evaluate(({ BrowserWindow }) => { for (const window of BrowserWindow.getAllWindows()) window.destroy() })
      await app.close(); app = await launch(); page = await app.firstWindow()
      await app.evaluate(({ ipcMain }) => {
        const host = ipcMain as any, handlers = host._invokeHandlers, original = handlers.get('pliuna:request')
        host.hardPractice = { sends: [] }
        handlers.set('pliuna:request', (event: unknown, input: HostRequest) => {
          if (input.type === 'answer.submit' || input.type === 'request.submit' && input.learning_feedback) host.hardPractice.sends.push(input)
          return original(event, input)
        })
      })
      await page.locator('.task-row').filter({ hasText: title }).click()
      const lookup = await call<{ state?: string; request_id?: string } | null>({ type: 'host.learning.request', task_id, request_key: key })
      if (feedback) {
        expect(lookup?.request_id).toBe(observed?.latest_request?.request_id)
        await openTaskRecords(page, '作答记录'); await page.getByText('第 1 次提交', { exact: true }).click()
        const official = page.getByRole('region', { name: '作答反馈', exact: true })
        if (committed) await expect(official).toContainText('Confirmed hard-stop feedback.')
        else await expect(official).toHaveCount(0)
        expect((await status()).feedback).toEqual(observed?.feedback)
      } else {
        expect(lookup?.state ?? null).toBe(committed ? 'answer_accepted' : null)
        const recovery = page.getByRole('region', { name: '原交卷恢复' })
        await expect(recovery.getByRole('button', { name: '用原内容重试' })).toHaveCount(0)
        await recovery.getByRole('button', { name: '查询已保存作答状态' }).click()
        await expect(recovery).toContainText(committed ? '已找到原作答' : '暂未查到原请求')
      }
      const replayedSends = (await sent()).sends.length
      expect(originalSends).toHaveLength(1)
      expect(replayedSends).toBe(0)
      expect((await snapshot()).answer_total).toBe(Number(feedback || committed))
      await info.attach('hard-practice-recovery', { contentType: 'application/json', body: JSON.stringify({ boundary, key, lookup, observed,
        after: feedback ? await status() : null, answers: (await snapshot()).answer_total, originalSends: originalSends.length, replayedSends }) })
    } finally { await app.close(); await upstream.close(); await rm(directory, { recursive: true, force: true }) }
  })
}

test('keeps only the managed form identity and original key through restart', async ({ reflectionModel }) => {
  test.setTimeout(60_000)
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-form-restart-'))
  const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '',
    ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory } })
  let app = await launch(), page = await app.firstWindow()
  try {
    await page.getByRole('button', { name: '创建第一个任务' }).click(); await page.getByLabel('任务名称').fill('原交卷重启'); await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await reflectionModel(page); await page.getByLabel('想从哪里开始？').fill('发布原题')
    await page.getByRole('button', { name: '发送消息', exact: true }).click(); await openPublishedContent(page)
    const snapshot = await page.evaluate(async () => {
      const tasks = await window.pliuna.request({ type: 'host.tasks' })
      if (!tasks.ok) throw Error(tasks.error.code)
      const result = await window.pliuna.request({ type: 'task.snapshot', task_id: (tasks.data as { id: string }[])[0]!.id })
      if (!result.ok) throw Error(result.error.code)
      return result.data as Snapshot
    })
    const task_id = snapshot.task.id, view = snapshot.views[0]!, form = view.bundle.forms[0]!.id
    const legacy = `pliuna.learning.submission.v4:${JSON.stringify([snapshot.workspace_generation, task_id, ['managed-form', view.id, form, view.revision]])}`
    const slot = `pliuna.learning.managed-answer.v2:${JSON.stringify([snapshot.workspace_generation, task_id, ['managed-form', view.id, form, view.revision]])}`
    await page.evaluate(legacy => localStorage.setItem(legacy, crypto.randomUUID()), legacy)
    const content = () => page.getByRole('tab', { name: '内容', exact: true }).click()
    const lookup = () => page.getByRole('button', { name: '查询已保存作答状态' })
    await page.getByRole('tab', { name: '材料', exact: true }).click(); await content()
    await expect(lookup()).toHaveCount(0)
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as any)._invokeHandlers, original = handlers.get('pliuna:request')
      handlers.set('pliuna:request', async (event: unknown, input: HostRequest) => {
        const result = await original(event, input)
        if (input.type !== 'answer.submit') return result
        handlers.set('pliuna:request', original)
        ;(ipcMain as any).formKey = input.request_key
        return { ok: false, error: { code: 'UNKNOWN_RESULT', requestDispatch: 'unknown', message: 'Injected response loss' } }
      })
    })
    await page.getByLabel('你的想法').fill('正文只入已保存答卷')
    await expect(page.locator('.managed').getByRole('status')).toHaveText('已保存')
    await page.getByRole('button', { name: '提交答案', exact: true }).click()
    await expect(lookup()).toBeEnabled()
    const originalKey = await app.evaluate(({ ipcMain }) => (ipcMain as { formKey?: string }).formKey)
    expect(typeof originalKey).toBe('string')
    expect(await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('pliuna.learning.managed-answer.v2:') && key.includes('managed-form')))).toEqual([[slot, originalKey]])
    await page.getByRole('tab', { name: '材料', exact: true }).click(); await content()
    await expect(page.getByRole('button', { name: '用原内容重试' })).toBeEnabled()
    await page.getByRole('tab', { name: '材料', exact: true }).click()
    await app.close(); app = await launch(); page = await app.firstWindow()
    await page.locator('.task-row').filter({ hasText: '原交卷重启' }).click()
    await expect(lookup()).toBeEnabled(); await expect(page.getByRole('button', { name: '放弃原提交' })).toBeEnabled()
    await expect(page.getByRole('button', { name: '用原内容重试' })).toHaveCount(0)
    await lookup().click(); await expect(page.getByRole('region', { name: '原交卷恢复' })).toContainText('已找到原作答')
    expect(await page.evaluate(slot => localStorage.getItem(slot), slot)).toBeNull()
    expect(await page.evaluate(legacy => localStorage.getItem(legacy), legacy)).toMatch(/[a-f0-9-]{36}/)
    const receipt = await page.evaluate(sendTestRequest, { type: 'host.learning.request' as const, task_id, request_key: originalKey! })
    expect(receipt).toMatchObject({ ok: true, data: { state: 'answer_accepted', request_key: originalKey } })
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

for (const scenario of ['save-cancel-replace-delete', 'input-conflict', 'save-failure', 'unknown-result', 'answer-unknown', 'active-run'] as const) test('isolated recovery desktop: ' + scenario, async ({ reflectionModel }) => {
  test.setTimeout(60000)
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-recovery-desktop-'))
  const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: directory, PLIUNA_ENABLE_VIEW_REPLACEMENT: '1' } })
  let app = await launch(), page = await app.firstWindow()
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message))
  async function inspect(backup = false): Promise<any> {
    return app.evaluate((_electron, { directory, backup }) => {
      const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3')
      const control = new Database(directory + '/recovery-control.sqlite'), state = JSON.parse(control.prepare('SELECT manifest FROM control').get().manifest); control.close()
      const db = new Database(backup && state.active ? directory + '/recovery/' + state.active.id + '.sqlite' : directory + '/pliuna.sqlite')
      try { return { control: state, drafts: db.prepare('SELECT draft_json FROM views ORDER BY rowid').all(), answers: db.prepare('SELECT count(*) n FROM answers').get().n, actions: db.prepare('SELECT id,result FROM actions ORDER BY rowid').all() } } finally { db.close() }
    }, { directory, backup })
  }
  try {
    await page.getByRole('button', { name: '创建第一个任务' }).click(); await page.getByLabel('任务名称').fill('维护输入验收'); await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await reflectionModel(page); await page.getByLabel('想从哪里开始？').fill(scenario === 'active-run' ? 'held fixture' : 'fixture')
    if (scenario === 'active-run') {
      await page.getByRole('button', { name: /发送消息/ }).click()
      await expectLatestLearningRun(page, 'running')
      const result = await page.evaluate(async () => {
        const tasks = await window.pliuna.request({ type: 'host.tasks' })
        if (!tasks.ok) throw Error(tasks.error.code)
        const task_id = (tasks.data as { id: string }[])[0]!.id
        const requests = await window.pliuna.request({ type: 'request.list', task_id })
        if (!requests.ok) throw Error(requests.error.code)
        const run_id = (requests.data as { items: { run_id: string }[] }).items[0]!.run_id
        const maintenance = await window.pliuna.request({ type: 'maintenance.begin' })
        await window.pliuna.request({ type: 'run.cancel', task_id, run_id })
        return maintenance
      })
      expect(result).toMatchObject({ ok: false, error: { code: 'MAINTENANCE_EXECUTION_ACTIVE' } })
      await expectLatestLearningRun(page, 'cancelled')
      await page.getByLabel('想从哪里开始？').fill('发布练习')
    }
    await page.getByRole('button', { name: /发送消息/ }).click()
    await openPublishedContent(page)
    await expect(page.locator('.managed')).toHaveCount(1)
    await expectLatestLearningRun(page, 'completed')
    await page.getByLabel('你的想法').fill('已保存答案'); await expect(page.locator('.managed').getByRole('status')).toHaveText('已保存')
    if (scenario === 'answer-unknown') await app.evaluate(({ ipcMain }) => {
      const original = (ipcMain as any)._invokeHandlers.get('pliuna:request'); let lost = false
      ipcMain.removeHandler('pliuna:request'); ipcMain.handle('pliuna:request', async (event, request) => { const result = await original(event, request); if (!lost && request?.type === 'answer.submit' && result.ok) { lost = true; return { ok: false, error: { code: 'UNKNOWN_RESULT', message: 'Injected answer response loss', requestDispatch: 'unknown' } } }; return result })
    })
    await page.getByRole('button', { name: '提交答案', exact: true }).click()
    if (scenario === 'answer-unknown') {
      await expect(page.locator('.managed').getByRole('alert').filter({ hasText: '答案提交结果未知' })).toBeVisible()
      await page.getByRole('tab', { name: '记录', exact: true }).click()
      await expect(page.getByRole('tab', { name: '记录', exact: true })).toHaveAttribute('aria-selected', 'true')
      await page.getByRole('tab', { name: '内容', exact: true }).click()
      await expect(page.getByRole('button', { name: '用原内容重试', exact: true })).toBeEnabled()
      await openSettings(page, '存储与恢复')
      const modal = page.getByRole('dialog', { name: '应用设置', exact: true }); await modal.getByRole('button', { name: '创建一致性恢复点', exact: true }).click()
      await expect(modal.getByRole('alert')).toContainText('正在提交'); expect((await inspect()).control.active).toBeNull()
      await modal.getByRole('button', { name: /^返回工作台/ }).click(); await page.getByRole('button', { name: '查询已保存作答状态', exact: true }).click()
      await expect(page.locator('.managed').getByRole('status')).toContainText('已同步保存状态'); expect((await inspect()).answers).toBe(1)
    } else await expect(page.locator('.managed').getByRole('status')).toContainText('提交成功')
    await page.getByLabel('想从哪里开始？').fill('不应自动发送的草稿')
    const before = await inspect()
    await openSettings(page, '存储与恢复')
    const panel = page.getByRole('dialog', { name: '应用设置', exact: true }), button = panel.getByRole('button', { name: '创建一致性恢复点', exact: true })
    await expect(button).toBeEnabled()
    if (scenario === 'input-conflict' || scenario === 'save-failure') {
      await app.evaluate((_electron, { directory, scenario }) => {
        const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3'), db = new Database(directory + '/pliuna.sqlite')
        if (scenario === 'input-conflict') db.prepare('UPDATE views SET state_revision=state_revision+1').run()
        else db.exec("CREATE TRIGGER reject_draft BEFORE UPDATE OF draft_json ON views BEGIN SELECT RAISE(ABORT,'injected save failure'); END")
        db.close()
      }, { directory, scenario })
      await page.getByLabel('你的想法').evaluate(element => { const input = element as HTMLTextAreaElement; input.value = '必须保留的冲突输入'; input.dispatchEvent(new Event('input', { bubbles: true })); Array.from(document.querySelectorAll('button')).find(b => b.textContent === '创建一致性恢复点')!.click() })
      await expect(panel.getByRole('alert')).toContainText(scenario === 'input-conflict' ? 'VERSION_CONFLICT' : 'RUNTIME_ERROR')
      await expect(page.getByLabel('你的想法')).toHaveValue('必须保留的冲突输入')
      expect((await inspect()).control.active).toBeNull()
      const status = await page.evaluate(() => window.pliuna.request({ type: 'maintenance.status' })); expect(status.ok && (status.data as any).phase).toBe('idle')
      // Avoid the intentional unsaved-input close veto in this isolated negative test only.
      await panel.getByRole('button', { name: /^返回工作台/ }).click()
      const confirmed = new Promise<void>((resolve, reject) => page.once('dialog', d => { d.accept().then(resolve, reject) }))
      await page.getByRole('button', { name: '放弃本地输入并重新加载', exact: true }).click(); await confirmed
      await expect(page.getByLabel('你的想法')).toHaveValue('已保存答案')
    } else {
      page.once('dialog', d => d.dismiss())
      // Same event turn beats draft debounce and tests maintenance's explicit save barrier.
      await page.getByLabel('你的想法').evaluate(element => { const input = element as HTMLTextAreaElement; input.value = '屏障保存的输入'; input.dispatchEvent(new Event('input', { bubbles: true })); Array.from(document.querySelectorAll('button')).find(b => b.textContent === '创建一致性恢复点')!.click() })
      await expect(button).toBeEnabled(); expect((await inspect()).control.active).toBeNull(); expect(JSON.parse((await inspect()).drafts[0].draft_json).response).toBe('屏障保存的输入')
      await expect(page.getByLabel('你的想法')).toHaveValue('屏障保存的输入'); await expect(page.getByLabel('想从哪里开始？')).toHaveValue('不应自动发送的草稿')
      if (scenario === 'unknown-result') await app.evaluate(({ ipcMain }) => {
        const handlers = (ipcMain as any)._invokeHandlers, original = handlers.get('pliuna:request')
        let lost = false
        ipcMain.removeHandler('pliuna:request')
        ipcMain.handle('pliuna:request', async (event, request) => {
          const result = await original(event, request)
          if (!lost && request?.type === 'maintenance.create' && result.ok) { lost = true; return { ok: false, error: { code: 'UNKNOWN_RESULT', message: 'Injected response loss after commit' } } }
          return result
        })
      })
      page.once('dialog', d => d.accept()); await button.click(); await expect(panel.getByRole('button', { name: '创建新点并替换旧点', exact: true })).toBeEnabled()
      if (scenario === 'unknown-result') { await expect(panel.getByRole('alert')).toContainText('UNKNOWN_RESULT'); expect((await inspect()).control.retired).toHaveLength(0) }
      const first = await inspect(true); expect(first.answers).toBe(1); expect(first.actions).toEqual(before.actions); expect(JSON.parse(first.drafts[0].draft_json).response).toBe('屏障保存的输入')
      page.once('dialog', d => d.dismiss()); await panel.getByRole('button', { name: '创建新点并替换旧点' }).click(); expect((await inspect()).control.active.id).toBe(first.control.active.id)
      page.once('dialog', d => d.accept()); await panel.getByRole('button', { name: '创建新点并替换旧点' }).click(); await expect(panel.getByRole('button', { name: '创建新点并替换旧点' })).toBeEnabled()
      const next = await inspect(); expect(next.control.active.id).not.toBe(first.control.active.id); expect(next.control.retired).toContain(first.control.active.id)
      await panel.getByRole('button', { name: /^返回工作台/ }).click()
      await app.close(); app = await launch(); page = await app.firstWindow(); page.on('pageerror', e => errors.push(e.message))
      await page.getByRole('button', { name: /维护输入验收/ }).click(); await page.getByRole('tab', { name: '内容', exact: true }).click(); await expect(page.getByLabel('你的想法')).toHaveValue('屏障保存的输入')
      expect((await inspect()).control.active.id).toBe(next.control.active.id)
      let confirmations = 0; page.on('dialog', async d => { confirmations++; if (confirmations === 2) await d.dismiss(); else await d.accept() })
      await page.getByLabel('任务管理', { exact: true }).click()
      await page.getByRole('button', { name: '删除', exact: true }).click(); await expect(page.getByRole('button', { name: '删除', exact: true })).toBeEnabled(); expect((await inspect()).control.active.id).toBe(next.control.active.id)
      page.removeAllListeners('dialog'); page.on('dialog', d => d.accept())
      await page.getByRole('button', { name: '删除', exact: true }).click(); await expect(page.getByRole('button', { name: '创建第一个任务' })).toBeVisible()
      expect((await inspect()).control).toMatchObject({ active: null, invalidated: [next.control.active.id] })
      await expect(page.getByText('任务已删除，原恢复点已废止。资源文件保留。', { exact: true })).toBeVisible()
      await openSettings(page, '存储与恢复')
      const restartedPanel = page.getByRole('dialog', { name: '应用设置', exact: true })
      await restartedPanel.getByRole('button', { name: '创建一致性恢复点', exact: true }).click()
      await expect(restartedPanel.getByText('恢复点已创建。')).toBeVisible()
      const immediate = await inspect(true); expect(immediate.control.active.tasks).toEqual([])
      expect(immediate.control.invalidated).toContain(next.control.active.id)
    }
    expect(errors).toEqual([])
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

test('cancels and confirms deletion of a task protected by an unavailable recovery point', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-recovery-protected-'))
  const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory } })
  let app = await launch(), page = await app.firstWindow()
  try {
    const call = async (input: HostRequest) => {
      const response = await page.evaluate(sendTestRequest, input)
      if (!response.ok) throw Error(response.error.code)
      return response.data as any
    }
    const task_id = (await call({ type: 'task.create', title: 'Task protected by retained point' })).task.id
    await call({ type: 'task.create', title: 'Independent retained task' })
    const { items } = await call({ type: 'material.text', task_id, display_name: 'Retained notes.txt', text: 'Keep original local file.' })
    const status = () => call({ type: 'material.status', task_id, operation_id: items[0].operation_id })
    await expect.poll(async () => (await status()).state).toBe('success')
    const { resource } = await status()
    const { reservation } = await call({ type: 'maintenance.begin' })
    const { active } = await call({ type: 'maintenance.create', token: reservation.token, inputs_saved: true, replace_id: null })
    await app.evaluate((_electron, { directory, id }) => {
      const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3')
      const copy = new Database(`${directory}/recovery/${id}.sqlite`)
      copy.exec('DROP INDEX material_registration_v2')
      copy.close()
    }, { directory, id: active.id })
    await app.close(); app = await launch(); page = await app.firstWindow()
    await page.getByRole('button', { name: /Task protected by retained point/ }).click()
    expect(await call({ type: 'maintenance.status' })).toMatchObject({ active: null, restore_enabled: false, protected_point: { id: active.id, task_ids: expect.arrayContaining([task_id]) } })
    const { reservation: rejected } = await call({ type: 'maintenance.begin' })
    const restoreInput: HostRequest = { type: 'maintenance.restore', token: rejected.token, point_id: active.id,
      database_sha256: active.database_sha256, inputs_saved: true, confirm_replace_newer_data: true }
    const restore = await page.evaluate(sendTestRequest, restoreInput)
    expect(restore).toMatchObject({ ok: false, error: { code: 'SCHEMA_VERSION' } })
    await call({ type: 'maintenance.cancel', token: rejected.token })
    await page.getByLabel('任务管理', { exact: true }).click()
    let count = 0
    page.on('dialog', d => ++count === 2 ? d.dismiss() : d.accept())
    const remove = page.getByRole('button', { name: '删除', exact: true })
    await remove.click(); await expect(remove).toBeEnabled()
    expect(count).toBe(2); expect(await call({ type: 'host.tasks' })).toHaveLength(2)
    expect((await call({ type: 'maintenance.status' })).protected_point.id).toBe(active.id)
    await remove.click(); await expect(page.getByText('任务已删除，原恢复点已废止。资源文件保留。', { exact: true })).toBeVisible()
    expect(await call({ type: 'host.tasks' })).toHaveLength(1)
    expect(await call({ type: 'maintenance.status' })).toMatchObject({ active: null, protected_point: null })
    expect(await app.evaluate((_electron, { directory, id }) => {
      const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3')
      const db = new Database(directory + '/pliuna.sqlite'); const row = db.prepare('SELECT storage_key FROM resources WHERE id=?').get(id); db.close()
      return process.getBuiltinModule('fs').readFileSync(directory + '/resources/' + row.storage_key, 'utf8')
    }, { directory, id: resource.id })).toBe('Keep original local file.')
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

for (const entry of ['composer', 'library'] as const) test(`checks material writes before requesting any storage reservation: ${entry}`, async ({}, info) => {
  test.setTimeout(45_000)
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-material-preflight-'))
  const app = await electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory } })
  const page = await app.firstWindow()
  try {
    const call = async (input: HostRequest) => {
      const result = await page.evaluate(sendTestRequest, input); if (!result.ok) throw Error(result.error.code); return result.data as any
    }
    const { task } = await call({ type: 'task.create', title: 'Material maintenance preflight' })
    const { items } = await call({ type: 'material.text', task_id: task.id, display_name: 'Saved reference', text: 'Only pick the existing material.' })
    await expect.poll(() => call({ type: 'material.status', task_id: task.id, operation_id: items[0].operation_id })).toMatchObject({ state: 'success' })
    await page.locator('.task-row').filter({ hasText: 'Material maintenance preflight' }).click()
    const { reservation } = await call({ type: 'maintenance.begin' })
    await call({ type: 'maintenance.create', token: reservation.token, inputs_saved: true, replace_id: null })
    const source = join(directory, 'tracked.txt')
    await writeFile(source, 'Tracked import must settle only once.')
    await app.evaluate(({ ipcMain, dialog, utilityProcess }, source) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
      const host = ipcMain as any, handlers = host._invokeHandlers, original = handlers.get('pliuna:request')
      const facts = host.materialPreflight = { begins: 0, picked: false, sends: 0, active: 0, reads: 0, staleLists: 0, disconnect: false } as any
      const probe = utilityProcess.fork(process.cwd() + '/out/main/inspection.js', [process.cwd()]), prototype = Object.getPrototypeOf(probe)
      const post = prototype.postMessage; probe.kill()
      prototype.postMessage = function (input: any, ...rest: any[]) {
        if (input?.request?.type === 'material.internal.chunk' && !facts.releaseTransfer) {
          facts.releaseTransfer = () => post.call(this, input, ...rest); return
        }
        return post.call(this, input, ...rest)
      }
      handlers.set('pliuna:request', async (event: unknown, input: HostRequest) => {
        if (input.type === 'maintenance.begin') facts.begins++
        if (input.type === 'material.pick') {
          facts.sends++
          const saved = await original(event, input)
          if (!saved.ok) return saved
          facts.registration = input.registration
          facts.picked = true
          await new Promise<void>(done => { facts.release = done })
          return { ok: false, error: { code: 'UNKNOWN_RESULT', requestDispatch: 'unknown', message: 'Injected lost material receipt' } }
        }
        if (input.type === 'material.activity') {
          facts.reads++
          if (facts.disconnect) return { ok: false, error: { code: 'CONNECTION_LOST', message: 'Injected read failure' } }
        }
        if (input.type === 'maintenance.replica.list') return { ok: true, data: { items: [{ replica_id: 'visible-test-replica', label: 'Test replica', can_request: true }], next_before: null } }
        if (input.type === 'maintenance.resource.list') return { ok: true, data: { items: [{ id: 'visible-test-resource', display_name: 'Test resource', can_request: true }], next_before: null } }
        const result = await original(event, input)
        if (input.type === 'material.activity' && result.data?.state === 'active') facts.active++
        if (input.type === 'material.list') {
          if (result.data?.items?.some((item: any) => item.batch_id === facts.registration?.batch_id && item.state === 'importing')) facts.oldList = result
          if (facts.releaseOldList && facts.oldList) { facts.releaseOldList = false; facts.staleLists++; return facts.oldList }
        }
        return input.type === 'maintenance.status' && result.ok ? { ...result, data: { ...result.data, gc_enabled: true } } : result
      })
    }, source)
    const tracked = () => app.evaluate(({ ipcMain }) => {
      const { begins, picked, sends, active, reads, oldList, staleLists, registration } = (ipcMain as any).materialPreflight
      return { begins, picked, sends, active, reads, oldList: !!oldList, staleLists, registration }
    })
    const release = (step: 'release' | 'releaseTransfer') => app.evaluate(({ ipcMain }, step) => { (ipcMain as any).materialPreflight[step]?.() }, step)
    const buttons = ['创建新点并替换旧点', '恢复此点的旧数据', '检查并回收暂存首批', '核验并退役此副本', '核验并回收此正式资源']
    const checkAll = async () => {
      await openSettings(page, '存储与恢复')
      for (const name of buttons) {
        await page.getByRole('button', { name, exact: true }).click()
        await expect(page.getByRole('alert').filter({ hasText: '维护尚未开始' })).toBeVisible()
        expect((await tracked()).begins).toBe(0)
      }
      await closeSettings(page)
    }
    const openMaterials = () => page.getByRole('button', { name: /导入或选择学习资料|本次请求材料/ }).click()
    if (entry === 'composer') {
      await openMaterials(); await page.getByRole('button', { name: '选择新文件并绑定请求' }).click()
    } else {
      await page.getByRole('tab', { name: '材料', exact: true }).click()
      await page.getByRole('button', { name: '选择文件导入', exact: true }).click()
    }
    await expect.poll(async () => (await tracked()).picked).toBe(true)
    if (entry === 'composer') await page.getByRole('button', { name: '完成选择' }).click()
    await checkAll()
    await release('release')
    const acknowledge = page.getByRole('button', { name: entry === 'library' ? '已核对原结果，解除暂停' : '已核对原结果', exact: true })
    await expect(acknowledge).toBeVisible()
    await expect.poll(async () => (await tracked()).active).toBeGreaterThan(0)
    await acknowledge.click()
    if (entry === 'composer') await page.getByRole('button', { name: '确认已核对' }).click()
    await app.evaluate(({ ipcMain }) => { (ipcMain as any).materialPreflight.disconnect = true })
    await checkAll()
    await page.reload()
    await expect(page.locator('.task-heading h1')).toHaveCount(0)
    await checkAll()
    await page.locator('.task-row').filter({ hasText: 'Material maintenance preflight' }).click()
    if (entry === 'library') {
      await page.getByRole('tab', { name: '材料', exact: true }).click()
      await page.getByRole('button', { name: /^导入记录/ }).click()
    }
    if (entry === 'library') await expect.poll(async () => (await tracked()).oldList).toBe(true)
    await app.evaluate(({ ipcMain }) => { (ipcMain as any).materialPreflight.disconnect = false })
    await release('releaseTransfer')
    const registration = (await tracked()).registration
    await expect.poll(() => call({ type: 'material.activity', task_id: task.id, registration })).toMatchObject({ state: 'settled', items: [{ state: 'success' }] })
    await expect(acknowledge).toHaveCount(0)
    if (entry === 'library') {
      const readsBeforeStaleList = (await tracked()).reads
      await app.evaluate(({ ipcMain }) => { (ipcMain as any).materialPreflight.releaseOldList = true })
      await page.getByRole('button', { name: '刷新导入结果' }).click()
      await expect.poll(async () => (await tracked()).staleLists).toBe(1)
      await expect(page.locator('.material-operation').filter({ hasText: 'tracked.txt' })).toContainText('导入中')
      expect(await page.evaluate(generation => localStorage.getItem(`pliuna.material-registration.v2:${generation}`), registration.workspace_generation)).toBeNull()
      expect((await tracked()).reads).toBe(readsBeforeStaleList)
    }
    if (entry === 'composer') await page.getByRole('tab', { name: '材料', exact: true }).click()
    await page.getByRole('button', { name: '粘贴文本', exact: true }).click()
    await page.getByLabel('添加为材料的文本').fill('Unsaved material text')
    await checkAll()
    await page.getByRole('button', { name: '丢弃未导入文本' }).click()
    await page.getByRole('button', { name: '确认丢弃' }).click()
    await openMaterials()
    await page.getByRole('checkbox', { name: /Saved reference/ }).first().check()
    await page.getByRole('button', { name: '完成选择' }).click()
    await openSettings(page, '存储与恢复')
    let confirmations = 0
    page.once('dialog', dialog => { confirmations++; return dialog.dismiss() })
    await page.getByRole('button', { name: buttons[0], exact: true }).click()
    await expect.poll(async () => (await tracked()).begins).toBe(1)
    await expect.poll(() => confirmations).toBe(1)
    await expect.poll(() => call({ type: 'maintenance.status' })).toMatchObject({ phase: 'idle', reservation: null })
    expect((await tracked()).sends).toBe(1)
    await info.attach('material-maintenance-preflight', { contentType: 'application/json', body: JSON.stringify({ entry, blocked: buttons.map(button => ({ button, sends: 0 })), cases: ['writing', 'confirmed active with lost receipt and disconnected check', 'reload without selected task', 'unsaved'], zeroReservationCalls: 20, afterClear: await tracked(), confirmations }) })
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

for (const transport of ['desktop', 'web'] as const) test(`settles an unregistered material batch without replay: ${transport}`, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-material-unregistered-'))
  const app = await electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory,
    PLIUNA_WEB: transport === 'web' ? '1' : '', PLIUNA_WEB_PORT: '0' } })
  const page = await app.firstWindow()
  const call = async <T,>(input: HostRequest) => {
    const result = await page.evaluate(sendTestRequest, input)
    if (!result.ok) throw Error(`${input.type}: ${result.error.code}`)
    return result.data as T
  }
  const releasePicker = () => app.evaluate(({ ipcMain }) => (ipcMain as any).unregisteredMaterial?.cancel?.())
  try {
    if (transport === 'web') await page.waitForURL(/^http:\/\/127\.0\.0\.1:/)
    await expect(page.getByRole('button', { name: '创建第一个任务', exact: true })).toBeVisible()
    const { task, workspace_generation } = await call<Snapshot>({ type: 'task.create', title: 'Material transport check' })
    const slot = `pliuna.material-registration.v2:${workspace_generation}`
    const stored = () => page.evaluate(slot => (window.pliuna.transport === 'web' ? sessionStorage : localStorage).getItem(slot), slot)
    let registration: MaterialRegistration | undefined, webSends = 0
    if (transport === 'web') {
      await page.route('**/_pliuna/request', async route => {
        const input = route.request().postDataJSON() as HostRequest
        if (input.type !== 'material.pick') return route.continue()
        registration = input.registration; webSends++
        await route.abort('failed')
      })
    } else {
      await app.evaluate(({ ipcMain, dialog }) => {
        const host = ipcMain as any, handlers = host._invokeHandlers, original = handlers.get('pliuna:request')
        const facts = host.unregisteredMaterial = { sends: 0 } as any
        dialog.showOpenDialog = () => new Promise(resolve => { facts.cancel = () => resolve({ canceled: true, filePaths: [] }) })
        handlers.set('pliuna:request', async (event: unknown, input: HostRequest) => {
          if (input.type !== 'material.pick') return original(event, input)
          facts.sends++; facts.registration = input.registration
          const result = await original(event, input)
          if (!result.ok || !result.data.cancelled) return result
          return { ok: false, error: { code: 'UNKNOWN_RESULT', requestDispatch: 'unknown', message: 'Lost selection cancellation' } }
        })
      })
    }
    const sends = () => transport === 'web' ? webSends : app.evaluate(({ ipcMain }) => (ipcMain as any).unregisteredMaterial.sends as number)
    await page.locator('.task-row').filter({ hasText: task.title }).click()
    await page.getByRole('tab', { name: '材料', exact: true }).click()
    await page.getByRole('button', { name: '选择文件导入', exact: true }).click()
    await expect.poll(sends).toBe(1)
    if (transport === 'desktop') {
      const trace = () => app.evaluate(({ ipcMain }) => {
        const { cancel, registration } = (ipcMain as any).unregisteredMaterial
        return { selecting: !!cancel, registration } as { selecting: boolean; registration: MaterialRegistration }
      })
      await expect.poll(async () => (await trace()).selecting).toBe(true)
      registration = (await trace()).registration
      expect(await call<MaterialActivity>({ type: 'material.reconcile', task_id: task.id, registration })).toMatchObject({ state: 'unknown' })
      expect(await stored()).not.toBeNull()
      await releasePicker()
    }
    if (!registration) throw Error('The original batch was not captured')
    const activity = { type: 'material.activity', task_id: task.id, registration } as const
    await expect.poll(() => call<MaterialActivity>(activity)).toMatchObject({ state: 'missing', items: [] })
    await expect.poll(stored).toBeNull()
    const late: HostRequest = { ...activity, type: 'material.text', display_name: 'Late original write', text: 'Must not be saved.' }
    expect(await page.evaluate(sendTestRequest, late))
      .toMatchObject({ ok: false, error: { code: 'IMPORT_BATCH_CLOSED' } })
    expect(await call({ type: 'material.list', task_id: task.id })).toMatchObject({ items: [] })
    expect(await sends()).toBe(1)
    await openSettings(page, '存储与恢复')
    const confirmation = page.waitForEvent('dialog')
    await page.getByRole('button', { name: '创建一致性恢复点', exact: true }).click()
    await (await confirmation).dismiss()
    await expect.poll(() => call({ type: 'maintenance.status' })).toMatchObject({ phase: 'idle', reservation: null })
  } finally { await releasePicker().catch(() => {}); await app.close(); await rm(directory, { recursive: true, force: true }) }
})

test('keeps current material tracking when a previous workspace activity reply arrives', async ({}, info) => {
  test.setTimeout(45_000)
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-material-old-scope-'))
  const app = await electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory } })
  const page = await app.firstWindow()
  try {
    const call = async <T,>(input: HostRequest) => {
      const result = await page.evaluate(sendTestRequest, input); if (!result.ok) throw Error(`${input.type}: ${result.error.code}`); return result.data as T
    }
    const title = 'Same task after restore'
    const { task: { id: task_id } } = await call<Snapshot>({ type: 'task.create', title })
    const snapshot = () => call<Snapshot>({ type: 'task.snapshot', task_id })
    const before = await snapshot()
    const reserve = async () => (await call<{ reservation: { token: string } }>({ type: 'maintenance.begin' })).reservation.token
    const { active: point } = await call<{ active: { id: string; database_sha256: string } }>({ type: 'maintenance.create', token: await reserve(), inputs_saved: true, replace_id: null })
    const file = join(directory, 'scope.txt'); await writeFile(file, 'The same local file can be selected in each scope.')
    await app.evaluate(({ ipcMain, dialog, utilityProcess }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
      const host = ipcMain as any, handlers = host._invokeHandlers, original = handlers.get('pliuna:request')
      const trace: { registrations: MaterialRegistration[]; transfers: (() => void)[]; release?: () => void; delivered?: boolean; begins: number } = host.oldMaterialScope = { registrations: [], transfers: [], begins: 0 }
      const probe = utilityProcess.fork(process.cwd() + '/out/main/inspection.js', [process.cwd()]), proto = Object.getPrototypeOf(probe)
      const post = proto.postMessage; probe.kill()
      proto.postMessage = function(input: any, ...rest: any[]) {
        if (input?.request?.type === 'material.internal.chunk') { trace.transfers.push(() => post.call(this, input, ...rest)); return }
        return post.call(this, input, ...rest)
      }
      handlers.set('pliuna:request', async (event: unknown, input: HostRequest) => {
        if (input.type === 'material.pick' && input.registration) trace.registrations.push(input.registration)
        if (input.type === 'maintenance.begin') trace.begins++
        const result = await original(event, input)
        if (input.type === 'material.activity' && input.registration.batch_id === trace.registrations[0]?.batch_id && result.data?.state === 'settled') {
          if (!trace.release) await new Promise<void>(done => { trace.release = done })
          trace.delivered = true
        }
        return result
      })
    }, file)
    const trace = () => app.evaluate(({ ipcMain }) => {
      const { registrations, transfers, release, delivered, begins } = (ipcMain as any).oldMaterialScope
      return { registrations, transfers: transfers.length, held: !!release, delivered: !!delivered, begins } as { registrations: MaterialRegistration[]; transfers: number; held: boolean; delivered: boolean; begins: number }
    })
    const releaseTransfer = (index: number) => app.evaluate(({ ipcMain }, index) => (ipcMain as any).oldMaterialScope.transfers[index](), index)
    const releaseRead = () => app.evaluate(({ ipcMain }) => { (ipcMain as any).oldMaterialScope.release?.() })
    const library = () => page.getByRole('tab', { name: '材料', exact: true }).click()
    const pick = () => page.getByRole('button', { name: '选择文件导入', exact: true }).click()
    const stored = (generation: string) => page.evaluate(generation => JSON.parse(localStorage.getItem(`pliuna.material-registration.v2:${generation}`) ?? '[]'), generation)
    await page.locator('.task-row').filter({ hasText: title }).click()
    await library(); await pick()
    await expect.poll(async () => (await trace()).transfers).toBe(1)
    const old = (await trace()).registrations[0]!
    await releaseTransfer(0)
    await expect.poll(async () => (await trace()).held).toBe(true)
    await call({ type: 'maintenance.restore', token: await reserve(), point_id: point.id, database_sha256: point.database_sha256, inputs_saved: true, confirm_replace_newer_data: true })
    const current = await snapshot()
    expect(current.task.id).toBe(task_id)
    expect(current.workspace_generation).not.toBe(before.workspace_generation)
    await page.locator('.task-row').filter({ hasText: title }).click()
    await expect(page.locator('.task-heading h1')).toHaveText(title)
    await library(); await pick()
    await expect.poll(async () => (await trace()).transfers).toBe(2)
    const fresh = (await trace()).registrations[1]!
    expect(fresh.workspace_generation).toBe(current.workspace_generation)
    const currentTracking = [{ task: task_id, registration: fresh }]
    expect(await stored(fresh.workspace_generation)).toMatchObject(currentTracking)
    await releaseRead()
    await expect.poll(async () => (await trace()).delivered).toBe(true)
    await openSettings(page, '存储与恢复')
    await page.getByRole('button', { name: '创建新点并替换旧点', exact: true }).click()
    await expect(page.getByRole('alert').filter({ hasText: '维护尚未开始' })).toBeVisible()
    expect((await trace()).begins).toBe(1) // Only the explicit restore reservation was sent.
    expect(await stored(fresh.workspace_generation)).toMatchObject(currentTracking)
    await releaseTransfer(1)
    await expect.poll(() => call<MaterialActivity>({ type: 'material.activity', task_id, registration: fresh })).toMatchObject({ state: 'settled', items: [{ state: 'success' }] })
    await expect.poll(() => stored(fresh.workspace_generation)).toEqual([])
    await info.attach('material-workspace-fence', { contentType: 'application/json', body: JSON.stringify({ task_id, old, fresh, lateReply: 'settled', oldReplyDelivered: true, currentTracking, attemptedReservationSends: 0, settledAfterOwnReply: true }) })
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

for (const boundary of ['before-registration', 'after-registration', 'after-settlement'] as const) {
  test(`reconciles a material batch after killing the built runtime: ${boundary}`, async ({}, info) => {
    test.setTimeout(45_000)
    const directory = await mkdtemp(join(tmpdir(), 'pliuna-built-material-crash-'))
    const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory } })
    let app = await launch(), page = await app.firstWindow()
    try {
      const call = async <T,>(input: HostRequest) => {
        const result = await page.evaluate(sendTestRequest, input); if (!result.ok) throw Error(`${input.type}: ${result.error.code}`); return result.data as T
      }
      const title = `Material interruption ${boundary}`
      const { task: { id: task_id } } = await call<Snapshot>({ type: 'task.create', title })
      const source = join(directory, 'kept.txt'); await writeFile(source, 'One file and one confirmed material.')
      await app.evaluate(({ dialog, ipcMain, utilityProcess }, { source, boundary }) => {
        const host = ipcMain as any, handlers = host._invokeHandlers, original = handlers.get('pliuna:request')
        const state: { sends: MaterialRegistration[]; boundaryReached: boolean; finishId?: string } = host.materialCrash = { sends: [], boundaryReached: false }
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
        const probe = utilityProcess.fork(process.cwd() + '/out/main/inspection.js', [process.cwd()]), proto = Object.getPrototypeOf(probe)
        const emit = proto.emit, post = proto.postMessage; probe.kill()
        proto.postMessage = function(input: any, ...rest: any[]) {
          const type = input?.request?.type
          if (boundary === 'before-registration' && type === 'material.internal.register' || boundary === 'after-registration' && type === 'material.internal.begin') {
            state.boundaryReached = true; return
          }
          if (boundary === 'after-settlement' && type === 'material.internal.finish') state.finishId = input.id
          return post.call(this, input, ...rest)
        }
        proto.emit = function(name: string, message: any, ...rest: any[]) {
          if (name === 'message' && state.finishId && message?.id === state.finishId) { state.boundaryReached = true; return true }
          return emit.call(this, name, message, ...rest)
        }
        handlers.set('pliuna:request', async (event: unknown, input: HostRequest) => {
          if (input.type !== 'material.pick' || !input.registration) return original(event, input)
          state.sends.push(input.registration)
          await original(event, input)
          return { ok: false, error: { code: 'UNKNOWN_RESULT', requestDispatch: 'unknown', message: 'Original registration reply lost' } }
        })
      }, { source, boundary })
      const select = () => page.locator('.task-row').filter({ hasText: title }).click()
      const library = () => page.getByRole('tab', { name: '材料', exact: true }).click()
      const trace = () => app.evaluate(({ ipcMain }) => (ipcMain as any).materialCrash as { sends: MaterialRegistration[]; boundaryReached: boolean })
      await select(); await library(); await page.getByRole('button', { name: '选择文件导入', exact: true }).click()
      await expect.poll(async () => (await trace()).boundaryReached).toBe(true)
      const before = await trace(), registration = before.sends[0]!
      expect(before.sends).toHaveLength(1)
      const read = () => call<MaterialActivity>({ type: 'material.activity', task_id, registration })
      const prior = await read()
      expect(prior.state).toBe(boundary === 'before-registration' ? 'unknown' : boundary === 'after-registration' ? 'active' : 'settled')
      if (boundary === 'after-settlement') expect(prior.items).toMatchObject([{ state: 'success' }])
      const pid = await app.evaluate(({ app }) => {
        const child = app.getAppMetrics().find(metric => metric.name === 'Pliuna Runtime')!
        process.kill(child.pid, 'SIGKILL'); return child.pid
      })
      await expect.poll(() => app.evaluate(({ app }, oldPid) => app.getAppMetrics().some(metric => metric.name === 'Pliuna Runtime' && metric.pid !== oldPid), pid)).toBe(true)
      expect((await trace()).sends).toEqual(before.sends)
      await app.close(); app = await launch(); page = await app.firstWindow()
      await app.evaluate(({ ipcMain }) => {
        const host = ipcMain as any, handlers = host._invokeHandlers, original = handlers.get('pliuna:request')
        host.materialCrash = { sends: [], boundaryReached: false }
        handlers.set('pliuna:request', (event: unknown, input: HostRequest) => {
          if (input.type === 'material.pick' || input.type === 'material.text') host.materialCrash.sends.push(input.registration)
          return original(event, input)
        })
      })
      await select(); await library()
      const result = await read()
      expect(result.runtime_epoch).not.toBe(registration.expected_epoch)
      expect(result.state).toBe(boundary === 'before-registration' ? 'missing' : 'settled')
      if (boundary === 'before-registration') expect(result.items).toEqual([])
      else expect(result.items).toEqual([expect.objectContaining({ operation_id: prior.items[0]!.operation_id, state: boundary === 'after-registration' ? 'failed' : 'success' })])
      const persisted = await call<{ items: { state: string; operation_id: string }[] }>({ type: 'material.list', task_id })
      expect(persisted.items).toHaveLength(result.items.length)
      expect(persisted.items.filter(item => item.state === 'success')).toHaveLength(Number(boundary === 'after-settlement'))
      const lateInput: HostRequest = { type: 'material.text', task_id, registration, display_name: 'retired attempt', text: 'Must not register.' }
      const late = await page.evaluate(sendTestRequest, lateInput)
      expect(late).toMatchObject({ ok: false, error: { code: 'WORKSPACE_CHANGED' } })
      await expect.poll(() => page.evaluate(generation => localStorage.getItem(`pliuna.material-registration.v2:${generation}`), registration.workspace_generation)).toBeNull()
      expect((await trace()).sends).toEqual([registration]) // Only the explicit retired attempt above.
      expect(await call({ type: 'material.list', task_id })).toEqual(persisted)
      await info.attach('material-crash-boundary', { contentType: 'application/json', body: JSON.stringify({ boundary, registration, prior: prior.state, outcome: result.state,
        operations: result.items.map(item => ({ id: item.operation_id, state: item.state })), originalSends: 1, automaticSends: 0, explicitLateWrite: 'WORKSPACE_CHANGED' }) })
    } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
  })
}

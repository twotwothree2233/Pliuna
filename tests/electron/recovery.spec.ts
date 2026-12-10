import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { expectLatestLearningRun, openPublishedContent, test } from '../helpers/desktop-learning-model'
import { openSettings } from '../helpers/settings-ui'
import { _electron as electron, expect } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import type { Snapshot } from '../../src/shared/types'
const electronPath: string = createRequire(import.meta.url)('electron')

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
    const legacy = `pliuna.learning.submission.v2:${JSON.stringify([snapshot.workspace_generation, task_id, `form:${view.id}:${view.revision}`])}`
    const slot = `pliuna.learning.submission.v3:${JSON.stringify([snapshot.workspace_generation, task_id, ['managed-form', view.id, form, view.revision]])}`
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
    expect(await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('pliuna.learning.submission.v3:') && key.includes('managed-form')))).toEqual([[slot, originalKey]])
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
    const call = async (input: Parameters<typeof window.pliuna.request>[0]) => {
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
    await app.evaluate((_electron, { directory }) => {
      const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3')
      const control = new Database(directory + '/recovery-control.sqlite')
      control.prepare("UPDATE control SET manifest=json_set(manifest,'$.active.schema_version',1)").run(); control.close()
    }, { directory })
    await app.close(); app = await launch(); page = await app.firstWindow()
    await page.getByRole('button', { name: /Task protected by retained point/ }).click()
    expect(await call({ type: 'maintenance.status' })).toMatchObject({ active: null, restore_enabled: false, protected_point: { id: active.id, task_ids: expect.arrayContaining([task_id]) } })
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

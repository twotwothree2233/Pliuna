import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExportFeedbackPage, HostResponse, MaterialActivity, MaterialRegistration, Snapshot } from '../../src/shared/types'
import type { PracticeState } from '../../src/shared/learning-practice'
import type { LearningMaterialPage, MaterialQuestion } from '../../src/shared/learning-presentation'
import { modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { openRequestQueue } from '../helpers/agent-ui'
import { reflectionBundle, reflectionModelId, test } from '../helpers/desktop-learning-model'
import { closeSettings, openSettings } from '../helpers/settings-ui'

const executablePath: string = createRequire(import.meta.url)('electron')
interface RequestRow {
  request_id: string; run_id: string; text: string; run_state: string; state: string; code?: string
  materials: { display_name: string; state: string; operation_id?: string }[]
}
const invoke = async <T,>(page: Page, input: HostRequest) => {
  const response = await page.evaluate(sendTestRequest, input)
  if (!response.ok) throw Error(`${response.error.code}: ${response.error.message}`)
  return response.data as T
}

declare global {
  var releaseTestImport: (() => void) | undefined
}

for (const scenario of ['bound', 'partial', 'retry', 'parallel', 'cancel', 'config', 'unknown', 'resolve-unknown', 'restart', 'inputs'] as const) {
  test(`isolated material request: ${scenario}`, async ({ reflectionModel }, testInfo) => {
    test.setTimeout(60_000)
    const root = await mkdtemp(join(tmpdir(), 'pliuna-request-desktop-'))
    const launch = () => electron.launch({ executablePath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: join(root, 'data') } })
    let app = await launch(), page = await app.firstWindow()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    const call = <T,>(input: HostRequest) => invoke<T>(page, input)
    const choose = (paths: string[]) => app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = async () => ({ canceled: !paths.length, filePaths: paths })
    }, paths)
    try {
      await page.getByRole('button', { name: '创建第一个任务' }).click()
      await page.getByLabel('任务名称').fill('请求验收')
      await page.getByRole('button', { name: '创建任务', exact: true }).click()
      const task_id = (await call<{ id: string }[]>({ type: 'host.tasks' }))[0]!.id
      await reflectionModel(page, 'reply')
      const requests = page.getByRole('region', { name: '请求队列' }), input = page.getByLabel('想从哪里开始？')
      const sendButton = (target = page) => target.getByRole('button', { name: '发送消息', exact: true })
      const list = async () => (await call<{ items: RequestRow[] }>({ type: 'request.list', task_id })).items
      const find = async (text: string) => (await list()).find(row => row.text === text)
      const status = (request_id: string) => call<RequestRow>({ type: 'request.status', task_id, request_id })
      const queueRow = (text: string) => requests.locator('article').filter({ has: page.getByText(text, { exact: true }) })
      const closeQueue = () => page.getByRole('dialog', { name: '请求队列' }).getByRole('button', { name: '关闭弹窗' }).click()
      const bind = async (paths: string[]) => {
        await page.getByRole('button', { name: /^(导入或选择学习资料|本次请求材料)/ }).click()
        await choose(paths)
        const attachment = page.getByRole('dialog', { name: '本次请求材料' })
        await attachment.getByRole('button', { name: '选择新文件并绑定请求' }).click()
        await expect(attachment.getByRole('button', { name: '取消绑定此材料' })).toHaveCount(paths.length)
        await attachment.getByRole('button', { name: '完成选择', exact: true }).click()
      }
      const send = async (text: string) => { await input.fill(text); await sendButton().click() }
      const wait = async (text: string, run_state: string) => {
        await expect.poll(() => find(text)).toMatchObject({ run_state })
        return (await find(text))!
      }
      const loseResponse = (type: 'request.submit' | 'request.resolve') => app.evaluate(({ ipcMain }, type) => {
        const handlers = (ipcMain as typeof ipcMain & { _invokeHandlers: Map<string, (event: unknown, request: HostRequest) => Promise<HostResponse>> })._invokeHandlers
        const original = handlers.get('pliuna:request')!
        handlers.set('pliuna:request', async (event, request) => {
          const result = await original(event, request)
          return request.type === type && result.ok ? { ok: false, error: { code: 'UNKNOWN_RESULT', requestDispatch: 'unknown', message: 'isolated lost response' } } : result
        })
      }, type)
      if (scenario === 'bound') {
        const file = join(root, 'bound.txt')
        await writeFile(file, 'BOUND_READY'); await bind([file]); await send('use bound material')
        const run = await wait('use bound material', 'completed')
        await openRequestQueue(page)
        await expect(queueRow(run.text)).toContainText('bound.txt · success')
        await expect(queueRow(run.text)).toContainText(`原请求 ${run.request_id}`)
        await closeQueue()
        await input.fill('layout check only')
        await sendButton().click({ trial: true })
        await page.screenshot({ path: testInfo.outputPath('request-desktop.png') })
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(390, 600))
        await expect(page.locator('#pane-right')).toBeHidden()
        await page.getByRole('navigation', { name: '工作区视图' }).getByRole('button', { name: 'Agent', exact: true }).click()
        await expect(input).toHaveValue('layout check only')
        await page.locator('#pane-right').getByRole('button', { name: '发送消息', exact: true }).click({ trial: true })
        await page.screenshot({ path: testInfo.outputPath('request-narrow.png') })
      } else if (scenario === 'partial' || scenario === 'retry') {
        const good = join(root, 'good.txt'), failed = join(root, 'missing.txt')
        await writeFile(good, 'GOOD'); await bind([good, failed]); await send('部分材料失败')
        const original = await wait('部分材料失败', 'completed')
        await expect.poll(async () => (await status(original.request_id)).materials).toEqual(expect.arrayContaining([
          expect.objectContaining({ display_name: 'good.txt', state: 'success' }),
          expect.objectContaining({ display_name: 'missing.txt', state: 'failed' }),
        ]))
        await openRequestQueue(page)
        const originalRow = queueRow(original.text)
        await originalRow.getByRole('button', { name: '查询此原请求' }).click()
        await expect(originalRow).toContainText('missing.txt · failed')
        await expect(originalRow).toContainText('good.txt · success')
        await expect(originalRow).not.toContainText('需要本人确认')
        if (scenario === 'retry') {
          await closeQueue()
          await writeFile(failed, 'RETRY'); await bind([failed]); await send('使用重新导入的资料')
          const retried = await wait('使用重新导入的资料', 'completed')
          expect(retried.request_id).not.toBe(original.request_id)
          await expect.poll(async () => (await status(retried.request_id)).materials).toEqual([expect.objectContaining({ display_name: 'missing.txt', state: 'success' })])
          expect((await status(original.request_id)).materials).toContainEqual(expect.objectContaining({ display_name: 'missing.txt', state: 'failed' }))
        }
      } else if (scenario === 'parallel' || scenario === 'cancel' || scenario === 'restart') {
        // Hold the incoming file chunk until the Agent has explicitly parked on its import ID.
        await app.evaluate(({ utilityProcess }) => {
          const probe = utilityProcess.fork(process.cwd() + '/out/main/inspection.js', [process.cwd()])
          const prototype = Object.getPrototypeOf(probe), post = prototype.postMessage
          probe.kill()
          const held: (() => void)[] = []
          globalThis.releaseTestImport = () => { for (const send of held.splice(0)) send(); prototype.postMessage = post }
          prototype.postMessage = function (value: { request?: { type: string } }, ...rest: unknown[]) {
            if (value?.request?.type === 'material.internal.chunk') { held.push(() => post.call(this, value, ...rest)); return }
            return post.call(this, value, ...rest)
          }
        })
        const source = join(root, 'pending.txt')
        await writeFile(source, 'WAIT'); await bind([source]); await send('等待所选材料')
        const pending = await wait('等待所选材料', 'waiting')
        expect(pending.materials).toEqual([expect.objectContaining({ display_name: 'pending.txt', state: 'waiting' })])
        await send('独立请求')
        const separate = await wait('独立请求', 'completed')
        expect(separate.run_id).not.toBe(pending.run_id)
        expect(separate.materials).toEqual([])
        expect((await status(pending.request_id)).run_state).toBe('waiting')
        if (scenario === 'cancel') {
          await call({ type: 'run.cancel', task_id, run_id: pending.run_id })
          await app.evaluate(() => globalThis.releaseTestImport?.())
          await expect.poll(() => status(pending.request_id)).toMatchObject({ run_state: 'cancelled' })
        } else if (scenario === 'restart') {
          await app.close(); app = await launch(); page = await app.firstWindow()
          await page.getByRole('button', { name: /请求验收/ }).click()
          await expect.poll(() => status(pending.request_id)).toMatchObject({ run_id: pending.run_id, run_state: 'completed', materials: [expect.objectContaining({ state: 'failed' })] })
          expect((await status(separate.request_id)).run_state).toBe('completed')
          expect(await list()).toHaveLength(2)
        } else {
          await app.evaluate(() => globalThis.releaseTestImport?.())
          await expect.poll(() => status(pending.request_id)).toMatchObject({ run_state: 'completed', materials: [expect.objectContaining({ state: 'success' })] })
        }
      } else if (scenario === 'config' || scenario === 'resolve-unknown') {
        // Fill the task's resident work slots with held model calls, leaving this request registered but unbound.
        const held = await Promise.all(Array.from({ length: 8 }, (_, i) => call<RequestRow>({ type: 'request.submit', task_id,
          request_key: randomUUID(), text: `held request ${i}`, model_config_id: reflectionModelId, resource_ids: [], import_ids: [] })))
        await expect.poll(async () => (await list()).filter(row => row.run_state === 'running').length).toBe(8)
        await send('配置变化时的原请求')
        const queued = await wait('配置变化时的原请求', 'queued')
        await call({ type: 'approval.configure', mode: 'manual', model_id: '', confirm_external_processing: false })
        await expect.poll(() => status(queued.request_id)).toMatchObject({ state: 'confirmation_required', code: 'REQUEST_CONFIGURATION_CHANGED' })
        for (const row of held) await call({ type: 'run.cancel', task_id, run_id: row.run_id })
        await openRequestQueue(page)
        const originalRow = queueRow(queued.text)
        await expect(originalRow).toContainText('需要本人确认')
        const confirm = page.getByRole('dialog', { name: '确认请求材料范围' })
        await originalRow.getByRole('button', { name: '仅用成功材料继续' }).click()
        await confirm.getByRole('button', { name: '取消', exact: true }).click()
        expect((await status(queued.request_id)).state).toBe('confirmation_required')
        await originalRow.getByRole('button', { name: '仅用成功材料继续' }).click()
        if (scenario === 'resolve-unknown') await loseResponse('request.resolve')
        await confirm.getByRole('button', { name: '确认继续此请求' }).click()
        await expect.poll(() => status(queued.request_id)).toMatchObject({ run_id: queued.run_id, run_state: 'completed' })
        if (scenario === 'resolve-unknown') {
          await originalRow.getByRole('button', { name: '查询此原请求' }).click()
          await expect(originalRow).toContainText('已启动')
          await closeQueue()
          await expect(page.getByText('提交结果待核对。输入和材料已保留。', { exact: false })).toBeVisible()
        }
        expect((await list()).filter(row => row.text === queued.text)).toHaveLength(1)
      } else if (scenario === 'unknown') {
        await loseResponse('request.submit'); await send('UNKNOWN_KEEP')
        await expect(input).toHaveValue('UNKNOWN_KEEP')
        await expect(sendButton()).toBeDisabled()
        await openRequestQueue(page)
        const original = queueRow('UNKNOWN_KEEP')
        await original.getByRole('button', { name: '查询此原请求' }).click()
        await expect(original).toContainText('已启动')
        expect(await list()).toHaveLength(1)
      } else {
        const file = join(root, 'selection.txt')
        await writeFile(file, 'SELECTION'); await bind([file])
        await input.fill('带材料的未发送草稿')
        await page.getByRole('button', { name: '＋ 新建任务', exact: true }).click()
        const creation = page.getByRole('dialog', { name: '新建任务' })
        await creation.getByLabel('任务名称').fill('材料草稿之外的任务')
        await creation.getByRole('button', { name: '创建任务', exact: true }).click()
        await expect(page.locator('.task-heading h1')).toHaveText('材料草稿之外的任务')
        await expect(input).toHaveValue('')
        await expect(page.getByRole('button', { name: '本次请求材料（1/50）', exact: true })).toHaveCount(0)
        await page.locator('.task-row').filter({ hasText: '请求验收' }).click()
        await openSettings(page, '存储与恢复'); await closeSettings(page)
        await expect(input).toHaveValue('带材料的未发送草稿')
        await expect(page.getByRole('button', { name: '本次请求材料（1/50）', exact: true })).toBeVisible()
        await page.getByRole('button', { name: '取消绑定 selection.txt', exact: true }).click()
        await expect(page.getByRole('button', { name: '本次请求材料（1/50）', exact: true })).toHaveCount(0)
        expect(await list()).toEqual([])
      }
      expect(errors).toEqual([])
    } finally {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(window => window.destroy())).catch(() => {})
      await app.close()
      await rm(root, { recursive: true, force: true })
    }
  })
}

for (const mode of ['submit', 'lookup', 'switch', 'reload'] as const) {
  test(`late request receipt owns only the original draft: ${mode}`, async ({ reflectionModel }) => {
    const root = await mkdtemp(join(tmpdir(), 'pliuna-request-draft-'))
    const app = await electron.launch({ executablePath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root } })
    const page = await app.firstWindow()
    try {
      const call = <T,>(request: HostRequest) => invoke<T>(page, request)
      const input = page.getByLabel('想从哪里开始？'), send = page.getByRole('button', { name: '发送消息', exact: true })
      const task_id = (await call<{ task: { id: string } }>({ type: 'task.create', title: 'Original workspace' })).task.id
      const other = (await call<{ task: { id: string } }>({ type: 'task.create', title: 'Other workspace' })).task.id
      await page.reload()
      const open = (title: string) => page.getByRole('button', { name: new RegExp(title) }).click()
      await open('Original workspace'); await reflectionModel(page, 'reply')
      const submit = async (text: string) => { await input.fill(text); await send.click() }
      const lookup = page.getByRole('button', { name: '核对原请求', exact: true })
      const { workspace_generation } = await call<{ workspace_generation: string }>({ type: 'task.snapshot', task_id })
      const storageKey = `pliuna.learning.submission.v4:${JSON.stringify([workspace_generation, task_id, 'composer'])}`
      const pending = () => page.evaluate(key => localStorage.getItem(key), storageKey)
      const state = () => app.evaluate(({ ipcMain }) => (ipcMain as any).receiptTestState)
      const release = () => app.evaluate(({ ipcMain }) => (ipcMain as any).releaseReceiptTest?.())
      await app.evaluate(({ ipcMain }, mode) => {
        const host = ipcMain as any, handlers = host._invokeHandlers, original = handlers.get('pliuna:request')
        host.receiptTestState = { submits: 0, lookups: 0, held: false }
        handlers.set('pliuna:request', async (event: unknown, input: HostRequest) => {
          const state = host.receiptTestState
          const result = await original(event, input)
          if (input.type === 'request.submit' && ++state.submits === 1) {
            if (mode !== 'submit') return { ok: false, error: { code: 'UNKNOWN_RESULT', requestDispatch: 'unknown', message: 'Fixture dropped receipt' } }
            state.held = true; await new Promise<void>(resolve => { host.releaseReceiptTest = resolve })
          }
          if (input.type === 'host.learning.request') {
            const count = ++state.lookups
            if (mode === 'lookup' && count === 1) return { ok: true, data: null }
            if (mode === 'lookup' && count === 2) return { ok: false, error: { code: 'CONNECTION_LOST', message: 'Fixture lookup disconnected' } }
            if (mode === 'switch' && count === 1) {
              state.held = true; await new Promise<void>(resolve => { host.releaseReceiptTest = resolve })
            }
          }
          return result
        })
      }, mode)
      if (mode === 'submit') {
        await call({ type: 'material.text', task_id, display_name: 'New binding notes', text: 'Only for the next draft.' })
        await submit('Original input')
        await expect.poll(async () => (await state()).held).toBe(true)
        await input.fill('Next input')
        await page.getByRole('button', { name: '开始辅导', exact: true }).click()
        await page.getByRole('button', { name: '导入或选择学习资料', exact: true }).click()
        const materials = page.getByRole('dialog', { name: '本次请求材料' })
        await materials.getByRole('checkbox', { name: /New binding notes.*字节/ }).check()
        await materials.getByRole('button', { name: '完成选择', exact: true }).click()
        await release()
        await expect(send).toBeEnabled()
        await expect(input).toHaveValue('Next input')
        await expect(page.getByRole('button', { name: '取消绑定 New binding notes', exact: true })).toBeVisible()
        await expect(page.getByRole('combobox', { name: '新学习问题' })).toBeVisible()
      } else {
        await submit('Original input'); await expect(lookup).toBeEnabled()
        const key = await pending(); expect(key).toBeTruthy()
        if (mode === 'lookup') {
          await lookup.click(); await expect(page.getByText(/暂未查到原请求/)).toBeVisible()
          expect(await pending()).toBe(key)
          await lookup.click(); await expect(page.getByText(/暂时无法核对原请求/)).toBeVisible()
          expect(await pending()).toBe(key)
          await lookup.click(); await expect(input).toHaveValue('')
          expect(await pending()).toBeNull()
        } else if (mode === 'switch') {
          await lookup.click(); await expect.poll(async () => (await state()).held).toBe(true)
          await open('Other workspace'); await input.fill('Other task draft')
          await release(); await expect(input).toHaveValue('Other task draft')
          await expect.poll(pending).toBeNull()
          expect((await call<{ items: RequestRow[] }>({ type: 'request.list', task_id: other })).items).toHaveLength(0)
          await open('Original workspace'); await expect(input).toHaveValue(''); await input.fill('New draft on the original task')
          await expect(lookup).toBeHidden()
          await expect(input).toHaveValue('New draft on the original task')
        } else {
          await page.reload(); await open('Original workspace'); await expect(lookup).toBeEnabled()
          expect(await pending()).toBe(key)
          await input.fill('New draft after reopening')
          await lookup.click(); await expect(lookup).toBeHidden()
          await expect(input).toHaveValue('New draft after reopening')
        }
      }
      expect((await state()).submits).toBe(1)
      expect((await call<{ items: RequestRow[] }>({ type: 'request.list', task_id })).items).toEqual([expect.objectContaining({ text: 'Original input' })])
    } finally {
      await app.evaluate(({ ipcMain }) => (ipcMain as any).releaseReceiptTest?.()).catch(() => {})
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(window => window.destroy())).catch(() => {})
      await app.close(); await rm(root, { recursive: true, force: true })
    }
  })
}

for (const mode of ['not-forwarded', 'retry-original', 'accepted-restart', 'abandoned-restart', 'late-abandon'] as const) {
  test(`reconciles the original composer key: ${mode}`, async ({ reflectionModel }, info) => {
    const root = await mkdtemp(join(tmpdir(), 'pliuna-request-key-'))
    const launch = () => electron.launch({ executablePath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root } })
    let app = await launch(), page = await app.firstWindow()
    const call = <T,>(request: HostRequest) => invoke<T>(page, request)
    const open = (title: string) => page.getByRole('button', { name: new RegExp(title) }).click()
    const restart = async () => { await app.close(); app = await launch(); page = await app.firstWindow(); await open('Recoverable composer') }
    try {
      const task_id = (await call<{ task: { id: string } }>({ type: 'task.create', title: 'Recoverable composer' })).task.id
      await call({ type: 'task.create', title: 'Independent composer' })
      await page.reload(); await open('Recoverable composer'); await reflectionModel(page, 'reply')
      const input = () => page.getByLabel('想从哪里开始？'), send = () => page.getByRole('button', { name: '发送消息', exact: true })
      const lookup = () => page.getByRole('button', { name: '核对原请求', exact: true })
      const retry = () => page.getByRole('button', { name: '用原内容重试', exact: true })
      const abandon = () => page.getByRole('button', { name: '放弃原提交', exact: true })
      const state = () => app.evaluate(({ ipcMain }) => (ipcMain as any).composerTest)
      const list = async () => (await call<{ items: RequestRow[] }>({ type: 'request.list', task_id })).items
      const materials = page.getByRole('dialog', { name: '本次请求材料' })
      const chooseAttachment = async (name: string) => {
        await page.getByRole('button', { name: /导入或选择学习资料|本次请求材料（/ }).click()
        await materials.getByRole('checkbox', { name: new RegExp(`${name}.*字节`) }).check()
        await materials.getByRole('button', { name: '完成选择' }).click()
      }
      if (mode === 'retry-original') {
        for (const name of ['Original attachment', 'Next attachment']) {
          const { items: [created] } = await call<{ items: { operation_id: string }[] }>({ type: 'material.text', task_id, display_name: name, text: `Content for ${name}.` })
          await expect.poll(async () => (await call<{ items: { operation_id: string; state: string }[] }>({ type: 'material.list', task_id })).items.find(item => item.operation_id === created!.operation_id)?.state).toBe('success')
        }
        await chooseAttachment('Original attachment')
        await page.getByRole('button', { name: '开始辅导', exact: true }).click()
        await page.getByRole('combobox', { name: '新学习问题' }).selectOption('hint')
      }
      await app.evaluate(({ ipcMain }, mode) => {
        const host = ipcMain as any, handlers = host._invokeHandlers, original = handlers.get('pliuna:request')
        host.composerTest = { attempts: [], abandoned: false }
        handlers.set('pliuna:request', async (event: unknown, request: HostRequest) => {
          const state = host.composerTest
          const lost = { ok: false, error: { code: 'UNKNOWN_RESULT', requestDispatch: 'unknown', message: 'Response lost' } }
          if (request.type === 'request.submit') {
            state.attempts.push(request)
            if (state.attempts.length === 1) {
              if (mode === 'not-forwarded') return { ok: false, error: { code: 'OFFLINE', requestDispatch: 'not_dispatched', message: 'Before forwarding' } }
              if (mode === 'accepted-restart') await original(event, request)
              return lost
            }
          }
          const result = await original(event, request)
          if (request.type === 'host.learning.request.abandon') {
            if (mode === 'late-abandon') {
              state.abandoned = true
              await new Promise<void>(resolve => { state.release = resolve })
            } else if (mode === 'abandoned-restart') { state.abandoned = true; return lost }
          }
          return result
        })
      }, mode)
      await input().fill('original payload'); await send().click()
      if (mode === 'not-forwarded') {
        await expect(page.getByText(/未送出。草稿已保留/)).toBeVisible()
        await expect(input()).toHaveValue('original payload'); await expect(send()).toBeEnabled()
        expect(await list()).toHaveLength(0)
        await send().click(); await expect(input()).toHaveValue('')
        const { attempts } = await state(); expect(attempts[1].request_key).not.toBe(attempts[0].request_key)
        expect(await list()).toHaveLength(1); return
      }
      await expect(lookup()).toBeEnabled()
      const { attempts: [original] } = await state()
      const request_key = original.request_key
      if (mode === 'retry-original') {
        expect(original).toMatchObject({ model_config_id: reflectionModelId, learning_guidance: { kind: 'new', mode: 'hint' } })
        expect(original.resource_ids).toHaveLength(1)
        await open('Independent composer'); await expect(lookup()).toBeHidden()
        await input().fill('other task draft')
        await open('Recoverable composer'); await expect(retry()).toBeEnabled()
        await expect(input()).toHaveValue('original payload')
        await expect(page.getByRole('button', { name: '取消绑定 Original attachment', exact: true })).toBeVisible()
        await expect(page.getByRole('combobox', { name: '新学习问题' })).toHaveValue('hint')
        await lookup().click(); await expect(page.getByText(/暂未查到原请求/)).toBeVisible()
        expect((await state()).attempts).toHaveLength(1)
        await input().fill('next draft'); await page.getByRole('combobox', { name: '新学习问题' }).selectOption('example')
        await page.getByRole('button', { name: '取消绑定 Original attachment', exact: true }).click()
        await chooseAttachment('Next attachment')
        await retry().click(); await expect(lookup()).toBeHidden(); await expect(input()).toHaveValue('next draft')
        await expect(page.getByRole('combobox', { name: '新学习问题' })).toHaveValue('example')
        await expect(page.getByRole('button', { name: '取消绑定 Next attachment', exact: true })).toBeVisible()
        const { attempts } = await state(), saved = await list()
        expect(attempts).toEqual([original, original]); expect(saved).toEqual([expect.objectContaining({ text: 'original payload' })])
        await open('Independent composer'); await expect(input()).toHaveValue('other task draft')
        await open('Recoverable composer'); await expect(input()).toHaveValue('next draft')
        await info.attach('composer-retry', { contentType: 'application/json', body: JSON.stringify({ request_key, attempted_sends: attempts.length,
          accepted_rows: saved.length, original_model: original.model_config_id, original_material: original.resource_ids, original_link: original.learning_guidance,
          retained_draft: await input().inputValue() }) })
        return
      }
      if (mode === 'late-abandon') {
        await abandon().click(); await expect.poll(async () => (await state()).abandoned, { timeout: 4000 }).toBe(true)
        await open('Independent composer'); await input().fill('independent draft')
        await app.evaluate(({ ipcMain }) => (ipcMain as any).composerTest.release())
        await expect(input()).toHaveValue('independent draft')
        await open('Recoverable composer'); await expect(lookup()).toBeHidden()
        await input().fill('next draft in original task'); await expect(input()).toHaveValue('next draft in original task')
        expect(await list()).toHaveLength(0); return
      }
      if (mode === 'abandoned-restart') {
        await abandon().click(); await expect(page.getByText(/暂时无法确认是否已放弃/)).toBeVisible()
      }
      await restart(); await expect(lookup()).toBeEnabled(); await expect(retry()).toHaveCount(0)
      const { workspace_generation } = await call<{ workspace_generation: string }>({ type: 'task.snapshot', task_id })
      expect(await page.evaluate(key => localStorage.getItem(key), `pliuna.learning.submission.v4:${JSON.stringify([workspace_generation, task_id, 'composer'])}`)).toBe(request_key)
      const before = await call<RequestRow | { state: 'abandoned'; request_key: string }>({ type: 'host.learning.request', task_id, request_key })
      await input().fill('post-restart draft'); await lookup().click(); await expect(lookup()).toBeHidden(); await expect(input()).toHaveValue('post-restart draft')
      const after = await call<RequestRow | { state: 'abandoned'; request_key: string }>({ type: 'host.learning.request', task_id, request_key })
      if (mode === 'accepted-restart') {
        expect(after).toMatchObject({ request_id: (before as RequestRow).request_id, run_id: (before as RequestRow).run_id })
        expect(await list()).toHaveLength(1)
      } else {
        expect(before).toMatchObject({ state: 'abandoned', request_key }); expect(after).toEqual(before)
        expect(await list()).toHaveLength(0)
        const { runtime_epoch: expected_epoch } = await call<{ runtime_epoch: string }>({ type: 'task.snapshot', task_id })
        const late = await page.evaluate(sendTestRequest, { ...original, expected_epoch })
        expect(late).toMatchObject({ ok: false, error: { code: 'HARNESS_REQUEST_ABANDONED' } })
      }
      console.info('composer recovery', JSON.stringify({ mode, task_id, request_key, before, after, requests: (await list()).length }))
    } finally {
      await app.evaluate(({ ipcMain }) => (ipcMain as any).composerTest?.release?.()).catch(() => {})
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(window => window.destroy())).catch(() => {})
      await app.close(); await rm(root, { recursive: true, force: true })
    }
  })
}

test('orders same-key admission and maintenance across desktop and two Web clients', async ({ reflectionModel }, info) => {
  test.setTimeout(90_000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-three-client-admission-'))
  const port = await new Promise<number>((resolve, reject) => {
    const socket = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = socket.address() as { port: number }
      socket.close(error => error ? reject(error) : resolve(port))
    })
  })
  const launch = () => electron.launch({ executablePath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '',
    PLIUNA_TEST_DATA: root, PLIUNA_WEB: 'desktop', PLIUNA_WEB_PORT: String(port) } })
  let app = await launch(), desktop = await app.firstWindow()
  const practiceModel = 'admission-matrix-model'
  const formGates = new Map<string, { active: boolean; wait: Promise<void>; release(): void }>()
  const provider = await modelServer(async ({ body }, response) => {
    if (synthetic(body, response)) return
    const messages = body.messages as { role: string; content?: string; tool_call_id?: string }[]
    if (messages.some(item => item.content === 'Wait for this bound form.' || item.content === 'Competing bound form.' || item.content === 'Wait for cancellation in this form.')) {
      if (messages.some(item => item.tool_call_id === 'matrix-exact-feedback')) return textStream(response, '')
      const checked = messages.find(item => item.tool_call_id === 'matrix-read-exact')
      if (checked) {
        expect(JSON.parse(checked.content!).data.submitted_answer).toMatchObject({ response: 'One answer in three clients' })
        return toolStream(response, 'deliver_learning_reply', { delivery: 'practice_feedback', text: 'Feedback for the one exact answer.', finish: true }, '', 'matrix-exact-feedback')
      }
      if (messages.some(item => item.tool_call_id === 'matrix-await-exact')) return toolStream(response, 'read_learning_attempt', {}, '', 'matrix-read-exact')
      return toolStream(response, 'await_learning_answer', {}, '', 'matrix-await-exact')
    }
    if (messages.at(-1)?.tool_call_id === 'practice-seed') return toolStream(response, 'finish_work', {})
    if (messages.at(-1)?.role === 'tool') return textStream(response, '')
    const prompt = [...messages].reverse().find(item => item.role === 'user')?.content
    if (prompt === 'Publish the matrix exercise.')
      return toolStream(response, 'publish_learning_material', { title: 'Admission exercise', blocks: [{ kind: 'exercise', label: 'Original question', question: 'Which mark is nearer?', choices: ['First', 'Second'] }] }, '', 'practice-seed')
    if (prompt === 'Publish the managed matrix question.') return toolStream(response, 'publish_learning_pages', { pages: [{ slot: 'form', bundle: { ...reflectionBundle, export: reflectionBundle.export.map(fragment => ({ ...fragment, category: 'learning' })) } }] }, '', 'managed-matrix-form')
    const ordered = messages.find(item => item.content && formGates.has(item.content))?.content
    if (ordered) {
      const gate = formGates.get(ordered)!
      gate.active = true; await gate.wait
      if (!response.destroyed) return toolStream(response, 'deliver_learning_reply', { delivery: 'practice_feedback', text: ordered, finish: true }, '', 'managed-matrix-feedback')
      return
    }
    return toolStream(response, 'deliver_learning_reply', { delivery: 'practice_feedback', text: prompt?.startsWith('Parallel material feedback ') ? prompt : 'Check the distance between the original marks.' }, '', 'matrix-feedback')
  })
  const client = async () => {
    const opened = app.waitForEvent('window')
    await app.evaluate(({ BrowserWindow }, url) => { const window = new BrowserWindow({ show: false, width: 1440, height: 960 }); void window.loadURL(url) }, `http://127.0.0.1:${port}`)
    const page = await opened
    await page.waitForFunction(() => !!window.pliuna)
    await page.setViewportSize({ width: 1440, height: 960 })
    return page
  }
  const request = (page: Page, input: HostRequest) => page.evaluate(sendTestRequest, input)
  const createTask = async (title: string) => (await invoke<{ task: { id: string } }>(desktop, { type: 'task.create', title })).task.id
  const count = (task_id: string) => app.evaluate((_electron, { root, task_id }) => {
    const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3')
    const db = new Database(`${root}/pliuna.sqlite`, { readonly: true })
    try { return db.prepare(`SELECT (SELECT count(*) FROM requests WHERE task_id=@task_id) requests,
      (SELECT count(*) FROM records WHERE task_id=@task_id AND kind='message.user') inputs,
      (SELECT count(*) FROM records WHERE task_id=@task_id AND kind='learning.practice.input') practice_inputs,
      (SELECT count(*) FROM learning_material_attempts WHERE task_id=@task_id AND answer_id IS NOT NULL) answers,
      (SELECT count(*) FROM harness_runs WHERE task_id=@task_id) runs,
      (SELECT count(*) FROM learning_material_feedback WHERE task_id=@task_id) feedback`).get({ task_id }) }
    finally { db.close() }
  }, { root, task_id })
  try {
    const webA = await client(), webB = await client(), peer = await createTask('Independent admission matrix')
    await reflectionModel(desktop, 'reply')
    await invoke(desktop, { type: 'model.configure', configuration: { id: practiceModel, base_url: provider.url, wire_model_id: practiceModel,
      compatibility_profile: 'chat-max-tokens', context_tokens: 48000 }, api_key: 'synthetic', confirm_memory_only: true })
    const evidence = []
    let retained!: { task_id: string; question: MaterialQuestion }
    for (const winner of ['submit', 'abandon'] as const) {
      const task_id = await createTask(`Admission matrix ${winner}`), request_key = randomUUID()
      const seed = await invoke<RequestRow>(desktop, { type: 'request.submit', task_id, request_key: randomUUID(), text: 'Publish the matrix exercise.',
        model_config_id: practiceModel, resource_ids: [], import_ids: [], learning_workspace: { delivery: 'material' } })
      await expect.poll(() => invoke<RequestRow>(desktop, { type: 'request.status', task_id, request_id: seed.request_id })).toMatchObject({ run_state: 'completed' })
      const material = (await invoke<LearningMaterialPage>(desktop, { type: 'host.learning.materials', task_id })).materials[0]!
      const question = { document_id: material.document_id, block_id: 'block-1', question_revision: 1 }
      retained = { task_id, question }
      const feedback = { material_question: question, intent_key: randomUUID(), response: { choice: 0 } }
      const submit: Extract<HostRequest, { type: 'request.submit' }> = { type: 'request.submit', task_id, request_key,
        text: `same-key ${winner}`, model_config_id: practiceModel, resource_ids: [], import_ids: [], learning_feedback: feedback }
      const abandon = { type: 'host.learning.request.abandon', task_id, request_key } as const
      const lookup = { type: 'host.learning.request', task_id, request_key } as const
      const [first, second] = winner === 'submit' ? [submit, abandon] : [abandon, submit]
      let arrived = false, release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      const route = '**/_pliuna/request'
      await webA.route(route, async interception => {
        const input = interception.request().postDataJSON()
        if (input.type === second.type && input.request_key === request_key) { arrived = true; await gate }
        await interception.continue()
      })
      const late = request(webA, second)
      try {
        await expect.poll(() => arrived).toBe(true)
        expect(await invoke(webB, lookup)).toBeNull()
        const parallel = invoke<RequestRow>(webB, { type: 'request.submit', task_id: peer, request_key,
          text: `Independent question ${winner}`, model_config_id: reflectionModelId, resource_ids: [], import_ids: [] })
        const result = await invoke<RequestRow | { state: 'abandoned'; request_key: string }>(desktop, first)
        const independent = await parallel
        release()
        if (winner === 'submit') {
          expect(await late).toMatchObject({ ok: true, data: { request_id: (result as RequestRow).request_id, run_id: (result as RequestRow).run_id } })
          const replays = await Promise.all([webA, webB].map(page => invoke<RequestRow>(page, submit)))
          expect(new Set(replays.map(row => row.request_id))).toEqual(new Set([(result as RequestRow).request_id]))
          expect(await request(webB, { ...submit, learning_feedback: { ...feedback, response: { choice: 1 } } })).toMatchObject({ ok: false, error: { code: 'HARNESS_REQUEST_CONFLICT' } })
          await expect.poll(() => invoke<RequestRow>(desktop, lookup)).toMatchObject({ run_state: 'completed' })
        } else {
          expect(await late).toMatchObject({ ok: false, error: { code: 'HARNESS_REQUEST_ABANDONED' } })
          expect(await invoke(webB, lookup)).toEqual(result)
        }
        await expect.poll(() => invoke<RequestRow>(desktop, { ...lookup, task_id: peer })).toMatchObject({ request_id: independent.request_id, run_state: 'completed' })
        const writes = await count(task_id), expected = winner === 'submit' ? 1 : 0
        expect(writes).toEqual({ requests: 1 + expected, inputs: 1, practice_inputs: expected, answers: expected, runs: 1 + expected, feedback: expected })
        evidence.push({ winner, task_id, request_key, result, independent, writes })
      } finally { release(); await late.catch(() => {}); await webA.unroute(route) }
    }
    const peerWrites = await count(peer)
    expect(peerWrites).toEqual({ requests: 2, inputs: 2, practice_inputs: 0, answers: 0, runs: 2, feedback: 0 })
    const exactTitle = 'Precise three-client matrix', exactTask = await createTask(exactTitle)
    const send = (task_id: string, text: string, extra: Partial<Extract<HostRequest, { type: 'request.submit' }>> = {}) => ({
      type: 'request.submit' as const, task_id, request_key: randomUUID(), text, model_config_id: practiceModel, resource_ids: [], import_ids: [], ...extra,
    })
    const runState = (task_id: string, request_id: string) => invoke<RequestRow>(desktop, { type: 'request.status', task_id, request_id })
    const prepared = await invoke<RequestRow>(desktop, send(exactTask, 'Publish the managed matrix question.'))
    await expect.poll(() => runState(exactTask, prepared.request_id)).toMatchObject({ run_state: 'completed' })
    const exactSnapshot = () => invoke<Snapshot>(desktop, { type: 'task.snapshot', task_id: exactTask })
    const form = (await exactSnapshot()).views[0]!
    const exactQuestion = { view_id: form.id, view_revision: form.revision, form_id: form.bundle.forms[0]!.id }
    const binding = { ...exactQuestion, intent_key: randomUUID() }
    const dualTask = evidence[0]!.task_id, dualMaterial = (await invoke<LearningMaterialPage>(desktop, { type: 'host.learning.materials', task_id: dualTask })).materials[0]!
    const dualQuestion = { document_id: dualMaterial.document_id, block_id: 'block-1', question_revision: 1 }
    const dualView = () => invoke<PracticeState>(desktop, { type: 'host.learning.practice', task_id: dualTask, question: dualQuestion, action: 'view' })
    const dualAnswer = (await dualView()).attempts[0]!
    const materialInput = { material_question: dualQuestion, intent_key: dualAnswer.intent_key, answer_id: dualAnswer.answer_id! }
    const exactSends = [send(exactTask, 'Wait for this bound form.', { learning_feedback: binding }), send(exactTask, 'Competing bound form.', { learning_feedback: binding })]
    const feedbackSends = [send(dualTask, 'Parallel material feedback A', { learning_feedback: materialInput }), send(dualTask, 'Parallel material feedback B', { learning_feedback: materialInput })]
    const openTask = (page: Page, title: string) => page.locator('.task-row').filter({ hasText: title }).click()
    await Promise.all([desktop, webA, webB].map(page => page.reload()))
    await Promise.all([openTask(desktop, exactTitle), openTask(webA, 'Admission matrix submit'), openTask(webB, 'Independent admission matrix')])
    const [exactA, exactB, feedbackA, feedbackB, independent] = await Promise.all([
      request(desktop, exactSends[0]!), request(webA, exactSends[1]!), invoke<RequestRow>(webA, feedbackSends[0]!), invoke<RequestRow>(webB, feedbackSends[1]!),
      invoke<RequestRow>(webB, send(peer, 'Unrelated work in the same race.', { model_config_id: reflectionModelId })),
    ])
    expect([exactA, exactB].filter(result => result.ok)).toHaveLength(1)
    expect([exactA, exactB].find(result => !result.ok)).toMatchObject({ error: { code: 'LEARNING_PRACTICE_INTENT_CONFLICT' } })
    const winner = (exactA.ok ? exactA : exactB) as { ok: true; data: RequestRow }
    expect(await invoke(webB, exactSends[exactA.ok ? 0 : 1]!)).toMatchObject({ request_id: winner.data.request_id, run_id: winner.data.run_id })
    await expect.poll(() => runState(exactTask, winner.data.request_id)).toMatchObject({ run_state: 'waiting' })
    const { state_revision } = await invoke<{ state_revision: number }>(webB, { type: 'draft.save', task_id: exactTask,
      view_id: form.id, view_revision: form.revision, expected_state_revision: form.state_revision, fields: [{ path: '/response', value: 'One answer in three clients' }] })
    const exactAnswer = { type: 'answer.submit', task_id: exactTask, ...binding, expected_state_revision: state_revision, request_key: randomUUID() } as const
    const peerForm = await invoke<RequestRow>(desktop, send(peer, 'Publish the managed matrix question.'))
    await expect.poll(() => runState(peer, peerForm.request_id)).toMatchObject({ run_state: 'completed' })
    const peerSnapshot = () => invoke<Snapshot>(webB, { type: 'task.snapshot', task_id: peer })
    await webB.getByRole('tab', { name: '内容', exact: true }).click()
    await webB.getByLabel('你的想法').fill('Independent answer in the same three-client race.')
    await expect(webB.locator('.managed').getByRole('status')).toHaveText('已保存')
    const [desktopAnswer, webAnswer] = await Promise.all([
      invoke<{ answer_id: string }>(desktop, exactAnswer), invoke<{ answer_id: string }>(webA, exactAnswer),
      webB.getByRole('button', { name: '提交答案', exact: true }).click(),
    ])
    const submitted = [desktopAnswer, webAnswer]
    expect(submitted[0]).toEqual(submitted[1])
    await expect.poll(async () => (await peerSnapshot()).answer_total).toBe(1)
    await expect(webB.getByRole('tab', { name: '内容', exact: true })).toHaveAttribute('aria-selected', 'true')
    await expect.poll(() => runState(exactTask, winner.data.request_id)).toMatchObject({ run_state: 'completed' })
    for (const [task, id] of [[dualTask, feedbackA.request_id], [dualTask, feedbackB.request_id], [peer, independent.request_id]] as const) {
      await expect.poll(() => runState(task, id)).toMatchObject({ run_state: 'completed' })
    }
    const facts = await app.evaluate((_electron, { root, task }) => {
      const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3')
      const db = new Database(`${root}/pliuna.sqlite`, { readonly: true })
      try { return db.prepare(`SELECT (SELECT count(*) FROM learning_form_practice_owners WHERE task_id=@task) owners,
        (SELECT count(*) FROM requests WHERE task_id=@task) requests,
        (SELECT count(*) FROM records WHERE task_id=@task AND kind='message.user') inputs,
        (SELECT count(*) FROM answers WHERE task_id=@task) answers,
        (SELECT count(*) FROM harness_input_handoffs i JOIN learning_form_practice_owners o ON o.work_id=i.work_id
            WHERE o.task_id=@task AND i.kind='learning.form.answer' AND i.accepted_round IS NOT NULL) handoffs,
        (SELECT count(*) FROM learning_feedback_receipts WHERE task_id=@task) feedback`).get({ task }) }
      finally { db.close() }
    }, { root, task: exactTask })
    expect(facts).toEqual({ owners: 1, requests: 2, inputs: 2, answers: 1, handoffs: 1, feedback: 1 })
    const competingAnswers = []
    for (const checkFirst of [false, true]) {
      const scope = await exactSnapshot(), contest = { ...exactQuestion, intent_key: randomUUID() }
      const practice = await invoke<RequestRow>(desktop, send(exactTask, 'Wait for this bound form.', { learning_feedback: contest }))
      await expect.poll(() => runState(exactTask, practice.request_id)).toMatchObject({ run_state: 'waiting' })
      const winnerInput = { type: 'answer.submit' as const, protocol: 'managed-answer/v2' as const, task_id: exactTask,
        expected_epoch: scope.runtime_epoch, ...contest, expected_state_revision: state_revision, request_key: randomUUID() }
      const loserInput = { ...winnerInput, request_key: randomUUID() }
      const check = { type: 'host.learning.answer.retry-status' as const, workspace_generation: scope.workspace_generation!, submission: loserInput }
      if (checkFirst) expect(await invoke(webA, check)).toEqual({ state: 'retryable' })
      const accepted = await invoke<{ answer_id: string }>(webB, winnerInput)
      expect(await invoke(webA, check)).toMatchObject({ state: 'unavailable', code: 'ANSWER_INTENT_CONFLICT' })
      expect(await request(webA, loserInput)).toMatchObject({ ok: false, error: { code: 'ANSWER_INTENT_CONFLICT' } })
      expect(await invoke(desktop, { type: 'answer.status', task_id: exactTask, request_key: loserInput.request_key })).toBeNull()
      expect(await invoke(desktop, winnerInput)).toEqual(accepted)
      await expect.poll(() => runState(exactTask, practice.request_id)).toMatchObject({ run_state: 'completed' })
      const effects = await app.evaluate((_electron, { root, task, win, lose, intent, answer, subject }) => {
        const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3')
        const db = new Database(`${root}/pliuna.sqlite`, { readonly: true })
        try { return db.prepare(`SELECT
          (SELECT count(*) FROM learning_answer_intents WHERE task_id=@task AND intent_key=@intent AND answer_id=@answer) answers,
          (SELECT count(*) FROM harness_independent_submissions WHERE task_id=@task AND request_key=@win AND json_extract(receipt,'$.answer_id')=@answer) receipts,
          (SELECT count(*) FROM harness_independent_submissions WHERE task_id=@task AND request_key=@lose) losing_receipts,
          (SELECT count(*) FROM records WHERE task_id=@task AND kind='answer.submitted' AND json_extract(payload_json,'$.intent_key')=@intent) events,
          (SELECT count(*) FROM harness_input_handoffs WHERE subject=@subject AND kind='learning.form.answer') handoffs`).get({ task, win, lose, intent, answer, subject }) }
        finally { db.close() }
      }, { root, task: exactTask, win: winnerInput.request_key, lose: loserInput.request_key, intent: contest.intent_key, answer: accepted.answer_id, subject: practice.request_id })
      expect(effects).toEqual({ answers: 1, receipts: 1, losing_receipts: 0, events: 1, handoffs: 1 })
      competingAnswers.push({ checkFirst, winnerKey: winnerInput.request_key, loserKey: loserInput.request_key, effects, submitSends: 3 })
    }
    const formRead = () => invoke<import('../../src/shared/types').LearningFormFeedbackStatus>(desktop, {
      type: 'host.learning.form-feedback.status', task_id: exactTask, answer_id: submitted[0]!.answer_id,
    })
    const later = []
    for (const [client, name] of [[webA, 'Managed feedback earlier admission'], [webB, 'Managed feedback later admission']] as const) {
      let done!: () => void
      const gate = { active: false, wait: new Promise<void>(release => { done = release }), release: () => done() }
      formGates.set(name, gate)
      const input = send(exactTask, name, { learning_feedback: { answer_id: submitted[0]!.answer_id } })
      const receipt = await invoke<RequestRow>(client, input)
      await expect.poll(() => gate.active).toBe(true)
      later.push({ input, receipt, gate })
    }
    const [earlier, newest] = later
    const answer_id = submitted[0]!.answer_id
    const firstFeedback = (await invoke<ExportFeedbackPage>(desktop, { type: 'export.feedback', task_id: exactTask, answer_id })).items[0]!
    const panel = () => desktop.getByRole('dialog', { name: '导出离线材料' })
    const openExport = () => desktop.getByRole('button', { name: '导出内容', exact: true }).click()
    const firstRadio = () => panel().getByRole('radio', { name: /Feedback for the one exact answer/ })
    await openExport()
    const exportAnswer = panel().getByRole('checkbox', { name: new RegExp(answer_id.slice(0, 8)) })
    await panel().getByText('可选：附带已提交作答（已选 0 份）', { exact: true }).click()
    await exportAnswer.check(); await firstRadio().check()
    await exportAnswer.uncheck(); await exportAnswer.check()
    await expect(panel().getByRole('radio', { name: '不附反馈' })).toBeChecked()
    await firstRadio().check()
    newest!.gate.release(); await expect.poll(() => runState(exactTask, newest!.receipt.request_id)).toMatchObject({ run_state: 'completed' })
    earlier!.gate.release(); await expect.poll(() => runState(exactTask, earlier!.receipt.request_id)).toMatchObject({ run_state: 'completed' })
    expect(await invoke<RequestRow>(desktop, newest!.input)).toMatchObject({ request_id: newest!.receipt.request_id })
    expect(await formRead()).toMatchObject({ feedback: { request_id: newest!.receipt.request_id } })
    const preciseBeforeCancel = await formRead()
    // Keep the host's real cursor and items while making the window turn a page for this small fixture.
    await app.evaluate(({ ipcMain }, target) => {
      const handlers = (ipcMain as any)._invokeHandlers, original = handlers.get('pliuna:request')
      handlers.set('pliuna:request', async (event: unknown, input: HostRequest) => {
        const result = await original(event, input)
        if (input.type !== 'export.feedback' || input.answer_id !== target || input.before || input.feedback_id || !result.ok || result.data.items.length < 2) return result
        const [first] = result.data.items
        return { ...result, data: { items: [first], next_before: first.ordinal } }
      })
    }, answer_id)
    await panel().getByRole('button', { name: '刷新反馈版本' }).click()
    await expect(panel().getByRole('radio', { name: /Managed feedback later admission/ })).toBeVisible()
    await expect(panel().getByText(`已选反馈 · ${firstFeedback.feedback_id.slice(0, 8)}`)).toBeVisible()
    await panel().getByRole('button', { name: '加载更早反馈' }).click()
    await expect(firstRadio()).toBeChecked()
    await panel().getByRole('button', { name: '检查当前导出选择' }).click()
    await expect(panel().getByRole('region', { name: '导出选择检查' })).toBeVisible()
    await panel().getByRole('button', { name: '固定快照并预览' }).click()
    const preview = () => panel().frameLocator('iframe[title="固定快照离线预览"]')
    await expect(preview().getByText('Feedback for the one exact answer.')).toBeVisible()
    const targetFile = join(root, 'original-feedback.html')
    const saveTo = (file: string) => app.evaluate(({ dialog }, file) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: file })
    }, file)
    const save = () => panel().getByRole('button', { name: '选择位置并保存 HTML' }).click()
    await saveTo(targetFile)
    await save()
    await expect(panel().getByRole('status').filter({ hasText: '导出状态：saved' })).toBeVisible()
    const assertOriginalHtml = async (file: string) => {
      const html = await readFile(file, 'utf8')
      expect(html).toContain('Feedback for the one exact answer.')
      expect(html).toContain('One answer in three clients')
      expect(html).not.toMatch(/Managed feedback earlier admission|Managed feedback later admission/)
    }
    await assertOriginalHtml(targetFile)
    await panel().getByRole('button', { name: '关闭导出' }).click()

    const cancelledIntent = { ...exactQuestion, intent_key: randomUUID() }
    const cancelled = await invoke<RequestRow>(webB, send(exactTask, 'Wait for cancellation in this form.', { learning_feedback: cancelledIntent }))
    await expect.poll(() => runState(exactTask, cancelled.request_id)).toMatchObject({ run_state: 'waiting' })
    const originalScope = await exactSnapshot()
    const cancelledSubmit = { type: 'answer.submit' as const, protocol: 'managed-answer/v2' as const, task_id: exactTask, expected_epoch: originalScope.runtime_epoch, request_key: randomUUID(),
      ...cancelledIntent, expected_state_revision: state_revision }
    const availability = { type: 'host.learning.answer.retry-status' as const, workspace_generation: originalScope.workspace_generation!, submission: cancelledSubmit }
    expect(await invoke(webA, availability)).toEqual({ state: 'retryable' })
    await invoke(webB, { type: 'run.cancel', task_id: exactTask, run_id: cancelled.run_id })
    expect(await invoke(desktop, availability)).toMatchObject({ state: 'unavailable', code: 'LEARNING_ANSWER_UNAVAILABLE' })
    expect(await request(webA, cancelledSubmit)).toMatchObject({ ok: false, error: { code: 'LEARNING_ANSWER_UNAVAILABLE' } })
    expect((await exactSnapshot()).answer_total).toBe(3)
    const dualFeedback = (await dualView()).attempts
    expect(dualFeedback).toEqual([expect.objectContaining({ answer_id: dualAnswer.answer_id, feedback_request_id: expect.any(String) })])
    expect([feedbackA.request_id, feedbackB.request_id]).toContain(dualFeedback[0]!.feedback_request_id)
    expect(dualFeedback[0]!.request_id).toBe(dualFeedback[0]!.feedback_request_id)
    const postRaceDualWrites = await count(dualTask)
    expect(postRaceDualWrites).toEqual({ requests: 4, inputs: 1, practice_inputs: 3, answers: 1, runs: 4, feedback: 3 })
    const selected = await Promise.all([desktop, webA, webB].map(page => page.locator('.task-heading h1').textContent()))
    expect(selected).toEqual([exactTitle, 'Admission matrix submit', 'Independent admission matrix'])
    await info.attach('exact-three-client-race', { contentType: 'application/json', body: JSON.stringify({ exactRequest: winner.data.request_id,
      answer: submitted[0], facts, competingAnswers, exportedFeedback: { answer_id, feedback_id: firstFeedback.feedback_id, path: targetFile }, dualFeedback, feedbackRequests: [feedbackA.request_id, feedbackB.request_id], selected,
      managedFeedback: { admissions: later.map(item => item.receipt.request_id), confirmations: [newest!.receipt.request_id, earlier!.receipt.request_id], preview: preciseBeforeCancel, retries: 1 },
      cancelBeforeAnswer: { request: cancelled.request_id, attemptedKey: cancelledSubmit.request_key, answers: (await exactSnapshot()).answer_total },
      sends: { competing: exactSends.length, replay: 1, answer: submitted.length, materialFeedback: feedbackSends.length, independent: 1 },
      unrelatedForm: { task: peer, answers: (await peerSnapshot()).answer_total, tab: '内容' } }) })
    const stopOrders = []
    for (const first of ['stop', 'answer'] as const) {
      const task_id = await createTask(`Independent answer before ${first}`)
      const seed = await invoke<RequestRow>(desktop, { type: 'request.submit', task_id, request_key: randomUUID(), text: 'Publish the matrix exercise.',
        model_config_id: practiceModel, resource_ids: [], import_ids: [], learning_workspace: { delivery: 'material' } })
      await expect.poll(() => invoke<RequestRow>(desktop, { type: 'request.status', task_id, request_id: seed.request_id })).toMatchObject({ run_state: 'completed' })
      const material = (await invoke<LearningMaterialPage>(desktop, { type: 'host.learning.materials', task_id })).materials[0]!
      const original = { type: 'host.learning.practice', action: 'submit', task_id, request_key: randomUUID(), intent_key: randomUUID(),
        question: { document_id: material.document_id, block_id: 'block-1', question_revision: 1 }, response: { choice: 0 } } as const
      const lookup = { type: 'host.learning.request', task_id, request_key: original.request_key } as const
      const before = await count(task_id)
      if (first === 'answer') {
        const originalReceipt = await invoke(webA, original)
        expect(await invoke(webB, original)).toEqual(originalReceipt)
        expect(await invoke(webB, { ...original, request_key: randomUUID() })).toEqual(originalReceipt)
        expect(await request(webB, { ...original, request_key: randomUUID(), response: { choice: 1 } })).toMatchObject({ ok: false, error: { code: 'LEARNING_ANSWER_INTENT_CONFLICT' } })
      }
      await invoke(desktop, { type: 'task.stop', task_id })
      if (first === 'stop') {
        expect(await request(webA, original)).toMatchObject({ ok: false, error: { code: 'REQUEST_TASK_INACTIVE' } })
        expect(await invoke(webB, lookup)).toBeNull()
      } else {
        expect(await invoke(webB, original)).toMatchObject({ answer_id: expect.any(String) })
        expect(await invoke(webA, lookup)).toMatchObject({ state: 'answer_accepted', answer: { answer_id: expect.any(String) } })
      }
      const after = await count(task_id)
      expect(after).toEqual({ ...before, answers: Number(first === 'answer') })
      stopOrders.push({ first, original, lookup, after })
    }
    const reservation = { type: 'maintenance.begin' } as const
    await app.evaluate(({ ipcMain }) => {
      const host = ipcMain as any, handlers = host._invokeHandlers, original = handlers.get('pliuna:request')
      host.matrixReservationSends = 0
      handlers.set('pliuna:request', (event: unknown, input: HostRequest) => {
        if (input.type === 'maintenance.begin') host.matrixReservationSends++
        return original(event, input)
      })
    })
    await desktop.getByRole('tab', { name: '材料', exact: true }).click()
    await desktop.getByRole('button', { name: '粘贴文本', exact: true }).click()
    await desktop.getByLabel('添加为材料的文本').fill('This draft conflicts only in the desktop window.')
    await openSettings(desktop, '存储与恢复')
    const [, peerWrite, peerRead] = await Promise.all([
      desktop.getByRole('button', { name: '创建一致性恢复点', exact: true }).click(),
      invoke<{ items: { operation_id: string }[] }>(webA, { type: 'material.text', task_id: dualTask, display_name: 'Independent material write', text: 'Other windows are available.' }),
      peerSnapshot(),
    ])
    await expect(desktop.getByRole('alert').filter({ hasText: '维护尚未开始' })).toBeVisible()
    const blockedSends = await app.evaluate(({ ipcMain }) => (ipcMain as any).matrixReservationSends as number)
    expect(blockedSends).toBe(0)
    expect(peerRead.answer_total).toBe(1)
    await expect.poll(() => invoke(webB, { type: 'material.status', task_id: dualTask, operation_id: peerWrite.items[0]!.operation_id })).toMatchObject({ state: 'success' })
    await closeSettings(desktop)
    await desktop.getByRole('button', { name: '丢弃未导入文本' }).click()
    await desktop.getByRole('button', { name: '确认丢弃' }).click()
    const removedTitle = 'Delete the active material task', removedTask = await createTask(removedTitle)
    await openTask(desktop, removedTitle)
    await desktop.getByRole('tab', { name: '材料', exact: true }).click()
    const heldSource = join(root, 'held-import.txt')
    await writeFile(heldSource, 'Keep the external source when the task is deleted.')
    const peerScope = await invoke<Snapshot>(webA, { type: 'task.snapshot', task_id: dualTask })
    const parallelRegistration = { batch_id: `material-v2:${randomUUID()}`, expected_epoch: peerScope.runtime_epoch, workspace_generation: peerScope.workspace_generation! }
    await app.evaluate(({ dialog, ipcMain, utilityProcess }, { source, peerTask, peerRegistration }) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] })
      const host = ipcMain as any, handlers = host._invokeHandlers, original = handlers.get('pliuna:request')
      const state: { activity: string[]; sends: number; registration?: MaterialRegistration; unhold?(): void } = host.deletedMaterial = { activity: [], sends: 0 }
      const probe = utilityProcess.fork(process.cwd() + '/out/main/inspection.js', [process.cwd()]), prototype = Object.getPrototypeOf(probe)
      const post = prototype.postMessage; probe.kill()
      prototype.postMessage = function(input: any, ...rest: any[]) {
        if (input?.request?.type === 'material.internal.chunk' && !state.unhold) {
          state.unhold = () => post.call(this, input, ...rest)
          // Seed a second real runtime registration while the single local picker is occupied.
          post.call(this, { id: peerRegistration.batch_id, request: { type: 'material.internal.register', task_id: peerTask,
            registration: peerRegistration, items: [{ display_name: 'Independent pending material', source: 'text' }] } })
          return
        }
        return post.call(this, input, ...rest)
      }
      handlers.set('pliuna:request', async (event: unknown, input: HostRequest) => {
        if (input.type === 'material.pick') { state.registration = input.registration; state.sends++ }
        const result = await original(event, input)
        if (input.type === 'material.activity' && result.ok && input.registration.batch_id === state.registration?.batch_id) state.activity.push(result.data.state)
        return result
      })
    }, { source: heldSource, peerTask: dualTask, peerRegistration: parallelRegistration })
    const deletion = () => app.evaluate(({ ipcMain }) => {
      const { activity, sends, registration, unhold } = (ipcMain as any).deletedMaterial
      return { activity, sends, registration, holding: !!unhold } as { activity: string[]; sends: number; registration: MaterialRegistration; holding: boolean }
    })
    await desktop.getByRole('button', { name: '选择文件导入', exact: true }).click()
    await expect.poll(async () => (await deletion()).holding).toBe(true)
    await expect.poll(async () => (await deletion()).activity).toContain('active')
    const parallelActivity = () => invoke<MaterialActivity>(webA, { type: 'material.activity', task_id: dualTask, registration: parallelRegistration })
    await expect.poll(parallelActivity).toMatchObject({ state: 'active', items: [{ state: 'waiting' }] })
    const parallelOperation = (await parallelActivity()).items[0]!.operation_id
    const materialTracking = () => desktop.evaluate(generation => (JSON.parse(localStorage.getItem(`pliuna.material-registration.v2:${generation}`) ?? '[]') as { task: string }[]).map(item => item.task).sort(), parallelRegistration.workspace_generation)
    await openTask(desktop, 'Admission matrix submit')
    await desktop.getByRole('tab', { name: '材料', exact: true }).click()
    await expect.poll(materialTracking).toEqual([removedTask, dualTask].sort())
    await openTask(desktop, exactTitle)
    await invoke(webB, { type: 'task.delete', task_id: removedTask })
    await expect.poll(async () => (await deletion()).activity).toContain('task_gone')
    const deletedFacts = await deletion()
    expect(deletedFacts.sends).toBe(1)
    expect(await invoke<MaterialActivity>(webA, { type: 'material.activity', task_id: removedTask, registration: deletedFacts.registration })).toMatchObject({ state: 'task_gone', items: [] })
    await expect.poll(materialTracking).toEqual([dualTask])
    await openSettings(desktop, '存储与恢复')
    await desktop.getByRole('button', { name: '创建一致性恢复点', exact: true }).click()
    await expect(desktop.getByRole('alert').filter({ hasText: '维护尚未开始' })).toBeVisible()
    expect(await app.evaluate(({ ipcMain }) => (ipcMain as any).matrixReservationSends)).toBe(0)
    await closeSettings(desktop)
    await invoke(webA, { type: 'material.cancel', task_id: dualTask, operation_id: parallelOperation })
    await expect.poll(materialTracking).toEqual([])
    await app.evaluate(({ ipcMain }) => { (ipcMain as any).deletedMaterial.unhold() })
    const attempts = await Promise.all([desktop, webA, webB].map(page => request(page, reservation)))
    expect(attempts.filter(result => result.ok)).toHaveLength(1)
    expect(attempts.filter(result => !result.ok)).toMatchObject(Array.from({ length: 2 }, () => ({ error: { code: 'MAINTENANCE_BUSY' } })))
    const granted = attempts.find(result => result.ok)!.data as { reservation: { token: string } }
    const { token } = granted.reservation
    const point = { type: 'maintenance.create', token, inputs_saved: true, replace_id: null } as const
    const published = await invoke<{ active: { id: string; database_sha256: string }; protected_point: { id: string } }>(webB, point)
    expect(published.protected_point.id).toBe(published.active.id)
    expect(await request(webA, point)).toMatchObject({ ok: false, error: { code: 'MAINTENANCE_EXPIRED' } })
    await app.close(); app = await launch(); desktop = await app.firstWindow()
    await openTask(desktop, exactTitle)
    await desktop.getByRole('tab', { name: '执行流程', exact: true }).click()
    const originalRun = desktop.locator(`[data-flow-request="${winner.data.request_id}"]`)
    await originalRun.locator('[data-flow-control="expand"]').click()
    await originalRun.getByRole('button', { name: '查看作答反馈' }).click()
    await desktop.getByRole('button', { name: '导出这份反馈' }).click()
    await expect(firstRadio()).toBeChecked()
    await panel().getByRole('button', { name: '固定快照并预览' }).click()
    await expect(preview().getByText('Feedback for the one exact answer.')).toBeVisible()
    const reopenedFile = join(root, 'reopened-original-feedback.html')
    await saveTo(reopenedFile); await save()
    await expect(panel().getByRole('status').filter({ hasText: '导出状态：saved' })).toBeVisible()
    await assertOriginalHtml(reopenedFile)
    await panel().getByRole('button', { name: '关闭导出' }).click()
    await desktop.getByRole('button', { name: '导出这份反馈' }).click()
    await panel().getByRole('button', { name: '固定快照并预览' }).click()
    await expect(preview().getByText('Feedback for the one exact answer.')).toBeVisible()
    const revokedFile = join(root, 'revoked-feedback.html')
    await app.evaluate(({ dialog }, { root, feedbackId, file }) => {
      dialog.showSaveDialog = async () => {
        const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3')
        const db = new Database(`${root}/pliuna.sqlite`)
        try { db.prepare('DELETE FROM learning_feedback_receipts WHERE message_id=?').run(feedbackId) } finally { db.close() }
        return { canceled: false, filePath: file }
      }
    }, { root, feedbackId: firstFeedback.feedback_id, file: revokedFile })
    await save()
    await expect(panel().getByRole('alert')).toContainText('EXPORT_SOURCE_CHANGED')
    await expect(panel().locator('iframe')).toHaveCount(0)
    await expect(readFile(revokedFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await formRead()).feedback?.request_id).toBe(newest!.receipt.request_id)
    await panel().getByRole('button', { name: '取消并释放本次快照' }).click()
    await panel().getByRole('button', { name: '关闭导出' }).click()
    await info.attach('reopened-export-feedback', { contentType: 'application/json', body: JSON.stringify({ answer_id, feedback_id: firstFeedback.feedback_id, revokedSave: 'EXPORT_SOURCE_CHANGED', wroteRevokedFile: false }) })
    expect(await invoke(desktop, { type: 'maintenance.status' })).toMatchObject({ active: { id: published.active.id }, protected_point: { id: published.active.id }, retained_candidates: 0 })
    for (const row of evidence) {
      expect(await invoke(desktop, { type: 'host.learning.request', task_id: row.task_id, request_key: row.request_key })).toMatchObject(
        row.winner === 'submit' ? { request_id: (row.result as RequestRow).request_id, run_id: (row.result as RequestRow).run_id } : { state: 'abandoned', request_key: row.request_key })
      expect(await count(row.task_id)).toEqual(row.task_id === dualTask ? postRaceDualWrites : row.writes)
    }
    expect((await dualView()).attempts).toEqual(dualFeedback)
    for (const { first, lookup, after } of stopOrders) {
      const result = await invoke(desktop, lookup)
      if (first === 'answer') expect(result).toMatchObject({ state: 'answer_accepted', answer: { answer_id: expect.any(String) } })
      else expect(result).toBeNull()
      expect(await count(lookup.task_id)).toEqual(after)
    }
    const staleWeb = await client(), { task_id, question } = retained
    const old = await invoke<{ runtime_epoch: string; workspace_generation: string }>(staleWeb, { type: 'task.snapshot', task_id })
    await openTask(staleWeb, exactTitle)
    await staleWeb.getByRole('tab', { name: '内容', exact: true }).click()
    const afterPointSends: Extract<HostRequest, { type: 'answer.submit' }>[] = []
    let oldRetryRead = false, releaseRetryRead!: () => void
    const holdRetryRead = new Promise<void>(resolve => { releaseRetryRead = resolve })
    await staleWeb.route('**/_pliuna/request', async route => {
      const wire = route.request().postDataJSON() as HostRequest
      if (wire.type === 'host.learning.answer.retry-status') {
        const response = await route.fetch()
        expect(await response.json()).toMatchObject({ ok: true, data: { state: 'answer_accepted' } })
        oldRetryRead = true
        await holdRetryRead
        return route.fulfill({ response })
      }
      if (wire.type !== 'answer.submit') return route.continue()
      afterPointSends.push(wire)
      expect((await route.fetch()).ok()).toBe(true)
      await route.abort('failed')
    })
    await staleWeb.getByLabel('你的想法').fill('这份普通作答只存在于恢复点之后')
    await staleWeb.getByRole('button', { name: '提交答案', exact: true }).click()
    const oldFormPanel = staleWeb.getByRole('region', { name: '原交卷恢复' })
    await expect(oldFormPanel.getByRole('button', { name: '查询已保存作答状态' })).toBeEnabled()
    const managedKey = afterPointSends[0]!.request_key
    expect(await invoke(staleWeb, { type: 'host.learning.request', task_id: exactTask, request_key: managedKey })).toMatchObject({ state: 'answer_accepted' })
    const oldSlot = `pliuna.learning.managed-answer.v2:${JSON.stringify([old.workspace_generation, exactTask, ['managed-form', exactQuestion.view_id, exactQuestion.form_id, exactQuestion.view_revision]])}`
    expect(await staleWeb.evaluate(slot => sessionStorage.getItem(slot), oldSlot)).toBe(managedKey)
    const awaited = staleWeb.waitForResponse(response => response.request().method() === 'POST' && response.request().postDataJSON()?.type === 'host.learning.answer.retry-status')
    await oldFormPanel.getByRole('button', { name: '用原内容重试' }).click()
    const fresh = await (async () => {
      try {
        await expect.poll(() => oldRetryRead).toBe(true)
        const newReservation = await invoke<{ reservation: { token: string } }>(desktop, { type: 'maintenance.begin' })
        await invoke(desktop, { type: 'maintenance.restore', token: newReservation.reservation.token, point_id: published.active.id,
          database_sha256: published.active.database_sha256, inputs_saved: true, confirm_replace_newer_data: true })
        const result = await invoke<typeof old>(desktop, { type: 'task.snapshot', task_id })
        expect(result.runtime_epoch).not.toBe(old.runtime_epoch)
        expect(result.workspace_generation).not.toBe(old.workspace_generation)
        await expect(oldFormPanel).toHaveCount(0)
        return result
      } finally { releaseRetryRead() }
    })()
    await awaited
    await expect(staleWeb.getByRole('button', { name: '提交答案', exact: true })).toBeEnabled()
    expect(afterPointSends).toHaveLength(1)
    expect(await staleWeb.evaluate(slot => sessionStorage.getItem(slot), oldSlot)).toBe(managedKey)
    expect(await invoke(desktop, { type: 'host.learning.request', task_id: exactTask, request_key: managedKey })).toBeNull()
    expect((await exactSnapshot()).answer_total).toBe(3)
    const request_key = randomUUID(), intent_key = randomUUID(), oldIdentity = { task_id, expected_epoch: old.runtime_epoch, request_key }
    const staleActions: HostRequest[] = [
      { type: 'request.submit', ...oldIdentity, text: 'Stale answer', model_config_id: practiceModel, resource_ids: [], import_ids: [],
        learning_feedback: { material_question: question, intent_key, response: { choice: 1 } } },
      { type: 'host.learning.request', ...oldIdentity },
      { type: 'host.learning.request.abandon', ...oldIdentity },
    ]
    const staleResults = await Promise.all(staleActions.map(action => request(staleWeb, action)))
    expect(staleResults).toMatchObject(staleActions.map(() => ({ ok: false, error: { code: 'WORKSPACE_CHANGED' } })))
    expect(await invoke(desktop, { type: 'host.learning.request', ...oldIdentity, expected_epoch: fresh.runtime_epoch })).toBeNull()
    expect(await invoke(desktop, { type: 'host.learning.practice', task_id, question, action: 'view' })).toMatchObject({ current: true, attempts: [] })
    expect(await invoke(desktop, { type: 'request.list', task_id })).toMatchObject({ items: [{ text: 'Publish the matrix exercise.' }] })
    await info.attach('three-client-admission', { contentType: 'application/json', body: JSON.stringify({ evidence, stopOrders, peer, peerWrites,
      deletedMaterial: { ...deletedFacts, survivingTask: dualTask, survivingBatch: parallelRegistration.batch_id, survivingOperation: parallelOperation, reservationSendsWhileActive: 0 }, reservationResults: attempts.map(result => result.ok ? 'granted' : result.error.code), point: published.active.id, staleResults,
      conflict: { reservationSends: blockedSends, peerWrite: peerWrite.items[0]!.operation_id, peerRead: peerRead.answer_total },
      managedAfterPoint: { key: managedKey, sends: afterPointSends.length, hidden: await oldFormPanel.count() === 0,
        oldReplyDelivered: oldRetryRead, lookupAfterRestore: null, retainedAnswers: (await exactSnapshot()).answer_total } }, null, 2) })
  } finally { await app.close().catch(() => {}); await provider.close(); await rm(root, { recursive: true, force: true }) }
})

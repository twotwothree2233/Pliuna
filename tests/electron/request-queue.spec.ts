import { _electron as electron, expect, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostRequest, HostResponse } from '../../src/shared/types'
import { openRequestQueue } from '../helpers/agent-ui'
import { reflectionModelId, test } from '../helpers/desktop-learning-model'
import { closeSettings, openSettings } from '../helpers/settings-ui'

const executablePath: string = createRequire(import.meta.url)('electron')
interface RequestRow {
  request_id: string; run_id: string; text: string; run_state: string; state: string; code?: string
  materials: { display_name: string; state: string; operation_id?: string }[]
}
const invoke = async <T,>(page: Page, input: HostRequest) => {
  const response = await page.evaluate(input => window.pliuna.request(input), input)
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
          return request.type === type && result.ok ? { ok: false, error: { code: 'UNKNOWN_RESULT', message: 'isolated lost response' } } : result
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
          await expect(page.getByText('提交结果未知，输入和材料保留，发送已暂停。', { exact: false })).toBeVisible()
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
        await page.getByRole('button', { name: '＋ 新建任务', exact: true }).click()
        await expect(page.getByRole('dialog', { name: '新建任务' })).toHaveCount(0)
        await openSettings(page, '存储与恢复'); await closeSettings(page)
        await expect(page.getByRole('button', { name: '本次请求材料（1/50）', exact: true })).toBeVisible()
        await page.getByRole('button', { name: '取消绑定 selection.txt', exact: true }).click()
        await page.getByRole('button', { name: '＋ 新建任务', exact: true }).click()
        await expect(page.getByRole('dialog', { name: '新建任务' })).toBeVisible()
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
      const storageKey = `pliuna.learning.request.${task_id}`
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
            if (mode !== 'submit') return { ok: false, error: { code: 'UNKNOWN_RESULT', message: 'Fixture dropped receipt' } }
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
          expect(await pending()).toBe(key)
          expect((await call<{ items: RequestRow[] }>({ type: 'request.list', task_id: other })).items).toHaveLength(0)
          await open('Original workspace'); await input.fill('New draft on the original task')
          await lookup.click(); await expect(lookup).toBeHidden()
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

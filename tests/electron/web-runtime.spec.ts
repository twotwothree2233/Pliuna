import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chooseModel, configureModel } from '../helpers/settings-ui'
import { modelServer, synthetic, textStream } from '../helpers/model-server'

const executablePath: string = createRequire(import.meta.url)('electron')
interface ProviderMessage { role: string; content: string | null; tool_calls?: unknown[] }

async function unusedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

test('desktop and Web share task history when launched together', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-shared-web-'))
  const server = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    const input = body.messages.findLast((message: ProviderMessage) => message.role === 'user')
    textStream(response, `收到：${input.content}`)
  })
  let app: ElectronApplication | undefined
  try {
    const port = await unusedPort(), origin = `http://127.0.0.1:${port}`, env = { ...process.env }
    app = await electron.launch({ executablePath, args: ['.'], env: { ...env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory, PLIUNA_WEB: 'desktop', PLIUNA_WEB_PORT: String(port) } })
    const desktop = await app.firstWindow()
    await expect(desktop.getByRole('button', { name: '创建第一个任务', exact: true })).toBeVisible()
    await expect.poll(() => app!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(window => window.isVisible()))).toBe(true)
    const web = (request: HostRequest) => fetch(`${origin}/_pliuna/request`, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(request)
    }).then(response => response.json())
    const created = await web({ type: 'task.create', title: 'Web 与桌面共用任务' })
    expect(created).toMatchObject({ ok: true, data: { task: { title: 'Web 与桌面共用任务' } } })
    const task = created.data.task.id
    const snapshot = await desktop.evaluate(task_id => window.pliuna.request({ type: 'task.snapshot', task_id }), task)
    expect(snapshot).toMatchObject({ ok: true, data: { runtime_epoch: created.data.runtime_epoch, task: created.data.task } })
    const model = 'shared-history'
    await configureModel(desktop, { id: model, url: server.url, key: 'isolated-shared-key', model: 'shared-wire', context: 100000, output: 2048 })
    await chooseModel(desktop, model)
    const submit = (text: string): HostRequest => ({ type: 'request.submit', task_id: task, expected_epoch: created.data.runtime_epoch, request_key: randomUUID(), model_config_id: model, text, resource_ids: [], import_ids: [] })
    const messages: HostRequest = { type: 'host.messages.page', task_id: task }
    expect(await desktop.evaluate(sendTestRequest, submit('来自桌面'))).toMatchObject({ ok: true })
    const webHistory = async () => (await web(messages)).data?.items.map((item: { text: string }) => item.text)
    await expect.poll(webHistory).toEqual(['来自桌面', '收到：来自桌面'])
    expect(await web(submit('来自网页'))).toMatchObject({ ok: true })
    await expect.poll(webHistory).toEqual(['来自桌面', '收到：来自桌面', '来自网页', '收到：来自网页'])
    const fromDesktop = await desktop.evaluate(sendTestRequest, messages)
    expect(fromDesktop).toMatchObject({ ok: true, data: { items: (await web(messages)).data.items } })

    const row = (page: Page) => page.locator('.task-row').filter({ hasText: 'Web 与桌面共用任务' })
    const draft = desktop.locator('#message')
    await desktop.reload()
    await row(desktop).click()
    await draft.fill('跨端归档前未发送的草稿')
    const webWindow = app.waitForEvent('window')
    await app.evaluate(({ BrowserWindow }, url) => {
      const window = new BrowserWindow({ show: false, width: 1200, height: 850, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } })
      void window.loadURL(url)
    }, origin)
    const browser = await webWindow
    await row(browser).click({ button: 'right' })
    await browser.getByRole('menuitem', { name: '归档', exact: true }).click()
    await expect(row(browser)).toHaveCount(0)
    await expect(desktop.getByRole('heading', { name: '尚无任务', exact: true })).toBeVisible()
    await expect(draft).toHaveCount(0)
    await expect(desktop.getByLabel('新任务草稿')).toHaveValue('')
    const restore = async (page: Page, title: string) => {
      await page.keyboard.press('ControlOrMeta+,')
      const settings = page.getByRole('dialog', { name: '应用设置' })
      await settings.getByRole('button', { name: '数据与隐私', exact: true }).click()
      await settings.getByRole('button', { name: '归档', exact: true }).click()
      await settings.getByRole('button', { name: `恢复任务：${title}` }).click()
      await expect(settings.getByRole('status')).toHaveText(`已恢复「${title}」。`)
      await page.keyboard.press('Escape')
    }
    await restore(desktop, 'Web 与桌面共用任务')
    await row(desktop).click()
    await expect(draft).toHaveValue('跨端归档前未发送的草稿')

    expect(await web({ type: 'task.create', title: '等待归档的草稿' })).toMatchObject({ ok: true })
    await browser.reload()
    const pendingRow = browser.locator('.task-row').filter({ hasText: '等待归档的草稿' })
    const webDraft = browser.locator('#message')
    await pendingRow.click()
    await webDraft.fill('归档前的文字')
    await browser.evaluate(() => {
      const original = window.fetch.bind(window)
      window.fetch = async (input, init) => {
        if (input === '/_pliuna/request' && typeof init?.body === 'string' && JSON.parse(init.body).type === 'host.task.organize') {
          // Deliver a final edit in the same event turn, before the workspace becomes inert.
          const draft = document.querySelector<HTMLTextAreaElement>('#message')!
          draft.setRangeText('归档开始时收到的文字', 0, draft.value.length)
          draft.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText' }))
          document.body.dataset.archivePending = 'true'
          await new Promise<void>(resolve => window.addEventListener('test:release-archive', () => resolve(), { once: true }))
          window.fetch = original
        }
        return original(input, init)
      }
    })
    await pendingRow.click({ button: 'right' })
    await browser.getByRole('menuitem', { name: '归档', exact: true }).click()
    await expect(browser.locator('body')).toHaveAttribute('data-archive-pending', 'true')
    await expect(browser.locator('#pane-right')).toHaveJSProperty('inert', true)
    await browser.evaluate(() => window.dispatchEvent(new Event('test:release-archive')))
    await expect(pendingRow).toHaveCount(0)
    await restore(browser, '等待归档的草稿')
    await pendingRow.click()
    await expect(webDraft).toHaveValue('归档开始时收到的文字')
  } finally {
    await app?.close()
    await server.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('desktop and Web shut down normally on a launcher IPC request', async () => {
  const port = await unusedPort(), origin = `http://127.0.0.1:${port}`
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-web-quit-'))
  const child = spawn(executablePath, ['.'], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory, PLIUNA_WEB: 'desktop', PLIUNA_WEB_PORT: String(port) }
  })
  let output = '', timedOut = false
  child.stdout?.on('data', chunk => { output += chunk.toString() })
  child.stderr?.on('data', chunk => { output += chunk.toString() })
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  const deadline = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, 20000)
  try {
    await expect.poll(async () => {
      const response = await fetch(`${origin}/_pliuna/request`, {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'host.tasks' }), signal: AbortSignal.timeout(1000)
      }).catch(() => null)
      return response?.ok ? (await response.json()).ok : false
    }, { timeout: 10000 }).toBe(true)
    await new Promise<void>((resolve, reject) => child.send('pliuna:web:quit', error => error ? reject(error) : resolve()))
    const result = await closed
    expect(timedOut, output).toBe(false)
    expect(result, output).toEqual({ code: 0, signal: null })
  } finally {
    clearTimeout(deadline)
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed.catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
})

test('Web mode exits with a startup error when its loopback port is occupied', async () => {
  test.setTimeout(30000)
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-web-port-occupied-'))
  const occupied = createServer((_request, response) => response.end('Occupied by Web startup fixture'))
  try {
    await new Promise<void>((resolve, reject) => { occupied.once('error', reject); occupied.listen(0, '127.0.0.1', resolve) })
    const port = (occupied.address() as { port: number }).port, env = { ...process.env }
    const child = spawn(executablePath, ['.'], {
      cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory, PLIUNA_WEB: '1', PLIUNA_WEB_PORT: String(port) }
    })
    let output = '', timedOut = false
    child.stdout.on('data', chunk => { output += chunk.toString() })
    child.stderr.on('data', chunk => { output += chunk.toString() })
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    const deadline = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, 15000)
    try {
      const result = await closed
      expect(timedOut, `Web startup hung instead of exiting:\n${output}`).toBe(false)
      expect(output).toContain('WEB_START_FAILED')
      expect(result.signal, output).toBe(null)
      expect(result.code, output).toBe(1)
    } finally {
      clearTimeout(deadline)
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await closed.catch(() => {}) }
    }
  } finally {
    if (occupied.listening) await new Promise<void>((resolve, reject) => occupied.close(error => error ? reject(error) : resolve()))
    await rm(directory, { recursive: true, force: true })
  }
})

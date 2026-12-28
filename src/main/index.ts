import { app, BrowserWindow, ipcMain, Menu, dialog, shell, utilityProcess, type UtilityProcess } from 'electron'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { HostResponse } from '../shared/types'
import { disconnectRuntimeRequests, forwardRuntimeRequest, type PendingRuntimeRequest } from './runtime-request'
import defaults from '../shared/contracts/development-defaults.json'
import { validateIpc, assertContract } from '../shared/validation'
import { diagnosticContext, inputDiagnostic, issue, type InputIssue } from '../shared/input-diagnostic'
import { StorageInspections } from './storage-inspections'
import { MaterialSources } from './material-sources'
import { DroppedFiles, importLibrary } from './library-import'
import { ModelDirectory } from './model-directory'
import { FileModelStore } from './file-model-store'
import { applicationDirectory, prepareApplicationDirectory } from './application-data'
import { homedir } from 'node:os'
import { mkdirSync } from 'node:fs'
import { saveExport, exportTargetIdentity, reconcileExport } from './export-save'
import { applicationEnvironment, applicationName } from '../shared/branding'
import { startLocalWebServer } from './web-server'

app.setName(applicationName)
if (process.platform === 'win32') app.setAppUserModelId('app.pliuna.desktop')
const dataDirectory = applicationDirectory(homedir(), applicationEnvironment(process.env, 'TEST_DATA'))
prepareApplicationDirectory(dataDirectory)
app.setPath('userData', dataDirectory)
mkdirSync(join(dataDirectory, 'browser-state'), { recursive: true, mode: 0o700 })
app.setPath('sessionData', join(dataDirectory, 'browser-state'))
app.setAppLogsPath(join(dataDirectory, 'logs'))
app.setPath('crashDumps', join(dataDirectory, 'crashes'))
app.commandLine.appendSwitch('disk-cache-dir', join(dataDirectory, 'cache', 'http'))
const directory = new ModelDirectory(dataDirectory)
const inspections = new StorageInspections(() => utilityProcess.fork(join(__dirname, 'inspection.js'), [app.getPath('userData')], { serviceName: 'Pliuna Read-only Inspection', stdio: 'pipe' }))
let runtime: UtilityProcess | undefined
let closing = false
let quitReady = false
let shutdownRequest: string | undefined
let restartTimes: number[] = []
const webSetting = applicationEnvironment(process.env, 'WEB')
const webOnly = webSetting === '1'
const webEnabled = webOnly || webSetting === 'desktop'
let webServer: Awaited<ReturnType<typeof startLocalWebServer>> | undefined
let webStartupFailed = false
let english = false
const localized = (chinese: string, translation: string) => english ? translation : chinese
const pending = new Map<string, PendingRuntimeRequest>()
async function runtimeRequest(request: Record<string, unknown>): Promise<any> {
  if (pending.size >= defaults.queues.model_pending_app) throw Error('BUSY')
  // Registration can commit before its reply arrives. Keep the sources until the
  // host gets the operation IDs or the worker exits and recovers the batch.
  const timeout = request.type === 'material.internal.register' ? undefined : defaults.tool.execution_ms
  const response = await forwardRuntimeRequest(runtime, pending, request, timeout)
  if (!response.ok) throw Error(response.error.code)
  return response.data
}
function startRuntime(): void {
  const child = utilityProcess.fork(join(__dirname, 'runtime.js'), [app.getPath('userData'), process.execPath], { serviceName: 'Pliuna Runtime', stdio: 'pipe' })
  runtime = child
  const vault = new FileModelStore(app.getPath('userData'))
  child.on('message', (message: { id: string; response: HostResponse; vault?: 'load' | 'save'; records?: import('../runtime/model/persistence').SavedConnection[]; channels?: import('../runtime/model/channels').SavedChannel[]; event?: string; metrics?: object }) => {
    if (message.event === 'prefix.request' || message.event === 'prefix.usage') {
      console.info(message.event, JSON.stringify(message.metrics))
      return
    }
    if (message.vault) {
      try {
        const data = message.vault === 'load' ? vault.load() : vault.save(message.records!, message.channels)
        child.postMessage({ vault_response: message.id, ok: true, data })
      } catch (error) { const code = (error as Error).message; child.postMessage({ vault_response: message.id, ok: false, error: /^SETTINGS_[A-Z_]+$/.test(code) ? code : 'SETTINGS_WRITE_FAILED' }) }
      return
    }
    const p = pending.get(message.id); if (!p) return
    clearTimeout(p.timer); pending.delete(message.id); p.resolve(message.response)
  })
  runtime.on('exit', () => {
    runtime = undefined
    disconnectRuntimeRequests(pending)
    restartTimes = restartTimes.filter(t => Date.now() - t < defaults.runtime.restart_window_ms)
    if (!closing && restartTimes.length < defaults.runtime.restart_max) { restartTimes.push(Date.now()); setTimeout(startRuntime, 1000) }
  })
}
app.whenReady().then(() => {
  startRuntime()
  const updateMenu = () => Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : [{ label: localized('文件', 'File'), submenu: [{ role: 'quit' as const }] }]),
    { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }
  ]))
  updateMenu()
  const window = new BrowserWindow({ title: 'Pliuna', width: 1320, height: 860, minWidth: 390, minHeight: 600, show: false,
    ...(process.platform === 'darwin' && !webOnly ? { titleBarStyle: 'hidden' as const, titleBarOverlay: true, trafficLightPosition: { x: 16, y: 19 } } : {}),
    webPreferences: { ...(!webOnly ? { preload: join(__dirname, '../preload/index.cjs') } : {}), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  const materials = new MaterialSources(runtimeRequest, async () => { const selected=await dialog.showOpenDialog(window,{title:localized('添加任务材料', 'Add task materials'),properties:['openFile','multiSelections']});return selected.canceled?[]:selected.filePaths })
  let exportSaving = false
  const drops = new DroppedFiles()
  let archiving=false
  const desktopSettings = async (request:unknown):Promise<HostResponse> => {
    const input=request as Record<string,unknown>, keys=Object.keys(input).sort().join(',')
    const invalid:HostResponse={ok:false,error:{code:'INVALID_REQUEST',message:'请使用本机备份选择器'}}
    if (input.type==='host.application') {
      if (keys!=='action,type' || input.action!=='reveal_data') return invalid
      return {ok:true,data:{opened:!(await shell.openPath(dataDirectory))}}
    }
    if (archiving || closing) return {ok:false,error:{code:'BUSY',message:'请等待当前维护结束'}}
    archiving=true
    try {
      let file:string|undefined
      const filters=[{name:'Pliuna ZIP',extensions:['zip']}]
      if (input.action==='inspect' && keys==='action,type') {
        const choice=await dialog.showOpenDialog(window,{title:localized('选择可信的 Pliuna 备份', 'Choose a trusted Pliuna backup'),properties:['openFile'],filters})
        if (choice.canceled || !choice.filePaths[0]) return {ok:true,data:{cancelled:true}}
        file=choice.filePaths[0]
      } else if (input.action==='export' && keys==='action,token,type' && typeof input.token==='string') {
        const choice=await dialog.showSaveDialog(window,{title:localized('另存为新的备份文件', 'Save as a new backup'),defaultPath:`Pliuna-${Date.now()}.zip`,filters})
        if (choice.canceled || !choice.filePath) return {ok:true,data:{cancelled:true}}
        file=choice.filePath
      } else if (input.action!=='restore' || keys!=='action,confirm_replace,preview_id,token,type' || input.confirm_replace!==true || typeof input.token!=='string' || typeof input.preview_id!=='string') return invalid
      if (file && !file.toLowerCase().endsWith('.zip')) return invalid
      return await forwardRuntimeRequest(runtime,pending,{...input,type:'host.workspace.archive.internal',file},undefined)
    } catch { return {ok:false,error:{code:'ARCHIVE_UNAVAILABLE',message:'备份操作未确认，请检查文件及维护状态'}} }
    finally { archiving=false }
  }
  const hostRequest = (request: unknown, readSignal?: AbortSignal): Promise<HostResponse> | HostResponse => {
    const settings=request as {type?:string;action?:string}|null
    if (settings?.type==='host.application' && settings.action==='check_update' && Object.keys(settings).length===2) return {ok:true,data:{current:app.getVersion(),status:'unavailable'}}
    if (['host.workspace.archive','host.workspace.archive.internal','host.application'].includes(settings?.type ?? '')) return {ok:false,error:{code:'FORBIDDEN',message:'仅支持本机桌面操作'}}
    if (closing) return { ok: false, error: { code: 'SHUTTING_DOWN', message: 'Host is shutting down' } }
    if (Buffer.byteLength(JSON.stringify(request) ?? '') > defaults.transport.rpc_message_bytes) return { ok: false, error: { code: 'INPUT_TOO_LARGE', message: 'IPC message too large' } }
    if (typeof (request as any)?.type === 'string' && (request as any).type.startsWith('export.')) {
      const r = request as any
      if (r.type.startsWith('export.internal.')) return { ok: false, error: { code: 'FORBIDDEN', message: 'Host-only export state' } }
      if (r.type === 'export.resolve') {
        if (exportSaving || Object.keys(r).sort().join(',') !== 'acknowledge,operation_id,task_id,type' || typeof r.acknowledge !== 'boolean' || typeof r.task_id !== 'string' || typeof r.operation_id !== 'string') return { ok: false, error: { code: 'INVALID_REQUEST', message: 'Invalid export resolution' } }
        exportSaving = true
        return (async (): Promise<HostResponse> => {
          try {
            const job = await runtimeRequest({ type: 'export.internal.inspect', task_id: r.task_id, operation_id: r.operation_id })
            const phase = await reconcileExport(job, r.acknowledge)
            return { ok: true, data: await runtimeRequest({ type: 'export.internal.resolve', task_id: r.task_id, operation_id: r.operation_id, phase }) }
          } catch { return { ok: false, error: { code: 'EXPORT_UNRESOLVED', message: 'Unable to verify or safely clean this original export; protection remains' } } }
          finally { exportSaving = false }
        })()
      }
      if (r.type === 'export.save') {
        if (exportSaving || Object.keys(r).sort().join(',') !== 'operation_id,partial,task_id,type' || typeof r.task_id !== 'string' || typeof r.operation_id !== 'string' || typeof r.partial !== 'boolean') return { ok: false, error: { code: 'EXPORT_BUSY', message: 'Invalid or active save' } }
        exportSaving = true
        return (async (): Promise<HostResponse> => {
          try {
            const status = await runtimeRequest({ type: 'export.status', task_id: r.task_id, operation_id: r.operation_id })
            if (status.phase !== 'preview') throw Error('EXPORT_STATE_CHANGED')
            const selected = await dialog.showSaveDialog(window, { title: localized('保存离线学习材料', 'Save offline study materials'), defaultPath: 'Pliuna-learning.html', filters: [{ name: 'HTML', extensions: ['html'] }], properties: ['showOverwriteConfirmation'] })
            if (selected.canceled || !selected.filePath) return { ok: true, data: { cancelled: true } }
            const expected = await exportTargetIdentity(selected.filePath)
            const data = await saveExport(selected.filePath, expected, {
              begin: temporary => runtimeRequest({ type: 'export.internal.begin', task_id: r.task_id, operation_id: r.operation_id, partial: r.partial, target: selected.filePath, temporary }),
              created: identity => runtimeRequest({ type: 'export.internal.created', task_id: r.task_id, operation_id: r.operation_id, identity }),
              valid: () => runtimeRequest({ type: 'export.internal.valid', task_id: r.task_id, operation_id: r.operation_id }),
              finish: (phase, reason) => runtimeRequest({ type: 'export.internal.finish', task_id: r.task_id, operation_id: r.operation_id, phase, reason })
            })
            return { ok: true, data }
          } catch (error) {
            if (error instanceof Error && error.message === 'EXPORT_SOURCE_CHANGED') return { ok: false, error: { code: 'EXPORT_SOURCE_CHANGED', message: '原选择已不可用。取消这个预览后重新选择。' } }
            return { ok: false, error: { code: 'EXPORT_SAVE_UNRESOLVED', message: 'Query the original export result; no automatic replay' } }
          }
          finally { exportSaving = false }
        })()
      }
    }
    if ((request as any)?.type === 'host.directory.clear') {
      if (Object.keys(request as object).length !== 1) return { ok: false, error: { code: 'INVALID_REQUEST', message: 'Unexpected directory fields', diagnostic: inputDiagnostic(diagnosticContext('host.directory.clear', 'host_input', 'stop'), [issue('UNKNOWN_FIELDS', '', 'Only the type field', 'Remove the other fields.')]) } }
      try { directory.clear(); return { ok: true, data: { cleared: true } } } catch { return { ok: false, error: { code: 'DIRECTORY_CLEAR_FAILED', message: 'Public cache clear failed' } } }
    }
    if ((request as any)?.type === 'host.directory.lookup') {
      const r = request as any
      const fields = ['base_url', 'provider_id', 'wire_model_id'], problems: InputIssue[] = []
      if (Object.keys(r).some(key => !['type', 'refresh', ...fields].includes(key))) problems.push(issue('UNKNOWN_FIELDS', '', 'Only declared directory fields', 'Remove fields outside the directory lookup contract.'))
      if (typeof r.refresh !== 'boolean') problems.push(issue('INVALID_TYPE', '/refresh', 'A boolean', 'Supply true or false.'))
      for (const field of fields) if (typeof r[field] !== 'string' || r[field].length > 2048) problems.push(issue('INVALID_FIELD', `/${field}`, 'A string of at most 2048 characters', 'Supply a string within the length limit.'))
      if (problems.length) return { ok: false, error: { code: 'INVALID_REQUEST', message: 'Invalid directory query', diagnostic: inputDiagnostic(diagnosticContext('host.directory.lookup', 'host_input', 'stop'), problems) } }
      return directory.lookup(r.base_url, r.provider_id, r.wire_model_id, r.refresh).then(data => ({ ok: true as const, data })).catch(error => ({ ok: false as const, error: { code: 'DIRECTORY_UNAVAILABLE', message: 'Public directory unavailable; saved configuration retained', ...(error instanceof Error && ['DIRECTORY_RESPONSE_INVALID', 'DIRECTORY_LIMIT'].includes(error.message) ? { diagnostic: inputDiagnostic(diagnosticContext('host.directory.lookup', 'host_response', 'stop'), [issue('INVALID_DIRECTORY_RESPONSE', '', 'A bounded JSON directory object', 'Keep the saved configuration and discard this directory response.')]) } : {}) } }))
    }
    if ((request as any)?.type === 'host.cache.clear') {
      if (Object.keys(request as object).length !== 1) return { ok: false, error: { code: 'INVALID_REQUEST', message: 'Unexpected cache request fields' } }
      return window.webContents.session.clearCache().then(() => ({ ok: true as const, data: { cleared: true } })).catch(() => ({ ok: false as const, error: { code: 'CACHE_CLEAR_FAILED', message: 'Cache clear failed; settings and business resources were not changed' } }))
    }
    if (typeof (request as any)?.type === 'string' && (request as any).type.startsWith('plugin.')) {
      try {
        assertContract<import('../shared/contracts.generated').HostPluginRequest>('host_plugin_request', request)
        if (request.type === 'plugin.internal.install') return { ok: false, error: { code: 'FORBIDDEN', message: 'Host-only plugin source' } }
        if (request.type === 'plugin.pick') return dialog.showOpenDialog(window, { title: localized('导入固定插件包', 'Import pinned plugin package'), properties: ['openDirectory'] }).then(async selected => {
          if (selected.canceled || selected.filePaths.length !== 1) return { ok: true as const, data: { cancelled: true } }
          try { return { ok: true as const, data: await runtimeRequest({ type: 'plugin.internal.install', source: selected.filePaths[0] }) } }
          catch { return { ok: false as const, error: { code: 'PLUGIN_IMPORT_FAILED', message: 'Plugin was not enabled; inspect the installed list before importing again' } } }
        })
      } catch { return { ok: false, error: { code: 'INVALID_REQUEST', message: 'Invalid plugin request' } } }
    }
    if ((request as any)?.type === 'host.library.standalone') return { ok: false, error: { code: 'FORBIDDEN', message: 'Host-only transfer' } }
    if ((request as any)?.type === 'host.library.import') return importLibrary(request as import('../shared/library').LibraryImport, drops, materials, runtimeRequest)
      .then(data => ({ ok: true as const, data })).catch(error => ({ ok: false as const, error: {
        code: /^(IMPORT_[A-Z_]+|WORKSPACE_CHANGED|INVALID_REQUEST)$/.test(error.message) ? error.message : 'IMPORT_UNAVAILABLE',
        message: error.message === 'IMPORT_LINK' ? '链接不支持、超出 256 KiB 或访问失败，请改为粘贴文本。' : '无法导入，请核对导入记录或重新选择文件。' } }))
    if (typeof (request as any)?.type==='string' && (request as any).type.startsWith('material.')) {
      try {
        const type = (request as { type: string }).type
        if (type.startsWith('material.internal.')) return { ok: false, error: { code: 'FORBIDDEN', message: 'Host-only transfer' } }
        if (['material.pick', 'material.text', 'material.activity', 'material.reconcile'].includes(type) &&
            !String((request as any).registration?.batch_id ?? '').startsWith('material-v2:'))
          return { ok: false, error: { code: 'IMPORT_PROTOCOL_RETIRED', message: 'This material batch protocol is no longer supported.' } }
        const r=validateIpc(request)
        if(r.type==='material.pick'||r.type==='material.text')return materials.start(r).then(data=>({ok:true as const,data})).catch(error=>({ok:false as const,error:{code:/^IMPORT_[A-Z_]+$/.test(error.message)||['UNKNOWN_RESULT','CONNECTION_LOST','OFFLINE','WORKSPACE_CHANGED','NOT_FOUND','MAINTENANCE_BUSY','MAINTENANCE_BLOCKED'].includes(error.message)?error.message:'IMPORT_UNAVAILABLE',message:'Material import unavailable; query original operations'}}))
        if (r.type === 'material.reconcile' && materials.isAdmitting(r.task_id, r.registration)) request = { ...r, type: 'material.activity' }
      }catch{return {ok:false,error:{code:'INVALID_REQUEST',message:'Invalid material request'}}}
    }
    if (request && typeof request === 'object' && typeof (request as any).type === 'string' && (request as any).type.startsWith('storage.inspect.')) {
      try { return { ok: true, data: inspections.handle(validateIpc(request)) } }
      catch (error) { const code = (error as Error).message; return { ok: false, error: { code: /^INSPECT_[A-Z_]+$/.test(code) ? code : 'INVALID_REQUEST', message: 'Read-only inspection unavailable; data and protections were not changed' } } }
    }
    if (pending.size >= defaults.queues.model_pending_app) return { ok: false, error: { code: 'BUSY', message: 'Too many pending requests' } }
    if ((request as { type?: unknown })?.type === 'host.capabilities') {
      return Promise.resolve(forwardRuntimeRequest(runtime, pending, request, defaults.tool.execution_ms)).then(response =>
        response.ok ? { ok: true, data: { ...response.data as object, app_version: app.getVersion() } } : response)
    }
    // Model operations own their deadlines.
    const modelOperation = ['model.test', 'model.probe', 'model.discover', 'model.channel.discover'].includes((request as any)?.type)
    const receipt = (request as { type?: string } | null)?.type === 'plugin.operation.status'
    return forwardRuntimeRequest(runtime, pending, request, modelOperation ? undefined : defaults.tool.execution_ms, receipt ? readSignal : undefined)
  }
  let desktopReadLifetime = new AbortController()
  const desktopReceiptCallers = new Map<string, AbortController>()
  const resetDesktopReads = () => { desktopReadLifetime.abort(); desktopReadLifetime = new AbortController(); desktopReceiptCallers.clear() }
  const desktopCaller = (event: { sender: Electron.WebContents; senderFrame: Electron.WebFrameMain | null }) =>
    event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame && !event.sender.isDestroyed()
  window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => { if (isMainFrame && !isInPlace) resetDesktopReads() })
  window.webContents.on('render-process-gone', resetDesktopReads)
  window.webContents.once('destroyed', resetDesktopReads)
  window.webContents.on('did-start-navigation', () => drops.clear())
  ipcMain.on('pliuna:language', (event, value: unknown) => {
    if (webOnly || !desktopCaller(event) || (value !== 'en' && value !== 'zh-CN')) return
    english = value === 'en'
    updateMenu()
  })
  ipcMain.handle('pliuna:drop', (event, paths) => {
    if (webOnly || !desktopCaller(event)) throw Error('FORBIDDEN')
    return drops.issue(paths)
  })
  ipcMain.handle('pliuna:request', async (event, request: unknown, caller?: unknown) => {
    if (!desktopCaller(event)) return { ok: false, error: { code: 'FORBIDDEN', message: 'Untrusted frame' } }
    const settings=request as {type?:string;action?:string}|null
    if (settings?.type==='host.workspace.archive' || settings?.type==='host.application' && settings.action==='reveal_data') return desktopSettings(request)
    if (caller === undefined) return hostRequest(request, desktopReadLifetime.signal)
    if ((request as { type?: string } | null)?.type !== 'plugin.operation.status' || typeof caller !== 'string' || !/^[a-f0-9-]{36}$/.test(caller) || desktopReceiptCallers.has(caller))
      return { ok: false, error: { code: 'INVALID_REQUEST', message: 'Invalid receipt caller' } }
    const controller = new AbortController()
    desktopReceiptCallers.set(caller, controller)
    try { return await hostRequest(request, AbortSignal.any([desktopReadLifetime.signal, controller.signal])) }
    finally { if (desktopReceiptCallers.get(caller) === controller) desktopReceiptCallers.delete(caller) }
  })
  ipcMain.on('pliuna:cancel-receipt', (event, caller: unknown) => {
    if (desktopCaller(event) && typeof caller === 'string') desktopReceiptCallers.get(caller)?.abort()
  })
  if (webEnabled) {
    const port = Number(applicationEnvironment(process.env, 'WEB_PORT') ?? 4173)
    void startLocalWebServer({ root: join(__dirname, '../renderer'), port, platform: process.platform, request: hostRequest }).then(server => {
      webServer = server
      console.info(`Pliuna Web: ${server.url}`)
      if (webOnly) return window.loadURL(server.url)
    }).catch(() => { webStartupFailed = true; console.error('WEB_START_FAILED: Local Web service could not start'); app.quit() })
  }
  if (!webOnly) {
    window.once('ready-to-show', () => window.show())
    if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) window.loadURL(process.env.ELECTRON_RENDERER_URL)
    else window.loadFile(join(__dirname, '../renderer/index.html'))
  }
})
if (webEnabled) {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => app.quit())
  if (process.channel) process.on('message', (message: unknown) => { if (message === 'pliuna:web:quit') app.quit() })
}
// A renderer may still veto quitting to retain unsaved input or an unknown result.
app.on('will-quit', event => {
  if (quitReady) { runtime?.kill(); if (webStartupFailed) app.exit(1); return }
  event.preventDefault()
  closing = true; inspections.close()
  void webServer?.close().catch(() => {})
  if (!runtime) { quitReady = true; app.quit(); return }
  if (shutdownRequest) { const previous = pending.get(shutdownRequest); if (previous) clearTimeout(previous.timer); pending.delete(shutdownRequest) }
  const id = randomUUID()
  shutdownRequest = id
  const unresolved = () => { dialog.showErrorBox(localized('清理尚未确认', 'Cleanup not confirmed'), localized('应用尚未确认所有受管理进程退出，未强制结束运行时。请保留现场，稍后再次选择退出以重试清理；不会重新执行任务。', 'Some managed processes may still be running. The runtime has not been forcibly stopped. Leave files in place and quit again later to retry cleanup. Tasks will not run again.')) }
  const timer = setTimeout(unresolved, defaults.cleanup.cancel_grace_ms + 1000)
  pending.set(id, { timer, resolve: response => {
    shutdownRequest = undefined
    if (response.ok && (response.data as { closed?: boolean })?.closed === true) { quitReady = true; runtime?.kill(); app.quit() }
    else unresolved()
  } }); runtime.postMessage({ id, shutdown: true })
})
app.on('window-all-closed', () => app.quit())

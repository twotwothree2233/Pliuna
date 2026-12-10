import { isReferencePdfPlugin } from '../../shared/branding'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { startProcessTree, type ManagedProcessTree } from '../../platform/process-tree'
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020.js'
import { assertContract, ContractError, structuredError } from '../../shared/validation'
import { diagnosticContext, schemaIssues } from '../../shared/input-diagnostic'
import defaults from '../../shared/contracts/development-defaults.json'
import { PluginRpc, RpcError } from './rpc'
import { readPluginEntry, type PluginCopy } from './package'
import type { ReceiptIdentity } from './receipt-provider'

export type PluginCapability = { id: string; description: string; when_to_use: string; input_schema: Record<string, unknown>; output_schema: Record<string, unknown>; effect: 'read' | 'task-write' | 'external-write'; timeout_ms: number; errors: string[]; examples: { input: unknown; output: unknown }[] }
type Descriptor = { capability: PluginCapability; input: ValidateFunction; output: ValidateFunction }
const fail = (code: string): never => { throw new ContractError(code, 'Plugin execution unavailable or interrupted; inspect its original call result before explicitly starting new work') }
export async function pluginCapabilities(root: string, copy: PluginCopy): Promise<Descriptor[]> {
  const validator = new Ajv2020({ strict: false, allErrors: true, validateFormats: false })
  const result: Descriptor[] = []
  for (const contribution of copy.manifest.contributes.filter(c => c.kind === 'tool')) {
    const body = await readPluginEntry(root, copy, contribution.entry)
    if (body.length > 64 * 1024) fail('PLUGIN_CAPABILITY_INVALID')
    let value: unknown
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) } catch { fail('PLUGIN_CAPABILITY_INVALID') }
    assertContract<PluginCapability>('capability', value)
    if (value.id !== contribution.id || value.description.length > 4000 || value.when_to_use.length > 4000) fail('PLUGIN_CAPABILITY_INVALID')
    // Local schemas cannot fetch references or register executable validators.
    try { result.push({ capability: value, input: validator.compile(value.input_schema), output: validator.compile(value.output_schema) }) }
    catch { fail('PLUGIN_CAPABILITY_INVALID') }
  }
  return result
}
export type PluginExecution = { call_id: string; capability: string; arguments: unknown; references: unknown[]; signal: AbortSignal; nested?: boolean; beforeDispatch?(): void; dispatch(state: 'sent' | 'unknown'): void; valid(): void; started?(instance: string): void; ended?(reason: string): void; settle?(output: unknown): unknown | Promise<unknown> }
export type PluginIdentity = { instance_id: string; digest: string; task_id: string | null; call_id: string | null }
export type PluginInstanceEvent = { kind: 'interrupted' | 'cleanup_confirmed' | 'cleanup_failed'; instance_id: string; instance_key: string; call_ids: string[]; reason: string }
type Instance = { id: string; key: string; copy: PluginCopy; task: string | null; receiptOnly?: boolean; activeTask?: string; process: ChildProcessWithoutNullStreams; tree: ManagedProcessTree; rpc: PluginRpc; ready: Promise<void>; exited: Promise<void>; exitConfirmed: boolean; terminating?: boolean; cleanup_error?: string; cleanupTimer?: ReturnType<typeof setTimeout>; active: PluginExecution | null; pending: number; calls: Map<string, PluginExecution>; interruption?: { call_ids: string[]; emitted: Set<PluginInstanceEvent['kind']> }; tail: Promise<void>; invalid: boolean; stderr_bytes: number }
type ReceiptJob = { identity: ReceiptIdentity; controller: AbortController; start(): void; cancel(): void; done: Promise<void>; instance?: Instance }
type ReceiptStart = { signal: AbortSignal; spawned(instance: Instance): void }
const receiptCancelled = () => new ContractError('PLUGIN_RECEIPT_CANCELLED', 'The original receipt check was cancelled.')

export class PluginProcesses {
  private instances = new Map<string, Instance>()
  private children = new Set<Instance>()
  private opening = new Map<string, Promise<Instance>>()
  private closed = false
  private generation = 0
  private pdfTasks = new Set<string>()
  private receiptQueue: ReceiptJob[] = []
  private receiptActive = new Set<ReceiptJob>()
  private receiptPaused = false
  private clocks = new Map<string, { remaining: number; started: number; timer?: ReturnType<typeof setTimeout>; timeout(): void; paused: boolean }>()
  constructor(private root: string, private qualify: (copy: PluginCopy, task: string) => Promise<void>, private callback: (identity: PluginIdentity, method: string, params: Record<string, unknown>) => unknown | Promise<unknown>, private disconnected: () => void = () => {}, private appRuntime?: string, private onInstanceEvent?: (event: PluginInstanceEvent) => void,
    private receiptLimits = { capacity: defaults.queues.plugin_receipt_processes, cleanupMs: defaults.cleanup.cancel_grace_ms }) {}
  live(identity: PluginIdentity): boolean { return [...this.children].some(i => !i.receiptOnly && !i.invalid && i.id === identity.instance_id && i.copy.digest === identity.digest && i.task === identity.task_id) }
  status(task: string, digest: string): unknown[] { return [...this.children].filter(i => i.copy.digest === digest && (i.task === null || i.task === task)).map(i => ({ instance_id: i.id, access_level: i.task === null ? 'global' : 'task', state: i.cleanup_error ? 'cleanup_failed' : i.invalid ? 'stopping' : i.active ? 'executing_or_finalizing' : 'idle', call_id: i.active?.call_id ?? null, pending: i.pending, ...(i.cleanup_error ? { cleanup_error: i.cleanup_error } : {}) })) }
  receiptCleanup(task: string, operation: string): 'pending' | 'unconfirmed' | undefined {
    const instances = [...this.receiptActive].filter(job => job.identity.task_id === task && job.identity.operation_id === operation)
      .flatMap(job => job.instance?.invalid && !job.instance.exitConfirmed ? [job.instance] : [])
    return instances.some(instance => instance.cleanup_error) ? 'unconfirmed' : instances.length ? 'pending' : undefined
  }
  cleaning(task?: string, includeReceipt = true): boolean { return [...this.children].some(i => (includeReceipt || !i.receiptOnly) && i.invalid && !i.exitConfirmed && (task === undefined || i.task === task || i.activeTask === task)) }
  ownsTask(task: string): boolean { return [...this.children].some(i => !i.exitConfirmed && (i.task === task || i.activeTask === task)) }
  changed(identity: PluginIdentity, action: string, status: string): void {
    const instance = [...this.children].find(i => !i.invalid && i.id === identity.instance_id)
    if (instance) { try { instance.rpc.notify('actions.changed', { action_id: action, status }) } catch {} }
  }
  waiting(call: string, paused: boolean): void {
    const clock = this.clocks.get(call)
    if (!clock || clock.paused === paused) return
    if (paused) { clock.remaining = Math.max(0, clock.remaining - (Date.now() - clock.started)); clearTimeout(clock.timer) }
    else { clock.started = Date.now(); clock.timer = setTimeout(clock.timeout, clock.remaining); clock.timer.unref?.() }
    clock.paused = paused
  }
  private key(copy: PluginCopy, task: string): string { return copy.digest + ':' + (copy.manifest.access_level === 'global' ? 'global' : task) }
  private async instance(copy: PluginCopy, task: string): Promise<Instance> {
    if (this.closed) fail('PLUGIN_PROCESS_CLOSED')
    const key = this.key(copy, task), current = this.instances.get(key)
    if (current?.invalid) fail('PLUGIN_CLEANUP_PENDING')
    if (current && !current.invalid) { await current.ready; await this.qualify(copy, task); return current }
    if (this.opening.has(key)) return this.opening.get(key)!
    const generation = this.generation
    const opening = this.start(copy, task, generation).finally(() => this.opening.delete(key))
    this.opening.set(key, opening); return opening
  }
  private async start(copy: PluginCopy, task: string, generation: number, receiptCapability?: string, receiptStart?: ReceiptStart): Promise<Instance> {
    const check = () => {
      receiptStart?.signal.throwIfAborted()
      if (this.closed || !receiptStart && generation !== this.generation) fail('PLUGIN_PROCESS_REVOKED')
    }
    check()
    await this.qualify(copy, task)
    const descriptors = (await pluginCapabilities(this.root, copy)).filter(d => !receiptCapability || d.capability.id === receiptCapability)
    if (receiptCapability && !descriptors.length) fail('PLUGIN_CAPABILITY_UNAVAILABLE')
    await this.qualify(copy, task)
    check()
    if (!copy.manifest.backend) fail('PLUGIN_PROCESS_REVOKED')
    const env: NodeJS.ProcessEnv = {}
    // Do not inherit host/model/AO secrets. External runtimes remain user-managed, not sandboxed.
    for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL']) if (process.env[name]) env[name] = process.env[name]
    const backend = copy.manifest.backend
    if (!backend) return fail('PLUGIN_BACKEND_UNAVAILABLE')
    const bundled = 'runtime' in backend
    if (bundled && !this.appRuntime) fail('PLUGIN_APP_RUNTIME_UNAVAILABLE')
    if (bundled) env.ELECTRON_RUN_AS_NODE = '1'
    let instance: Instance
    let tree: ManagedProcessTree
    try {
      tree = startProcessTree({ mode: 'spawn', command: bundled ? this.appRuntime! : backend.command, args: bundled ? [backend.entry] : backend.args, cwd: join(this.root, 'plugins', copy.digest), env }, {
        runtime: this.appRuntime ?? process.execPath,
        beforeStart: check,
        failed: code => {
          if (!instance) return
          if (code === 'PROCESS_TREE_CLEANUP_UNCONFIRMED') { instance.cleanup_error = 'PLUGIN_TERMINATION_UNCONFIRMED'; this.interrupt(instance, instance.cleanup_error); this.instanceEvent(instance, 'cleanup_failed', instance.cleanup_error); this.disconnected() }
          else this.terminate(instance, code === 'PROCESS_TREE_IPC_LOST' ? 'PLUGIN_CONNECTION_CLOSED' : 'PLUGIN_START_FAILED')
        }
      })
    } catch { return fail('PLUGIN_START_FAILED') }
    const child = tree.process as ChildProcessWithoutNullStreams
    instance = { id: randomUUID(), key: receiptCapability ? `receipt:${randomUUID()}` : this.key(copy, task), copy, task: copy.manifest.access_level === 'global' ? null : task,
      ...(receiptCapability ? { receiptOnly: true, activeTask: task } : {}), process: child, tree, active: null, pending: 0, calls: new Map(), tail: Promise.resolve(), invalid: false, exitConfirmed: false, stderr_bytes: 0 } as unknown as Instance
    instance.exited = new Promise(resolve => {
      const exited = () => {
        if (instance.exitConfirmed) return
        instance.exitConfirmed = true; clearTimeout(instance.cleanupTimer)
        this.terminate(instance, 'PLUGIN_PROCESS_EXITED')
        this.instanceEvent(instance, 'cleanup_confirmed', 'PLUGIN_PROCESS_EXITED')
        if (this.instances.get(this.key(copy, task)) === instance) this.instances.delete(this.key(copy, task))
        this.children.delete(instance); resolve(); this.disconnected()
      }
      // Reaping the supervisor alone does not establish descendant exit.
      void tree.exited.then(exited)
      child.on('error', () => { instance.cleanup_error = 'PLUGIN_PROCESS_ERROR'; this.disconnected() })
    })
    instance.rpc = new PluginRpc(child.stdout, child.stdin, (method, params) => {
      if (instance.receiptOnly) fail('PLUGIN_RECEIPT_CALLBACK_DENIED')
      if (instance.invalid) fail('PLUGIN_PROCESS_REVOKED')
      return this.callback({ instance_id: instance.id, digest: copy.digest, task_id: instance.task, call_id: instance.active?.call_id ?? null }, method, params)
    }, reason => this.terminate(instance, reason))
    child.stderr.on('data', (chunk: Buffer) => { instance.stderr_bytes = Math.min(65536, instance.stderr_bytes + chunk.length) })
    child.once('error', () => this.terminate(instance, 'PLUGIN_START_FAILED'))
    if (!instance.receiptOnly) this.instances.set(instance.key, instance)
    this.children.add(instance)
    receiptStart?.spawned(instance)
    const handshake = { protocol_version: '0.1', plugin_id: copy.manifest.id, package_digest: copy.digest, access_level: copy.manifest.access_level, instance_id: instance.id, task_id: instance.task, capabilities: descriptors.map(d => d.capability.id) }
    assertContract('plugin_initialize', handshake)
    instance.ready = tree.ready.then(() => {
      check()
      return instance.rpc.request('initialize', handshake, { timeout: 10000, signal: receiptStart?.signal })
    }).then(async value => {
      try { assertContract('plugin_initialized', value) } catch { fail('PLUGIN_HANDSHAKE_INVALID') }
      const response = value as { protocol_version?: unknown; capabilities?: unknown; plugin_id?: unknown }
      if (!response || Object.keys(response).sort().join(',') !== 'capabilities,plugin_id,protocol_version' || response.protocol_version !== '0.1' || response.plugin_id !== copy.manifest.id || JSON.stringify(response.capabilities) !== JSON.stringify(descriptors.map(d => d.capability.id))) fail('PLUGIN_HANDSHAKE_INVALID')
      await this.qualify(copy, task)
      check()
      if (instance.invalid) fail('PLUGIN_PROCESS_REVOKED')
    }).catch(error => { this.terminate(instance, 'PLUGIN_HANDSHAKE_FAILED'); throw error })
    try { await instance.ready } catch (error) { if (!receiptStart) await instance.exited; throw error }
    return instance
  }
  lookupReceipt(copy: PluginCopy, identity: ReceiptIdentity, signal?: AbortSignal): Promise<unknown> {
    if (this.closed || this.receiptPaused || copy.digest !== identity.package_digest) return Promise.reject(receiptCancelled())
    return new Promise((resolve, reject) => {
      const controller = new AbortController()
      let finish!: () => void, instance: Instance | undefined
      const done = new Promise<void>(resolve => { finish = resolve })
      const release = () => {
        this.receiptActive.delete(job)
        signal?.removeEventListener('abort', job.cancel)
        finish(); this.pumpReceipts()
      }
      const job: ReceiptJob = { identity, controller, done, cancel: () => {
        controller.abort(receiptCancelled())
        const queued = this.receiptQueue.indexOf(job)
        if (queued !== -1) { this.receiptQueue.splice(queued, 1); release() }
        if (instance && !instance.exitConfirmed) this.terminate(instance, 'PLUGIN_RECEIPT_CANCELLED')
        reject(controller.signal.reason)
      }, start: () => {
        void this.queryReceipt(copy, identity, { signal: controller.signal, spawned: value => {
          job.instance = instance = value
          void value.exited.then(release)
          if (controller.signal.aborted) this.terminate(value, 'PLUGIN_RECEIPT_CANCELLED')
        } }).then(resolve, reject).finally(() => {
          if (!instance) release()
          else if (!instance.exitConfirmed && !instance.invalid) this.terminate(instance, 'PLUGIN_RECEIPT_QUERY_FINISHED')
        })
      } }
      this.receiptQueue.push(job)
      signal?.addEventListener('abort', job.cancel, { once: true })
      if (signal?.aborted) job.cancel(); else this.pumpReceipts()
    })
  }
  private pumpReceipts(): void {
    while (!this.closed && !this.receiptPaused && this.receiptActive.size < this.receiptLimits.capacity && this.receiptQueue.length) {
      const job = this.receiptQueue.shift()!
      this.receiptActive.add(job); job.start()
    }
  }
  private async queryReceipt(copy: PluginCopy, identity: ReceiptIdentity, start: ReceiptStart): Promise<unknown> {
    const { signal } = start
    signal.throwIfAborted()
    const generation = this.generation
    const descriptor = (await pluginCapabilities(this.root, copy)).find(d => d.capability.id === identity.capability)
    if (!descriptor || descriptor.capability.effect === 'read') return fail('PLUGIN_CAPABILITY_UNAVAILABLE')
    const instance = await this.start(copy, identity.task_id, generation, identity.capability, start)
    try {
      const result = await instance.rpc.request('tools.lookup_receipt', {
        operation_id: identity.operation_id, task_id: identity.task_id, package_digest: copy.digest, capability: identity.capability,
      }, { timeout: descriptor.capability.timeout_ms, signal, beforeWrite: () => {
        signal.throwIfAborted()
        if (this.closed || instance.invalid) fail('PLUGIN_PROCESS_REVOKED')
      } })
      signal.throwIfAborted()
      if (instance.invalid || this.closed) return fail('PLUGIN_PROCESS_REVOKED')
      if (result && typeof result === 'object' && (result as Record<string, unknown>).execution === 'success'
        && !descriptor.output((result as Record<string, unknown>).data)) return fail('PLUGIN_RECEIPT_INVALID')
      return result
    } finally { this.terminate(instance, 'PLUGIN_RECEIPT_QUERY_FINISHED') }
  }
  async execute(copy: PluginCopy, task: string, request: PluginExecution): Promise<unknown> {
    if (!isReferencePdfPlugin(copy.manifest.id)) return this.executeOne(copy, task, request)
    if (this.pdfTasks.has(task) || this.pdfTasks.size >= defaults.pdf.active_app) fail('PDF_CONCURRENCY_LIMIT')
    this.pdfTasks.add(task)
    try { return await this.executeOne(copy, task, request) }
    finally { this.pdfTasks.delete(task) }
  }
  private async executeOne(copy: PluginCopy, task: string, request: PluginExecution): Promise<unknown> {
    request.valid()
    if (request.signal.aborted) fail('PLUGIN_CALL_CANCELLED')
    const descriptor = (await pluginCapabilities(this.root, copy)).find(d => d.capability.id === request.capability)
    if (!descriptor || !descriptor.input(request.arguments)) fail('PLUGIN_ARGUMENTS_INVALID')
    if (!descriptor) return fail('PLUGIN_ARGUMENTS_INVALID')
    const instance = await this.instance(copy, task)
    if (request.nested && (instance.active || instance.pending)) fail('PLUGIN_INSTANCE_BUSY')
    if (instance.pending >= defaults.queues.plugin_top_level_pending) fail('PLUGIN_QUEUE_FULL')
    instance.pending++
    instance.calls.set(request.call_id, request)
    const previous = instance.tail
    let release!: () => void
    instance.tail = new Promise(resolve => { release = resolve })
    try {
      await this.wait(previous, request.signal)
      request.valid(); await this.qualify(copy, task)
      if (instance.invalid || request.signal.aborted || (request.nested && instance.active)) fail('PLUGIN_CALL_CANCELLED')
      instance.active = request
      instance.activeTask = task
      request.started?.(instance.id)
      let grace: ReturnType<typeof setTimeout> | undefined
      const cancel = () => {
        if (grace || instance.exitConfirmed) return
        this.interrupt(instance, 'PLUGIN_CALL_CANCELLED', false)
        // Owner revokes commit eligibility before aborting the signal; notification is not a stop guarantee.
        try { instance.rpc.notify('tools.cancel', { call_id: request.call_id }) } catch {}
        grace = setTimeout(() => this.terminate(instance, 'PLUGIN_CANCEL_GRACE_EXCEEDED'), defaults.cleanup.cancel_grace_ms); grace.unref?.()
      }
      request.signal.addEventListener('abort', cancel, { once: true })
      if (request.signal.aborted) cancel()
      const clock = { remaining: descriptor.capability.timeout_ms, started: Date.now(), paused: false, timeout: () => this.terminate(instance, 'PLUGIN_REQUEST_TIMEOUT'), timer: undefined as ReturnType<typeof setTimeout> | undefined }
      clock.timer = setTimeout(clock.timeout, clock.remaining); clock.timer.unref?.(); this.clocks.set(request.call_id, clock)
      let dispatching = false
      try {
        const result = await instance.rpc.request('tools.execute', { call_id: request.call_id, task_id: task, capability: request.capability, arguments: request.arguments, references: request.references }, {
          timeout: defaults.tool.operation_timeout_ms, signal: request.signal, dispatch: request.dispatch,
          beforeWrite: () => { request.valid(); request.beforeDispatch?.(); dispatching = true },
        })
        request.valid()
        if (request.signal.aborted || instance.invalid) fail('PLUGIN_CALL_CANCELLED')
        if (!descriptor.output(result)) throw structuredError('PLUGIN_OUTPUT_INVALID', diagnosticContext(descriptor.capability.id, 'host_response', 'stop'),
          schemaIssues(descriptor.output.errors, { schema: descriptor.capability.output_schema, input: result }),
          'The plugin responded, but its result does not match its declared output contract.')
        return request.settle ? await request.settle(result) : result
      } catch (error) {
        if (dispatching && !request.signal.aborted && !(error instanceof RpcError)) this.terminate(instance, 'PLUGIN_CALL_FAILED')
        else if (request.signal.aborted && isReferencePdfPlugin(copy.manifest.id)) this.terminate(instance, 'PLUGIN_CALL_CANCELLED')
        else if (request.signal.aborted) {
          // An aborted RPC cannot prove the plugin has stopped; do not reuse its serial slot.
          this.interrupt(instance, 'PLUGIN_CALL_CANCELLED', false)
        }
        throw error
      } finally {
        clearTimeout(clock.timer); this.clocks.delete(request.call_id)
        request.signal.removeEventListener('abort', cancel)
        if (!request.signal.aborted) clearTimeout(grace)
        if (instance.invalid) await instance.exited
        clearTimeout(grace)
        instance.active = null
        instance.activeTask = undefined
      }
    } finally { instance.pending--; instance.calls.delete(request.call_id); void previous.finally(release) }
  }
  private wait(previous: Promise<void>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new ContractError('PLUGIN_CALL_CANCELLED', 'Queued call was cancelled before dispatch'))
    return new Promise((resolve, reject) => {
      const abort = () => { signal.removeEventListener('abort', abort); reject(new ContractError('PLUGIN_CALL_CANCELLED', 'Queued call was cancelled before dispatch')) }
      signal.addEventListener('abort', abort, { once: true })
      void previous.then(() => { signal.removeEventListener('abort', abort); resolve() }, error => { signal.removeEventListener('abort', abort); reject(error) })
    })
  }
  private instanceEvent(instance: Instance, kind: PluginInstanceEvent['kind'], reason: string): void {
    if (instance.receiptOnly) return
    const interruption = instance.interruption ??= { call_ids: [...instance.calls.keys()], emitted: new Set() }
    if (interruption.emitted.has(kind)) return
    interruption.emitted.add(kind)
    this.onInstanceEvent?.({ kind, instance_id: instance.id, instance_key: instance.key, call_ids: [...interruption.call_ids], reason })
  }
  private interrupt(instance: Instance, reason: string, notify = true): void {
    const first = !instance.invalid
    instance.invalid = true
    this.instanceEvent(instance, 'interrupted', reason)
    if (first && notify) instance.active?.ended?.(reason)
  }
  private terminate(instance: Instance, reason: string): void {
    // RPC close synchronously calls back into termination. Coalesce that stack
    // only; later cleanup retries must still be allowed to signal the tree.
    if (instance.terminating) return
    instance.terminating = true
    try {
      this.interrupt(instance, reason)
      instance.rpc.close(reason)
      if (!instance.exitConfirmed) {
        clearTimeout(instance.cleanupTimer)
        try {
          if (!instance.tree.terminate()) instance.cleanup_error = 'PLUGIN_TERMINATION_UNCONFIRMED'
          else instance.cleanup_error = undefined
        } catch { instance.cleanup_error = 'PLUGIN_TERMINATION_FAILED' }
        if (instance.cleanup_error) this.instanceEvent(instance, 'cleanup_failed', instance.cleanup_error)
        instance.cleanupTimer = setTimeout(() => { if (!instance.exitConfirmed) { instance.cleanup_error ??= 'PLUGIN_EXIT_UNCONFIRMED'; this.instanceEvent(instance, 'cleanup_failed', instance.cleanup_error); this.disconnected() } }, defaults.cleanup.cancel_grace_ms)
        instance.cleanupTimer.unref?.()
      }
      this.disconnected()
    } finally { instance.terminating = false }
  }
  revoke(digest: string, task?: string | null): void {
    this.generation++
    this.cancelReceipts(job => job.identity.package_digest === digest && (!task || job.identity.task_id === task))
    for (const instance of this.children) if (instance.copy.digest === digest && (task === undefined || task === null || instance.task === task)) this.terminate(instance, 'PLUGIN_PROCESS_REVOKED')
  }
  reconcile(available: (task: string, digest: string) => boolean): void {
    this.cancelReceipts(job => !available(job.identity.task_id, job.identity.package_digest))
    for (const instance of this.children) if (!instance.receiptOnly && !available(instance.task ?? '', instance.copy.digest)) this.terminate(instance, 'PLUGIN_PROCESS_REVOKED')
  }
  stopTask(task: string): void {
    this.generation++
    this.cancelReceipts(job => job.identity.task_id === task)
    for (const instance of this.children) if (instance.task === task || instance.activeTask === task) this.terminate(instance, 'PLUGIN_TASK_STOPPED')
  }
  retryCleanup(): void { for (const instance of this.children) if (instance.invalid && !instance.exitConfirmed) this.terminate(instance, 'PLUGIN_HOST_CLOSED') }
  private cancelReceipts(match: (job: ReceiptJob) => boolean): Promise<void>[] {
    const cancelled = [...this.receiptQueue, ...this.receiptActive].filter(match)
    for (const job of cancelled) job.cancel()
    return cancelled.map(job => job.done)
  }
  private async drainReceipts(): Promise<void> {
    const jobs = this.cancelReceipts(() => true)
    if (!jobs.length) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([Promise.all(jobs), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new ContractError('PLUGIN_RECEIPT_CLEANUP_UNCONFIRMED',
          'The receipt query process tree has not confirmed exit. Its slot is still held; retry cleanup before switching workspaces.')), this.receiptLimits.cleanupMs)
      })])
    } finally { clearTimeout(timer) }
  }
  async stopForRebind(): Promise<void> {
    this.generation++; this.receiptPaused = true
    try {
      const instances = [...this.children].filter(instance => !instance.receiptOnly)
      for (const instance of instances) this.terminate(instance, 'PLUGIN_DATABASE_SWITCH')
      await Promise.all([this.drainReceipts(), ...instances.map(instance => instance.exited)])
    } finally { this.receiptPaused = false; this.pumpReceipts() }
  }
  async shutdown(reason = 'host_shutdown', grace = defaults.cleanup.cancel_grace_ms): Promise<void> {
    this.closed = true; this.generation++
    await Promise.all([this.drainReceipts(), ...[...this.children].filter(instance => !instance.receiptOnly).map(async instance => {
      instance.active?.ended?.('PLUGIN_HOST_CLOSED')
      instance.invalid = true
      try { await instance.rpc.request('shutdown', { reason }, { timeout: grace }) } catch {}
      finally { this.terminate(instance, 'PLUGIN_HOST_CLOSED'); await instance.exited }
    })])
  }
  close(): void { if (this.closed) return; this.closed = true; this.generation++; this.cancelReceipts(() => true); for (const instance of this.children) this.terminate(instance, 'PLUGIN_HOST_CLOSED') }
}

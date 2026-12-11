import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import defaults from '../../src/shared/contracts/development-defaults.json'
import type { Bundle, ModelRequest } from '../../src/shared/contracts.generated'
import { ContractError, validateModel } from '../../src/shared/validation'
import type { RuntimeStore } from '../../src/runtime/store'
import type { PluginActionContext } from '../../src/runtime/plugins/actions'

type Write = Extract<ModelRequest, { type: 'write' }>
type Input<T extends Write['input']['type']> = Extract<Write['input'], { type: T }>
type SurfaceWrite = { type: 'write'; input: Input<'surface.update'> }
type Storage = {
  db: Database.Database
  epoch: string
  qualify(task: string, source: string): unknown
  resourceCreate(task: string, source: string, input: Input<'resource.create'>): unknown
  dataWrite(task: string, source: string, input: Input<'task_data.create' | 'task_data.replace' | 'task_data.remove'>, signal: AbortSignal): Promise<unknown>
  publish(task: string, source: string | null, request: Write, context: PluginActionContext): unknown
  replaceSurface(task: string, source: string, request: SurfaceWrite, signal: AbortSignal): Promise<unknown>
  query(task: string, request: Extract<ModelRequest, { type: 'read' | 'list' }>, source: string): unknown
  pluginActions: { pending: Map<string, { task: string; input: unknown; context: PluginActionContext; controller: AbortController; timer: ReturnType<typeof setTimeout> }> }
  executePluginAction(task: string, input: unknown, context: PluginActionContext): Promise<unknown>
}
const storage = (store: RuntimeStore) => store as unknown as Storage

// A scoped database principal for storage tests. It never starts a model, a queue or a Runner.
export function openStorageFixture(store: RuntimeStore, task: string): string {
  const source = randomUUID()
  storage(store).db.prepare(`INSERT INTO runs (id,task_id,state,commit_valid,runtime_epoch,limits_json,budget_json,created_at)
    VALUES (?,?,'running',1,?,?,'{}',?)`).run(source, task, store.epoch, JSON.stringify(defaults), new Date().toISOString())
  return source
}
export function closeStorageFixture(store: RuntimeStore, task: string, source: string): void {
  storage(store).db.prepare("UPDATE runs SET state='cancelled',commit_valid=0,ended_at=? WHERE id=? AND task_id=?").run(new Date().toISOString(), source, task)
}

export function publishStorageFixtureView(store: RuntimeStore, task: string, source: string, bundle: Bundle) {
  const surface = store.snapshot(task).surface
  return fixtureStorageOperation(store, task, source, { type: 'write', input: {
    type: 'surface.update', surface_id: surface.id, expected_revision: surface.revision,
    operations: [{ type: 'view.create', client_ref: 'fixture', slot_id: 'main', bundle: { type: 'inline', bundle } }],
  } })
}

export function fixtureStorageOperation(store: RuntimeStore, task: string, source: string, raw: unknown): unknown {
  const api = storage(store), request = validateModel(raw)
  api.qualify(task, source)
  if (request.type === 'read' || request.type === 'list') return api.query(task, request, source)
  if (request.type === 'write' && request.input.type === 'resource.create') return api.resourceCreate(task, source, request.input)
  if (request.type === 'write' && request.input.type === 'surface.update')
    return withPluginStorageAction(api, task, request.input, context => {
      try { return api.publish(task, null, request, context) }
      catch (error) {
        // Evidence preflight can reject before publication takes over this fixture's action.
        api.db.prepare("DELETE FROM actions WHERE id=? AND state='registered'").run(context.id)
        throw error
      }
    })
  throw Error(`Unsupported fixture storage operation: ${request.type}`)
}

export async function fixtureStorageAction(store: RuntimeStore, task: string, source: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
  const api = storage(store), request = validateModel(raw)
  if (signal.aborted) throw new ContractError('SOURCE_INVALID', 'Execution cancelled')
  api.qualify(task, source)
  if (request.type === 'write' && (request.input.type === 'task_data.create' || request.input.type === 'task_data.replace' || request.input.type === 'task_data.remove'))
    return api.dataWrite(task, source, request.input, signal)
  if (request.type === 'write' && request.input.type === 'resource.create') return api.resourceCreate(task, source, request.input)
  const data = request.type === 'write' && request.input.type === 'surface.update' && request.input.operations.some(op => op.type !== 'view.create')
    ? await api.replaceSurface(task, source, request as SurfaceWrite, signal) : fixtureStorageOperation(store, task, source, request)
  return { request_type: request.type, execution: 'success', delivery: 'delivered', truncated: false, data }
}

// Stand in for a live plugin connection at the storage boundary. The Host still
// checks the action owner, exact approval binding and ordinary commit fences.
export async function fixturePluginStorageAction(store: RuntimeStore, task: string, raw: unknown, signal?: AbortSignal): Promise<any> {
  const api = storage(store), request = validateModel(raw)
  if (request.type !== 'write') throw Error('Plugin storage fixture requires a mutation')
  return withPluginStorageAction(api, task, request.input, async context => api.executePluginAction(task, request.input, context), signal)
}

function withPluginStorageAction<T>(api: Storage, task: string, input: Write['input'], execute: (context: PluginActionContext) => T, signal?: AbortSignal): T {
  const id = randomUUID(), controller = new AbortController()
  const identity = { instance_id: randomUUID(), digest: 'fixture', task_id: task, call_id: null }
  const context: PluginActionContext = { id, identity, signal: controller.signal, valid: () => {
    if (controller.signal.aborted) throw new ContractError('SOURCE_INVALID', 'Execution cancelled')
    const row = api.db.prepare('SELECT commit_valid, request_json FROM actions WHERE id=? AND task_id=?').get(id, task) as { commit_valid: number; request_json: string } | undefined
    if (!row?.commit_valid || row.request_json !== JSON.stringify(input)) throw new ContractError('SOURCE_INVALID', 'Action no longer has commit eligibility')
  } }
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  api.db.prepare("INSERT INTO actions (id,task_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,'mutation','registered',?,?,1,?)")
    .run(id, task, JSON.stringify({ type: 'plugin', instance_id: identity.instance_id, package_digest: identity.digest, epoch: api.epoch }), JSON.stringify(input), new Date().toISOString())
  const timer = setTimeout(abort, 60_000)
  api.pluginActions.pending.set(id, { task, input, context, controller, timer })
  const release = () => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    api.pluginActions.pending.delete(id)
  }
  try {
    const result = execute(context)
    if (result instanceof Promise) return result.finally(release) as T
    release()
    return result
  } catch (error) { release(); throw error }
}

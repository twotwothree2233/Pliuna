import { translate } from './i18n'
import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { HostRequest, MaterialActivity, MaterialImportFact, MaterialRegistration } from '../../shared/types'
import { hostRequest } from './ModelSettings'
import type { LibraryImport } from '../../shared/library'
type LibraryStart = LibraryImport extends infer Input ? Input extends LibraryImport ? Omit<Input, 'registration'> & { task_id: string } : never : never

export const materialWrite = { composer: 'request-material-write', library: 'material-library-write', text: 'material-text' } as const
type Owner = 'composer' | 'library'
type StartRequest = Extract<HostRequest, { type: 'material.pick' | 'material.text' }>
type Entry = { task: string; registration: MaterialRegistration; owner?: Owner; uncertain?: boolean }
type Scope = { generation: string; epoch: string; entries: Map<string, Entry>; ended: Set<string>; inFlight: Map<string, Promise<void>> }
type WorkspaceIdentity = { workspace_generation: string; runtime_epoch: string }
const live = (item: MaterialImportFact) => item.state === 'waiting' || item.state === 'importing'
const batchKey = (task: string, registration: MaterialRegistration) => JSON.stringify([task, registration.expected_epoch, registration.batch_id])
const slot = (generation: string) => `pliuna.material-registration.v2:${generation}`
const storage = () => window.pliuna.transport === 'web' ? sessionStorage : localStorage
function openScope(generation: string, epoch: string): Scope {
  const entries = new Map<string, Entry>()
  try {
    for (const entry of JSON.parse(storage().getItem(slot(generation)) ?? '[]') as Entry[]) {
      const r = entry?.registration
      if (r?.workspace_generation === generation && r.batch_id?.startsWith('material-v2:') && typeof r.expected_epoch === 'string' && typeof entry.task === 'string')
        entries.set(batchKey(entry.task, r), { ...entry, ...(entry.owner ? { uncertain: true } : {}) })
    }
  } catch { /* The live scope remains available without browser storage. */ }
  return { generation, epoch, entries, ended: new Set(), inFlight: new Map() }
}
export const definitiveRejection = (error: unknown) => {
  const e = error as { code?: string; requestDispatch?: string }
  if (e?.requestDispatch === 'unknown') return false
  return e?.requestDispatch === 'not_dispatched' || ['OFFLINE', 'BUSY', 'SHUTTING_DOWN', 'INPUT_TOO_LARGE', 'WEB_REQUEST_TOO_LARGE', 'WEB_REQUEST_INVALID',
    'IMPORT_LINK', 'IMPORT_UNSAFE_SOURCE', 'IMPORT_TOO_LARGE', 'IMPORT_SOURCE_CHANGED', 'IMPORT_BUSY', 'IMPORT_BATCH_LIMIT', 'IMPORT_BATCH_CLOSED', 'IMPORT_QUEUE_FULL', 'IMPORT_RETRY_INVALID',
    'IMPORT_TASK_INACTIVE', 'IMPORT_PROTOCOL_RETIRED', 'INVALID_REQUEST', 'WORKSPACE_CHANGED', 'NOT_FOUND', 'MAINTENANCE_BUSY', 'MAINTENANCE_BLOCKED'].includes(e?.code ?? '')
}

export function useMaterialWrites(generation?: string, epoch?: string) {
  const scope = useRef<Scope | undefined>(undefined)
  const listeners = useRef(new Set<() => void>()), revision = useRef(0)
  const selectScope = (nextGeneration: string, nextEpoch: string) => {
    const previous = scope.current
    if (previous?.generation !== nextGeneration) scope.current = openScope(nextGeneration, nextEpoch)
    else if (previous.epoch !== nextEpoch) scope.current = { ...previous, epoch: nextEpoch, inFlight: new Map() }
    return scope.current!
  }
  if (generation && epoch) selectScope(generation, epoch)
  const current = scope.current
  const change = (target: Scope) => {
    if (scope.current !== target) return
    try {
      const entries = [...target.entries.values()]
      if (entries.length) storage().setItem(slot(target.generation), JSON.stringify(entries))
      else storage().removeItem(slot(target.generation))
    } catch { /* The live scope remains available without browser storage. */ }
    revision.current++
    for (const listener of listeners.current) listener()
  }
  const settle = (target: Scope, key: string) => {
    if (scope.current !== target) return
    target.ended.add(key)
    if (target.entries.delete(key)) change(target)
  }
  const reconcile = (target: Scope, key: string, entry: Entry) => {
    const ongoing = target.inFlight.get(key)
    if (ongoing) return ongoing
    const operation = (async () => {
      try {
        const input = { task_id: entry.task, registration: entry.registration }
        const matches = (result: MaterialActivity) => scope.current === target && target.entries.get(key) === entry && result.task_id === entry.task &&
          result.runtime_epoch === target.epoch && result.registration?.workspace_generation === target.generation && batchKey(result.task_id, result.registration) === key
        let result = await hostRequest<MaterialActivity>({ type: 'material.activity', ...input })
        if (!matches(result)) return
        if (result.state === 'unknown' && entry.uncertain) {
          result = await hostRequest<MaterialActivity>({ type: 'material.reconcile', ...input })
          if (!matches(result)) return
        }
        if (['settled', 'missing', 'task_gone'].includes(result.state)) settle(target, key)
      } catch { /* A transport error or stale scope cannot settle a write. */ }
    })().finally(() => target.inFlight.delete(key))
    target.inFlight.set(key, operation)
    return operation
  }
  const refresh = (target: Scope, task?: string, owner?: Owner) => Promise.all([...target.entries]
    .filter(([, entry]) => (!task || entry.task === task) && (!owner || entry.owner === owner))
    .map(([key, entry]) => reconcile(target, key, entry)))
  useEffect(() => {
    if (!current) return
    if (current.entries.size) void refresh(current)
    const timer = setInterval(() => { if (current.entries.size) void refresh(current) }, 1000)
    return () => clearInterval(timer)
  }, [current])
  return {
    subscribe(listener: () => void) { listeners.current.add(listener); return () => { listeners.current.delete(listener) } },
    revision: () => revision.current,
    unknown(task: string, owner: Owner) { return [...(current?.entries.values() ?? [])].some(entry => entry.task === task && entry.owner === owner && entry.uncertain) },
    async check(task: string, owner: Owner) { if (current) await refresh(current, task, owner) },
    observe(task: string, items: readonly MaterialImportFact[]) {
      if (!current || scope.current !== current) return
      let added = false
      const observed = new Set<string>()
      for (const item of items) {
        const registration = item.registration
        if (!registration || registration.workspace_generation !== current.generation || registration.expected_epoch !== current.epoch) continue
        const key = batchKey(task, registration)
        if (current.ended.has(key)) continue
        if (!live(item)) { if (current.entries.has(key)) observed.add(key); continue }
        if (current.entries.has(key)) continue
        current.entries.set(key, { task, registration }); added = true
      }
      if (added) change(current)
      for (const key of observed) void reconcile(current, key, current.entries.get(key)!)
    },
    async start<T extends MaterialImportFact>(owner: Owner, input: LibraryStart | Omit<Extract<StartRequest, { type: 'material.pick' }>, 'registration'> | Omit<Extract<StartRequest, { type: 'material.text' }>, 'registration'>) {
      if (!current || scope.current !== current) throw Error('WORKSPACE_CHANGED')
      const registration = { batch_id: `material-v2:${crypto.randomUUID()}`, expected_epoch: current.epoch, workspace_generation: current.generation }
      const entry: Entry = { task: input.task_id, registration, owner }, key = batchKey(input.task_id, registration)
      current.entries.set(key, entry); change(current)
      try {
        const result = await hostRequest<{ batch_id?: string; cancelled?: boolean; items: T[] }>({ ...input, registration })
        if (scope.current !== current) throw Error(translate("材料来源已变化，请核对原写入。"))
        if (result.cancelled) settle(current, key)
        else if (result.batch_id !== registration.batch_id || !result.items?.length || result.items.some(item => item.batch_id !== registration.batch_id)) throw Error('UNKNOWN_RESULT')
        else if (!result.items.some(live)) settle(current, key)
        return result
      } catch (error) {
        const target = scope.current
        if (target?.generation === current.generation && target.entries.get(key) === entry) {
          if (definitiveRejection(error)) settle(target, key)
          else { entry.uncertain = true; change(target); void reconcile(target, key, entry) }
        }
        throw error
      }
    },
    async assertSettled(dirty: ReadonlySet<string>) {
      const hasLocalWrite = () => Object.values(materialWrite).some(key => dirty.has(key))
      const error = () => new Error(translate("请先保存材料文本，或等待原材料写入结算。维护尚未开始。"))
      if (hasLocalWrite()) throw error()
      const before = scope.current
      const identity = await hostRequest<Partial<WorkspaceIdentity>>({ type: 'maintenance.status' })
      const { workspace_generation, runtime_epoch } = identity
      if (scope.current !== before || !workspace_generation || !runtime_epoch) throw error()
      if (generation && epoch && (workspace_generation !== generation || runtime_epoch !== epoch)) throw error()
      const target = selectScope(workspace_generation, runtime_epoch)
      if (target.entries.size) await refresh(target)
      if (scope.current !== target || target.entries.size || hasLocalWrite()) throw error()
      return { workspace_generation, runtime_epoch }
    },
  }
}
export type MaterialWrites = ReturnType<typeof useMaterialWrites>
export function useUnknownMaterialWrite(tracker: MaterialWrites, task: string, owner: Owner): boolean {
  useSyncExternalStore(tracker.subscribe, tracker.revision)
  return tracker.unknown(task, owner)
}

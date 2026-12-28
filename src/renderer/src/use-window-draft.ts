import { useCallback, useSyncExternalStore } from 'react'
import { useSubmissionWorkspace } from './submission-workspace'

type Draft<T> = { value: T; version: number }
type Cell<T> = { draft: Draft<T>; listeners: Set<() => void> }
const cells = new Map<string, Cell<unknown>>()
let workspace = ''

export function setDraftWorkspace(generation: string) {
  if (workspace === generation) return
  workspace = generation
  cells.clear()
}

export function clearThreadDraft(task:string, thread:string) {
  cells.delete(JSON.stringify([workspace, task, 'composer-materials', thread]))
}

export function useWindowDraft<T>(task: string, scope: string, initial: T) {
  const { generation, agentThread } = useSubmissionWorkspace()
  const key = JSON.stringify([generation, task, scope, scope === 'composer-materials' ? agentThread : undefined])
  return useDraftCell(key, initial)
}

export function useWorkspaceDraft<T>(generation: string, scope: string, initial: T) {
  return useDraftCell(JSON.stringify([generation, scope]), initial)
}

function useDraftCell<T>(key: string, initial: T) {
  let cell = cells.get(key) as Cell<T> | undefined
  if (!cell) {
    cell = { draft: { value: initial, version: 0 }, listeners: new Set() }
    cells.set(key, cell as Cell<unknown>)
  }
  const entry = cell
  const subscribe = useCallback((update: () => void) => {
    entry.listeners.add(update)
    return () => { entry.listeners.delete(update) }
  }, [entry])
  const current = useSyncExternalStore(subscribe, () => entry.draft)
  const set = (value: T | ((old: T) => T)) => {
    if (cells.get(key) !== entry) return
    const next = typeof value === 'function' ? (value as (old: T) => T)(entry.draft.value) : value
    if (Object.is(next, entry.draft.value)) return
    entry.draft = { value: next, version: entry.draft.version + 1 }
    for (const listener of entry.listeners) listener()
  }
  return [current.value, set, () => entry.draft.version] as const
}

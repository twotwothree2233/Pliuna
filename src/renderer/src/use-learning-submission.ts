import { translate } from './i18n'
import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { HostRequest, ManagedAnswerRetry } from '../../shared/types'
import { hostRequest } from './ModelSettings'
import { useSubmissionWorkspace } from './submission-workspace'

type SubmissionRequest = Extract<HostRequest, { type: 'request.submit' | 'answer.submit' }>
type Receipt = { task_id?: string; request_key?: string; request_id?: string; answer_id?: string; intent_key?: string; state?: string; answer?: { answer_id?: string; intent_key?: string } }
type Pending = { key: string; payload?: SubmissionRequest; draftVersion?: number }
type AcceptedDraft = Pick<Pending, 'key' | 'draftVersion'>
type Options = {
  draft?: string
  draftVersion?: () => number
  isCurrent?: () => boolean
  canRetry?: () => boolean
  verifyRetry?: (payload: SubmissionRequest) => Promise<ManagedAnswerRetry>
  onAccepted?: (key: string, sameDraft: boolean, receipt: Receipt) => void
  onAbandoned?: () => void
  explain?: (error: unknown) => string
}
type State = { pending?: Pending; busy: boolean; notice: string }
type Entry = { epoch: string; state: State; listeners: Set<() => void>; draft?: string; version: number;
  deferred?: { original: AcceptedDraft; receipt: Receipt }; recipients: Set<(original: AcceptedDraft, receipt: Receipt) => boolean> }
export type ManagedFormIdentity = readonly ['managed-form', viewId: string, formId: string, revision: number]
export type HistoricalFeedbackIdentity = readonly ['historical-feedback', answerId: string]
type SubmissionScope = string | ManagedFormIdentity | HistoricalFeedbackIdentity
const empty: State = { busy: false, notice: '' }
const entries = new Map<string, Entry>()
const managedFormListeners = new Set<() => void>()
let managedFormVersion = 0
let workspace: { generation: string; epoch: string } | undefined
const storage = () => window.pliuna.transport === 'web' ? sessionStorage : localStorage
const storagePrefix = 'pliuna.learning.submission.v4:'
const managedFormStoragePrefix = 'pliuna.learning.managed-answer.v2:'
export const submissionStorageKey = (generation: string, task: string, scope: SubmissionScope) =>
  (typeof scope !== 'string' && scope[0] === 'managed-form' ? managedFormStoragePrefix : storagePrefix) + JSON.stringify([generation, task, scope])
const readKey = (slot: string) => { try { return storage().getItem(slot) } catch { return null } }
const writeKey = (slot: string, key: string | null) => {
  try { if (key) storage().setItem(slot, key); else storage().removeItem(slot) } catch { /* Keep the in-window identity. */ }
}
export function submissionFailure(error: unknown) {
  const { code, requestDispatch } = (error ?? {}) as { code?: string; requestDispatch?: 'unknown' | 'not_dispatched' }
  if (code === 'WORKSPACE_CHANGED') return 'workspace_changed'
  if (requestDispatch === 'unknown') return 'unknown'
  if (requestDispatch === 'not_dispatched') return 'not_dispatched'
  return code ? 'rejected' : 'unknown'
}
const subscribeManagedForms = (update: () => void) => {
  managedFormListeners.add(update)
  return () => { managedFormListeners.delete(update) }
}
function managedFormChanged() {
  managedFormVersion++
  for (const update of managedFormListeners) update()
}
function openManagedForms(generation: string, epoch: string, task: string): ManagedFormIdentity[] {
  if (!generation || !epoch || !task) return []
  const prefix = managedFormStoragePrefix + JSON.stringify([generation, task]).slice(0, -1) + ',["managed-form",'
  const slots = new Set<string>()
  try {
    const persisted = storage()
    for (let i = 0; i < persisted.length; i++) {
      const key = persisted.key(i)
      if (key?.startsWith(prefix)) slots.add(key)
    }
  } catch { /* The in-memory records remain available. */ }
  for (const [slot, entry] of entries) if (slot.startsWith(prefix) && entry.epoch === epoch && entry.state.pending) slots.add(slot)
  return [...slots].flatMap(slot => {
    if (!(entries.get(slot)?.state.pending || readKey(slot))) return []
    try {
      const [, , identity] = JSON.parse(slot.slice(managedFormStoragePrefix.length))
      return Array.isArray(identity) && identity.length === 4 && identity[0] === 'managed-form'
        && typeof identity[1] === 'string' && typeof identity[2] === 'string' && Number.isSafeInteger(identity[3]) && identity[3] > 0
        ? [['managed-form', identity[1], identity[2], identity[3]] as const] : []
    } catch { return [] }
  })
}
export function useOpenManagedForms(task: string) {
  const { generation, epoch } = useSubmissionWorkspace()
  useSyncExternalStore(subscribeManagedForms, () => managedFormVersion)
  return openManagedForms(generation, epoch, task)
}

export function setSubmissionWorkspace(generation: string, epoch: string) {
  if (workspace?.generation === generation && workspace.epoch === epoch) return
  entries.clear()
  workspace = { generation, epoch }
}

function entryFor(slot: string, epoch: string) {
  const cached = entries.get(slot)
  if (cached?.epoch === epoch) return cached
  const key = readKey(slot)
  const entry: Entry = { epoch, state: key ? { ...empty, pending: { key } } : empty, listeners: new Set(), recipients: new Set(), version: 0 }
  entries.set(slot, entry)
  return entry
}

export function useLearningSubmission(task: string, scope: SubmissionScope, options: Options = {}) {
  const { generation, epoch } = useSubmissionWorkspace()
  const slot = submissionStorageKey(generation, task, scope)
  const entry = generation && epoch && task ? entryFor(slot, epoch) : undefined
  const latest = useRef(options); latest.current = options
  const subscribe = useCallback((update: () => void) => {
    entry?.listeners.add(update)
    return () => { entry?.listeners.delete(update) }
  }, [entry])
  const state = useSyncExternalStore(subscribe, () => entry?.state ?? empty)
  const draftVersion = () => latest.current.draftVersion?.() ?? entry?.version
  useLayoutEffect(() => {
    if (entry && entry.draft !== options.draft) { entry.draft = options.draft; entry.version++ }
  }, [entry, options.draft])
  useLayoutEffect(() => {
    if (!entry) return
    const receive = (original: AcceptedDraft, receipt: Receipt) => {
      if (latest.current.isCurrent?.() === false || !latest.current.onAccepted) return false
      latest.current.onAccepted(original.key, original.draftVersion !== undefined && original.draftVersion === draftVersion(), receipt)
      return true
    }
    entry.recipients.add(receive)
    if (entry.deferred) {
      const { original, receipt } = entry.deferred
      entry.deferred = undefined
      if (!receive(original, receipt)) entry.deferred = { original, receipt }
    }
    return () => { entry.recipients.delete(receive) }
  }, [entry])

  async function execute(mode: 'submit' | 'retry' | 'check' | 'abandon', payload?: SubmissionRequest) {
    if (!entry || entries.get(slot) !== entry || entry.state.busy || latest.current.isCurrent?.() === false) return false
    if (mode === 'retry' && latest.current.canRetry?.() === false) return false
    const notify = (update: Partial<State>) => {
      entry.state = { ...entry.state, ...update }
      for (const listener of entry.listeners) listener()
    }
    if (mode === 'submit') {
      if (!payload || payload.task_id !== task || payload.expected_epoch !== epoch || entry.state.pending) return false
      if (typeof scope !== 'string') {
        if (scope[0] === 'managed-form') {
          if (payload.type !== 'answer.submit' || payload.view_id !== scope[1] || payload.form_id !== scope[2] || payload.view_revision !== scope[3]) return false
          if (openManagedForms(generation, epoch, task).some(([, view, form]) => view === scope[1] && form === scope[2])) return false
        } else if (payload.type !== 'request.submit' || !payload.learning_feedback || !('answer_id' in payload.learning_feedback)
          || 'material_question' in payload.learning_feedback || payload.learning_feedback.answer_id !== scope[1]) return false
      }
      const saved = readKey(slot)
      if (saved) { notify({ pending: { key: saved }, notice: translate("请先核对原提交。") }); return false }
      entry.state = { ...entry.state, pending: { key: payload.request_key, draftVersion: draftVersion(), payload: structuredClone(payload) } }
      writeKey(slot, payload.request_key)
      if (typeof scope !== 'string' && scope[0] === 'managed-form') managedFormChanged()
    }
    const original = entry.state.pending
    const sending = mode === 'submit' || mode === 'retry'
    if (!original || (sending && !original.payload)) return false
    const owns = () => entries.get(slot) === entry && entry.state.pending === original
    const release = () => {
      entry.state = { ...entry.state, pending: undefined }
      if (readKey(slot) === original.key) writeKey(slot, null)
      if (typeof scope !== 'string' && scope[0] === 'managed-form') managedFormChanged()
    }
    notify({ busy: true, notice: '' })
    let notice = ''
    try {
      let checked: ManagedAnswerRetry | undefined
      if (mode === 'retry' && latest.current.verifyRetry) {
        try { checked = await latest.current.verifyRetry(original.payload!) }
        catch {
          notice = translate("暂时无法核对原交卷资格，未重发。请稍后再试。"); return false
        }
        if (!owns()) return false
        if (checked.state === 'unavailable') {
          if (!['MAINTENANCE_BUSY', 'MAINTENANCE_BLOCKED'].includes(checked.code)) notify({ pending: { key: original.key } })
          notice = translate("未重发原交卷：{0}（{1}）。仍可核对或放弃原提交。", checked.message, checked.code)
          return false
        }
      }
      if (!owns() || mode === 'retry' && checked?.state !== 'answer_accepted' && latest.current.canRetry?.() === false) return false
      const receipt: Receipt | null = checked?.state === 'answer_accepted' ? checked : await hostRequest<Receipt | null>(sending ? original.payload! : {
        type: mode === 'abandon' ? 'host.learning.request.abandon' : 'host.learning.request', task_id: task,
        expected_epoch: epoch, request_key: original.key,
      })
      if (!owns()) return false
      if (receipt?.state === 'abandoned' && receipt.task_id === task && receipt.request_key === original.key) {
        release(); notice = translate("已放弃原提交。草稿仍可编辑或重新发送。"); latest.current.onAbandoned?.(); return false
      }
      if (!receipt) { notice = translate("暂未查到原请求。已保留原提交键和草稿，请稍后再核对。"); return false }
      if (!(receipt.task_id === task && (receipt.request_id || receipt.state === 'answer_accepted' && receipt.request_key === original.key && receipt.answer?.answer_id)
        || sending && original.payload?.type === 'answer.submit' && receipt.answer_id)) {
        notice = translate("回执无法关联到原请求，请继续核对。"); return false
      }
      release()
      const accepted = { key: original.key, draftVersion: original.draftVersion }
      let delivered = false
      for (const receive of entry.recipients) if (receive(accepted, receipt)) delivered = true
      if (!delivered) entry.deferred = { original: accepted, receipt }
      return true
    } catch (error) {
      if (!owns()) return false
      const { code, requestDispatch } = (error ?? {}) as { code?: string; requestDispatch?: 'unknown' | 'not_dispatched' }
      const failure = submissionFailure(error)
      if (mode === 'check' || mode === 'abandon') notice = mode === 'check' ? translate("暂时无法核对原请求，请连接后重试。") : translate("暂时无法确认是否已放弃，请再核对原请求。")
      else if (failure === 'workspace_changed') notice = translate("工作区已变化。请刷新后在原工作区核对。")
      else if (mode === 'submit' && failure === 'not_dispatched') {
        release(); notice = translate("未送出。草稿已保留，连接后可重新发送。")
      } else if (mode === 'submit' && failure === 'rejected') {
        release(); notice = latest.current.explain?.(error) ?? String(error)
      } else if (mode === 'retry' && requestDispatch !== 'unknown' && latest.current.verifyRetry
        && ['LEARNING_ANSWER_UNAVAILABLE', 'VERSION_CONFLICT', 'NOT_FOUND', 'REQUEST_TASK_INACTIVE', 'HARNESS_REQUEST_ABANDONED', 'ANSWER_INTENT_CONFLICT'].includes(code ?? '')) {
        // The original key may still have been accepted before this definite retry rejection.
        notify({ pending: { key: original.key } })
        notice = translate("原交卷无法重试。请核对或放弃原提交。")
      } else notice = translate("提交结果未知，请核对原请求。")
      return false
    } finally {
      if (entries.get(slot) === entry) notify({ busy: false, notice })
    }
  }
  return { busy: state.busy, pending: state.pending?.key, canRetry: !!state.pending?.payload && options.canRetry?.() !== false, notice: state.notice,
    submit: (payload: SubmissionRequest) => execute('submit', payload), check: () => execute('check'), retry: () => execute('retry'), abandon: () => execute('abandon') }
}

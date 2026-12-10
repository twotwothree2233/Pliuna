import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import type { HostRequest } from '../../shared/types'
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
  onAccepted?: (key: string, sameDraft: boolean, receipt: Receipt) => void
  explain?: (error: unknown) => string
}
type State = { pending?: Pending; busy: boolean; notice: string }
type Entry = { epoch: string; state: State; listeners: Set<() => void>; draft?: string; version: number;
  deferred?: { original: AcceptedDraft; receipt: Receipt }; recipients: Set<(original: AcceptedDraft, receipt: Receipt) => boolean> }
const empty: State = { busy: false, notice: '' }
const entries = new Map<string, Entry>()
let workspace: { generation: string; epoch: string } | undefined
const storage = () => window.pliuna.transport === 'web' ? sessionStorage : localStorage
export const submissionStorageKey = (generation: string, task: string, scope: string) => `pliuna.learning.submission.v2:${JSON.stringify([generation, task, scope])}`
const readKey = (slot: string) => { try { return storage().getItem(slot) } catch { return null } }
const writeKey = (slot: string, key: string | null) => {
  try { if (key) storage().setItem(slot, key); else storage().removeItem(slot) } catch { /* Keep the in-window identity. */ }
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

export function useLearningSubmission(task: string, scope: string, options: Options = {}) {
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
    const notify = (update: Partial<State>) => {
      entry.state = { ...entry.state, ...update }
      for (const listener of entry.listeners) listener()
    }
    if (mode === 'submit') {
      if (!payload || payload.task_id !== task || payload.expected_epoch !== epoch || entry.state.pending) return false
      const saved = readKey(slot)
      if (saved) { notify({ pending: { key: saved }, notice: '请先核对原提交。' }); return false }
      entry.state = { ...entry.state, pending: { key: payload.request_key, draftVersion: draftVersion(), payload: structuredClone(payload) } }
      writeKey(slot, payload.request_key)
    }
    const original = entry.state.pending
    const sending = mode === 'submit' || mode === 'retry'
    if (!original || (sending && !original.payload)) return false
    const owns = () => entries.get(slot) === entry && entry.state.pending === original
    const release = () => {
      entry.state = { ...entry.state, pending: undefined }
      if (readKey(slot) === original.key) writeKey(slot, null)
    }
    notify({ busy: true, notice: '' })
    let notice = ''
    try {
      const receipt = await hostRequest<Receipt | null>(sending ? original.payload! : {
        type: mode === 'abandon' ? 'host.learning.request.abandon' : 'host.learning.request', task_id: task,
        expected_epoch: epoch, request_key: original.key,
      })
      if (!owns()) return false
      if (receipt?.state === 'abandoned' && receipt.task_id === task && receipt.request_key === original.key) {
        release(); notice = '已放弃原提交。草稿仍可编辑或重新发送。'; return false
      }
      if (!receipt) { notice = '暂未查到原请求。已保留原提交键和草稿，请稍后再核对。'; return false }
      if (!(receipt.task_id === task && (receipt.request_id || receipt.state === 'answer_accepted' && receipt.request_key === original.key && receipt.answer?.answer_id)
        || sending && original.payload?.type === 'answer.submit' && receipt.answer_id)) {
        notice = '回执无法关联到原请求，请继续核对。'; return false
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
      if (mode === 'check' || mode === 'abandon') notice = mode === 'check' ? '暂时无法核对原请求，请连接后重试。' : '暂时无法确认是否已放弃，请再核对原请求。'
      else if (code === 'WORKSPACE_CHANGED') notice = '工作区已变化。请刷新后在原工作区核对。'
      else if (mode === 'submit' && requestDispatch === 'not_dispatched') {
        release(); notice = '未送出。草稿已保留，连接后可重新发送。'
      } else if (mode === 'submit' && code && requestDispatch !== 'unknown') {
        release(); notice = latest.current.explain?.(error) ?? String(error)
      } else notice = '提交结果未知，请核对原请求。'
      return false
    } finally {
      if (entries.get(slot) === entry) notify({ busy: false, notice })
    }
  }
  return { busy: state.busy, pending: state.pending?.key, canRetry: !!state.pending?.payload, notice: state.notice,
    submit: (payload: SubmissionRequest) => execute('submit', payload), check: () => execute('check'), retry: () => execute('retry'), abandon: () => execute('abandon') }
}

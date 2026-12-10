import { useLayoutEffect, useRef, useState } from 'react'
import type { HostRequest } from '../../shared/types'
import { hostRequest } from './ModelSettings'
import { useSubmissionWorkspace } from './submission-workspace'

type SubmissionRequest = Extract<HostRequest, { type: 'request.submit' | 'answer.submit' }>
type Receipt = { task_id?: string; request_key?: string; request_id?: string; answer_id?: string; state?: string; answer?: { answer_id?: string } }
type Pending = { key: string; payload?: SubmissionRequest; draftVersion?: number; onAccepted?: Options['onAccepted'] }
type Options = {
  draft?: string
  isCurrent?: () => boolean
  onAccepted?: (key: string, sameDraft: boolean, receipt: Receipt) => void
  explain?: (error: unknown) => string
}
const storage = () => window.pliuna.transport === 'web' ? sessionStorage : localStorage
export const submissionStorageKey = (workspace: string, task: string, scope: string) => `pliuna.learning.submission.v2:${JSON.stringify([workspace, task, scope])}`
const readKey = (slot: string) => { try { return storage().getItem(slot) } catch { return null } }
const writeKey = (slot: string, key: string | null) => {
  try { if (key) storage().setItem(slot, key); else storage().removeItem(slot) } catch { /* Keep the in-window identity. */ }
}

export function useLearningSubmission(task: string, scope: string, options: Options = {}) {
  const { generation, epoch } = useSubmissionWorkspace()
  const slot = submissionStorageKey(generation, task, scope), context = `${slot}:${epoch}`
  const current = useRef<{ context: string; pending?: Pending; busy: boolean } | null>(null)
  const latest = useRef(options); latest.current = options
  const draftVersion = useRef(0)
  const [state, setState] = useState<{ context: string; pending?: Pending; busy: boolean; notice: string }>({ context, busy: false, notice: '' })
  useLayoutEffect(() => {
    const key = generation && task && readKey(slot)
    const view = { context, busy: false, pending: key ? { key } : undefined }
    current.current = view
    setState({ ...view, notice: '' })
    return () => { current.current = null }
  }, [context, generation, slot, task])
  useLayoutEffect(() => { draftVersion.current++ }, [options.draft])

  async function execute(mode: 'submit' | 'retry' | 'check' | 'abandon', payload?: SubmissionRequest) {
    const view = current.current
    if (!epoch || !generation || !task || !view || view.context !== context || view.busy || latest.current.isCurrent?.() === false) return false
    const notify = (notice: string) => setState({ ...view, notice })
    if (mode === 'submit') {
      if (!payload || payload.task_id !== task || payload.expected_epoch !== epoch || view.pending) return false
      const saved = readKey(slot)
      if (saved) { view.pending = { key: saved }; notify('请先核对原提交。'); return false }
      const key = payload.type === 'answer.submit' ? payload.intent_key : payload.request_key
      view.pending = { key, draftVersion: draftVersion.current, payload: structuredClone(payload), onAccepted: latest.current.onAccepted }
      writeKey(slot, key)
    }
    const original = view.pending
    if (!original || ((mode === 'retry' || mode === 'submit') && !original.payload)) return false
    const owns = () => current.current === view && view.pending === original && latest.current.isCurrent?.() !== false
    const release = () => {
      view.pending = undefined
      if (readKey(slot) === original.key) writeKey(slot, null)
    }
    const sending = mode === 'submit' || mode === 'retry'
    view.busy = true; notify('')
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
      if (!(receipt.task_id === task && (receipt.request_id || receipt.state === 'answer_accepted' && receipt.answer?.answer_id)
        || sending && original.payload?.type === 'answer.submit' && receipt.answer_id)) {
        notice = '回执无法关联到原请求，请继续核对。'; return false
      }
      release()
      const onAccepted = original.onAccepted ?? latest.current.onAccepted
      onAccepted?.(original.key, original.draftVersion === draftVersion.current, receipt)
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
      view.busy = false
      if (current.current === view && latest.current.isCurrent?.() !== false) notify(notice)
    }
  }
  const busy = state.context === context && state.busy
  const pending = state.context === context ? state.pending : undefined
  return { busy, pending: pending?.key, canRetry: !!pending?.payload, notice: state.context === context ? state.notice : '',
    submit: (payload: SubmissionRequest) => execute('submit', payload), check: () => execute('check'), retry: () => execute('retry'), abandon: () => execute('abandon') }
}

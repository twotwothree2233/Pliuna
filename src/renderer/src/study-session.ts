import { translate } from './i18n'
import { useEffect, useRef } from 'react'
import type { HostCapabilities } from '../../shared/types'
import type { BankRequest } from '../../shared/learning-practice'
import { heartbeatMs, idleAfterMs, lateAfterMs, studyTick, type Activity, type StudyRequest, type StudyWrite } from '../../shared/study-home'
import { hostRequest } from './host-request'
import type { AnnotationRequest, NoteRequest } from '../../shared/annotations'

export function studyKey(host: HostCapabilities): StudyWrite {
  return { workspace_generation: host.workspace_generation, expected_epoch: host.runtime_epoch, operation_key: crypto.randomUUID() }
}

export async function studyWrite<Result>(request: (StudyRequest | BankRequest | AnnotationRequest | NoteRequest | import('../../shared/library').LibraryRequest | import('../../shared/library').ProcessRequest | import('../../shared/cards').CardRequest | import('../../shared/card-flow').CardFlowRequest | import('../../shared/mistakes').MistakeRequest | import('../../shared/card-drafts').CardDraftRequest | import('../../shared/types').VersionSelection | Extract<import('../../shared/types').HostRequest, { type: 'host.learning.material.delete' }>) & StudyWrite): Promise<Result> {
  try { return await hostRequest<Result>(request) }
  catch (reason) {
    if (['REVISION_CONFLICT', 'READ_ONLY', 'INVALID_REQUEST', 'SOURCE_STALE', 'STALE_WORKSPACE', 'KEY_REUSED', 'UNDO_EXPIRED', 'NOT_FOUND'].includes((reason as { code: string }).code ?? '')) throw reason
    const status = await hostRequest<{ state: string; receipt?: Result }>({ type: 'host.operation.status', workspace_generation: request.workspace_generation, operation_key: request.operation_key })
    if (status.state === 'confirmed' && status.receipt) return status.receipt
    throw new Error(translate("未能确认写入结果，请刷新后核对。"))
  }
}

export function useStudySession(host: HostCapabilities | undefined, task: string | undefined, activity?: Activity) {
  const activated = useRef(0)
  useEffect(() => {
    const remember = (event: Event) => {
      if (event.isTrusted && event.target instanceof Element && event.target.closest('.shell-grid') && !event.target.closest('.agent')) activated.current = Date.now()
    }
    document.addEventListener('pointerdown', remember, true)
    document.addEventListener('keydown', remember, true)
    return () => {
      document.removeEventListener('pointerdown', remember, true)
      document.removeEventListener('keydown', remember, true)
    }
  }, [])
  useEffect(() => {
    if (!host?.features.some(feature => feature.id === 'host.learning.session' && feature.available) || !task) return
    let running: { activity: Activity; start: number; sequence: number; ready: Promise<string> } | undefined
    let last = 0, timer: ReturnType<typeof setInterval> | undefined
    const visible = () => document.visibilityState === 'visible' && document.hasFocus() && navigator.onLine && !document.querySelector('[role=dialog]')
    function flush(stop: boolean) {
      const session = running
      if (!session || !host) return
      const now = Date.now()
      const { action, active_interval } = studyTick(session.start, last, now, stop || !visible())
      session.start = now
      if (action === 'end') { running = undefined; clearInterval(timer) }
      const sequence = ++session.sequence
      session.ready = session.ready.then(async session_id => {
        if (session_id) await studyWrite({ type: 'host.learning.session', action, ...studyKey(host), session_id, sequence, active_interval })
        return session_id
      }).catch(() => { if (running === session) { running = undefined; clearInterval(timer) } return '' })
    }
    function engage(kind?: Activity) {
      if (!kind || !host || !task || !visible()) return
      const now = Date.now()
      if (running && (running.activity !== kind || now - last >= idleAfterMs || now - running.start > lateAfterMs)) flush(true)
      last = now
      if (running) return
      const ready = studyWrite<{ session_id: string }>({ type: 'host.learning.session', action: 'start', task_id: task, activity: kind, ...studyKey(host) })
        .then(result => result.session_id).catch(() => {
          if (running?.ready === ready) { running = undefined; clearInterval(timer) }
          return ''
        })
      running = { activity: kind, ready, start: now, sequence: 0 }
      timer = setInterval(() => flush(false), heartbeatMs)
    }
    function interaction(event: Event) {
      if (!event.isTrusted || !(event.target instanceof Element)) return
      if (event.target.closest('.agent')) engage('conversation')
      else if (event.target.closest('.shell-main .content') && activity) engage(activity)
      else if (running?.activity === 'conversation') flush(true)
    }
    const stop = () => flush(true)
    const visibility = () => { if (!visible()) stop() }
    const events = ['keydown', 'pointerdown', 'wheel', 'touchstart', 'input']
    if (Date.now() - activated.current < 5000) engage(activity)
    for (const name of events) document.addEventListener(name, interaction, true)
    for (const name of ['blur', 'pagehide', 'offline']) window.addEventListener(name, stop)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      stop()
      for (const name of events) document.removeEventListener(name, interaction, true)
      for (const name of ['blur', 'pagehide', 'offline']) window.removeEventListener(name, stop)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [task, activity, host])
}

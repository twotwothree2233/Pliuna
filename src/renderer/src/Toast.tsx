import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { translate } from './i18n'
import { WorkspaceIcon } from './WorkspaceIcon'

type Notice = {
  message: string
  target?: string
  tone?: 'success' | 'danger' | 'info'
  action?: { label: string; run(): Promise<void>; until?: number }
}
type Entry = Notice & { id: number; busy: boolean; expires: number; remaining?: number }

export function createToastQueue() {
  let nextId = 0
  let paused = false
  let entries: Entry[] = []
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  const listeners = new Set<() => void>()
  function update(items: Entry[]) {
    entries = items
    for (const listener of listeners) listener()
  }
  function clear(id: number) {
    clearTimeout(timers.get(id))
    timers.delete(id)
  }
  function dismiss(id: number) {
    clear(id)
    update(entries.filter(entry => entry.id !== id))
  }
  function schedule(entry: Entry, remaining: number, now: number): Entry {
    clear(entry.id)
    const hold = paused && !!entry.action
    const expires = Math.min(hold ? Infinity : now + remaining, entry.action?.until ?? Infinity)
    if (Number.isFinite(expires)) timers.set(entry.id, setTimeout(() => dismiss(entry.id), expires - now))
    return { ...entry, expires, remaining: hold ? remaining : undefined }
  }
  function pauseActions(value: boolean) {
    if (paused === value) return
    paused = value
    const now = Date.now()
    update(entries.map(entry => {
      if (!entry.action || entry.busy || entry.expires <= now) return entry
      return schedule(entry, entry.remaining ?? entry.expires - now, now)
    }))
  }
  function notify(notice: Notice) {
    if (notice.target) {
      const previous = entries.find(entry => entry.target === notice.target)
      if (previous) dismiss(previous.id)
    }
    const now = Date.now()
    const action = notice.action?.until !== undefined && notice.action.until <= now ? undefined : notice.action
    const id = ++nextId
    if (entries.length === 3) clear(entries[0]!.id)
    const entry = schedule({ ...notice, action, id, busy: false, expires: now }, action ? 5000 : 2600, now)
    update([...entries.slice(-2), entry])
    return () => dismiss(id)
  }
  async function perform(id: number) {
    const entry = entries.find(item => item.id === id)
    if (!entry?.action || entry.busy || paused) return
    if (Date.now() >= entry.expires) return dismiss(id)
    clear(id)
    update(entries.map(item => item.id === id ? { ...item, busy: true } : item))
    try {
      await entry.action.run()
    } catch (reason) {
      if (entries.some(item => item.id === id)) {
        dismiss(id)
        notify({ tone: 'danger', message: reason instanceof Error ? reason.message : String(reason) })
      }
      return
    }
    dismiss(id)
  }
  return {
    notify, perform, dismiss, pauseActions,
    snapshot: () => entries,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    reset() {
      paused = false
      for (const id of timers.keys()) clear(id)
      update([])
    }
  }
}

type Queue = ReturnType<typeof createToastQueue>
const ToastContext = createContext<Queue['notify']>(() => () => {})
export const useToast = () => useContext(ToastContext)

export function useUndoNotice<Change>(scope: string, pending: boolean, apply: (change: Change) => Promise<boolean>) {
  const notify = useToast()
  const latest = useRef({ pending, apply })
  const owner = useMemo(() => ({
    active: true, dismiss: new Map<string, () => void>(), tail: Promise.resolve(), resume: undefined as (() => void) | undefined
  }), [scope, notify])
  useLayoutEffect(() => {
    latest.current = { pending, apply }
    if (!pending) {
      owner.resume?.()
      owner.resume = undefined
    }
  })
  useLayoutEffect(() => {
    owner.active = true
    return () => {
      owner.active = false
      owner.resume?.()
      for (const dismiss of owner.dismiss.values()) dismiss()
      owner.dismiss.clear()
    }
  }, [owner])
  return (target: string, message: string, inverse?: Change, until?: number) => {
    if (!owner.active) return
    owner.dismiss.delete(target)
    const dismiss = notify({ target, message, action: inverse && {
      label: translate('撤销'), until,
      run() {
        const next = owner.tail.then(async () => {
          if (owner.active && latest.current.pending) await new Promise<void>(resolve => { owner.resume = resolve })
          if (!owner.active || owner.dismiss.get(target) !== dismiss) return
          owner.dismiss.delete(target)
          if ((until !== undefined && Date.now() >= until) || !await latest.current.apply(inverse)) {
            throw Error(translate('未能撤销，请刷新核对。'))
          }
          if (owner.active) notify({ message: translate('已撤销') })
        })
        owner.tail = next.catch(() => {})
        return next
      }
    } })
    if (inverse) {
      if (owner.dismiss.size === 3) owner.dismiss.delete(owner.dismiss.keys().next().value!)
      owner.dismiss.set(target, dismiss)
    }
  }
}

export function ToastProvider({ scope, children }: { scope: string; children: ReactNode }) {
  const queue = useMemo(createToastQueue, [scope])
  useLayoutEffect(() => () => queue.reset(), [queue])
  return <ToastContext.Provider value={queue.notify}>
    {children}
    <ToastRegion queue={queue} />
  </ToastContext.Provider>
}

function ToastRegion({ queue }: { queue: Queue }) {
  const entries = useSyncExternalStore(queue.subscribe, queue.snapshot)
  const showing = entries.length > 0
  const [modal, setModal] = useState(false)
  useLayoutEffect(() => {
    if (!showing) return
    const check = () => {
      const blocked = !!document.querySelector('[aria-modal="true"]:not([aria-hidden="true"]), dialog:modal')
      queue.pauseActions(blocked)
      setModal(blocked)
    }
    const observer = new MutationObserver(check)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open', 'aria-modal', 'aria-hidden'] })
    check()
    return () => { observer.disconnect(); queue.pauseActions(false) }
  }, [showing, queue])
  if (!showing) return null
  return createPortal(<div className="pl-toasts">
    {entries.map(({ id, message, tone = 'success', action, busy }) =>
      <div className="pl-toast" key={id} data-tone={tone}>
        <WorkspaceIcon name={tone === 'danger' ? 'warning' : tone === 'info' ? 'info' : 'check'} />
        <span role={tone === 'danger' ? 'alert' : 'status'} aria-atomic="true">{message}</span>
        <div inert={modal}>
          {action && <button disabled={busy} aria-busy={busy} onClick={() => void queue.perform(id)}>
            {busy ? translate('正在处理…') : action.label}
          </button>}
          <button aria-label={translate('关闭通知')} title={translate('关闭通知')} onClick={() => queue.dismiss(id)}>×</button>
        </div>
      </div>)}
  </div>, document.body)
}

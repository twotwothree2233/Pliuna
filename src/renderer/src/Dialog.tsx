import { translate } from './i18n'
import { useEffect, useInsertionEffect, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { fadeDialog } from './dialog-motion'

function dismissOverlay(root: HTMLElement | null) {
  const overlay = root?.firstElementChild
  if (!root || !(overlay instanceof HTMLElement) || !overlay.matches('.overlay')) return
  if (document.body.classList.contains('calm') || matchMedia('(prefers-reduced-motion: reduce)').matches) return
  overlay.setAttribute('aria-hidden', 'true')
  overlay.querySelector('[role=dialog]')?.removeAttribute('role')
  overlay.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'))
  const body = document.body as HTMLElement & { moveBefore?(node: Node, before: Node): void }
  if (body.moveBefore) body.moveBefore(overlay, root)
  else {
    root.before(overlay)
    overlay.getBoundingClientRect()
  }
  fadeDialog(overlay, () => overlay.remove())
}

export function DialogFocus({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null)
  const previous = useRef(document.activeElement as HTMLElement | null)
  useInsertionEffect(() => () => dismissOverlay(root.current), [])
  useEffect(() => {
    const controls = () => [...root.current!.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),summary,a[href],[contenteditable=true],[tabindex="0"]')].filter(el => el.getClientRects().length && !el.closest('[inert],[hidden]') && el.tabIndex >= 0)
    const topmost = () => !document.querySelector('dialog:modal') && root.current === [...document.querySelectorAll('.dialog-root')].at(-1)
    const contain = (event: FocusEvent) => {
      if (!topmost() || root.current?.contains(event.target as Node)) return
      const last = event.relatedTarget
      if (last instanceof HTMLElement && root.current?.contains(last) && controls().includes(last)) last.focus({ preventScroll: true })
      else controls()[0]?.focus({ preventScroll: true })
    }
    const initial = root.current!.querySelector<HTMLElement>('[data-initial-focus]:not(:disabled),input:not(:disabled)') ?? controls()[0]
    initial?.focus()
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !topmost()) return
      const items = controls(), first = items[0], last = items.at(-1)
      if (!first) { event.preventDefault(); return }
      if (event.shiftKey && (document.activeElement === first || !items.includes(document.activeElement as HTMLElement))) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && (document.activeElement === last || !items.includes(document.activeElement as HTMLElement))) { event.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', trap)
    document.addEventListener('focusin', contain)
    return () => {
      document.removeEventListener('keydown', trap)
      document.removeEventListener('focusin', contain)
      const trigger = previous.current
      if (trigger?.isConnected && !trigger.closest('[inert],[hidden]') && trigger.getClientRects().length) trigger.focus({ preventScroll: true })
      else if (document.activeElement === document.body && !document.querySelector('.dialog-root')) {
        document.querySelector<HTMLElement>('#pane-left:not([hidden]) .command-trigger,.shell-tabs .command-trigger')?.focus({ preventScroll: true })
      }
    }
  }, [])
  return createPortal(<div className="dialog-root" ref={root}>{children}</div>, document.body)
}

export function AgentDialog({ title, icon, close, children }: { title: string; icon?: ReactNode; close(): void; children: ReactNode }) {
  return <DialogFocus><div className="overlay" onClick={event => { if (event.target === event.currentTarget) close() }}><section className={icon ? 'modal agent-dialog illustrated-dialog' : 'modal agent-dialog'} role="dialog" aria-modal="true" aria-label={title} onKeyDown={event => {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); close() }
  }}><header className="agent-dialog-heading"><h2>{icon}{title}</h2><button aria-label={translate("关闭弹窗")} onClick={close}>×</button></header><div className="agent-dialog-content">{children}</div></section></div></DialogFocus>
}

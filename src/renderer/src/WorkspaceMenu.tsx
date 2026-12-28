import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { paintBlockSelection } from './annotation-ranges'
import { translate } from './i18n'
import { WorkspaceIcon, type WorkspaceGlyph } from './WorkspaceIcon'
import './workspace-menu.css'

export type MenuAction = {
  label: string; icon?: WorkspaceGlyph; short?: string; hint?: string; disabled?: boolean; danger?: boolean; separator?: boolean
  run?(): void; preview?(): void; checked?: boolean; color?: string; sub?: MenuAction[]; colors?: MenuAction[]
}
type Menu = { title?: string; icon?: WorkspaceGlyph; quick?: MenuAction[]; items?: MenuAction[]; anchor?: Element | null; blocks?: HTMLElement[]; readerSelection?: boolean }
type Trigger = Pick<MouseEvent, 'clientX' | 'clientY' | 'target' | 'currentTarget' | 'preventDefault' | 'stopPropagation'>
type Popup = Menu & { left: number; top: number; target?: Element; parent?: DOMRect; layer?: Element | null }
type MenuHost = { open(event: Trigger, menu: Menu): void; focus: MenuAction; search(text: string): void; query?: string; consumed(): void }
export const MenuContext = createContext<MenuHost | null>(null)
export const useWorkspaceMenu = () => useContext(MenuContext)
export const nativeMenu = 'input,textarea,select,[contenteditable=true],[role=dialog],[popover],.shell-scrim'

export function usePopup(resetKey: string, clearPreview: () => void) {
  const [popup, setPopup] = useState<Popup>()
  const serial = useRef(0)
  function close() { setPopup(undefined); clearPreview() }
  function open(event: Trigger, menu: Menu) {
    if (!(event.target instanceof Element) || (event.target.closest(nativeMenu) && !menu.readerSelection)) return
    event.preventDefault(); event.stopPropagation()
    clearPreview(); serial.current++
    const rect = event.currentTarget instanceof Element ? event.currentTarget.getBoundingClientRect() : undefined
    const keyboard = !event.clientX && !event.clientY && rect
    setPopup({ ...menu, layer: event.target.closest('.overlay'), left: keyboard ? keyboard.left : event.clientX + 2, top: keyboard ? keyboard.bottom : event.clientY + 2,
      target: menu.anchor !== undefined ? menu.anchor ?? undefined : menu.title && event.currentTarget instanceof Element ? event.currentTarget : undefined })
  }
  useEffect(() => { if (popup) close() }, [resetKey])
  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !(event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey)) return
      const target = document.activeElement === document.body ? document.querySelector('.app.shell') : document.activeElement
      if (!target || target.closest(nativeMenu)) return
      const rect = target.getBoundingClientRect()
      if (!target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 24, clientY: rect.top + 24 }))) event.preventDefault()
    }
    window.addEventListener('keydown', keyboard)
    return () => window.removeEventListener('keydown', keyboard)
  }, [])
  return { open, menu: popup && createPortal(<MenuPanel key={serial.current} popup={popup} close={close} clearPreview={clearPreview} />, popup.layer ?? document.body) }
}

function MenuPanel({ popup, close, clearPreview, back }: { popup: Popup; close(): void; clearPreview(): void; back?(): void }) {
  const root = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null)
  const highlightBox = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState(''), [selected, select] = useState<MenuAction>(), [submenu, setSubmenu] = useState<Popup>()
  const match = (item: MenuAction): boolean => !query || `${item.label} ${item.short ?? ''} ${item.hint ?? ''}`.toLowerCase().includes(query.toLowerCase()) || !!item.sub?.some(match)
  const quick = popup.quick?.filter(match) ?? [], items = popup.items?.filter(match) ?? []
  const rows = [...quick, ...items.flatMap(item => item.colors ?? [item])].filter(item => !item.disabled)
  const active = selected && rows.includes(selected) ? selected : query ? rows[0] : undefined
  useLayoutEffect(() => {
    const box = highlightBox.current!
    const item = active && box.parentElement?.querySelector<HTMLElement>(`[data-row="${rows.indexOf(active)}"]`)
    if (!item || item.classList.contains('cm-color')) { box.style.opacity = '0'; return }
    if (box.style.opacity !== '1') box.style.transition = 'none'
    box.style.transform = `translate(${item.offsetLeft}px, ${item.offsetTop}px)`
    box.style.width = `${item.offsetWidth}px`; box.style.height = `${item.offsetHeight}px`
    box.dataset.danger = String(!!active?.danger)
    if (box.style.transition) { void box.offsetWidth; box.style.transition = '' }
    box.style.opacity = '1'
  }, [active, query])
  useLayoutEffect(() => {
    const panel = root.current!
    const { left, top, parent } = popup
    const flip = left + panel.offsetWidth > innerWidth - 8
    panel.style.left = `${Math.max(8, flip ? (parent ? parent.left - 4 : left) - panel.offsetWidth : left)}px`
    panel.style.top = `${Math.max(8, Math.min(top, innerHeight - panel.offsetHeight - 8))}px`
    panel.style.transformOrigin = `${flip ? 'right' : 'left'} ${top + panel.offsetHeight > innerHeight ? 'bottom' : 'top'}`
  }, [popup, query])
  useLayoutEffect(() => {
    if (back) return
    const previous = document.activeElement
    if (document.getSelection()?.isCollapsed) input.current?.focus({ preventScroll: true })
    popup.target?.classList.add('cm-target')
    const clearSelection = popup.blocks && paintBlockSelection(popup.blocks)
    const outside = (event: Event) => { if (!root.current?.contains(event.target as Node)) close() }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('wheel', outside, true)
    window.addEventListener('touchmove', outside, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      popup.target?.classList.remove('cm-target')
      clearSelection?.()
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('wheel', outside, true)
      window.removeEventListener('touchmove', outside, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
      if (root.current?.contains(document.activeElement) && previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [])
  function highlight(item?: MenuAction) {
    select(item); setSubmenu(undefined)
    if (item?.preview) item.preview(); else clearPreview()
  }
  function expand(item: MenuAction, row: HTMLElement) {
    if (!item.sub) return
    const parent = row.getBoundingClientRect()
    setSubmenu({ items: item.sub, parent, left: parent.right + 4, top: parent.top - 5 })
  }
  function run(item: MenuAction, row: HTMLElement) {
    if (item.sub) return expand(item, row)
    close(); item.run?.()
  }
  useEffect(() => {
    if (submenu) return
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
      const key = event.key
      const index = active ? rows.indexOf(active) : -1
      const row = (item: MenuAction) => root.current?.querySelector<HTMLElement>(`[data-row="${rows.indexOf(item)}"]`)
      event.stopPropagation()
      if (key === 'Escape' || key === 'ArrowLeft' && back) {
        if (query) { setQuery(''); highlight() } else (back ?? close)()
      } else if (key === 'ArrowRight' && active?.sub) expand(active, row(active)!)
      else if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(key)) {
        const backwards = key === 'ArrowUp' || key === 'ArrowLeft'
        const next = backwards ? rows[index <= 0 ? rows.length - 1 : index - 1] : rows[(index + 1) % rows.length]
        if (event.target instanceof HTMLButtonElement && next) row(next)?.focus({ preventScroll: true })
        highlight(next); if (next) row(next)?.scrollIntoView({ block: 'nearest' })
      } else if (key === 'Enter' || key === ' ' && !query) {
        const target = event.target
        if (target instanceof HTMLButtonElement && root.current?.contains(target) && target.matches('[role=menuitem][data-row]')) {
          const focused = rows[Number(target.dataset.row)]
          if (focused) run(focused, target)
        } else if (active) run(active, row(active)!)
      } else if (key !== 'Tab') {
        if (event.target === input.current || back) return
        if (key.length === 1) setQuery(query + key)
        else if (key === 'Backspace') setQuery(query.slice(0, -1))
        else return
      }
      event.preventDefault()
    }
    window.addEventListener('keydown', keydown, true)
    return () => window.removeEventListener('keydown', keydown, true)
  })
  function button(item: MenuAction, kind: 'quick' | 'row' | 'color') {
    const label = item.short ?? item.label
    return <button key={`${item.label}:${rows.indexOf(item)}`} type="button" tabIndex={-1} role="menuitem" data-row={rows.indexOf(item)} disabled={item.disabled}
      className={`cm-${kind}`} aria-label={item.label} title={item.label} aria-haspopup={item.sub ? 'menu' : undefined}
      data-danger={item.danger} data-selected={item === active} data-checked={item.checked}
      style={kind === 'color' ? { background: item.color, color: item.color } : undefined}
      onMouseEnter={event => { highlight(item); expand(item, event.currentTarget) }} onClick={event => run(item, event.currentTarget)}>
      {kind !== 'color' && <>{item.icon ? <WorkspaceIcon name={item.icon} /> : item.checked !== undefined && <b>{item.checked && '✓'}</b>}
        <span>{label}</span>{item.hint && <kbd>{item.hint}</kbd>}{item.sub && <WorkspaceIcon name="chevron" />}</>}
    </button>
  }
  return <div ref={root} className="cmenu" role="menu" aria-label={popup.title ?? translate('快捷菜单')} onMouseDown={event => event.preventDefault()} onContextMenu={event => event.preventDefault()}>
    <div className="cm-scroll" onScroll={() => setSubmenu(undefined)}>
      <div ref={highlightBox} className="cm-highlight" />
      {popup.title && <div className="cm-head"><WorkspaceIcon name={popup.icon ?? 'doc'} /><span>{popup.title}</span></div>}
      {!back && <input ref={input} className="cm-filter" aria-label={translate('筛选操作')} value={query} onChange={event => { highlight(); setQuery(event.target.value) }} />}
      {!!quick.length && <div className="cm-quickbar">{quick.map(item => button(item, 'quick'))}</div>}
      {items.map((item, index) => <div key={`${item.label}:${index}`} className={!query && item.separator ? 'cm-divider' : undefined}>
        {item.colors ? <div className="cm-colors"><small>{item.label}</small>{item.colors.map(color => button(color, 'color'))}</div> : button(item, 'row')}
      </div>)}
      {!items.length && !quick.length && <div className="cm-foot">{translate('没有匹配的操作')}</div>}
      {!back && <div className="cm-foot"><span><kbd>↑↓</kbd>{translate('选择')}</span><span><kbd>↵</kbd>{translate('执行')}</span>{translate('直接打字可筛选')}</div>}
    </div>
    {submenu && <MenuPanel key={submenu.top} popup={submenu} close={close} clearPreview={clearPreview} back={() => { clearPreview(); setSubmenu(undefined) }} />}
  </div>
}

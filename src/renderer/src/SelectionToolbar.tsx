import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { Anchor } from '../../shared/annotations'
import type { LearningMaterialFocus } from '../../shared/learning-presentation'
import type { HighlightActions } from './AnnotationPanel'
import { translate } from './i18n'
import { WorkspaceIcon } from './WorkspaceIcon'

type Passage = { anchor: Anchor; focus: LearningMaterialFocus; label: string; text: string }
type Props = {
  article: RefObject<HTMLElement | null>
  highlight: RefObject<HighlightActions | null>
  read(): Passage | undefined
  ask?(passage: Passage): void
  cards?(anchor: Anchor): void
}

export function SelectionToolbar({ article, highlight, read, ask, cards }: Props) {
  const bar = useRef<HTMLDivElement>(null)
  const [passage, setPassage] = useState<Passage>()
  useEffect(() => {
    const root = article.current
    if (!root) return
    const close = () => setPassage(undefined)
    const update = () => setPassage(document.querySelector('[role=menu]') ? undefined : read())
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.ctrlKey || event.metaKey || event.shiftKey ||
        (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable]:not([contenteditable=false]),[role=textbox],[role=menu]'))) return
      if (event.key !== 'Escape' && event.code !== 'KeyH') return
      const selected = read()
      if (!selected || document.querySelector('[role=menu]')) return
      if (event.code === 'KeyH') {
        const actions = highlight.current
        if (!actions) return
        const apply = actions.reanchor ?? actions.create
        apply(selected.anchor)
      }
      event.preventDefault()
      close()
      document.getSelection()?.removeAllRanges()
    }
    document.addEventListener('selectionchange', update)
    document.addEventListener('keydown', keydown)
    document.addEventListener('contextmenu', close, true)
    root.addEventListener('dragstart', close)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('selectionchange', update)
      document.removeEventListener('keydown', keydown)
      document.removeEventListener('contextmenu', close, true)
      root.removeEventListener('dragstart', close)
      window.removeEventListener('resize', close)
    }
  }, [article, highlight, read])

  useLayoutEffect(() => {
    const node = bar.current
    const area = article.current?.closest('.learning-scroll')
    if (!node || !area) return
    const place = () => {
      const selection = document.getSelection()
      if (!selection?.rangeCount || selection.isCollapsed) return setPassage(undefined)
      const selected = selection.getRangeAt(0).getBoundingClientRect()
      const bounds = area.getBoundingClientRect()
      const start = Math.max(0, bounds.left) + 8, end = Math.min(innerWidth, bounds.right) - 8
      const top = Math.max(0, bounds.top) + 8
      const bottom = Math.min(innerHeight, bounds.bottom, area.querySelector('.study-sections')?.getBoundingClientRect().top ?? Infinity) - 8
      node.hidden = false
      node.style.maxWidth = `${Math.max(0, end - start)}px`
      const { width, height } = node.getBoundingClientRect()
      const above = selected.top - height - 8
      const position = above >= top ? above : selected.bottom + 8
      node.hidden = selected.bottom < top || selected.top > bottom || position + height > bottom || width > end - start
      node.style.top = `${position}px`
      node.style.left = `${Math.max(start, Math.min(end - width, (selected.left + selected.right - width) / 2))}px`
    }
    place()
    area.addEventListener('scroll', place, true)
    return () => area.removeEventListener('scroll', place, true)
  }, [article, passage])

  const actions = highlight.current
  if (!passage || !(ask || actions || cards)) return null
  function applyToSelection(run: (selected: Passage) => void) {
    const selected = read()
    setPassage(undefined)
    if (!selected || JSON.stringify(selected.anchor) !== JSON.stringify(passage?.anchor)) return
    document.getSelection()?.removeAllRanges()
    run(selected)
  }
  return createPortal(<div ref={bar} className="selection-toolbar" role="group" aria-label={translate('划词工具栏')}
    onMouseDown={event => event.preventDefault()}>
    {ask && <button onClick={() => applyToSelection(ask)}><WorkspaceIcon name="chat" />{translate('追问')}</button>}
    {actions && <button aria-keyshortcuts="H Alt+H" onClick={() => applyToSelection(({ anchor }) => {
      const current = highlight.current
      if (current) (current.reanchor ?? current.create)(anchor)
    })}><WorkspaceIcon name="edit" />{translate(actions.reanchor ? '确认新位置' : '高亮')}</button>}
    {cards && <button onClick={() => applyToSelection(({ anchor }) => cards(anchor))}><WorkspaceIcon name="cards" />{translate('制卡')}</button>}
  </div>, document.body)
}

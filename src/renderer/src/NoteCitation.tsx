import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { NoteDestination, NoteExcerpt, NoteLocation } from '../../shared/annotations'
import { noteLocation } from '../../shared/note-citations'
import { renderContentMarkup } from '../../shared/formatted-content'
import { AgentDialog } from './Dialog'
import { hostRequest } from './host-request'
import { translate } from './i18n'
import { MaterialBinaryPreview } from './MaterialBinaryPreview'
import { WorkspaceIcon } from './WorkspaceIcon'

type Lesson = Extract<NoteDestination, { kind: 'lesson' }>
type Resource = Extract<NoteDestination, { kind: 'resource' }>
type Props = { task: string; epoch: string; location: NoteLocation; jump?(target: Lesson): void; close(): void }

export function rememberCitation(button: HTMLButtonElement) {
  const editor = button.closest('.cm-editor')?.querySelector<HTMLElement>('.cm-content')
  const scroll = ['.notebook-scroll', '.cm-scroller', '.agent-dialog-content'].flatMap(selector => {
    const element = button.closest<HTMLElement>(selector)
    return element ? [{ element, top: element.scrollTop, left: element.scrollLeft }] : []
  })
  return () => {
    const target = editor ?? button
    if (!target.isConnected || !target.getClientRects().length) return
    target.focus({ preventScroll: true })
    for (const { element, top, left } of scroll) element.scrollTo({ top, left, behavior: 'instant' })
  }
}

type Preview = { button: HTMLButtonElement; location: NoteLocation; excerpt?: NoteExcerpt | null }

export function NoteCitationPreview({ task, epoch }: Pick<Props, 'task' | 'epoch'>) {
  const [preview, setPreview] = useState<Preview>()
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  useEffect(() => {
    let timer: number | undefined
    let anchor: HTMLButtonElement | undefined
    function hide() {
      window.clearTimeout(timer)
      anchor = undefined
      setPreview(undefined)
    }
    function show(event: PointerEvent | FocusEvent) {
      if (event instanceof PointerEvent && event.pointerType === 'touch') return
      const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-note-source]') : null
      if (!button || button === anchor || (event.type === 'focusin' && !button.matches(':focus-visible'))) return
      const location = noteLocation(button.dataset.noteSource ?? '')
      if (!location) return
      hide()
      anchor = button
      timer = window.setTimeout(() => {
        if (!button.getClientRects().length) return hide()
        const current = { button, location }
        setPreview(current)
        void hostRequest<NoteExcerpt>({ type: 'host.learning.note.assist', action: 'preview', task_id: task,
          expected_epoch: epoch, request_id: crypto.randomUUID(), ref: location }).catch(() => null).then(excerpt => {
          setPreview(previous => previous !== current ? previous : button.isConnected ? { ...current, excerpt } : undefined)
        })
      }, 260)
    }
    function leave(event: PointerEvent | FocusEvent) {
      if (anchor && event.target === anchor && !(event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget))) hide()
    }
    function scroll() {
      if (anchor && (panel.current || !anchor.matches(':hover,:focus-visible'))) hide()
    }
    const controller = new AbortController()
    const options = { capture: true, signal: controller.signal }
    document.addEventListener('pointerover', show, options)
    document.addEventListener('pointerout', leave, options)
    document.addEventListener('focusin', show, options)
    document.addEventListener('focusout', leave, options)
    document.addEventListener('keydown', event => { if (event.key === 'Escape') hide() }, options)
    document.addEventListener('scroll', scroll, options)
    window.addEventListener('resize', hide, options)
    window.addEventListener('blur', hide, { signal: controller.signal })
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [task, epoch])
  useLayoutEffect(() => {
    const node = panel.current
    if (!preview || !node) return
    const { button } = preview
    const rect = button.getBoundingClientRect()
    const above = rect.top - 16, below = innerHeight - rect.bottom - 16
    const up = below < node.offsetHeight && above > below
    node.style.maxHeight = `${Math.max(0, up ? above : below)}px`
    node.style.top = `${up ? rect.top - node.offsetHeight - 8 : rect.bottom + 8}px`
    node.style.left = `${Math.max(8, Math.min(innerWidth - node.offsetWidth - 8, rect.left + (rect.width - node.offsetWidth) / 2))}px`
    button.setAttribute('aria-describedby', id)
    return () => button.removeAttribute('aria-describedby')
  }, [preview, id])
  if (!preview) return null
  const { excerpt, location } = preview
  return createPortal(<div className="note-citation-preview" role="tooltip" id={id} ref={panel} aria-label={translate('引用预览')}>
    {excerpt ? <>
      <header><WorkspaceIcon name={location.kind === 'lesson' ? 'book' : 'folder'} /><strong>{excerpt.title}</strong>
        {location.kind === 'resource' && <small>{translate('第 {0} 页', location.part)} · {translate('第 {0} 行', location.line ?? 1)}</small>}
      </header>
      <div className="formatted-content" dangerouslySetInnerHTML={{ __html: renderContentMarkup(excerpt.text) }} />
    </> : excerpt === null ? translate('引用来源已不可用。') : translate('正在读取引用…')}
  </div>, document.body)
}

export function NoteCitation({ task, epoch, location, jump, close }: Props) {
  const [source, setSource] = useState<Resource | NoteExcerpt | null>()
  const hit = useRef<HTMLDivElement>(null)
  const center = () => hit.current?.scrollIntoView({ block: 'center' })
  useLayoutEffect(() => { if (source && 'page' in source && !source.pdfBytes) center() }, [source])
  useEffect(() => {
    let live = true
    void hostRequest<NoteDestination | NoteExcerpt>({ type: 'host.learning.note.assist', action: location.kind === 'lesson' && !jump ? 'preview' : 'locate', task_id: task,
      expected_epoch: epoch, request_id: crypto.randomUUID(), ref: location }).then(target => {
      if (!live) return
      if ('kind' in target && target.kind === 'lesson') jump?.(target)
      else setSource(target)
    }).catch(() => { if (live) setSource(null) })
    return () => { live = false }
  }, [task, epoch, location])
  if (source === undefined && location.kind === 'lesson' && jump) return null
  return <AgentDialog title={source?.title ?? translate('引用原文')} icon={<WorkspaceIcon name={location.kind === 'lesson' ? 'book' : 'folder'} />} close={close}>
    <button className="note-citation-back" type="button" onClick={close}><WorkspaceIcon name="chevron" />{translate('返回笔记')}</button>
    {!source ? <p role="status">{source === null ? translate('引用来源已不可用。') : translate('正在读取引用…')}</p> : !('page' in source) ?
      <div className="formatted-content note-citation-reader" dangerouslySetInnerHTML={{ __html: renderContentMarkup(source.text) }} /> : <div className="note-citation-reader">
      <button type="button" className="note-citation-position" onClick={center}>{translate('第 {0} 页', source.page)} · {translate('第 {0} 行', source.line)}</button>
      {source.before && <div className="formatted-content" dangerouslySetInnerHTML={{ __html: renderContentMarkup(source.before) }} />}
      <div ref={hit} className="formatted-content note-citation-hit" dangerouslySetInnerHTML={{ __html: renderContentMarkup(source.text) }} />
      {source.after && <div className="formatted-content" dangerouslySetInnerHTML={{ __html: renderContentMarkup(source.after) }} />}
      {source.pdfBytes && <MaterialBinaryPreview taskId={task} resourceId={location.id} library name={source.title} mime="application/pdf"
        byteLength={source.pdfBytes} initialPage={source.page} expectedVersion={location.version} />}
    </div>}
  </AgentDialog>
}

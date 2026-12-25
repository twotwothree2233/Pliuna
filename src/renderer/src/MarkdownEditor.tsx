import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { Compartment, EditorState, Facet, StateEffect, StateField, type Range } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, keymap, placeholder } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, redoDepth, undoDepth } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { syntaxTree } from '@codemirror/language'
import { GFM, type MarkdownConfig } from '@lezer/markdown'
import { renderContentMarkup, renderInlineContentMarkup } from '../../shared/formatted-content'
import { noteLocation } from '../../shared/note-citations'
import { formatGroups, formatKeys } from './markdown-format'
import { desktopPlatform } from './desktop-platform'
import { translate } from './i18n'
import type { HostCapabilities } from '../../shared/types'
import { imageTypes, hydrateImages, uploadImages } from './note-images'
import { insertTable, NoteTable } from './note-table'
import { imageReference, NoteImage } from './note-image-widget'
import { useNoteAssistant } from './NoteAssistant'
import './markdown-editor.css'

const math: MarkdownConfig = {
  defineNodes: ['NoteMath'],
  parseInline: [{
    name: 'NoteMath', before: 'Escape',
    parse(context, next, start) {
      if (next !== 36 && next !== 92) return -1
      const pair = context.slice(start, start + 2)
      const close = pair === '\\(' ? '\\)' : pair === '\\[' ? '\\]' : pair === '$$' ? '$$' : next === 36 ? '$' : ''
      if (!close) return -1
      const body = start + close.length
      for (let pos = body; pos <= context.end - close.length; pos++) {
        if (context.slice(pos, pos + close.length) === close) {
          if (pos === body) return -1
          return context.addElement(context.elt('NoteMath', start, pos + close.length))
        }
        if (context.char(pos) === 92) pos++
      }
      return -1
    }
  }]
}

const noteTask = Facet.define<string, string>({ combine: values => values[0]! })

class Rendered extends WidgetType {
  constructor(readonly source: string, readonly block: boolean) { super() }
  eq(other: Rendered) { return this.source === other.source && this.block === other.block }
  toDOM(view: EditorView) {
    const element = document.createElement(this.block ? 'div' : 'span')
    element.className = this.block ? 'formatted-content note-markdown' : 'learning-inline'
    element.innerHTML = (this.block ? renderContentMarkup : renderInlineContentMarkup)(this.source, { noteImages: true })
    hydrateImages(element, view.state.facet(noteTask), () => view.requestMeasure())
    element.onmousedown = event => {
      if (event.target instanceof Element && event.target.closest('[data-note-source]')) { event.preventDefault(); return }
      if (event.button !== 0 || view.state.readOnly) return
      event.preventDefault()
      const start = view.posAtDOM(element)
      view.dispatch({ selection: { anchor: start + 1 }, scrollIntoView: true })
      view.focus()
    }
    return element
  }
}

const focus = StateEffect.define<boolean>()
const focused = StateField.define({
  create: () => false,
  update(previous, transaction) {
    return transaction.effects.find(effect => effect.is(focus))?.value ?? previous
  }
})
const tags = new Map([['StrongEmphasis', 'strong'], ['Emphasis', 'em'], ['InlineCode', 'code'], ['Strikethrough', 's']])

function typeset(state: EditorState) {
  const ranges: Range<Decoration>[] = []
  const cursor = state.selection.main
  if (!cursor.empty && !state.field(focused)) ranges.push(Decoration.mark({ class: 'md-inactive-selection' }).range(cursor.from, cursor.to))
  const active = (start: number, end: number, inline = false) => state.field(focused) &&
    (inline ? cursor.from < end : cursor.from <= end) && cursor.to >= start
  const lineStyle = (pos: number, style: string) => ranges.push(Decoration.line({ class: style }).range(state.doc.lineAt(pos).from))
  function delimiter(from: number, to: number, visible: boolean) {
    const style = visible ? Decoration.mark({ class: 'md-marker' }) : Decoration.replace({})
    ranges.push(style.range(from, to))
  }
  syntaxTree(state).iterate({ enter(node) {
    const { name, from, to } = node
    const parent = node.node.parent
    if (name === 'Link') {
      const url = node.node.getChild('URL')
      if (url && noteLocation(state.sliceDoc(url.from, url.to))) {
        ranges.push(Decoration.replace({ widget: new Rendered(state.sliceDoc(from, to), false) }).range(from, to))
        return false
      }
    }
    const image = name === 'Image' && imageReference(state.sliceDoc(from, to))
    if (image || name === 'Table' || name === 'FencedCode' || name === 'NoteMath' || name === 'HorizontalRule') {
      const source = state.sliceDoc(from, to)
      const block = state.doc.lineAt(from).from === from && state.doc.lineAt(to).to === to &&
        (name !== 'NoteMath' || source.startsWith('$$') || source.startsWith('\\['))
      const atEdge = cursor.empty && (cursor.from === from || cursor.from === to)
      if (image || name === 'Table' && atEdge || !active(from, to, !block)) {
        const widget = image ? new NoteImage(source, state.facet(noteTask), block) :
          name === 'Table' && block ? new NoteTable(source, state.facet(noteTask)) : new Rendered(source, block)
        ranges.push(Decoration.replace({ widget, block }).range(from, to))
      } else if (block) {
        for (let pos = from; pos <= to; pos = state.doc.lineAt(pos).to + 1) lineStyle(pos, 'md-source')
      }
      return false
    }
    const tagName = tags.get(name)
    if (tagName) ranges.push(Decoration.mark({ tagName }).range(from, to))
    if (name.startsWith('ATXHeading')) lineStyle(from, `md-heading md-h${name.at(-1)}`)
    if (name === 'Link') ranges.push(Decoration.mark({ class: 'md-link' }).range(from, to))
    if (name === 'QuoteMark' || name === 'ListMark' && parent?.parent?.name === 'BulletList') {
      const line = state.doc.lineAt(from)
      lineStyle(from, name === 'QuoteMark' ? 'md-quote' : 'md-bullet')
      delimiter(from, to, active(line.from, line.to))
    }
    if (!parent) return
    if (name === 'HeaderMark' || tags.has(parent.name) && name.endsWith('Mark') || parent.name === 'Link' && ['LinkMark', 'URL', 'LinkTitle'].includes(name)) {
      const end = name === 'HeaderMark' && from === parent.from && state.sliceDoc(to, to + 1) === ' ' ? to + 1 : to
      delimiter(from, end, active(parent.from, parent.to, name !== 'HeaderMark'))
    }
  } })
  return Decoration.set(ranges, true)
}

const layout = StateField.define({
  create: typeset,
  update(previous, transaction) {
    const { state, startState } = transaction
    return transaction.docChanged || transaction.selection || state.field(focused) !== startState.field(focused) ||
      syntaxTree(state) !== syntaxTree(startState) ? typeset(state) : previous
  },
  provide: field => EditorView.decorations.from(field)
})

const permission = new Compartment()
const access = (readOnly: boolean) => [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]

type Props = {
  task: string; capabilities: HostCapabilities; quote?: string; onBusy(value: boolean): void
  ref?: Ref<{ focus(): void }>; value: string; label: string; hint: string; readOnly: boolean
  onChange(value: string): void; onEnter?(): void
}

const icons: Record<string, string> = {
  bold: 'M5 3h5a3 3 0 0 1 0 6H5zm0 6h6a3 3 0 0 1 0 6H5z',
  italic: 'M8 3h6M4 15h6M11 3 7 15',
  strike: 'M13 5C12 2 5 2 5 6q0 1 1 1.5M3 9h12m-4 1.5C18 15 6 17 5 13',
  code: 'M5 5 1 9l4 4m8-8 4 4-4 4M10.5 3l-3 12',
  quote: 'M3 5h4v5H3zM7 10q0 3-3 4m7-9h4v5h-4zm4 5q0 3-3 4',
  bullet: 'M3 4h.5M3 9h.5M3 14h.5M7 4h9M7 9h9M7 14h9',
  ordered: 'M2 4l1.5-1v4M2 11q3-2 2 1l-2 3h3M8 5h8M8 13h8',
  link: 'M7 6l2-2a3.6 3.6 0 0 1 5 5l-2 2M6 7 4 9a3.6 3.6 0 0 0 5 5l2-2M7 11l4-4',
  math: 'M14 6V3H4l6 6-6 6h10v-3',
  fence: 'M2 3h14v12H2zM5 7l2 2-2 2m5 0h3',
  undo: 'M6 3 2 7l4 4M2 7h9a4 4 0 0 1 0 8H8',
  redo: 'M12 3l4 4-4 4m4-4H7a4 4 0 0 0 0 8h3'
}

function keyHint(key: string) {
  const mac = desktopPlatform() === 'darwin'
  return key.split('-').map(part => part === 'Mod' ? mac ? '⌘' : 'Ctrl' :
    mac && part === 'Shift' ? '⇧' : mac && part === 'Alt' ? '⌥' : part.length === 1 ? part.toUpperCase() : part).join(mac ? '' : '+')
}

function formatStatus(state: EditorState) {
  const active = formatGroups.flat().filter(tool => tool.active?.(state)).map(tool => tool.id)
  if (undoDepth(state)) active.push('undo')
  if (redoDepth(state)) active.push('redo')
  return active.join(' ')
}

export function MarkdownEditor({ ref, value, label, hint, readOnly, onChange, onEnter, task, capabilities, quote = '', onBusy }: Props) {
  const host = useRef<HTMLDivElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState('')
  const editor = useRef<EditorView | null>(null)
  const [status, setStatus] = useState('')
  const [selected, setSelected] = useState(false)
  const [uploading, setUploading] = useState(false)
  const assistant = useNoteAssistant({ editor, task, quote, selected, empty: !value.trim(), disabled: readOnly || uploading, onBusy })
  const active = status.split(' ')
  const locked = readOnly || uploading || assistant.running
  async function insertImages(files: File[], position?: number) {
    const view = editor.current
    if (!view || locked || !files.length) return
    const { from, to } = view.state.selection.main
    const start = position ?? from
    const doc = view.state.doc
    setUploading(true)
    onBusy(true)
    setError('')
    try {
      const images = await uploadImages(files, task, capabilities)
      if (editor.current !== view || doc !== view.state.doc) return
      const insert = (doc.lineAt(start).from === start ? '' : '\n') + images + '\n'
      view.dispatch({ changes: { from: start, to: position ?? to, insert }, selection: { anchor: start + insert.length }, scrollIntoView: true, userEvent: 'input.image' })
      requestAnimationFrame(() => { if (editor.current === view) view.focus() })
    } catch (reason) {
      setError(reason instanceof Error && !(reason instanceof DOMException) ? reason.message : translate('图片上传失败，请检查图片文件'))
    } finally { if (editor.current === view) { setUploading(false); onBusy(false) } }
  }
  useImperativeHandle(ref, () => ({ focus: () => editor.current?.focus() }), [])
  useLayoutEffect(() => {
    const view = new EditorView({
      parent: host.current!, doc: value,
      extensions: [
        noteTask.of(task), permission.of(access(locked)), EditorView.lineWrapping, placeholder(hint), history(),
        EditorView.contentAttributes.of({ 'aria-label': label, 'data-initial-focus': '', tabindex: '0' }),
        markdown({ extensions: [GFM, math], completeHTMLTags: false, pasteURLAsLink: false }),
        keymap.of([{ key: 'Mod-Alt-t', run: insertTable }, ...formatKeys, ...defaultKeymap, ...historyKeymap]),
        focused, EditorView.focusChangeEffect.of((_, hasFocus) => focus.of(hasFocus)), layout,
        EditorView.updateListener.of(update => {
          if (update.docChanged) onChange(update.state.doc.toString())
          if (update.docChanged || update.selectionSet) setStatus(formatStatus(update.state))
          if (update.selectionSet || update.docChanged) setSelected(!update.state.selection.main.empty)
        })
      ]
    })
    editor.current = view
    setStatus(formatStatus(view.state))
    if (!readOnly) view.focus()
    return () => { editor.current = null; view.destroy(); onBusy(false) }
  }, [label, hint, onChange, task, onBusy])
  useLayoutEffect(() => {
    const view = editor.current!
    if (view.state.readOnly !== locked) view.dispatch({ effects: permission.reconfigure(access(locked)) })
    if (view.state.doc.toString() !== value) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } })
  }, [locked, value])
  return <div className="markdown-editor" data-assistant={assistant.open} data-dragging={dragging} aria-busy={uploading || assistant.running}
    onPasteCapture={event => {
      const files = Array.from(event.clipboardData.files)
      if (!files.length) return
      event.preventDefault(); event.stopPropagation()
      void insertImages(files)
    }} onDragOverCapture={event => {
      if (!event.dataTransfer.types.includes('Files')) return
      event.preventDefault(); event.stopPropagation()
      event.dataTransfer.dropEffect = locked ? 'none' : 'copy'
      setDragging(!locked)
    }} onDragLeave={event => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false)
    }} onDropCapture={event => {
      if (!event.dataTransfer.files.length) return
      event.preventDefault(); event.stopPropagation(); setDragging(false)
      const position = editor.current?.posAtCoords({ x: event.clientX, y: event.clientY })
      void insertImages(Array.from(event.dataTransfer.files), position ?? undefined)
    }}>
    <input hidden type="file" accept={imageTypes} multiple ref={picker} onChange={event => {
      void insertImages(Array.from(event.target.files ?? []))
      event.target.value = ''
    }} />
    <div className="md-toolbar" role="toolbar" aria-label={translate('笔记格式')}>
      <div>{assistant.trigger}</div>
      {formatGroups.map(group => <div key={group[0]!.id}>
        {group.map(tool => <button key={tool.id} type="button" aria-label={translate(tool.label)}
          title={`${translate(tool.label)}  ${keyHint(tool.key)}`} aria-pressed={tool.active ? active.includes(tool.id) : undefined}
          disabled={locked || (tool.id === 'undo' || tool.id === 'redo') && !active.includes(tool.id)}
          onMouseDown={event => event.preventDefault()} onClick={() => {
            const view = editor.current
            if (!view || view.state.readOnly) return
            view.focus()
            tool.run(view)
          }}>
          {icons[tool.id] ? <svg aria-hidden="true" viewBox="0 0 18 18"><path d={icons[tool.id]} /></svg> : tool.id.toUpperCase()}
        </button>)}
        {group[0]!.id === 'link' && <>
          <button type="button" disabled={locked} aria-label={translate('插入图片')} title={translate('插入图片')} onMouseDown={event => event.preventDefault()} onClick={() => picker.current?.click()}>
            <svg aria-hidden="true" viewBox="0 0 18 18"><rect x="2" y="2" width="14" height="14" rx="2"/><path d="M2 13l5-5 4 4 2-2 3 3M12 6h.2"/></svg>
          </button>
          <button type="button" disabled={locked} aria-label={translate('插入表格')} title={`${translate('插入表格')}  ${keyHint('Mod-Alt-t')}`} onMouseDown={event => event.preventDefault()} onClick={() => editor.current && insertTable(editor.current)}>
            <svg aria-hidden="true" viewBox="0 0 18 18"><rect x="2" y="2" width="14" height="14" rx="2"/><path d="M2 7h14M2 11.5h14M9 7v9"/></svg>
          </button>
        </>}
      </div>)}
    </div>
    {assistant.panel}
    {assistant.preview}
    {uploading && <div role="status">{translate('正在插入图片…')}</div>}
    {error && <div role="alert">{error}</div>}
    <div className="md-editor-host" ref={host} hidden={assistant.running} onKeyDownCapture={event => {
      if (event.target instanceof HTMLInputElement) return
      if (event.key.toLowerCase() === 'j' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
        event.preventDefault(); event.stopPropagation(); assistant.toggle(); return
      }
      if (onEnter && event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
        event.preventDefault()
        event.stopPropagation()
        if (!locked) onEnter()
      }
    }} />
  </div>
}

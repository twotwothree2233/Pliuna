import { translate, language } from './i18n'
import { InlineMarkup } from './InlineMarkup'
import { NoteMarkdown } from './NoteMarkdown'
import { MarkdownEditor } from './MarkdownEditor'
import { useEffect, useLayoutEffect, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { annotationColors, resolveAnchor, type Anchor, type Annotation, type AnnotationChange, type Ink, type Resolution } from '../../shared/annotations'
import type { LearningFragment, LearningMaterialFocus } from '../../shared/learning-presentation'
import type { HostCapabilities } from '../../shared/types'
import { articleText, highlightRanges, locatePassage, mergeParagraphs, paintPassage, paragraphBounds } from './annotation-ranges'
import { AgentDialog, DialogFocus } from './Dialog'
import { hostRequest } from './host-request'
import { studyKey, studyWrite } from './study-session'
import { CardFields, useCards } from './Flashcards'
import { useCardDrafts } from './CardDrafts'
import { fromAnnotation, type Draft } from '../../shared/cards'
import { useWorkspaceMenu } from './WorkspaceMenu'
import { useUndoNotice } from './Toast'

const inks = Object.keys(annotationColors) as Ink[]
export const inkOptions = (apply: (ink: Ink) => void, current?: Ink) => inks.map(ink => ({
  label: translate(annotationColors[ink]), color: `var(--annotation-${ink})`, checked: current === ink, run: () => apply(ink)
}))
type Filter = Ink | 'all' | 'notes' | 'lost' | 'cards'
type Props = { article: RefObject<HTMLElement | null>; fragment: LearningFragment; title: string; task: string; host: HostCapabilities; writable: boolean; modelId: string;
  highlight: RefObject<HighlightActions | null>
  closeDirectory(): void; ask?(focus: LearningMaterialFocus, label: string, prompt?: string): void }

export type HighlightActions = { create(anchor: Anchor, color?: Ink): void; addNote(anchor: Anchor): void; reanchor?: (anchor: Anchor) => void }

export async function readAnnotations(task_id: string, document_id?: string, notesOnly = false) {
  const result: Annotation[] = []
  let cursor: string | undefined
  do {
    const page: { items: Annotation[]; next_cursor: string | null } = await hostRequest({ type: 'host.learning.annotation', task_id, ...(document_id ? { document_id } : {}), ...(notesOnly ? { has_note: true } : {}), action: 'list', ...(cursor ? { cursor } : {}) })
    result.push(...page.items); cursor = page.next_cursor ?? undefined
  } while (cursor)
  return result
}

function markdown(title: string, items: Annotation[]) {
  return translate("# {0} · 标注与笔记\n\n", title) + items.map(({ anchor, color, note }) =>
    translate("## {0}\n\n> {1}\n\n{2}出处：{3} · {4} @ {5} · {6}:{7} – {8}:{9}", translate(annotationColors[color]), anchor.quote.replaceAll('\n', '\n> '), note ? translate("批注：{0}\n\n", note) : '', title, anchor.document_id, anchor.version, anchor.start.block_id, anchor.start.offset, anchor.end.block_id, anchor.end.offset)
  ).join('\n\n')
}

function position(range?: Range) {
  const rect = range?.getBoundingClientRect()
  return { left: Math.max(8, Math.min(innerWidth - 336, rect ? rect.left - 32 : innerWidth / 2 - 164)),
    top: Math.max(8, Math.min(innerHeight - 400, rect ? rect.bottom + 10 : innerHeight / 2 - 200)) }
}

export function AnnotationPanel({ article, highlight, fragment, title, task, host, modelId, writable, closeDirectory, ask }: Props) {
  const menu = useWorkspaceMenu()
  const proposals = useCardDrafts()
  const [items, setItems] = useState<Annotation[]>([]), [filter, setFilter] = useState<Filter>('all')
  const [overview, setOverview] = useState(false), [editing, setEditing] = useState<Annotation>(), [undo, setUndo] = useState<Annotation>()
  const [newAnchor, setNewAnchor] = useState<Anchor>()
  const [editorBusy, setEditorBusy] = useState(false)
  const editorAnchor = newAnchor ?? editing?.anchor
  const [note, setNote] = useState(''), [ink, setInk] = useState<Ink>('y'), [error, setError] = useState('')
  const [pending, setPending] = useState(false), [reload, setReload] = useState(0), [copied, setCopied] = useState(false)
  const [choices, setChoices] = useState<Resolution>(), [replacing, setReplacing] = useState<Annotation>()
  const [coords, setCoords] = useState({ left: 8, top: 8 })
  const [sections, setSections] = useState<Map<string, string>>(new Map())
  const [directory, setDirectory] = useState<Element | null>(null)
  const { document_id, version } = fragment
  const cards = useCards()
  const [drafts, setDrafts] = useState<Draft[]>([])
  const base = { type: 'host.learning.annotation', task_id: task } as const
  const lost = (item: Annotation) => item.anchor.version !== version || item.anchor_state !== 'exact'
  const matches = (item: Annotation) => filter === 'all' || filter === item.color || (filter === 'notes' && !!item.note.trim()) || (filter === 'lost' && lost(item)) || (filter === 'cards' && !!item.card_ids.length)
  const filtered = items.filter(matches)
  const eligible = filtered.filter(item => !item.card_ids.length && !lost(item))
  const groups = new Map<string, Annotation[]>()
  for (const item of filtered) {
    const section = lost(item) ? translate("待定位") : sections.get(item.id) ?? title
    const group = groups.get(section) ?? []
    group.push(item); groups.set(section, group)
  }
  const latest = editing && items.find(item => item.id === editing.id)
  const refresh = () => setReload(value => value + 1)
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === task) setReload(value => value + 1)
    }
    window.addEventListener('pliuna:note-changed', changed)
    return () => window.removeEventListener('pliuna:note-changed', changed)
  }, [task])
  useEffect(() => {
    setDirectory(article.current?.closest('.material-layout')?.querySelector('[data-annotation-directory]') ?? null)
  }, [article])
  useEffect(() => { setCopied(false) }, [filter])
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const list = await readAnnotations(task, document_id)
        if (!live) return
        setItems(previous => previous.length === list.length && previous.every((item, index) => item.id === list[index]?.id && item.revision === list[index]?.revision && item.anchor_state === list[index]?.anchor_state && item.card_ids.join() === list[index]?.card_ids.join()) ? previous : list)
        timer = setTimeout(load, 10000)
      } catch (reason) { if (live) setError(String(reason)) }
    }
    void load()
    return () => { live = false; clearTimeout(timer) }
  }, [task, document_id, reload])
  function edit(item: Annotation, range?: Range) {
    setNewAnchor(undefined)
    setEditing(item); setNote(item.note); setInk(item.color); setCoords(position(range)); setError(''); setChoices(undefined)
    setOverview(false); closeDirectory(); document.getSelection()?.removeAllRanges()
  }
  useLayoutEffect(() => {
    const root = article.current
    if (!root || !CSS.highlights || (!items.length && !newAnchor)) return
    const doc = articleText(root, fragment), painted = new Map<string, Range[]>()
    const headings = Array.from(root.querySelectorAll<HTMLElement>('[data-learning-section]')).reverse()
    const labels = new Map<string, string>()
    const groups = new Map(inks.map(color => [color, new Highlight()]))
    const surfaces = new Set<Element>(), bounds = paragraphBounds(doc.pieces)
    const paragraphs = new Map<Element, { item: Annotation; range: Range }>()
    for (const item of items) {
      if (lost(item) || resolveAnchor(doc, item.anchor).state !== 'exact') continue
      const spans = highlightRanges(doc.pieces, item.anchor)
      const start = spans[0]?.startContainer
      const heading = start && headings.find(element => element.compareDocumentPosition(start) & Node.DOCUMENT_POSITION_FOLLOWING)
      if (heading?.innerText) labels.set(item.id, heading.innerText)
      const color = editing?.id === item.id ? ink : item.color
      const filled = paintPassage(spans, groups.get(color)!, color, surfaces, bounds)
      for (const [paragraph, range] of filled) paragraphs.set(paragraph, { item, range })
      painted.set(item.id, spans)
    }
    if (newAnchor?.version === version && resolveAnchor(doc, newAnchor).state === 'exact') {
      paintPassage(highlightRanges(doc.pieces, newAnchor), groups.get(ink)!, ink, surfaces, bounds)
    }
    const clearRuns = mergeParagraphs(paragraphs)
    setSections(labels)
    for (const [color, group] of groups) CSS.highlights.set(`study-${color}`, group)
    const click = (event: MouseEvent) => {
      if (!document.getSelection()?.isCollapsed || !(event.target instanceof Element) || !event.target.closest('[data-annotation-body]') || event.target.closest('button')) return
      const paragraph = event.target.closest('p,li,.formatted-content-equation')
      const filled = paragraph && paragraphs.get(paragraph)
      for (const item of items) {
        const hit = filled && filled.item === item ? filled.range : painted.get(item.id)?.find(span => Array.from(span.getClientRects()).some(rect => rect.left <= event.clientX && rect.right >= event.clientX && rect.top <= event.clientY && rect.bottom >= event.clientY))
        if (!hit) continue
        if (event.type === 'click') edit(item, hit)
        else menu?.open(event, { title: translate('高亮「{0}」', item.anchor.quote.slice(0, 16)), anchor: null, icon: 'edit', quick: [
          { label: translate('提问'), icon: 'chat', disabled: !ask, run: () => question(item) },
          { label: translate('加卡片'), icon: 'cards', disabled: !cards || !writable || !!item.card_ids.length, run: () => setDrafts([fromAnnotation(item)]) },
          { label: translate('复制'), icon: 'copy', run: () => navigator.clipboard.writeText(item.anchor.quote).catch(() => setError(translate('复制失败'))) }
        ], items: writable && !pending ? [
          { label: item.note.trim() ? translate('编辑笔记') : translate('添加笔记'), icon: 'edit', run: () => edit(item, hit) },
          { label: translate('换颜色'), colors: inkOptions(color => change({ action: 'update', ...identity(item), patch: { color } }), item.color) },
          { label: translate('移除高亮'), icon: 'trash', danger: true, separator: true, run: () => change({ action: 'remove', ...identity(item) }) }
        ] : [] })
        break
      }
    }
    root.addEventListener('click', click)
    root.addEventListener('contextmenu', click)
    return () => {
      root.removeEventListener('click', click)
      root.removeEventListener('contextmenu', click)
      clearRuns?.()
      for (const surface of surfaces) for (const color of inks) surface.classList.remove(`study-ink-${color}`)
      for (const [color, group] of groups) if (CSS.highlights.get(`study-${color}`) === group) CSS.highlights.delete(`study-${color}`)
    }
  }, [article, fragment, items, editing?.id, newAnchor, ink, menu, writable, pending, ask, cards])

  function locate(anchor: Anchor) {
    if (!article.current) return
    const doc = articleText(article.current, fragment)
    if (anchor.version !== version || resolveAnchor(doc, anchor).state !== 'exact') return
    return locatePassage(article.current, highlightRanges(doc.pieces, anchor), 'annotation')
  }
  async function open(item: Annotation) {
    edit(item, locate(item.anchor))
    if (!lost(item)) return
    try { setChoices(await hostRequest<Resolution>({ ...base, action: 'resolve', id: item.id, target_version: version })) }
    catch (reason) { setError(String(reason)) }
  }
  useLayoutEffect(() => {
    highlight.current = writable && !pending ? {
      addNote: anchor => {
        const existing = items.find(item => item.anchor.version === anchor.version && item.anchor.start.block_id === anchor.start.block_id &&
          item.anchor.start.offset === anchor.start.offset && item.anchor.end.block_id === anchor.end.block_id && item.anchor.end.offset === anchor.end.offset)
        if (existing) return edit(existing, locate(anchor))
        setEditing(undefined); setNewAnchor(anchor); setNote(''); setInk('y'); setError('')
        setCoords(position(locate(anchor))); closeDirectory(); document.getSelection()?.removeAllRanges()
      },
      create: (anchor, color) => void change({ action: 'create', anchor, color: color ?? 'y' }, !color),
      reanchor: replacing ? anchor => void change({ action: 'reanchor', ...identity(replacing), anchor }) : undefined
    } : null
    return () => { highlight.current = null }
  })
  const announce = useUndoNotice<AnnotationChange>(JSON.stringify([task, document_id, version, writable, host.workspace_generation, host.runtime_epoch]), pending,
    async action => !!await change(action, false, true))
  useEffect(() => {
    if (!undo?.undo_until) return
    const timeout = setTimeout(() => setUndo(undefined), Math.max(0, undo.undo_until - Date.now()))
    return () => clearTimeout(timeout)
  }, [undo])
  async function change(action: AnnotationChange, showEditor = true, reversing = false) {
    if (pending || !writable) return
    setPending(true); setError('')
    try {
      const { annotation } = await studyWrite<{ annotation: Annotation }>({ ...base, ...studyKey(host), ...action })
      setItems(list => [annotation, ...list.filter(item => item.id !== annotation.id)].filter(item => !item.undo_until))
      if (action.action === 'create' || action.action === 'reanchor') {
        setReplacing(undefined)
        if (showEditor) edit(annotation, locate(annotation.anchor))
        else document.getSelection()?.removeAllRanges()
        if (action.action === 'reanchor' && editing?.id === annotation.id) { setNote(note); setInk(ink) }
      } else {
        setEditing(undefined)
        if (action.action === 'remove' && !reversing) setUndo(annotation)
        if (action.action === 'restore') setUndo(previous => previous?.id === annotation.id ? undefined : previous)
      }
      if (!reversing) {
        const target = `annotation:${annotation.id}`
        if (action.action === 'create') announce(target, translate('已添加标注'), { action: 'remove', ...identity(annotation) })
        else if (action.action === 'remove') announce(target, translate('已删除标注'), { action: 'restore', ...identity(annotation) }, annotation.undo_until ?? 0)
        else if (action.action === 'restore') announce(target, translate('已撤销'))
        else announce(target, translate('已更新标注'))
      }
      refresh()
      return annotation
    } catch (reason) { setError(String(reason)); refresh() }
    finally { setPending(false) }
  }
  const identity = (item: Annotation) => ({ id: item.id, expected_revision: item.revision })
  const close = () => { if (!pending) { setEditing(undefined); setNewAnchor(undefined); setOverview(false); setError(''); setCopied(false) } }
  async function save() {
    if (editorBusy) return
    if (newAnchor && writable) {
      if (!note.trim()) return
      const created = await change({ action: 'create', anchor: newAnchor, note, color: ink }, false)
      if (created) setNewAnchor(undefined)
      return created
    }
    if (!editing || !writable) return
    if (note === editing.note && ink === editing.color) { close(); return editing }
    return change({ action: 'update', ...identity(editing), patch: { note, color: ink } })
  }
  function question(item: Annotation) {
    if (!ask || lost(item)) return
    close()
    ask({ document_id, version, block_id: item.anchor.start.block_id }, translate("标注选段"), `「${item.anchor.quote}」\n${item.note || translate("这段话怎么理解？")}`)
  }
  async function copy() {
    try {
      const list = await readAnnotations(task, document_id)
      setItems(list)
      await navigator.clipboard.writeText(markdown(title, list.filter(matches)))
      setCopied(true)
    } catch (reason) { setError(translate("复制失败：{0}", String(reason))) }
  }
  async function commitCards() {
    if (pending || !writable) return
    setPending(true); setError('')
    try {
      await studyWrite({ type: 'host.learning.card', action: 'commit', task_id: task, items: drafts, ...studyKey(host) })
      cards?.refresh(); setDrafts([]); setFilter('cards'); setOverview(true)
    } catch (reason) { setError(String(reason)) }
    finally { setPending(false); refresh() }
  }
  const warning = error && <div role="alert">{error}<button onClick={() => { setError(''); refresh() }}>{translate("刷新标注")}</button></div>
  const filters = <div className="annotation-filters">
    <button aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>{translate("全部")}</button>
    {inks.map(color => <button key={color} data-ink={color} title={translate(annotationColors[color])} aria-label={translate("筛选{0}", translate(annotationColors[color]))} aria-pressed={filter === color} onClick={() => setFilter(color)}><i />{overview && translate(annotationColors[color])}</button>)}
    {overview && <><button aria-pressed={filter === 'notes'} onClick={() => setFilter('notes')}>{translate("有批注")}</button><button aria-pressed={filter === 'lost'} onClick={() => setFilter('lost')}>{translate("待定位")}</button></>}
    {overview && cards && <button aria-pressed={filter === 'cards'} onClick={() => setFilter('cards')}>{translate("已做成卡片")}</button>}
  </div>
  const restore = undo && <span role="status">{translate("已删除标注")} <button disabled={pending} onClick={() => void change({ action: 'restore', ...identity(undo) })}>{translate("撤销删除")}</button></span>
  return <>
    <div className="annotation-entry"><button onClick={() => { refresh(); setOverview(true) }}>{translate("标注与笔记 ·")} {items.length}</button>
      {!CSS.highlights && <small>{translate("当前浏览器不支持高亮显示")}</small>}
      {!overview && !editorAnchor && warning}
    </div>
    {directory && createPortal(<section className="annotation-list" aria-label={translate("我的标注")}>
      <button onClick={() => setOverview(true)}>{translate("我的标注")} {items.length} ↗</button>{filters}
      {filtered.slice(0, 6).map(item => <button key={item.id} data-ink={item.color} onClick={() => void open(item)}>
        <small>{lost(item) ? translate("待定位") : <InlineMarkup text={sections.get(item.id) ?? title} />}</small><span>{item.anchor.quote}</span>{item.note && <small>✎ <InlineMarkup text={item.note} /></small>}
      </button>)}
      {!filtered.length && <small>{items.length ? translate("没有符合条件的标注") : translate('选中文字，右键添加笔记或高亮。')}</small>}
      {filtered.length > 6 && <button onClick={() => setOverview(true)}>{translate("查看全部")}</button>}
    </section>, directory)}
    {!overview && !editing && (undo || replacing) && createPortal(<div className="annotation-notice">{restore}{replacing && <>{translate("请选择新的原文")}<button onClick={() => setReplacing(undefined)}>{translate("取消定位")}</button></>}<button onClick={() => { setUndo(undefined); setReplacing(undefined) }}>{translate("关闭")}</button></div>, document.body)}
    {!!drafts.length && <AgentDialog title={translate("制卡预览")} close={() => { if (!pending) { setDrafts([]); setError('') } }}>
      <div className="flash-library">{warning}<fieldset disabled={pending}>
        {drafts.map((draft, index) => <article key={draft.annotation_id}><CardFields faces={draft} change={faces => setDrafts(list => list.map(item => item === draft ? { ...draft, ...faces } : item))} />
          {drafts.length > 1 && <button onClick={() => setDrafts(list => list.filter(item => item !== draft))}>{translate("移除第")} {index + 1} {translate("张")}</button>}</article>)}
        <button className="primary" disabled={!writable || drafts.some(draft => !draft.front.trim() || !draft.back.trim())} onClick={commitCards}>{translate("确认制卡 ·")} {drafts.length} {translate("张")}</button>
      </fieldset></div>
    </AgentDialog>}
    {overview && !drafts.length && <AgentDialog title={translate("标注总览")} close={close}>
      <div className="annotation-overview"><p>{title} · {items.length} {translate("条标注 ·")} {items.filter(item => item.note.trim()).length} {translate("条带批注")}</p>
        <button disabled={!filtered.length} onClick={() => void copy()}>{translate("复制为 Markdown")}</button>{copied && <small role="status">{translate("已复制")}</small>}
        {cards && writable && !!eligible.length && <button disabled={pending} onClick={() => setDrafts(eligible.slice(0, 100).map(fromAnnotation))}>{eligible.length > 100 ? translate("制卡 · 前 100 条") : translate("全部制卡 · {0}", eligible.length)}</button>}
        {filters}{warning}{restore}
        {!filtered.length && <p>{translate("没有符合条件的标注")}</p>}
        {[...groups].map(([section, entries]) => <div key={section}><h3>{section}</h3>{entries.map(item => <section key={item.id} data-ink={item.color}>
          <small>{translate(annotationColors[item.color])}{item.anchor.quote.includes('\n') && translate(" · 跨段落")} · {new Date(item.created_at).toLocaleString(language())}</small>
          <blockquote>{item.anchor.quote}</blockquote>{item.note && <NoteMarkdown task={task} text={item.note} />}
          <button onClick={() => void open(item)}>{lost(item) ? translate("待定位") : translate("跳到原文")}</button>
          {ask && !lost(item) && <button onClick={() => question(item)}>{translate("问 Agent")}</button>}
          {item.card_ids.length ? <small>{translate("✓ 已制卡")}</small> : cards && writable && !lost(item) && <button disabled={pending} onClick={() => setDrafts([fromAnnotation(item)])}>{translate("制卡")}</button>}
          {writable && <button disabled={pending} onClick={() => void change({ action: 'remove', ...identity(item) })}>{translate("删除")}</button>}
        </section>)}</div>)}
      </div>
    </AgentDialog>}
    {editorAnchor && <DialogFocus><div className="overlay annotation-backdrop" onClick={event => { if (event.target === event.currentTarget && !error) writable && !newAnchor ? save() : close() }}>
      <section className="annotation-editor" role="dialog" aria-label={translate("标注")} aria-modal="true" style={coords} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close() } }}>
        <header>{inks.map(color => <button key={color} data-ink={color} disabled={!writable || pending} aria-label={translate(annotationColors[color])} title={translate(annotationColors[color])} aria-pressed={ink === color} onClick={() => setInk(color)}><i /></button>)}
          {translate(annotationColors[ink])}<small>{editing ? sections.get(editing.id) : translate('添加笔记')}{editorAnchor.quote.includes('\n') && translate(" · 跨段落")}</small><button aria-label={translate("关闭标注")} onClick={close}>×</button></header>
        <blockquote>{editorAnchor.quote}</blockquote>
        <MarkdownEditor task={task} capabilities={host} quote={editorAnchor.quote} onBusy={setEditorBusy} label={translate('批注')} value={note} readOnly={!writable || pending} hint={translate('写点批注：为什么重要、哪里没懂……')} onChange={setNote} onEnter={save} />
        {warning}
        {editing ? <>
        {latest && latest.revision !== editing.revision && <div role="alert">{translate("最新批注：")}<InlineMarkup text={latest.note || translate("无")} /> · {translate(annotationColors[latest.color])}<button onClick={() => { setEditing(latest); setError('') }}>{translate("保留草稿并核对新版")}</button><button onClick={() => edit(latest)}>{translate("载入新版")}</button></div>}
        {lost(editing) && <div>{translate("待定位 ·")} {choices?.state === 'missing' ? translate("原文已变化") : translate("请确认新版原文")}
          {choices?.candidates.map((candidate, index) => <button disabled={!writable || pending} key={index} onClick={() => void change({ action: 'reanchor', ...identity(editing), anchor: candidate })}>{translate("确认位置")} {index + 1}：{candidate.prefix}<b>{candidate.quote}</b>{candidate.suffix}</button>)}
          {writable && <button disabled={pending} onClick={async () => { const saved = await save(); if (saved) setReplacing(saved) }}>{translate("重新划选")}</button>}
        </div>}
        <footer>{ask && !lost(editing) && <button disabled={pending} onClick={async () => { const saved = await save(); if (saved) question(saved) }}>{translate("问 Agent")}</button>}
          {proposals && modelId && writable && !lost(editing) && <button disabled={pending} onClick={async () => { const saved = await save(); if (saved) proposals.generate({ annotation_id: saved.id, revision: saved.revision }, modelId) }}>{translate("模型制卡")}</button>}
          {latest?.card_ids.length ? <small>{translate("✓ 已制卡")}</small> : cards && writable && !lost(editing) && <button disabled={pending} onClick={async () => { const saved = await save(); if (saved) setDrafts([fromAnnotation(saved)]) }}>{translate("制卡")}</button>}
          {writable && <><button disabled={pending} onClick={() => void change({ action: 'remove', ...identity(editing) })}>{translate("删除")}</button><button className="primary" disabled={pending || editorBusy} onClick={save}>{translate("保存批注")}</button></>}
        </footer>
        </> : <footer>
          <button disabled={pending} onClick={close}>{translate('取消')}</button>
          <button className="primary" disabled={pending || editorBusy || !writable || !note.trim()} onClick={save}>{translate('保存笔记')}</button>
        </footer>}
      </section>
    </div></DialogFocus>}
  </>
}

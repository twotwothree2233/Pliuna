import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { EditorView } from '@codemirror/view'
import { usePageMotion } from './page-motion'
import { isolateHistory } from '@codemirror/commands'
import { annotationColors, type Annotation, type Ink, type StandaloneNote } from '../../shared/annotations'
import { hostRequest } from './host-request'
import { readAnnotations } from './AnnotationPanel'
import type { HostCapabilities, TaskListItem } from '../../shared/types'
import { fromAnnotation, type Faces, type Flashcard } from '../../shared/cards'
import { CardFields, useCards } from './Flashcards'
import { studyKey, studyWrite } from './study-session'
import { useToast } from './Toast'
import { InlineMarkup } from './InlineMarkup'
import { NoteMarkdown } from './NoteMarkdown'
import type { NoteDrafts as Drafts } from './note-drafts'
import { MarkdownEditor } from './MarkdownEditor'
import { shortcutLabel } from './desktop-platform'
import { language, translate } from './i18n'
import type { Navigation } from './NextShell'
import { WorkspaceIcon } from './WorkspaceIcon'
import './notebook.css'

type Entry = StandaloneNote & { source?: Pick<Annotation, 'anchor' | 'anchor_state'> }
const inks = Object.keys(annotationColors) as Ink[]
const newest = (first: Entry, second: Entry) => second.updated_at - first.updated_at
type Task = Pick<TaskListItem, 'id' | 'title' | 'state'>
function useNotebook(task: string) {
  const [entries, setEntries] = useState<Entry[]>([])
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    async function loadAnnotations() {
      const notes = await readAnnotations(task, undefined, true)
      if (!live) return
      const added = notes.filter(item => item.note.trim()).map(({ id, revision, updated_at, color, note, anchor, anchor_state, card_ids }) => ({
        id, revision, updated_at, color, note, card_id: card_ids[0], source: { anchor, anchor_state }
      }))
      setEntries(previous => previous.concat(added).sort(newest))
    }
    async function loadNotes() {
      try {
        let before: number | undefined
        do {
          const notes: { items: StandaloneNote[]; next_cursor: number | null } = await hostRequest({ type: 'host.learning.note', action: 'list', task_id: task, ...(before ? { cursor: before } : {}) })
          if (!live) return
          setEntries(previous => previous.concat(notes.items.filter(item => item.task_id === task)).sort(newest))
          before = notes.next_cursor ?? undefined
        } while (before)
      } catch { if (live) setFailed(true) }
    }
    setFailed(false)
    setLoading(true)
    setEntries([])
    void Promise.allSettled([loadAnnotations(), loadNotes()]).then(results => {
      if (!live) return
      if (results.some(result => result.status === 'rejected')) setFailed(true)
      setLoading(false)
    })
    return () => { live = false }
  }, [task, attempt])
  function saved(updated: Entry) {
    setEntries(previous => [updated, ...previous.filter(item => item.id !== updated.id)].filter(item => item.note.trim()).sort(newest))
  }
  return { entries, failed, loading, saved, retry: () => setAttempt(value => value + 1) }
}

type Reply = { task: string; id: string; text: string }
function NoteEditor({ item, task, host, reply, drafts, recovery, initialColor, deleting = false, saved, close }: { item?: Entry; task: string; reply?: Reply; drafts: Drafts; recovery?: string; initialColor?: Ink; host: HostCapabilities; deleting?: boolean; saved(updated: Entry): void; close(): void }) {
  const draftKey = recovery ?? item?.id ?? (reply ? `reply:${reply.id}` : 'new')
  const notify = useToast()
  useEffect(() => {
    if (reply?.task === task && !item) notify({ message: translate('已打开笔记草稿'), tone: 'info', target: `reply-note:${reply.id}` })
  }, [reply, task, item, notify])
  const previous = drafts.get(draftKey)
  const revision = item?.revision ?? previous?.revision ?? 0
  const cached = previous?.revision === revision ? previous : undefined
  const [draft, setDraft] = useState(cached?.text ?? item?.note ?? reply?.text ?? '')
  const [color, setColor] = useState<Ink>(cached?.color ?? item?.color ?? initialColor ?? 'y')
  const input = useRef<{ focus(): void }>(null)
  const [protectedDraft, setProtectedDraft] = useState<boolean>()
  useLayoutEffect(() => {
    if (deleting) return
    const dirty = item ? draft !== item.note || color !== item.color : !!draft.trim()
    const success = drafts.save(draftKey, { text: draft, color, revision }, dirty)
    setProtectedDraft(success && !dirty ? undefined : success)
  }, [draftKey, revision, deleting, draft, color, drafts, item])
  function dismiss() {
    if (!deleting) drafts.discard(draftKey)
    close()
  }
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [editorBusy, setEditorBusy] = useState(false)
  const canSave = !editorBusy && (deleting || (draft.trim() && (draft !== item?.note || color !== item?.color)))
  async function submit() {
    if (pending || !canSave) return
    setPending(true)
    setError('')
    try {
      const note = deleting ? '' : draft
      if (item?.source) {
        const { annotation } = await studyWrite<{ annotation: Annotation }>({
          type: 'host.learning.annotation', action: 'update', task_id: task, id: item.id,
          expected_revision: item.revision, patch: { note, color }, ...studyKey(host)
        })
        saved({ ...annotation, card_id: annotation.card_ids[0], source: { ...item.source, anchor: annotation.anchor, anchor_state: annotation.anchor_state } })
        window.dispatchEvent(new CustomEvent('pliuna:note-changed', { detail: task }))
      } else {
        const base = { type: 'host.learning.note', ...studyKey(host) } as const
        const message = reply?.task === task ? reply.id : undefined
        const receipt = await studyWrite<Pick<StandaloneNote, 'id' | 'revision' | 'updated_at'>>(!item
          ? { ...base, action: 'create', note, color, task_id: task, ...(message ? { message_id: message } : {}) }
          : deleting ? { ...base, action: 'remove', id: item.id, expected_revision: item.revision }
            : { ...base, action: 'update', id: item.id, expected_revision: item.revision, note, color })
        saved({ ...receipt, note, color, task_id: task, message_id: item?.message_id ?? message, card_id: item?.card_id })
      }
      if (!deleting) notify({ message: translate('笔记已保存'), target: reply ? `reply-note:${reply.id}` : undefined })
      dismiss()
    } catch (reason) {
      notify({ message: translate('请核对笔记操作结果'), tone: 'danger' })
      setError(reason instanceof Error ? reason.message.replace(/^[A-Z_]+: /, '') : String(reason))
    } finally { setPending(false) }
  }
  const actions = <div className="note-editor-actions">
    {protectedDraft && <small className="note-autosave" role="status">{translate('草稿已自动保存')}</small>}
    {!deleting && <small>{translate('{0} 字', Array.from(draft).length)}</small>}
    <button autoFocus={deleting} disabled={pending} onClick={dismiss}>{translate('取消')}</button>
    <button className={deleting ? 'note-delete' : 'primary'} title={deleting ? undefined : shortcutLabel('Enter')} disabled={pending || !canSave} onClick={submit}>
      {deleting ? pending ? translate('删除中') : translate('确认删除') : pending ? translate('保存中') : translate('保存')}
      {!deleting && !pending && <kbd aria-hidden="true">{shortcutLabel('Enter')}</kbd>}
    </button>
  </div>
  return <div className={deleting ? 'note-editor' : 'note-editor note-writing'} data-ink={color} onKeyDownCapture={event => {
      if (event.nativeEvent.isComposing || (event.target instanceof Element && event.target.closest('.md-assist'))) return
      if (event.key === 'Escape' && !pending && !(event.target instanceof HTMLInputElement)) { event.stopPropagation(); dismiss() }
      if (!deleting && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); event.stopPropagation(); void submit() }
    }}>
      {deleting ? <span>{item?.source ? translate('删除这条笔记？原文高亮和闪卡将保留。') : translate('删除这条笔记？')}</span> : <>
        <div className="note-writing-tools">
          <span className="note-writing-title"><WorkspaceIcon name="edit" />{item ? translate('编辑笔记') : translate('新建笔记')}</span>
          <div className="note-palette" role="group" aria-label={translate('笔记分类')}>
            {inks.map(ink => <button key={ink} data-ink={ink} title={translate(annotationColors[ink])} aria-label={translate(annotationColors[ink])} aria-pressed={color === ink} disabled={pending} onClick={() => {
              setColor(ink)
              input.current?.focus()
            }}><i>{color === ink && <WorkspaceIcon name="check" />}</i></button>)}
          </div>
          <strong>{translate(annotationColors[color])}</strong>
          {actions}
        </div>
        {protectedDraft === false && <span role="alert">{translate('草稿未能自动保存，请手动保存。')}</span>}
        {recovery && <span role="status">{translate('原笔记已变更，草稿将另存为新笔记。')}</span>}
        {item?.source && <blockquote aria-label={translate('引用原文')}><InlineMarkup text={item.source.anchor.quote} /></blockquote>}
        <MarkdownEditor ref={input} task={task} capabilities={host} quote={item?.source?.anchor.quote} onBusy={setEditorBusy} label={item ? translate('编辑笔记') : translate('笔记内容')} hint={translate('写下你的想法…')} readOnly={pending} value={draft} onChange={setDraft} />
      </>}
      {error && <span role="alert">{error}</span>}
      {deleting && actions}
    </div>
}

type NoteProps = { item: Entry; host: HostCapabilities; drafts: Drafts; task: Task; saved(updated: Entry): void; navigation: Navigation; cardOpen: boolean; showCard(open: boolean): void }
function NoteBody({ time, keyword, editing, edit, ...props }: NoteProps & { time: string; keyword: string; editing: boolean; edit(open: boolean): void }) {
  const { item, host, task, saved, drafts } = props
  const [deleting, setDeleting] = useState(false)
  const editor = <NoteEditor item={item} task={task.id} host={host} drafts={drafts} deleting={deleting} saved={saved} close={() => deleting ? setDeleting(false) : edit(false)} />
  if (editing) return editor
  return <>
    <header><strong>{translate(annotationColors[item.color])}</strong>
      {item.source ? <small>{translate('讲义')}</small> : item.message_id ? <small>Agent</small> : null}
      <time dateTime={new Date(item.updated_at).toISOString()}>{time}</time>
      {task.state === 'active' && !deleting && <>
        <button aria-label={translate('编辑笔记')} title={translate('编辑笔记')} onClick={() => edit(true)}><WorkspaceIcon name="edit" /></button>
        <button className="note-delete" aria-label={translate('删除笔记')} title={translate('删除笔记')} onClick={() => setDeleting(true)}><WorkspaceIcon name="trash" /></button>
      </>}
    </header>
    {item.source ? <details open={!!keyword && item.source.anchor.quote.toLocaleLowerCase().includes(keyword)}>
      <summary><NoteMarkdown task={task.id} text={item.note} /><small><span>{translate('引用原文')}</span><WorkspaceIcon name="chevron" /></small></summary>
      <blockquote><InlineMarkup text={item.source.anchor.quote} /></blockquote>
    </details> : <div className="note-text"><NoteMarkdown task={task.id} text={item.note} /></div>}
    {deleting ? editor : <NoteActions {...props} />}
  </>
}

function NoteCard({ item, task, host, saved, close }: { item: Entry; task: string; host: HostCapabilities; saved(entry: Entry): void; close(): void }) {
  const cards = useCards()
  const [faces, setFaces] = useState<Faces>(() => {
    if (item.source) return fromAnnotation({ ...item, anchor: item.source.anchor })
    const [first, ...rest] = item.note.trim().split('\n')
    return rest.length || /[?？]$/.test(first!) ? { front: first!, back: rest.join('\n').trim() } : { front: '', back: item.note }
  })
  const [preview, setPreview] = useState<Flashcard>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!item.card_id) return
    let live = true
    void hostRequest<Flashcard>({ type: 'host.learning.card', action: 'get', task_id: task, id: item.card_id })
      .then(card => { if (live) setPreview(card) }).catch(reason => { if (live) setError(String(reason)) })
    return () => { live = false }
  }, [task, item.card_id])
  async function commit() {
    if (busy || item.card_id) return
    setBusy(true); setError('')
    try {
      const base = { type: 'host.learning.card', task_id: task, ...studyKey(host) } as const
      const front = faces.front.trim(), back = faces.back.trim()
      const id = item.source
        ? (await studyWrite<{ card_ids: string[] }>({ ...base, action: 'commit', items: [{ annotation_id: item.id, revision: item.revision, front, back }] })).card_ids[0]!
        : (await studyWrite<{ card: Flashcard }>({ ...base, action: 'create', note: { id: item.id, revision: item.revision }, front, back })).card.id
      saved({ ...item, card_id: id }); cards?.refresh()
      if (item.source) window.dispatchEvent(new CustomEvent('pliuna:note-changed', { detail: task }))
    } catch (reason) { setError(String(reason)) } finally { setBusy(false) }
  }
  return <div className="note-editor note-card-editor">
    {item.card_id ? preview && <div className="note-card-preview"><strong><InlineMarkup text={preview.front} /></strong><div><InlineMarkup text={preview.back} /></div></div>
      : <CardFields faces={faces} change={setFaces} />}
    {error && <span role="alert">{error}</span>}
    <button disabled={busy} onClick={close}>{item.card_id ? translate('关闭') : translate('取消')}</button>
    {item.card_id ? <button className="primary" onClick={() => cards?.open('cards')}>{translate('闪卡')}</button> :
      <button className="primary" disabled={busy || !faces.front.trim() || !faces.back.trim()} onClick={commit}>{translate('加入复习')}</button>}
  </div>
}

function NoteActions({ item, navigation, task, host, saved, cardOpen, showCard }: NoteProps) {
  const anchor = item.source?.anchor_state === 'exact' ? item.source.anchor : undefined
  const passage = anchor && { document_id: anchor.document_id, version: anchor.version, block_id: anchor.start.block_id, selection: { start: anchor.start, end: anchor.end } }
  function ask(id: string) {
    navigation.askNote(id, { id: item.id, text: item.note, color: item.color, passage })
  }
  const ready = task.state === 'active'
  return <>
    <footer>
      {passage ? <button onClick={() => navigation.openStudy(task.id, passage)}><WorkspaceIcon name="link" />{translate('定位到原文')}</button> :
        item.source ? <small>{translate('原文位置待重新定位')}</small> : item.message_id && <button onClick={() => navigation.openReply(task.id, item.message_id!)}><WorkspaceIcon name="link" />{translate('查看原回答')}</button>}
      {ready && <>
        <button aria-expanded={cardOpen} onClick={() => showCard(!cardOpen)}><WorkspaceIcon name="cards" />{item.card_id ? translate('查看闪卡') : translate('制卡')}</button>
        <button onClick={() => ask(task.id)}><WorkspaceIcon name="chat" />{translate('问 Agent')}</button>
      </>}
    </footer>
    {cardOpen && ready && <NoteCard item={item} task={task.id} host={host} saved={saved} close={() => showCard(false)} />}
  </>
}

function EmptyNotebook() {
  return <div className="notebook-empty">
    <svg viewBox="0 0 168 124" width="168" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <ellipse cx="84" cy="105" rx="54" ry="6" fill="currentColor" stroke="none" opacity=".09" />
      <g transform="rotate(-9 80 60)">
        <rect x="46" y="18" width="70" height="82" rx="9" fill="var(--accent-soft)" />
        <rect x="46" y="13" width="70" height="81" rx="9" fill="var(--raise)" />
        <path d="M59 14v79M42 32h9m-9 16h9m-9 16h9m-9 16h9" />
        <path d="M70 35h32M70 46h26M70 57h19" opacity=".5" />
        <path d="M84 14v14l6-4 6 4V14" fill="currentColor" />
      </g>
      <path d="m92 85 3-12 36-36q3-3 6 0l3 3q3 3 0 6l-36 36z" fill="var(--raise)" />
      <path d="m95 73 9 9m22-40 9 9M25 40v10m-5-5h10m102 35v8m-4-4h8" />
    </svg>
    <h2>{translate('此任务还没有笔记')}</h2>
  </div>
}

export function Notebook({ navigation, host, reply, task, drafts, hidden, insertion, inserted }: { navigation: Navigation; host: HostCapabilities; reply?: Reply; task: Task; drafts: Drafts; hidden?: boolean; insertion?: { markdown: string }; inserted(): void }) {
  const { entries, failed, loading, retry, saved } = useNotebook(task.id)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Ink | 'cards'>()
  const [searchOpen, setSearchOpen] = useState(false)
  const [openCard, setOpenCard] = useState<string>()
  const [resume] = useState(() => reply || task.state !== 'active' ? undefined : drafts.latest)
  const [creating, setCreating] = useState(!!reply || resume === 'new' || !!resume?.startsWith('reply:'))
  const [editTarget, setEditTarget] = useState(() => {
    return !creating && resume ? { id: resume, revision: drafts.get(resume)!.revision } : undefined
  })
  const editing = !creating && entries.find(item => item.id === editTarget?.id && item.revision === editTarget.revision)
  const recovery = !editing && !loading && !failed ? editTarget?.id : undefined
  const writing = creating || !!editing || !!recovery
  const revision = useCards()?.revision
  const loadedRevision = useRef(revision)
  useEffect(() => {
    if (creating || editTarget || revision === loadedRevision.current) return
    loadedRevision.current = revision
    retry()
  }, [creating, editTarget, revision, retry])
  const [origin, setOrigin] = useState(() => reply ?? (resume?.startsWith('reply:') ? { task: task.id, id: resume.slice(6), text: '' } : undefined))
  const scroll = useRef<HTMLDivElement>(null)
  usePageMotion(scroll, writing ? 'editor' : 'list')
  const focused = useRef<HTMLElement | null>(null)
  const consumed = useRef<typeof insertion>(undefined)
  useLayoutEffect(() => {
    if (!insertion || consumed.current === insertion || !scroll.current) return
    const node = focused.current?.isConnected && !focused.current.closest('[inert]') ? focused.current : scroll.current.querySelector<HTMLElement>('.notebook-day:not([inert]) .cm-content')
    if (!node) {
      if (!creating && !loading) create()
      return
    }
    const view = EditorView.findFromDOM(node)
    if (!view || view.state.readOnly) return
    consumed.current = insertion
    const { selection } = view.state
    const from = selection.main.to
    const insert = (from ? '\n\n' : '') + insertion.markdown + '\n\n'
    view.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length }, annotations: isolateHistory.of('full'), scrollIntoView: true })
    inserted()
    requestAnimationFrame(() => {
      if (!view.dom.getClientRects().length) return
      view.focus()
      view.dom.scrollIntoView({ block: 'nearest' })
    })
  })
  const returnTop = useRef(0)
  useLayoutEffect(() => {
    scroll.current?.scrollTo(0, writing ? 0 : returnTop.current)
    if (!writing) returnTop.current = 0
  }, [query, filter, writing])
  function clearFilters() {
    returnTop.current = 0
    setQuery('')
    setSearchOpen(false)
    setFilter(undefined)
  }
  function create() {
    returnTop.current = scroll.current?.scrollTop ?? 0
    setOrigin(undefined)
    setOpenCard(undefined)
    setCreating(true)
  }
  const keyword = query.trim().toLocaleLowerCase()
  const results = keyword ? entries.filter(item => item.note.toLocaleLowerCase().includes(keyword) || item.source?.anchor.quote.toLocaleLowerCase().includes(keyword)) : entries
  const matches = results.filter(item => filter === 'cards' ? item.card_id : !filter || item.color === filter)
  const [copyStatus, setCopyStatus] = useState<'done' | 'error'>()
  useEffect(() => {
    if (!copyStatus) return
    const timer = window.setTimeout(() => setCopyStatus(undefined), 1800)
    return () => window.clearTimeout(timer)
  }, [copyStatus])
  async function copyNotes() {
    const sections = matches.map(item => {
      const quote = item.source?.anchor.quote.replace(/^/gm, '> ')
      return [`## ${translate(annotationColors[item.color])}`, quote, item.note].filter(Boolean).join('\n\n')
    })
    try {
      await navigator.clipboard.writeText([`# ${task.title}`, ...sections].join('\n\n'))
      setCopyStatus('done')
    } catch { setCopyStatus('error') }
  }
  const copyLabel = copyStatus === 'done' ? translate('已复制') : copyStatus === 'error' ? translate('复制失败') : translate('复制为 Markdown')
  const dates = new Intl.DateTimeFormat(language(), { dateStyle: 'long' })
  const times = new Intl.DateTimeFormat(language(), { hour: '2-digit', minute: '2-digit' })
  const today = dates.format(Date.now())
  const groups = new Map<string, Entry[]>()
  for (const item of creating || recovery ? [] : editing ? [editing] : matches) {
    const day = dates.format(item.updated_at)
    const group = groups.get(day)
    if (group) group.push(item)
    else groups.set(day, [item])
  }
  return <section className="notebook" hidden={hidden} aria-label={translate('任务笔记')}>
    <div className="notebook-reader">
    {!writing && <div className="notebook-controls">
      <div className="notebook-path">
        <h2 title={task.title}>{task.title}</h2><small aria-live="polite">{translate('{0} 条笔记', matches.length)}</small>
        <button aria-label={translate('筛选笔记')} title={translate('筛选笔记')} aria-expanded={searchOpen} onClick={() => { setQuery(''); setSearchOpen(!searchOpen) }}><WorkspaceIcon name="search" /></button>
        {!!matches.length && <button aria-label={copyLabel} title={copyLabel} disabled={loading} onClick={copyNotes}><WorkspaceIcon name={copyStatus === 'done' ? 'check' : 'copy'} /><span aria-live="polite" role={copyStatus === 'error' ? 'alert' : undefined}>{copyLabel}</span></button>}
        {task.state === 'active' && <button className="primary" onClick={create}><WorkspaceIcon name="plus" />{translate('新建笔记')}</button>}
      </div>
      {searchOpen && <label className="notebook-search"><WorkspaceIcon name="search" /><input autoFocus type="search" aria-label={translate('筛选笔记')} placeholder={translate('搜索笔记或原文')} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => {
        if (event.key === 'Escape') { setQuery(''); setSearchOpen(false) }
      }} /></label>}
    </div>}
    <div className="notebook-content" data-writing={writing}>
    {!writing && (entries.length > 0 || filter) && <div className="notebook-filters" role="group" aria-label={translate('筛选笔记')}>
      <button aria-pressed={!filter} onClick={() => setFilter(undefined)}>{translate('全部')}<small>{results.length}</small></button>
      {inks.map(color => <button key={color} data-ink={color} aria-pressed={filter === color} onClick={() => setFilter(filter === color ? undefined : color)}><i />{translate(annotationColors[color])}<small>{results.filter(item => item.color === color).length}</small></button>)}
      <button aria-pressed={filter === 'cards'} aria-label={translate('已做成卡片')} title={translate('已做成卡片')} onClick={() => setFilter(filter === 'cards' ? undefined : 'cards')}><WorkspaceIcon name="cards" /><span>{translate('已制卡')}</span><small>{results.filter(item => item.card_id).length}</small></button>
    </div>}
    <div ref={scroll} className="notebook-scroll" onFocusCapture={event => {
      const editor = event.target.closest<HTMLElement>('.cm-content')
      if (editor) focused.current = editor
    }}>
      {(creating || recovery) && <section className="notebook-day notebook-compose">
        <NoteEditor host={host} task={task.id} drafts={drafts} recovery={recovery} initialColor={filter === 'cards' ? undefined : filter} reply={origin} close={() => { setCreating(false); setEditTarget(undefined) }} saved={entry => { saved(entry); clearFilters() }} />
      </section>}
      {failed && <p role="alert">{translate('部分笔记未能加载')} <button disabled={loading} onClick={retry}>{translate('重试')}</button></p>}
      {loading && <p role="status">{translate('加载中…')}</p>}
      {!loading && !writing && !matches.length && (keyword || filter ? <div className="notebook-empty">
        <WorkspaceIcon name="search" /><h2>{translate('暂无匹配笔记')}</h2>
        <button onClick={clearFilters}>{translate('清除筛选')}</button></div> : <EmptyNotebook />)}
      {Array.from(groups, ([day, items]) => <section key={day} className="notebook-day">
        {!writing && <h2>{day === today ? translate('今天') : day}</h2>}
        {items.map(item => <article key={item.id} data-ink={item.color}>
          <NoteBody item={item} host={host} drafts={drafts} keyword={keyword} time={times.format(item.updated_at)} saved={saved} task={task} navigation={navigation}
            editing={!!editing} edit={open => {
              if (open) returnTop.current = scroll.current?.scrollTop ?? 0
              setEditTarget(open ? { id: item.id, revision: item.revision } : undefined)
            }}
            cardOpen={openCard === item.id} showCard={open => setOpenCard(open ? item.id : undefined)} />
        </article>)}
      </section>)}
    </div>
    </div>
    </div>
  </section>
}

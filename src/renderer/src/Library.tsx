import { translate } from './i18n'
import { usePageMotion, useTabIndicator } from './page-motion'
import { Fragment, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { StudyContext } from './StudyWorkspace'
import { libraryKinds, librarySorts, type Citation, type LibraryItem, type LibraryPage, type LibraryScope, type RemovalPreview } from '../../shared/library'
import type { MaterialPosition } from '../../shared/learning-guidance'
import { isOfficeMaterial, libraryPreviewType, materialExtension } from '../../shared/material-formats'
import { renderExplanationMarkup } from '../../shared/formatted-content'
import { GenerationPreview } from './GenerationPreview'
import { OperationStatus } from './OperationStatus'
import { bindingRestriction, playableMaterial } from './library-binding'
import { useToast } from './Toast'
import { DialogFocus } from './Dialog'
import { hostRequest } from './host-request'
import { studyWrite } from './study-session'
import { modelErrorMessage } from './model-errors'
import { useSubmissionWorkspace } from './submission-workspace'
import { useWindowDraft } from './use-window-draft'
import { formatBytes, formatTime, RecordValue } from './TaskInspector'
import { isPlainTextMaterial, MaterialTextPreview } from './MaterialTextPreview'
import { ContentReader } from './ContentReader'
import { extractionCoverage, sourceFacts, sourceFieldLocations, type Provenance } from './source-facts'
import { MaterialBinaryPreview } from './MaterialBinaryPreview'
import { OfficePreview } from './OfficePreview'
import { LearningMaterialHelp } from './LearningMaterialHelp'
import { WorkspaceIcon } from './WorkspaceIcon'
import { useWorkspaceMenu } from './WorkspaceMenu'
import { stages } from '../../shared/library'
import { noteQuote } from '../../shared/note-citations'
import type { NoteLocation } from '../../shared/annotations'

type Props = { taskId: string; active: boolean; version: number; onGuide?(source: MaterialPosition): void; onAsk?(text: string): boolean; history?: ReactNode; showingHistory?: boolean; onBrowse?(): void }

function readerSelection(reader: HTMLElement | null) {
  const selection = document.getSelection()
  if (!reader || !selection || selection.isCollapsed || !selection.rangeCount) return
  const range = selection.getRangeAt(0)
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
  const root = start?.closest<HTMLElement>('[data-note-page],.record-value-text,.material-markdown,.material-code,.material-table-scroll')
  if (!root || !reader.contains(root) || root.closest('[hidden],.reader-summary') || !root.contains(range.endContainer)) return
  const text = selection.toString().trim()
  if (!text) return
  const prefix = document.createRange()
  prefix.selectNodeContents(root)
  prefix.setEnd(range.startContainer, range.startOffset)
  return { text, prefix: prefix.toString().slice(-120), page: Number(root.dataset.notePage ?? 1) }
}

function LibraryReader({ item, taskId, onGuide, close, actions, query, regenerate, generating }: {
  item: LibraryItem; taskId: string; onGuide?: Props['onGuide']; close(): void; actions: ReactNode; query: string; regenerate: ReactNode; generating: boolean
}) {
  const [wide, setWide] = useState(false)
  const [selected, select] = useState('preview')
  const reader = useRef<HTMLElement>(null)
  const menu = useWorkspaceMenu()
  const study = useContext(StudyContext)
  const insert = taskId && item.accessible && !item.removed ? study?.insertNote : undefined
  const [quote, setQuote] = useState<ReturnType<typeof readerSelection>>()
  const matching = useRef(false)
  useEffect(() => {
    if (!insert || (selected !== 'preview' && selected !== 'segments')) return
    const changed = () => setQuote(readerSelection(reader.current))
    document.addEventListener('selectionchange', changed)
    return () => document.removeEventListener('selectionchange', changed)
  }, [!!insert, selected])
  async function insertQuote(value: NonNullable<typeof quote>) {
    if (!insert || matching.current || !study?.capabilities) return
    matching.current = true
    try {
      const location = await hostRequest<NoteLocation | null>({ type: 'host.learning.note.assist', action: 'match', task_id: taskId,
        expected_epoch: study.capabilities.runtime_epoch, request_id: crypto.randomUUID(), ...item.resource_ref, ...value }).catch(() => null)
      if (!reader.current?.isConnected) return
      const label = location ? `${item.title} · ${location.part}:${location.line}` : item.kind === 'PDF' ? `${item.title} · ${translate('第 {0} 页', value.page)}` : item.title
      if (insert(taskId, noteQuote(value.text, label, location ?? undefined))) close()
    } finally { matching.current = false }
  }
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.target === document.body && event.key === 'Escape' && !event.isComposing && !event.defaultPrevented && document.querySelectorAll('[role=dialog]').length === 1) close()
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [close])
  const job = item.job
  const views = [
    { key: 'preview', label: translate('预览'), available: true },
    { key: 'summary', label: translate('摘要'), available: job && job.completed >= 4 && item.accessible && !item.removed },
    { key: 'segments', label: translate('提取正文'), available: job && job.completed >= 3 && (query || item.kind === 'PDF' || item.kind === '图片') },
    { key: 'source', label: translate('来源与记录'), available: taskId && (item.bound || item.task_only) && !item.removed },
    { key: 'citations', label: `${translate('资料引用')} · ${item.citation_count}`, available: taskId && item.citation_count > 0 }
  ].filter(view => view.available)
  const current = views.some(view => view.key === selected) ? selected : 'preview'
  const viewBar = useTabIndicator<HTMLDivElement>(views.length > 1 ? current : '')
  usePageMotion(reader, current, { selector: '.library-reader-scroll:not([hidden])' })
  const mime = libraryPreviewType(item.title, item.media_type)
  const version = item.resource_ref.version
  const guide = item.bound ? onGuide : undefined
  const expandLabel = wide ? translate('收起阅读区') : translate('展开阅读区')
  return <DialogFocus><div className="overlay library-scrim" onClick={event => { if (event.currentTarget === event.target) close() }}>
    <article ref={reader} className="library-drawer" data-wide={wide} role="dialog" aria-modal="true" aria-label={translate('资料详情')} onContextMenu={event => {
      if (!insert || (current !== 'preview' && current !== 'segments') || !(event.target instanceof Element) || !event.target.closest('.library-reader-body')) return
      const value = readerSelection(reader.current)
      if (value) menu?.open(event, { readerSelection: true, items: [
        { label: translate('插入笔记'), icon: 'edit', run: () => void insertQuote(value) },
        { label: translate('复制'), icon: 'copy', run: () => void navigator.clipboard.writeText(value.text) }
      ] })
    }} onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) { event.stopPropagation(); close() }
    }}>
      <header>
        <span className="library-file-icon"><WorkspaceIcon name={item.kind === '图片' ? 'photo' : item.kind === '音频' ? 'audio' : 'doc'} /></span>
        <div><strong title={item.title}>{item.title}</strong><small>{materialExtension(item.title).toUpperCase() || translate(item.kind)} · {formatBytes(item.size)} · {formatTime(item.created_at)}{item.bindings.length > 0 && <> · {translate('已绑定 {0} 个任务', item.bindings.length)}</>}</small></div>
        <button aria-label={expandLabel} title={expandLabel} aria-pressed={wide} onClick={() => setWide(!wide)}><WorkspaceIcon name={wide ? 'panel' : 'focus'} /></button>
        <button className="drawer-close" aria-label={translate('关闭')} onClick={close}>×</button>
      </header>
      {views.length > 1 && <div ref={viewBar} className="reader-switch" role="group" aria-label={translate('资料视图')}>
        {views.map(view => <button key={view.key} aria-pressed={current === view.key} onClick={() => { setQuote(undefined); select(view.key) }}>{view.label}</button>)}
      </div>}
      <div className="library-reader-scroll" hidden={current !== 'preview'}>
        <div className="library-reader-body">
          {!item.accessible ? <p>{translate('原件缺失或不可读取，请重新导入。')}</p>
            : item.removed ? <p>{translate('恢复后可重新绑定。')}</p>
            : item.task_only && (!mime || mime === 'text/plain' && !isPlainTextMaterial(item.media_type)) ? <ResourceRecord taskId={taskId} id={item.id} />
            : mime === 'text/plain' ? <MaterialTextPreview taskId={taskId} resourceId={item.id} name={item.title} libraryVersion={item.task_only ? undefined : version} onGuide={guide} />
            : mime ? <MaterialBinaryPreview library={!item.task_only} taskId={taskId} resourceId={item.id} name={item.title} mime={mime} byteLength={item.size} expectedVersion={version} onGuide={guide} />
            : isOfficeMaterial(item.title) ? <OfficePreview item={item} />
            : <p>{translate('暂不支持此格式的预览。')}</p>}
          {guide && <LearningMaterialHelp taskId={taskId} resourceId={item.id} revision={item.revision} />}
        </div>
      </div>
      {current !== 'preview' && <div key={current} className="library-reader-scroll">
        <div className="library-reader-body">
          {current === 'summary' && <section className="reader-summary">
            <header><WorkspaceIcon name="sparkle" /><strong>{translate('AI 摘要')}</strong>{regenerate}</header>
            {generating && !job?.summary && <GenerationPreview />}
            {job?.summary && <div className="material-markdown formatted-content" dangerouslySetInnerHTML={{ __html: renderExplanationMarkup(job.summary) }} />}
          </section>}
          {current === 'segments' && <Segments item={item} query={query} />}
          {current === 'source' && <ResourceSource taskId={taskId} item={item} />}
          {current === 'citations' && <Citations taskId={taskId} item={item} />}
        </div>
      </div>}
      <footer>{actions}{insert && quote && <button type="button" className="reader-ask" onMouseDown={event => event.preventDefault()} onClick={() => void insertQuote(quote)}><WorkspaceIcon name="edit" />{translate('插入笔记')}</button>}</footer>
    </article>
  </div></DialogFocus>
}

export function ImportReader({ taskId, id, close }: { taskId: string; id: string; close(): void }) {
  const [item, setItem] = useState<LibraryItem>()
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    void hostRequest<LibraryItem>({ type: 'host.library', task_id: taskId, action: 'get', id })
      .then(value => { if (current) setItem(value) }).catch(reason => { if (current) setError(String(reason)) })
    return () => { current = false }
  }, [taskId, id])
  if (error) return <p role="alert">{error}</p>
  return item ? <LibraryReader item={item} taskId={taskId} close={close} actions={null} query="" regenerate={null} generating={false} /> : <OperationStatus stage={translate('正在读取资料…')} skeleton />
}

function ResourceRecord({ taskId, id, kind = 'resource', raw = false }: { taskId: string; id: string; kind?: 'resource' | 'call'; raw?: boolean }) {
  const [cursor, setCursor] = useState<string>()
  const [result, setResult] = useState<{ data: { text?: string; content?: { type: string; value?: unknown; text?: string } }; representation?: string; next_cursor?: string }>()
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    if (!cursor) setResult(undefined)
    void hostRequest<typeof result>({ type: 'task.query', task_id: taskId, query: { type: 'read', input: { target: { kind, id }, ...(cursor ? { cursor } : {}) } } })
      .then(value => {
        if (!current || !value) return
        setResult(previous => cursor && value.representation
          ? { ...value, data: { ...value.data, text: (previous?.data.text ?? '') + value.data.text } }
          : value)
      }).catch(reason => { if (current) setError(String(reason)) })
    return () => { current = false }
  }, [taskId, id, kind, cursor])
  if (error) return <p role="alert">{error}</p>
  if (!result) return <OperationStatus stage={translate('正在读取资料…')} skeleton />
  const content = result.data.content
  return <section className={raw ? 'record-raw' : undefined}>
    {raw ? <pre>{result.representation ? result.data.text : JSON.stringify(result.data, null, 2)}</pre>
      : <RecordValue value={result.representation ? result.data.text : content?.type === 'json' ? content.value : content?.text ?? result.data} />}
    {result.next_cursor && <button disabled={cursor === result.next_cursor} onClick={() => setCursor(result.next_cursor)}>{translate('继续读取原记录')}</button>}
  </section>
}

function ResourceSource({ taskId, item }: { taskId: string; item: LibraryItem }) {
  const [source, setSource] = useState<{ provenance: Provenance | null; derived_results?: { items: { resource_id: string; plugin_version: string; partial: boolean }[]; truncated: boolean } }>()
  const [error, setError] = useState('')
  const [target, setTarget] = useState<{ kind: 'resource' | 'call'; id: string }>()
  const [reading, setReading] = useState(false)
  const [info, setInfo] = useState<'fields' | 'pages'>()
  useEffect(() => {
    let current = true
    void hostRequest<typeof source>({ type: 'host.library', action: 'source', task_id: taskId, id: item.id })
      .then(value => { if (current) setSource(value) }).catch(reason => { if (current) setError(String(reason)) })
    return () => { current = false }
  }, [taskId, item.id])
  const origin = source?.provenance
  if (info && origin) return <section>
    <button onClick={() => setInfo(undefined)}>{translate('返回')}</button>
    {info === 'pages' ? <pre>{JSON.stringify(origin.pages, null, 2)}</pre>
      : <RecordValue value={Object.fromEntries(sourceFieldLocations.map(row => [translate(row.label), translate(row.location)]))} />}
  </section>
  if (target || reading) return <section>
    <button onClick={() => { setTarget(undefined); setReading(false) }}>{translate('返回')}</button>
    {target ? <ResourceRecord raw taskId={taskId} {...target} /> : <ContentReader taskId={taskId} resourceId={item.id} hasPages={!!origin?.pages.length} />}
  </section>
  return <section aria-label={translate('来源与记录')}>
    <RecordValue value={{ [translate('格式')]: item.media_type, [translate('大小')]: formatBytes(item.size), [translate('保存时间')]: formatTime(item.created_at), [translate('资源身份')]: item.id }} />
    {error && <p role="alert">{error}</p>}
    {origin && <section aria-label={translate('派生材料来源')}><h3>{translate('派生材料来源')}</h3>
      <p>{extractionCoverage(origin.partial)}</p>
      <RecordValue value={Object.fromEntries(sourceFacts(origin).map(row => [row.label, row.value]))} />
      {origin.notice && <p>{origin.notice}</p>}
      <button onClick={() => setTarget({ kind: 'resource', id: origin.input.id })}>{translate('查看派生原件')}</button>
      <button onClick={() => setTarget({ kind: 'call', id: origin.call_id })}>{translate('查看派生原 Call')}</button>
      <button onClick={() => setInfo('fields')}>{translate('各项来源字段在哪里')}</button>
      {!!origin.pages.length && <button onClick={() => setInfo('pages')}>{translate('工具报告的页面字节索引')}</button>}
    </section>}
    {!!source?.derived_results?.items.length && <><h3>{translate('已有派生结果')}</h3>
      {source.derived_results.items.map((result, index) => <button key={result.resource_id} onClick={() => setTarget({ kind: 'resource', id: result.resource_id })}>{translate('查看派生结果')} {index + 1} · v{result.plugin_version}{result.partial && ` · ${translate('部分结果')}`}</button>)}
      {source.derived_results.truncated && <p>{translate('还有更早结果，请在事件记录中查询 material.derived；这里只显示最近 20 项。')}</p>}
    </>}
    <div className="inline-actions">
      <button onClick={() => setTarget({ kind: 'resource', id: item.id })}>{translate('只读原记录')}</button>
      {isPlainTextMaterial(item.media_type) && <button disabled={!source && !error} onClick={() => setReading(true)}>{translate('正文分段读取')}</button>}
    </div>
  </section>
}

function Citations({ taskId, item }: { taskId: string; item: LibraryItem }) {
  const [cursor, setCursor] = useState<string>(), [error, setError] = useState('')
  const [page, setPage] = useState<Pick<LibraryPage<Citation>, 'items' | 'next_cursor'>>()
  useEffect(() => {
    let current = true
    void hostRequest<typeof page>({ type: 'host.library', action: 'citations', task_id: taskId, id: item.id, version: item.resource_ref.version, ...(cursor ? { cursor } : {}), limit: 10 })
      .then(result => { if (current) setPage(result) }).catch(reason => { if (current) setError(String(reason)) })
    return () => { current = false }
  }, [item.id, taskId, cursor])
  return <section aria-label={translate("资料引用")}>
    {error && <p role="alert">{error}</p>}
    {page?.items.map((entry, index) => <p key={`${entry.ref}:${index}`}><strong>{entry.task_title}{entry.page && translate(" · 第 {0} 页", entry.page)}</strong> · {entry.excerpt}</p>)}
    {cursor && <button onClick={() => setCursor(undefined)}>{translate("回到首批引用")}</button>}
    {page?.next_cursor && <button onClick={() => setCursor(page.next_cursor!)}>{translate("下一批引用")}</button>}
  </section>
}

type LibraryTarget = Pick<LibraryItem, 'id' | 'revision' | 'title'>
type SelectedItem = LibraryTarget & { bound: boolean; restriction: ReturnType<typeof bindingRestriction> }
type LibraryChange = 'bind' | 'unbind' | 'remove' | 'restore'
type BatchRemoval = { item: SelectedItem; preview: RemovalPreview }[]

export function Library({ taskId, active, version, onGuide, onAsk, children, history, showingHistory, onBrowse, importActions }: Props & { children: ReactNode; importActions?: ReactNode }) {
  const workspace = useSubmissionWorkspace()
  const host = useContext(StudyContext)?.capabilities
  const generation = taskId ? workspace.generation : host?.workspace_generation ?? ''
  const epoch = taskId ? workspace.epoch : host?.runtime_epoch ?? ''
  const writable = active && !!generation && !!epoch
  const [scope, setScope] = useState<LibraryScope>('global')
  const [kind, setKind] = useState<LibraryItem['kind']>(), [sort, setSort] = useState<typeof librarySorts[number]>('最新导入')
  const [query, setQuery] = useState(''), [inUse, setInUse] = useState<boolean>()
  const [cursor, setCursor] = useState<string>(), [revision, refresh] = useState(0)
  const [page, setPage] = useState<LibraryPage<LibraryItem>>(), [detail, setDetail] = useState('')
  const kindBar = useTabIndicator<HTMLDivElement>(showingHistory ? '' : kind ?? 'all')
  const sortBar = useTabIndicator<HTMLDivElement>(showingHistory ? '' : sort)
  const rows = useRef<HTMLDivElement>(null)
  usePageMotion(rows, showingHistory ? '' : JSON.stringify([scope, inUse, kind, sort]))
  const [singleBusy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('')
  const [processing, setProcessing] = useState<string[]>([])
  const notify = useToast()
  function reportRemoval(action: 'remove' | 'restore', count: number) {
    notify({ message: translate(action === 'remove' ? '已删除 {0} 份资料' : '已恢复 {0} 份资料，需重新绑定任务', count) })
  }
  const [summaryRun, setSummaryRun] = useState<{ id: string; previous: string; previousJobId?: string }>()
  const [removal, setRemoval] = useState<{ item: LibraryItem; preview: RemovalPreview }>()
  const [selection, setSelection] = useState<Map<string, SelectedItem>>()
  const [batchRemoval, setBatchRemoval] = useState<BatchRemoval>()
  const [progress, setProgress] = useState<string>()
  const busy = singleBusy || progress !== undefined
  const managing = !!selection
  const selected = Array.from(selection?.values() ?? [])
  const selectable = (item: LibraryItem) => !item.task_only && (!item.removed || item.accessible)
  const visible = page?.items.filter(selectable) ?? []
  const pageSelected = visible.length > 0 && visible.every(item => selection?.has(item.id))
  const bindable = selected.filter(item => !item.bound && !item.restriction)
  const bound = selected.filter(item => item.bound && !item.restriction)
  const batchSession = useRef(0)
  useEffect(() => {
    setSelection(undefined); setBatchRemoval(undefined); setProgress(undefined)
    return () => { batchSession.current++ }
  }, [taskId, generation, epoch, showingHistory, writable])
  useEffect(() => {
    if (!managing || busy || batchRemoval) return
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented) setSelection(undefined)
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [managing, busy, batchRemoval])
  const [attachments, setAttachments] = useWindowDraft<{ kind: string; id: string; name: string; resourceId?: string }[]>(taskId, 'composer-materials', [])
  const matchesResource = (entry: typeof attachments[number], id: string) => (entry.kind === 'resource' ? entry.id : entry.resourceId) === id
  const base = { type: 'host.library', ...(taskId ? { task_id: taskId } : {}) } as const
  const limit = 24
  const previousVersion = useRef(version)
  const menu = useWorkspaceMenu()
  useEffect(() => {
    if (!menu?.query) return
    browse('global'); setKind(undefined); setQuery(menu.query); menu.consumed()
  }, [menu?.query])
  useEffect(() => {
    if (previousVersion.current === version) return
    previousVersion.current = version
    if (detail) return
    reset(); setQuery(''); setKind(undefined); setInUse(undefined); setSort('最新导入')
    if (scope === 'removed') setScope('global')
  }, [version, scope, detail])
  useEffect(() => {
    if (showingHistory || !page?.items.some(item => ['queued','running'].includes(item.processing))) return
    const timer = setTimeout(() => refresh(value => value + 1), 450)
    return () => clearTimeout(timer)
  }, [page, showingHistory])
  const waitingIds = page && !busy ? selected.filter(item =>
    item.restriction === '处理中' && !page.items.some(row => row.id === item.id)).map(item => item.id) : []
  const pollRetries = useRef(new Map<string, { delay: number; after: number }>())
  const [pollErrors, setPollErrors] = useState(new Map<string, string>())
  useEffect(() => {
    const retries = pollRetries.current
    const waiting = new Set(waitingIds)
    for (const id of retries.keys()) if (!waiting.has(id)) retries.delete(id)
    setPollErrors(previous => {
      const remaining = new Map([...previous].filter(([id]) => waiting.has(id)))
      return remaining.size === previous.size ? previous : remaining
    })
    if (!taskId || !waitingIds.length) return
    let current = true
    async function poll() {
      const updates = new Map<string, SelectedItem | null>()
      for (const id of waitingIds) {
        if (!current) return
        const retry = retries.get(id)
        if (retry && retry.after > Date.now()) continue
        try {
          const entry = selectionEntry(await getItem(id))
          if (!current) return
          if (retries.delete(id)) setPollErrors(previous => {
            const next = new Map(previous)
            next.delete(id)
            return next
          })
          if (entry.restriction !== '处理中') updates.set(id, entry)
        } catch (reason) {
          if (!current) return
          const message = `${selection?.get(id)?.title ?? id}：${String(reason)}`
          const code = (reason as { code?: string })?.code
          if (code === 'NOT_FOUND' || code === 'FORBIDDEN' || code === 'INVALID_REQUEST') {
            setError(message)
            updates.set(id, null)
          } else {
            setPollErrors(previous => new Map(previous).set(id, message))
            const delay = Math.min((retry?.delay ?? 450) * 2, 10000)
            retries.set(id, { delay, after: Date.now() + delay })
          }
        }
      }
      if (!current) return
      if (updates.size) setSelection(previous => {
        if (!previous) return previous
        const next = new Map(previous)
        for (const [id, entry] of updates) {
          if (next.get(id)?.restriction !== '处理中') continue
          if (entry) next.set(id, entry)
          else next.delete(id)
        }
        return next
      })
      timer = setTimeout(poll, 450)
    }
    let timer = setTimeout(poll, 450)
    return () => { current = false; clearTimeout(timer) }
  }, [JSON.stringify(waitingIds), taskId, writable, generation, epoch])
  async function process(item: LibraryItem, action: 'cancel' | 'start' | 'retry_ocr' | 'summarize') {
    if (!writable || busy || processing.includes(item.id)) return
    setProcessing(previous => [...previous, item.id]); setError(''); setNotice('')
    if (action === 'summarize') setSummaryRun({ id: item.id, previous: item.job?.summary ?? '', previousJobId: item.job?.job_id })
    const key = { type: 'host.library.process', workspace_generation: generation, expected_epoch: epoch, operation_key: crypto.randomUUID() } as const
    try {
      await studyWrite(action === 'cancel' ? { ...key, action, job_id: item.job!.job_id }
        : action === 'summarize' ? { ...key, action, ...item.resource_ref, model_config_id: workspace.modelId! }
        : { ...key, action, ...item.resource_ref })
    } catch (reason) { setError(`${item.title}：${String(reason)}`) }
    finally { setProcessing(previous => previous.filter(id => id !== item.id)); refresh(value => value + 1) }
  }
  function list(cursor?: string, size = limit) {
    const options = { query, sort, limit:size, ...(cursor ? { cursor } : {}), ...(kind ? { kind } : {}), ...(inUse === undefined ? {} : { in_use: inUse }) }
    return hostRequest<LibraryPage<LibraryItem>>(taskId
        ? { ...base, task_id: taskId, action: 'list', scope, ...options, ...(scope === 'task' ? { include_task_resources: true } : {}) }
        : { type: 'host.library', action: 'list', scope: scope === 'removed' ? 'removed' : 'global', ...options })
  }
  const listKey = JSON.stringify([taskId, scope, query, sort, kind, inUse, cursor])
  const loadedKey = useRef('')
  useEffect(() => {
    let current = true
    if (showingHistory) return
    if (!detail && (loadedKey.current !== listKey || !page?.items.some(item => ['queued','running'].includes(item.processing)))) setPage(undefined)
    const timer = setTimeout(() => {
      void list(cursor).then(result => {
        if (!current) return
        loadedKey.current = listKey
        setPage(result)
        setSelection(previous => {
          if (!previous) return previous
          const next = new Map(previous)
          for (const item of result.items) {
            if (next.has(item.id)) next.set(item.id, selectionEntry(item))
          }
          return next
        })
      }).catch(reason => {
        if (!current) return
        if (cursor && reason.code === 'INVALID_CURSOR') setCursor(undefined)
        else setError(String(reason))
      })
    }, query ? 150 : 0)
    return () => { current = false; clearTimeout(timer) }
  }, [taskId, scope, query, sort, kind, inUse, version, revision, cursor, showingHistory])
  function reset() {
    setCursor(undefined); setDetail(''); setError(''); setNotice(''); setBatchRemoval(undefined)
    if (managing) setSelection(new Map())
  }
  function browse(next: LibraryScope, usage?: boolean) {
    if (scope !== next || inUse !== usage) setPage(undefined)
    reset(); setScope(next); setInUse(usage); onBrowse?.()
  }
  async function writeItem(item: LibraryTarget, action: LibraryChange, preview?: RemovalPreview) {
    const key = { ...base, workspace_generation: generation, expected_epoch: epoch, operation_key: crypto.randomUUID(), id: item.id, expected_revision: item.revision }
    if (action === 'remove') await studyWrite({ ...key, action, preview_id: preview!.preview_id, confirm: true })
    else if (action === 'restore') await studyWrite({ ...key, action })
    else await studyWrite({ ...key, action, task_id: taskId })
    if (taskId && (action === 'unbind' || action === 'remove')) setAttachments(previous => previous.filter(entry => !matchesResource(entry, item.id)))
  }
  async function change(item: LibraryItem, action: LibraryChange | 'remove_preview') {
    if (busy || !writable || processing.includes(item.id)) return
    if ((action === 'bind' || action === 'unbind') && bindingRestriction(item, taskId, writable)) return
    if (action === 'remove' && !removal?.preview.can_remove) return
    setBusy(true); setError(''); setNotice('')
    try {
      if (action === 'remove_preview') {
        const preview = await hostRequest<RemovalPreview>({ ...base, action, id: item.id })
        setRemoval({ item, preview }); return
      }
      await writeItem(item,action,removal?.preview)
      if (action === 'remove' || action === 'restore') {
        setDetail('')
        reportRemoval(action, 1)
      }
      setNotice({ bind: "已绑定到当前任务", unbind: "已取消绑定，原件和历史引用已保留", remove: "资料已删除", restore: "已恢复，请按需重新绑定" }[action])
      setRemoval(undefined); refresh(value => value + 1)
      return true
    } catch (reason) {
      setRemoval(undefined); setError(String(reason)); refresh(value => value + 1)
      notify({ message: translate('请核对资料操作结果'), tone: 'danger' })
    }
    finally { setBusy(false) }
  }
  function getItem(id: string) {
    return hostRequest<LibraryItem>({ ...base, task_id: taskId, action: 'get', id })
  }
  function selectionEntry(item: LibraryItem): SelectedItem {
    const { id, title, revision, bound } = item
    return { id, title, revision, bound, restriction: bindingRestriction(item, taskId, writable) }
  }
  function selectItems(items: LibraryItem[], remove = false, next = new Map(selection)) {
    for (const item of items.filter(selectable)) {
      if (remove) next.delete(item.id)
      else next.set(item.id, selectionEntry(item))
    }
    return next
  }
  async function batch(action: LibraryChange | 'select' | 'preview') {
    if (busy || !writable || !managing || (action === 'remove' && !batchRemoval)) return
    const session = batchSession.current
    setProgress('…'); setError(''); setNotice('')
    try {
      if (action === 'select') {
        const all = new Map<string,SelectedItem>()
        let next: string | undefined
        do {
          const result = await list(next,100)
          if (session !== batchSession.current) return
          selectItems(result.items,false,all)
          setProgress(`${result.offset + result.items.length} / ${result.total}`)
          next = result.next_cursor ?? undefined
        } while (next)
        setSelection(all)
        return
      }
      const targets: { item: SelectedItem; preview?: RemovalPreview }[] = action === 'remove' ? batchRemoval! :
        (action === 'bind' ? bindable : action === 'unbind' ? bound : selected).map(item => ({ item }))
      const previews: BatchRemoval = []
      const failures = new Map<string,SelectedItem>()
      let firstError = ''
      for (const [index,target] of targets.entries()) {
        const { item } = target
        if (session !== batchSession.current) return
        setProgress(`${index + 1} / ${targets.length}`)
        if (action === 'preview') {
          const preview = await hostRequest<RemovalPreview>({ ...base, action:'remove_preview', id:item.id })
          if (!preview.can_remove) throw new Error(translate('「{0}」暂不可删除，请取消勾选后重试。', item.title))
          previews.push({item,preview})
          continue
        }
        let latest = item
        try {
          if (action === 'bind' || action === 'unbind') {
            const updated = await getItem(item.id)
            if (session !== batchSession.current) return
            latest = selectionEntry(updated)
            if (latest.restriction) throw new Error(translate(latest.restriction))
            if (latest.bound !== item.bound || latest.revision !== item.revision) throw new Error(translate('资料状态已变化，请刷新后重试'))
          }
          await writeItem(item,action,target.preview)
        } catch (reason) {
          failures.set(item.id,latest)
          firstError ||= `${item.title}：${String(reason)}`
        }
      }
      if (session !== batchSession.current) return
      if (action === 'preview') { setBatchRemoval(previews); return }
      setBatchRemoval(undefined); setSelection(failures.size ? failures : undefined)
      setNotice(translate('已完成 {0} 项操作',targets.length-failures.size))
      if ((action === 'remove' || action === 'restore') && targets.length > failures.size) reportRemoval(action, targets.length - failures.size)
      if (failures.size) notify({ message: translate('请核对资料操作结果'), tone: 'danger' })
      if (failures.size) setError(translate('{0} 项未完成。{1}',failures.size,firstError))
      setCursor(undefined); refresh(value => value + 1)
    } catch (reason) { if (session === batchSession.current) setError(String(reason)) }
    finally { if (session === batchSession.current) setProgress(undefined) }
  }
  function ask(item: LibraryItem, question: string) {
    if (onAsk?.(question)) {
      setAttachments(previous => previous.some(entry => matchesResource(entry, item.id))
        ? previous : [...previous, { kind: 'resource', id: item.id, name: item.title }])
      setDetail('')
    }
  }
  async function askFromMenu(item: LibraryItem, question: string) {
    if (!taskId || !writable || !item.accessible || item.removed || busy || processing.includes(item.id)) return
    if (item.bound || item.task_only || await change(item, 'bind')) ask(item, question)
  }
  return <section className="record-browser material-list global-library" aria-label={translate("全局资料库")}>
    <header className="materials-heading" inert={managing && busy}>
      <h2>{translate('资料库')}</h2>
      {!showingHistory && <div className="material-search"><WorkspaceIcon name="search" /><input type="search" aria-label={translate("搜索资料")} placeholder={translate("搜索资料名称或正文…")} value={query} onChange={event => { reset(); setQuery(event.target.value) }} /></div>}
      {!managing && (showingHistory || scope !== 'removed') && importActions}
    </header>
    {!managing && (showingHistory || scope !== 'removed') && children}
    {!showingHistory && <div className="record-tools material-list-tools" inert={managing && busy}>
      <div ref={kindBar} className="study-library-filter">
      <button aria-pressed={!kind} onClick={() => { reset(); setKind(undefined) }}>{translate("全部")}</button>
      {libraryKinds.map(value => <button key={value} aria-pressed={kind === value} onClick={() => { reset(); setKind(value) }}>{translate(value)}</button>)}
      </div>
      <div ref={sortBar} className="study-library-filter" role="group" aria-label={translate('资料排序')}>{librarySorts.filter(value => taskId || value !== '已绑定优先').map(value => <button key={value} aria-pressed={value === sort} onClick={() => { reset(); setSort(value) }}>{translate(value)}</button>)}</div>
    </div>}
    <nav className="library-scopes" aria-label={translate('材料浏览方式')} inert={managing && busy}>
      <button aria-pressed={!showingHistory && scope === 'global' && inUse === undefined} onClick={() => browse('global')}>{translate('全部资料')}</button>
      {taskId && <button aria-pressed={!showingHistory && scope === 'task'} onClick={() => browse('task')}>{translate('当前任务')}</button>}
      <button aria-pressed={!showingHistory && inUse === true} onClick={() => browse('global', true)}>{translate('已使用')}</button>
      <button aria-pressed={!showingHistory && inUse === false} onClick={() => browse('global', false)}>{translate('未使用')}</button>
      <button aria-pressed={!showingHistory && scope === 'removed'} onClick={() => browse('removed')}>{translate('已删除')}</button>
      {history}
      {!showingHistory && <div className="library-controls">
        <button aria-expanded={managing} disabled={busy || !!processing.length || !writable || (!managing && !visible.length && !page?.next_cursor && !cursor)} onClick={() => {
          setError(''); setNotice(''); setSelection(managing ? undefined : new Map())
        }}>{translate(managing ? '完成' : '批量管理')}</button>
        <button className="library-refresh" disabled={busy} aria-label={translate('刷新列表')} title={translate('刷新列表')} onClick={() => { reset(); refresh(value => value + 1) }}><WorkspaceIcon name="refresh" /></button>
      </div>}
    </nav>
    {!showingHistory && <>
    {managing && <div className="library-batch" role="group" aria-label={translate('批量管理')}>
      <strong role="status">{progress ?? translate('已选 {0} 份材料', selected.length)}</strong>
      <button disabled={busy || !visible.length} onClick={() => setSelection(selectItems(visible, pageSelected))}>{translate(pageSelected ? '取消本页' : '本页全选')}</button>
      {page && page.total > limit && <button disabled={busy} onClick={() => void batch('select')}>{translate('全选筛选结果')}</button>}
      <button disabled={busy || !selected.length} onClick={() => setSelection(new Map())}>{translate('清空选择')}</button>
      <div className="library-controls">
        {scope === 'removed' ? <button disabled={busy || !selected.length} onClick={() => void batch('restore')}>{translate('批量恢复')}</button> : <>
          {taskId && <>
            <button disabled={busy || !bindable.length} onClick={() => void batch('bind')}>{translate('绑定 ({0})', bindable.length)}</button>
            <button disabled={busy || !bound.length} onClick={() => void batch('unbind')}>{translate('解绑 ({0})', bound.length)}</button>
          </>}
          <button className="batch-delete" disabled={busy || !selected.length} onClick={() => void batch('preview')}>{translate('批量删除')}</button>
        </>}
      </div>
    </div>}
    {singleBusy && <OperationStatus stage={translate('正在处理资料…')} />}
    {[...pollErrors].map(([id, message]) => <p key={id} role="alert" className="error">{message}</p>)}
    {error && <p role="alert" className="error">{error}</p>}{notice && <p role="status">{translate(notice)}</p>}
    {page && !page.total && <p className="material-empty">{query || kind || inUse !== undefined ? translate("没有匹配的资料") : scope === 'task' ? translate("尚未绑定资料，请从「全部资料」选择。") : scope === 'removed' ? translate("没有已删除的资料") : translate("暂无资料，选择文件或粘贴文本开始。")}</p>}
    <div ref={rows} className="object-list record-rows">{page?.items.map(item => {
      const expanded = detail === item.id, job = item.job
      const pending = processing.includes(item.id)
      const running = job?.state === 'queued' || job?.state === 'running'
      const run = summaryRun?.id === item.id ? summaryRun : undefined
      const generating = running || (!!run && !error && run.previousJobId === job?.job_id)
      const summaryError = !generating && ((run && error) || (job?.state === 'failed' && job.error) || (job?.state === 'cancelled' && '已取消'))
      const playable = playableMaterial(item)
      const restriction = bindingRestriction(item, taskId, writable)
      const bindingDisabled = busy || pending || !!restriction
      const binding = !item.removed && !item.task_only && !managing && <label className="study-bind" title={restriction ? translate(restriction) : translate('绑定到当前任务')}>
        <span>{translate(!taskId || !writable ? restriction! : item.bound ? '取消绑定' : '绑定')}</span>
        <button className="pl-switch" role="switch" aria-checked={item.bound} disabled={bindingDisabled}
          aria-label={translate('绑定到当前任务：{0}', item.title)} aria-description={restriction && translate(restriction)}
          onClick={() => void change(item, item.bound ? 'unbind' : 'bind')} />
      </label>
      const needsProcessing = !item.task_only && item.accessible && !item.removed && !playable && (!job || job.completed < 4)
      const processingStatus = !needsProcessing ? '' : !job ? translate('未处理')
        : job.state === 'queued' ? translate('排队中…')
        : running ? `${translate('处理中')} · ${translate(job.completed === 1 && job.ocr ? 'OCR 识别' : stages[job.completed] ?? '处理中')}`
        : job.state === 'failed' ? job.error === 'PDF_NO_TEXT'
          ? translate('没有文字层。{0}', job.can_ocr ? translate('可用本地 OCR 识别。') : translate('本机 OCR 不可用，请粘贴文本。'))
          : translate(job.error || '处理失败')
        : translate('已取消 · 完成的阶段已保留')
      const deletion = (showLabel: boolean) => item.task_only ? null : item.removed
        ? <button disabled={busy || !writable || !item.accessible} onClick={() => void change(item,'restore')}>{translate('恢复资料')}</button>
        : <button className="library-delete" aria-label={translate('删除资料')} title={translate('删除资料')} disabled={busy || !writable} onClick={() => void change(item,'remove_preview')}><WorkspaceIcon name="trash" />{showLabel && translate('删除')}</button>
      const cited = attachments.some(entry => matchesResource(entry, item.id))
      const citeLabel = cited ? translate('已引用') : item.bound || item.task_only ? translate('引用到 Agent') : translate('绑定并引用')
      const canCite = taskId && active && item.accessible && !item.removed && onAsk
      const citeDisabled = busy || pending || !writable || cited || attachments.length >= 50 || (!item.task_only && !!restriction)
      const cite = () => askFromMenu(item, '')
      const usage = item.bound || item.task_only ? 'current' : item.bindings.length ? 'used' : 'unused'
      const processLabel = running ? translate('取消处理') : job?.can_ocr ? translate('用 OCR 重试') : job ? translate('重新处理') : translate('开始处理')
      return <Fragment key={item.id}>
        <div className="material-list-row" role="group" aria-label={item.title} data-selected={selection?.has(item.id)} aria-busy={pending}
          onClick={managing && !busy && selectable(item) ? () => setSelection(selectItems([item], selection.has(item.id))) : undefined}
          onContextMenu={event => {
          if (managing) { event.preventDefault(); return }
          const disabled = bindingDisabled || !item.accessible
          menu?.open(event, { title: item.title, icon: 'cards', quick: [
            { label: translate('预览'), icon: 'doc', disabled: item.removed, run: () => setDetail(item.id) },
            { label: item.bound ? translate('取消绑定') : translate('绑定到当前任务'), short: item.bound ? translate('解绑') : translate('绑定'), icon: 'link', disabled: bindingDisabled, run: () => change(item, item.bound ? 'unbind' : 'bind') },
            { label: translate('让 Agent 总结'), short: translate('总结'), icon: 'sparkle', disabled: disabled || !onAsk, run: () => askFromMenu(item, translate('总结《{0}》的要点', item.title)) },
            { label: translate('复制名称'), short: translate('复制'), icon: 'copy', run: () => navigator.clipboard.writeText(item.title).catch(() => setError(translate('复制失败'))) }
          ], items: [
            { label: citeLabel, icon: 'chat', disabled: !canCite || citeDisabled, run: cite },
            { label: translate('根据它出题'), icon: 'help', disabled: disabled || !onAsk, run: () => askFromMenu(item, translate('根据《{0}》出 3 道题', item.title)) },
            { label: item.removed ? translate('恢复资料') : translate('从资料库移除'), icon: item.removed ? 'restore' : 'trash', danger: !item.removed, separator: true,
              disabled: busy || !writable || item.task_only || item.removed && !item.accessible, run: () => change(item, item.removed ? 'restore' : 'remove_preview') }
          ] })
        }}>
          <button className="record-row" aria-expanded={managing ? undefined : expanded} role={managing ? 'checkbox' : undefined}
            aria-checked={selection?.has(item.id)} aria-label={managing ? item.title : undefined} disabled={managing && (busy || !selectable(item))}
            onClick={managing ? undefined : () => setDetail(expanded ? '' : item.id)}>
            <span className="study-resource-type" data-type={item.kind} role="img" aria-label={translate(item.kind)} title={translate(item.kind)}>
              <WorkspaceIcon name={item.kind === '图片' ? 'photo' : item.kind === '音频' ? 'audio' : 'doc'} />
            </span>
            <span className="record-row-main">
              <strong title={item.title}>{item.title}</strong>
              <small title={processingStatus || undefined}>
                {item.accessible ? formatBytes(item.size) : translate('原件不可访问')}
                {processingStatus && <span className="library-ready" data-state={job?.state} aria-live="polite">{processingStatus}</span>}
                {job && job.completed >= 4 && <><span className="library-ready" data-state={running ? job.state : 'done'}>{running ? translate('正在生成摘要…') : translate('已解析')}</span>{job.ocr || item.kind === '图片' ? translate(' · OCR 识别') : ''}{item.kind === 'PDF' ? translate(' · {0} 页', job.pages) : ''}</>}
                {!processingStatus && !job && item.accessible && !item.removed && <span className="library-ready" data-state="imported">{translate('已入库')}</span>}
                {item.citation_count > 0 && <span className="library-ready">{translate('引用 {0} 次', item.citation_count)}</span>}
              </small>
            </span>
          </button>
          {(pending || running) && <span className="library-progress" role="progressbar" aria-label={translate('正在处理：{0}', item.title)} />}
          {managing ? <span className="library-check" aria-hidden="true">{selection.has(item.id) && <WorkspaceIcon name="check" />}</span> : !item.removed && deletion(false)}
          <footer className="library-card-footer">
          {!item.removed && <span className="library-usage" data-usage={usage} title={translate('已绑定 {0} 个任务', item.task_only ? 1 : item.bindings.length)}>
            {usage === 'current' ? translate('当前任务') : usage === 'used' ? translate('已使用') : translate('未使用')}
            {item.bindings.length > 1 && <b>×{item.bindings.length}</b>}
          </span>}
          {!managing && (taskId || item.removed || (needsProcessing && active)) && <div className="library-card-actions">
            {needsProcessing && active && <button className="library-process" title={processLabel} aria-label={processLabel} aria-busy={pending} disabled={busy || pending || !writable} onClick={() => void process(item, running ? 'cancel' : job?.can_ocr ? 'retry_ocr' : 'start')}>
              <WorkspaceIcon name={running ? 'stop' : job ? 'refresh' : 'play'} />
            </button>}
            {canCite && <button className="library-cite" aria-label={citeLabel} title={citeLabel} disabled={citeDisabled} onClick={cite}><WorkspaceIcon name={cited ? 'check' : 'chat'} /></button>}
            {!!taskId && binding}
            {item.removed && deletion(false)}
          </div>}
          {!taskId && binding}
          </footer>
        </div>
        {expanded && !removal && <LibraryReader item={item} taskId={taskId} onGuide={onGuide} close={() => { setDetail(''); setSummaryRun(undefined) }} query={query.trim()}
          generating={generating} regenerate={<>
            {writable && !workspace.modelId && <span role="status">{translate('请先在设置中配置 AI 主模型。')}</span>}
            {writable && workspace.modelId && <button aria-busy={generating} aria-disabled={busy || generating} onClick={() => {
              if (!busy && !generating) void process(item, 'summarize')
            }}><WorkspaceIcon name="refresh" />{generating ? translate('正在生成摘要…') : job?.summary ? translate('重新生成摘要') : translate('生成摘要')}</button>}
            {writable && running && <button disabled={busy || pending} onClick={() => void process(item, 'cancel')}>{translate('取消处理')}</button>}
            {summaryError ? <span role="alert">{modelErrorMessage(translate(summaryError))}</span> : run && !generating && job?.state === 'done' && <span role="status">{translate(run.previous === job.summary ? '已重新生成，摘要内容未变化。' : '摘要已更新')}</span>}
          </>} actions={<>
          {deletion(true)}
          {canCite && <button disabled={citeDisabled} onClick={cite}>{citeLabel}</button>}
          {item.accessible && item.bound && active && onAsk && <>
            <button className="reader-ask" onClick={() => ask(item,translate('请根据《{0}》回答：', item.title))}>{translate('针对资料提问')}</button>
            <button onClick={() => ask(item,translate('请根据《{0}》出两道练习题。', item.title))}>{translate('用这份资料出题')}</button>
          </>}
          {binding}
        </>} />}
      </Fragment>
    })}</div>
    {page && page.total > limit && <div className="inline-actions" inert={busy}><button disabled={!cursor} onClick={() => setCursor(page.previous_cursor ?? undefined)}>{translate("上一页")}</button>
      <span>{page.offset + 1}–{page.offset + page.items.length} / {page.total}</span><button disabled={!page.next_cursor} onClick={() => setCursor(page.next_cursor!)}>{translate("下一页")}</button></div>}
    </>}
    {batchRemoval && <DialogFocus><div className="overlay"><section className="modal library-confirm" role="dialog" aria-label={translate('批量删除')} aria-modal="true" onKeyDown={event => {
      if (event.key === 'Escape' && !busy) { event.stopPropagation(); setBatchRemoval(undefined) }
    }}>
      <h2>{translate('删除选中的 {0} 份资料？', batchRemoval.length)}</h2>
      <p>{translate('将解除 {0} 条任务绑定。', batchRemoval.reduce((total, entry) => total + entry.preview.bindings, 0))}</p>
      <p>{translate('保留原件和历史引用，可在「已删除」中恢复。')}</p>
      <div className="inline-actions"><button disabled={busy} onClick={() => setBatchRemoval(undefined)}>{translate('取消')}</button><button disabled={busy} onClick={() => void batch('remove')}>{progress ?? translate('确认删除')}</button></div>
    </section></div></DialogFocus>}
    {removal && <DialogFocus><div className="overlay"><section className="modal library-confirm" role="dialog" aria-label={translate("删除资料")} aria-modal="true" onKeyDown={event => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); setRemoval(undefined) } }}>
      <h2>{translate('删除「{0}」？', removal.item.title)}</h2>
      {removal.preview.bindings > 0 && <p>{translate('将解除 {0} 个任务的绑定。', removal.preview.bindings)}</p>}
      <p>{translate('保留原件和历史引用，可在「已删除」中恢复。')}</p>
      {!removal.preview.can_remove && <p>{translate('资料或关联任务暂不可用，请刷新后重试。')}</p>}
      <div className="inline-actions"><button disabled={busy} onClick={() => setRemoval(undefined)}>{translate("取消")}</button><button disabled={!removal.preview.can_remove || busy} onClick={() => void change(removal.item,'remove')}>{translate("确认删除")}</button></div>
    </section></div></DialogFocus>}
  </section>
}

function Segments({ item, query }: { item: LibraryItem; query: string }) {
  const [cursor, setCursor] = useState<string>(), [error, setError] = useState('')
  const [page, setPage] = useState<LibraryPage<{ ordinal: number; page: number; text: string }>>()
  useEffect(() => {
    let current = true
    const base = { type: 'host.library.process', ...item.resource_ref, limit: 4, ...(cursor ? { cursor } : {}) } as const
    void hostRequest<typeof page>(query ? { ...base, action: 'search', query } : { ...base, action: 'result' })
      .then(result => { if (current) setPage(result) }).catch(reason => { if (current) setError(String(reason)) })
    return () => { current = false }
  }, [item.id, item.resource_ref.version, query, cursor])
  return <section aria-label={translate("提取正文")}>{error && <p role="alert">{error}</p>}
    {page?.items.map(part => <p key={part.ordinal}><strong>{item.kind === 'PDF' ? translate("第 {0} 页", part.page) : translate("段落 {0}", part.ordinal + 1)} · </strong><span data-note-page={part.page}>{part.text}</span></p>)}
    {cursor && <button onClick={() => setCursor(page?.previous_cursor ?? undefined)}>{translate("上一批段落")}</button>}
    {page?.next_cursor && <button onClick={() => setCursor(page.next_cursor!)}>{translate("下一批段落")}</button>}
  </section>
}

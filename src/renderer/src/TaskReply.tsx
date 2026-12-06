import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { LearningSource, Snapshot, TaskMessage, TaskMessagePage, TaskMessageText } from '../../shared/types'
import type { LearningResume } from '../../shared/learning-continuity'
import type { GuidanceSelection } from '../../shared/learning-guidance'
import { plainContentPreview, renderContentMarkup } from '../../shared/formatted-content'
import '../../shared/formatted-content.css'
import { hostRequest } from './ModelSettings'
import { MaterialBinaryPreview } from './MaterialBinaryPreview'
import { WorkspaceIcon } from './WorkspaceIcon'
import type { FlowApproval } from './ExecutionFlow'
import { LearningHelp } from './LearningHelp'
import { LearningPresentation, useLearningFragment } from './LearningPresentation'

export function isPublicationReceipt(message: TaskMessage) {
  return message.delivery === 'learning-artifact' || message.kind === 'conversation.delivery'
}

export function TaskReply({ snapshot, scroll, visible, locate, follow, modelId, resumed, openResumeQuestion, openPublished, execution }: {
  snapshot: Snapshot; scroll: RefObject<HTMLDivElement | null>
  visible: boolean
  follow?: number
  modelId?: string
  resumed?: LearningResume & { messageId: string }
  openResumeQuestion?(question: NonNullable<Extract<GuidanceSelection, { kind: 'new' }>['question']>): void
  openPublished?(): void
  locate?: FlowApproval | { messageId: string }
  execution?: {
    underMessage(message: TaskMessage, visible: ReadonlyMap<string, TaskMessage>): ReactNode
    unplaced(visible: ReadonlyMap<string, TaskMessage>): ReactNode
    openContent(messageId?: string): void
    openMaterial?(requestId: string, documentId?: string): void
    openPage?(page: NonNullable<TaskMessage['learning_page']>): void
    replyToQuestion?(id: string): void
  }
}) {
  const taskId = snapshot.task.id
  const [items, setItems] = useState<TaskMessage[]>([])
  const [older, setOlder] = useState<string | null>(null)
  const [ready, setReady] = useState(false), [loading, setLoading] = useState(false)
  const [error, setError] = useState(''), [retry, setRetry] = useState(0)
  const after = useRef<string | null>(null), loaded = useRef(false), mounted = useRef(false), readingOlder = useRef(false)
  const position = useRef<{ follow?: boolean; id?: string; offset?: number; jump?: string; approvalId?: string } | null>(null)
  const located = useRef<typeof locate>(undefined)
  const following = useRef(follow)
  const tail = useRef<HTMLDivElement>(null)
  const shown = useRef(new Map<string, HTMLElement>())
  const watermark = snapshot.records.at(-1)?.id
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  const compact = !!execution?.openMaterial
  const materialEntries = new Map<string, string>(), receiptAliases = new Map<string, string>()
  const visibleItems = execution ? items.filter(item => {
    if (compact && item.delivery === 'learning-material' && item.request_id && item.learning_document_id) {
      const entry = materialEntries.get(item.learning_document_id)
      if (entry) { receiptAliases.set(item.id, entry); return false }
      materialEntries.set(item.learning_document_id, item.id)
    }
    return item.role === 'user' || isPublicationReceipt(item) || compact &&
      ['learning-material', 'learning-sidebar', 'learning-clarification', 'learning-coordination', 'learning-action'].includes(item.delivery ?? '')
  }) : items
  const shownMessage = (id: string) => shown.current.get(receiptAliases.get(id) ?? id)

  const merge = (batch: TaskMessage[]) => setItems(previous => {
    const ordered = new Map(previous.map(item => [item.id, item]))
    for (const message of batch) ordered.set(message.id, message)
    return [...ordered.values()].sort((left, right) => left.sequence - right.sequence)
  })
  const capturePosition = () => {
    const top = scroll.current?.getBoundingClientRect().top ?? 0
    for (const [id, node] of shown.current) {
      if (node.getBoundingClientRect().bottom <= top) continue
      const header = node.firstElementChild
      if (header) return { id, offset: header.getBoundingClientRect().top - top }
    }
    return null
  }
  useEffect(() => {
    if (!visible) return
    let stale = false
    async function sync() {
      try {
        do {
          const cursor = after.current
          const page = await hostRequest<TaskMessagePage>({ type: 'host.messages.page', task_id: taskId, ...(cursor ? { after: cursor } : {}) })
          if (stale) return
          after.current = page.update_cursor
          const viewport = scroll.current
          if (!loaded.current) setOlder(page.older_cursor)
          if (page.items.length) {
            const nearEnd = !viewport || viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 72
            if (!position.current) position.current = !loaded.current || nearEnd ? { follow: true } : capturePosition()
            merge(page.items)
          }
          loaded.current = true
          setReady(true); setError('')
          if (!page.more_updates) break
        } while (!stale)
      } catch { if (!stale) setError('无法读取对话。') }
    }
    void sync()
    return () => { stale = true }
  }, [taskId, watermark, snapshot.record_total, retry, scroll, visible])

  useLayoutEffect(() => {
    const viewport = scroll.current, anchor = position.current
    if (!visible || !viewport?.clientHeight) return
    if (following.current !== follow) {
      following.current = follow
      viewport.scrollTop = viewport.scrollHeight
    }
    if (!anchor) return
    position.current = null
    if (anchor.jump || anchor.approvalId) {
      const card = anchor.approvalId ? document.getElementById(`approval-${anchor.approvalId}`) : null
      const node = card ?? (anchor.jump ? shownMessage(anchor.jump) : null)
      if (node) { node.focus({ preventScroll: true }); node.scrollIntoView({ block: 'nearest' }); return }
    }
    if (anchor.follow && tail.current) viewport.scrollTop = viewport.scrollHeight
    if (anchor.id && anchor.offset !== undefined) {
      const header = shown.current.get(anchor.id)?.firstElementChild
      if (header) viewport.scrollTop += header.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.offset
    }
  })

  async function history(jump?: string, approvalId?: string) {
    const current = jump ? shownMessage(jump) : null
    if (current || !older || !jump && approvalId) {
      const node = (approvalId ? document.getElementById(`approval-${approvalId}`) : null) ?? current
      node?.focus({ preventScroll: true }); node?.scrollIntoView({ block: 'nearest' })
      return
    }
    if (!older || readingOlder.current) return
    readingOlder.current = true
    setLoading(true); setError('')
    try {
      let cursor: string | null = older
      const batch: TaskMessage[] = []
      do {
        const page: TaskMessagePage = await hostRequest<TaskMessagePage>({ type: 'host.messages.page', task_id: taskId, before: cursor })
        if (!mounted.current) return
        batch.push(...page.items)
        cursor = page.older_cursor
      } while (jump && cursor && !batch.some(item => item.id === jump))
      position.current = { ...capturePosition(), jump, approvalId }
      merge(batch); setOlder(cursor)
    } catch { if (mounted.current) setError('无法读取更早的消息。') }
    finally { readingOlder.current = false; if (mounted.current) setLoading(false) }
  }

  useEffect(() => {
    if (!visible || !locate || located.current === locate || !ready || loading) return
    located.current = locate
    void history(locate.messageId, 'approvalId' in locate ? locate.approvalId : undefined)
  }, [locate, ready, loading, visible])

  const byId = new Map(visibleItems.map(item => [item.id, item]))
  const replies = new Map<string, TaskMessage[]>()
  if (compact) for (const item of visibleItems) {
    if (item.role === 'assistant' && item.reply_to && byId.get(item.reply_to)?.role === 'user')
      replies.set(item.reply_to, [...replies.get(item.reply_to) ?? [], item])
  }
  const hasParent = (item: TaskMessage) => compact && item.role === 'assistant' && item.reply_to != null && replies.has(item.reply_to)
  const messages = compact ? visibleItems.flatMap(item => hasParent(item) ? [] : [item, ...replies.get(item.id) ?? []]) : visibleItems
  const answered = new Set(items.filter(item => item.role === 'assistant' && !isPublicationReceipt(item)).map(item => item.reply_to))
  const resolved = new Set(items.filter(item => item.role === 'user').map(item => item.reference_message_id))
  const generating = new Set(snapshot.harness?.runs.filter(run => run.preview || run.wait_reason === 'model_generating').map(run => run.message_id))
  const activeObject = resumed?.object_id ?? [...items].reverse().find(item => item.learning_object_id)?.learning_object_id
  const origin = activeObject && items.find(item => item.learning_object_id === activeObject && item.role === 'user')
  const helpAnchor = origin && (items.find(item => item.reply_to === origin.id && item.delivery === 'learning-text') ?? origin)
  return <section className={execution ? 'task-reply' : 'learning-thread'} aria-label={execution ? '请求执行' : '任务对话'}>
    {error && <p role="alert" className="conversation-error">{error} <button onClick={() => { setError(''); setRetry(value => value + 1) }}>重试</button></p>}
    {!messages.length && !error && (execution ? <p className="agent-ready">{ready ? execution.openMaterial ? '还没有学习请求。' : '暂无执行记录。' : '正在读取请求…'}</p> : <section className="empty-state learning-empty"><h2>{ready ? '想学什么？' : '正在读取辅导记录…'}</h2>{ready && <p>可以问一个概念、请我解释一道题，或先要一点提示。</p>}</section>)}
    {older && <button type="button" className="conversation-history" disabled={loading} onClick={() => void history()}>{loading ? '正在读取…' : '加载更早消息'}</button>}
    {messages.map((message, index) => {
      const author = message.role === 'user' ? '你' : 'Agent'
      const parent = message.reply_to ? byId.get(message.reply_to) : undefined
      const showReference = message.reply_to && message.reply_to !== messages[index - 1]?.id
      const sourceId = message.reference_message_id !== message.reply_to ? message.reference_message_id : null
      const source = sourceId ? byId.get(sourceId) : undefined
      const resumeSelection = resumed?.messageId === message.id && resumed.selection?.kind === 'new' ? resumed.selection : undefined
      const sidebarReply = compact && (message.delivery === 'learning-sidebar' || message.delivery === 'learning-clarification' || message.delivery === 'learning-coordination')
      const excerpt = compact ? message.text.trim() : message.text
      const learningReceipt = compact && message.delivery === 'learning-material' && message.request_id
      const label = message.role === 'user' ? '学习请求' : message.delivery === 'learning-clarification' ? 'Agent 需要确认' : message.delivery === 'learning-sidebar' ? 'Agent 回复' : message.delivery === 'learning-coordination' ? 'Agent 进展' : message.delivery === 'learning-action' ? '操作结果' : message.delivery === 'learning-material' ? '学习材料回执' : '发布回执'
      return <article key={message.id} ref={node => { if (node) shown.current.set(message.id, node); else shown.current.delete(message.id) }} tabIndex={-1} className={execution ? 'agent-message' : 'learning-turn'} data-author={message.role} data-delivery={message.delivery} data-linked={hasParent(message) || undefined} aria-label={execution ? label : `${author}的消息`}>
        {learningReceipt ? <header><button type="button" className="agent-receipt-link" onClick={() => execution.openMaterial?.(learningReceipt, message.learning_document_id)}><WorkspaceIcon name="doc" /><span>{message.learning_document_title || '查看学习材料'}</span></button></header>
          : <header>{!compact && <span><WorkspaceIcon name={message.role === 'user' ? 'chat' : 'agent'} /></span>}<b>{execution ? message.role === 'user' ? compact ? '你' : '请求' : label : message.role === 'user' ? '你' : '辅导答复'}</b></header>}
        {execution ? <>
          {sidebarReply ? message.truncated || message.text.length > 260 ? <div className="agent-response">
            <p className="task-reply-text agent-response-preview">{plainContentPreview(message.text).slice(0, 160).trimEnd() || '展开查看详情'}…</p>
            <details><summary>{message.delivery === 'learning-clarification' ? '查看完整澄清' : '查看完整回复'}</summary><LearningMessageText taskId={taskId} message={message} /></details>
          </div> : <LearningMessageText taskId={taskId} message={message} /> :
            !learningReceipt && <p className="task-reply-text agent-request-excerpt">{excerpt ? `${excerpt.slice(0, compact ? 180 : 96)}${excerpt.length > (compact ? 180 : 96) || message.truncated ? '…' : ''}` : '从资料开始'}</p>}
          {message.role === 'user' && !execution.openMaterial && <button type="button" className="conversation-reference" onClick={() => execution.openContent(message.id)}>查看原请求</button>}
          {isPublicationReceipt(message) && <button type="button" className="conversation-reference" onClick={() => message.learning_page && execution.openPage ? execution.openPage(message.learning_page) : execution.openContent()}>查看已发布内容</button>}
          {message.delivery === 'learning-clarification' && execution.replyToQuestion && snapshot.task.state === 'active' &&
            (resolved.has(message.id) ? <small>已回答</small> : <button type="button" className="conversation-reference" onClick={() => execution.replyToQuestion?.(message.id)}>回答此问题</button>)}
          {execution.underMessage(message, byId)}
        </> : <>
        {showReference && (parent || older) && <button type="button" className="conversation-reference" disabled={loading} onClick={() => void history(message.reply_to!)}>{parent ? `回复：${parent.text.trim().slice(0, 64)}` : '加载原消息'}</button>}
        {sourceId && (source || older) && <button type="button" className="conversation-reference" disabled={loading} onClick={() => void history(sourceId)}>{source ? `${source.role === 'user' ? '关联请求' : '引用回复'}：${source.text.trim().slice(0, 64)}` : '查看引用消息'}</button>}
        {isPublicationReceipt(message) && openPublished ? <button type="button" className="conversation-reference" onClick={openPublished}>查看已发布内容</button> : <LearningMessageText taskId={taskId} message={message} />}
        {generating.has(message.id) && !answered.has(message.id) && <p className="learning-reply-pending" role="status">正在准备答复…</p>}
        {resumeSelection?.source && resumed && <ResumeSource key={resumed.object_id} taskId={taskId} objectId={resumed.object_id} revision={watermark} />}
        {resumeSelection?.question && <button className="conversation-reference" type="button" onClick={() => openResumeQuestion?.(resumeSelection.question!)}>打开原练习</button>}
        {modelId && activeObject && helpAnchor && helpAnchor.id === message.id
          && <LearningHelp key={activeObject} taskId={taskId} objectId={activeObject} modelId={modelId} revision={snapshot.harness?.cursor} />}
        </>}
      </article>
    })}
    {execution?.unplaced(byId)}
    <div ref={tail} />
  </section>
}

function ResumeSource({ taskId, objectId, revision }: { taskId: string; objectId: string; revision?: string }) {
  const [source, setSource] = useState<LearningSource | null | undefined>()
  useEffect(() => {
    let current = true
    void hostRequest<LearningSource>({ type: 'host.learning.continuity', task_id: taskId, action: 'resume.source', object_id: objectId })
      .then(value => { if (current) setSource(value) }, () => { if (current) setSource(null) })
    return () => { current = false }
  }, [taskId, objectId, revision])
  return <section aria-label="续学原文" className="notice">
    {source ? <><b>{source.label}</b><blockquote className="task-reply-text">{source.text}</blockquote>
      {source.original_pdf && <MaterialBinaryPreview taskId={taskId} resourceId={source.original_pdf.resource_id} expectedVersion={source.original_pdf.version} name={source.label} mime="application/pdf" byteLength={source.original_pdf.byte_length} initialPage={source.original_pdf.page} />}
    </> : <p role="status">{source === null ? '原选区或材料已不可用。' : '正在读取原选区…'}</p>}
  </section>
}

export function LearningMessageText({ taskId, message }: { taskId: string; message: Pick<TaskMessage, 'id' | 'kind' | 'text' | 'role' | 'truncated' | 'sources' | 'delivery' | 'learning_fragment'> }) {
  const [result, setResult] = useState<TaskMessageText | null>(null)
  const [loading, setLoading] = useState(false), [error, setError] = useState(false)
  const [source, setSource] = useState<{ key: string; value?: LearningSource; error?: true } | null>(null)
  const owner = { message_id: message.id }, fragment = useLearningFragment(taskId, owner, message.delivery === 'learning-text' && message.learning_fragment === true)
  function openSource(key: string) {
    setSource({ key })
    void hostRequest<LearningSource>({ type: 'host.learning.source', task_id: taskId, message_id: message.id, source_key: key })
      .then(value => setSource(current => current?.key === key ? { key, value } : current), () => setSource(current => current?.key === key ? { key, error: true } : current))
  }
  async function read() {
    setLoading(true); setError(false)
    try {
      const cursor = result?.next_cursor
      const part = await hostRequest<TaskMessageText>({ type: 'host.messages.read', task_id: taskId, message_id: message.id, ...(cursor ? { cursor } : {}) })
      setResult({ text: (result?.text ?? '') + part.text, next_cursor: part.next_cursor })
    } catch { setError(true) }
    finally { setLoading(false) }
  }
  const body = result?.text ?? message.text
  const markup = useMemo(() => message.role === 'assistant' && message.kind !== 'message.assistant.partial'
    ? renderContentMarkup(body, { sources: message.kind === 'harness.answer' ? message.sources ?? [] : undefined }) : null,
  [body, message.kind, message.role, message.sources])
  return <>
    {fragment ? <LearningPresentation taskId={taskId} owner={owner} fragment={fragment} sources={message.sources} onSource={openSource} />
      : markup === null ? <p className="task-reply-text">{body}</p> : <div className="task-reply-text task-reply-markup formatted-content"
      dangerouslySetInnerHTML={{ __html: markup }} onClick={event => {
        const target = event.target
        if (!(target instanceof Element)) return
        const key = target.closest('button[data-learning-source]')?.getAttribute('data-learning-source')
        if (key) openSource(key)
      }} />}
    {source && <section className="notice" aria-label="引用原文">
      <button type="button" onClick={() => setSource(null)}>关闭原文</button>
      {source.error ? <p role="status">来源已失效或无法读取。</p> : source.value ? <>
        <blockquote className="task-reply-text">{source.value.text}</blockquote>
        {source.value.original_pdf && <MaterialBinaryPreview key={source.key} taskId={taskId} resourceId={source.value.original_pdf.resource_id} expectedVersion={source.value.original_pdf.version} name={source.value.label} mime="application/pdf" byteLength={source.value.original_pdf.byte_length} initialPage={source.value.original_pdf.page} />}
      </> : <p role="status">正在读取引用…</p>}
    </section>}
    {message.kind === 'message.assistant.partial' && <p className="task-reply-partial">回复未完成，已收到的文字保留。</p>}
    {!fragment && (!result && message.truncated || !!result?.next_cursor) && <button type="button" className="conversation-reference" disabled={loading} onClick={() => void read()}>{loading ? '正在读取…' : error ? '读取失败，重试' : result ? '继续读取' : '展开原文'}</button>}
    {result && <button type="button" className="conversation-reference" disabled={loading} onClick={() => { setResult(null); setError(false) }}>收起原文</button>}
  </>
}

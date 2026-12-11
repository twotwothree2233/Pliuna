import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { LearningSource, Snapshot, TaskMessage, TaskMessagePage, TaskMessageText } from '../../shared/types'
import { renderContentMarkup } from '../../shared/formatted-content'
import '../../shared/formatted-content.css'
import { hostRequest } from './ModelSettings'
import { MaterialBinaryPreview } from './MaterialBinaryPreview'
import { WorkspaceIcon } from './WorkspaceIcon'
import type { FlowApproval } from './ExecutionFlow'
import { LearningPresentation, useLearningFragment } from './LearningPresentation'
import { LearningHelp } from './LearningHelp'
import type { MaterialLocation } from './LearningMaterialWorkspace'

export function isPublicationReceipt(message: TaskMessage) {
  return message.delivery === 'learning-artifact' || message.kind === 'conversation.delivery'
}

function isAgentMessage(message: TaskMessage) {
  return message.role === 'user' || isPublicationReceipt(message) ||
    ['learning-material', 'learning-sidebar', 'learning-clarification', 'learning-coordination', 'learning-action'].includes(message.delivery ?? '')
}

function materialReceipt(message: TaskMessage) {
  return message.delivery === 'learning-material' ? message.request_id : null
}

async function readAgentMessages(taskId: string, items: TaskMessage[]): Promise<TaskMessage[]> {
  return Promise.all(items.map(async message => {
    if (!message.truncated || !isAgentMessage(message) || materialReceipt(message)) return message
    const parts: string[] = []
    let cursor: string | null = null
    do {
      const part: TaskMessageText = await hostRequest<TaskMessageText>({ type: 'host.messages.read', task_id: taskId, message_id: message.id, ...(cursor ? { cursor } : {}) })
      parts.push(part.text)
      cursor = part.next_cursor
    } while (cursor)
    return { ...message, text: parts.join(''), truncated: false }
  }))
}

export function TaskReply({ snapshot, scroll, visible, locate, execution, tutoring }: {
  snapshot: Snapshot; scroll: RefObject<HTMLDivElement | null>
  visible: boolean
  locate?: FlowApproval | { messageId: string }
  tutoring?: { modelId: string; revision: number; continueWith(objectId: string): void }
  execution: {
    underMessage(message: TaskMessage, visible: ReadonlyMap<string, TaskMessage>): ReactNode
    unplaced(visible: ReadonlyMap<string, TaskMessage>): ReactNode
    openContent(): void
    openMaterial(target: MaterialLocation): void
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
  const tail = useRef<HTMLDivElement>(null)
  const shown = useRef(new Map<string, HTMLElement>())
  const watermark = snapshot.records.at(-1)?.id
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  const materialEntries = new Map<string, string>(), receiptAliases = new Map<string, string>()
  for (const item of items) if (materialReceipt(item) && item.learning_document_id) materialEntries.set(item.learning_document_id, item.id)
  const visibleItems = items.filter(item => {
    if (materialReceipt(item) && item.learning_document_id) {
      const entry = materialEntries.get(item.learning_document_id)
      if (entry && entry !== item.id) { receiptAliases.set(item.id, entry); return false }
    }
    return isAgentMessage(item)
  })
  const shownMessage = (id: string) => shown.current.get(receiptAliases.get(id) ?? id)

  const merge = (batch: TaskMessage[]) => setItems(previous => {
    const ordered = new Map(previous.map(item => [item.id, item]))
    for (const message of batch) ordered.set(message.id, message)
    return [...ordered.values()].sort((left, right) => left.sequence - right.sequence)
  })
  const capturePosition = () => {
    const top = scroll.current?.getBoundingClientRect().top ?? 0
    for (const [id, node] of shown.current) {
      const bounds = node.getBoundingClientRect()
      if (bounds.bottom > top) return { id, offset: bounds.top - top }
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
          const batch = await readAgentMessages(taskId, page.items)
          if (stale) return
          after.current = page.update_cursor
          const viewport = scroll.current
          if (!loaded.current) setOlder(page.older_cursor)
          if (batch.length) {
            const nearEnd = !viewport || viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 72
            if (!position.current) position.current = !loaded.current || nearEnd ? { follow: true } : capturePosition()
            merge(batch)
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
    if (!anchor) return
    position.current = null
    if (anchor.jump || anchor.approvalId) {
      const card = anchor.approvalId ? document.getElementById(`approval-${anchor.approvalId}`) : null
      const node = card ?? (anchor.jump ? shownMessage(anchor.jump) : null)
      if (node) { node.focus({ preventScroll: true }); node.scrollIntoView({ block: 'nearest' }); return }
    }
    if (anchor.follow && tail.current) viewport.scrollTop = viewport.scrollHeight
    if (anchor.id && anchor.offset !== undefined) {
      const message = shownMessage(anchor.id)
      if (message) viewport.scrollTop += message.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.offset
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
        const messages = await readAgentMessages(taskId, page.items)
        if (!mounted.current) return
        batch.push(...messages)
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
  const resolved = new Set(items.filter(item => item.role === 'user').map(item => item.reference_message_id))
  const helpPlaced = new Set<string>()
  return <section className="task-reply" aria-label="任务对话">
    {error && <p role="alert" className="conversation-error">{error} <button onClick={() => { setError(''); setRetry(value => value + 1) }}>重试</button></p>}
    {!visibleItems.length && !error && <p className="agent-ready">{ready ? '还没有学习请求。' : '正在读取请求…'}</p>}
    {older && <button type="button" className="conversation-history" disabled={loading} onClick={() => void history()}>{loading ? '正在读取…' : '加载更早消息'}</button>}
    {visibleItems.map(message => {
      const learningReceipt = materialReceipt(message)
      const objectId = message.learning_guidance_origin && message.learning_object_id
      const showHelp = objectId && tutoring && snapshot.task.state === 'active' && !helpPlaced.has(objectId)
      if (showHelp) helpPlaced.add(objectId)
      const label = message.role === 'user' ? '学习请求' : message.delivery === 'learning-clarification' ? 'Agent 需要确认' : message.delivery === 'learning-action' ? '操作结果' : message.delivery === 'learning-material' ? '学习材料回执' : isPublicationReceipt(message) ? '发布回执' : 'Agent 消息'
      return <article key={message.id} ref={node => { if (node) shown.current.set(message.id, node); else shown.current.delete(message.id) }} tabIndex={-1} className="agent-message" data-author={message.role} data-delivery={message.delivery} aria-label={label}>
          {learningReceipt ? <button type="button" className="agent-receipt-link" onClick={() => execution.openMaterial({ requestId: learningReceipt, documentId: message.learning_document_id, blockId: message.learning_document_block_id, receiptId: message.id })}><WorkspaceIcon name="doc" /><span>{message.learning_document_title || '查看学习材料'}</span></button> :
            message.text.trim() ? <LearningMessageText taskId={taskId} message={message} /> : message.role === 'user' && <p className="task-reply-text">从资料开始</p>}
          {isPublicationReceipt(message) && <button type="button" className="conversation-reference" onClick={() => message.learning_page && execution.openPage ? execution.openPage(message.learning_page) : execution.openContent()}>查看已发布内容</button>}
          {message.delivery === 'learning-clarification' && execution.replyToQuestion && snapshot.task.state === 'active' &&
            (resolved.has(message.id) ? <small>已回答</small> : <button type="button" className="conversation-reference" onClick={() => execution.replyToQuestion?.(message.id)}>回答此问题</button>)}
          {showHelp && <LearningHelp taskId={taskId} objectId={objectId} modelId={tutoring.modelId} revision={tutoring.revision}
            visible={visible} onContinue={() => tutoring.continueWith(objectId)} />}
          {execution.underMessage(message, byId)}
      </article>
    })}
    {execution.unplaced(byId)}
    <div ref={tail} />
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

import { translate } from './i18n'
import { Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { MessageActions, MessageComposer } from './MessageActions'
import { PassageList } from './PassageList'
import { StudyContext } from './StudyWorkspace'
import { useWorkspaceMenu } from './WorkspaceMenu'
import { citationLabel, CitationContent, CitationPreview, CitationReader } from './CitationPreview'
import { useLearningSubmission } from './use-learning-submission'
import { SubmissionRecovery } from './SubmissionRecovery'
import { studyWrite } from './study-session'
import type { LearningSource, Snapshot, TaskMessage, TaskMessagePage, TaskMessageText } from '../../shared/types'
import { renderExplanationMarkup } from '../../shared/formatted-content'
import '../../shared/formatted-content.css'
import { hostRequest } from './ModelSettings'
import { MaterialBinaryPreview } from './MaterialBinaryPreview'
import { WorkspaceIcon } from './WorkspaceIcon'
import type { ApprovalLocation } from './RequestLinks'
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

async function fullText(taskId: string, id: string) {
    const parts: string[] = []
    let cursor: string | null = null
    do {
      const part: TaskMessageText = await hostRequest<TaskMessageText>({ type: 'host.messages.read', task_id: taskId, message_id: id, ...(cursor ? { cursor } : {}) })
      parts.push(part.text)
      cursor = part.next_cursor
    } while (cursor)
    return parts.join('')
}

async function selectedAnswer(task_id: string, group_id: string) {
  const { items } = await hostRequest<{ items: TaskMessage[] }>({ type: 'host.messages.versions', action: 'list', task_id, group_id })
  if (!items[0]) throw Error(translate("回答版本不可用"))
  return items[0]
}

async function readAgentMessages(taskId: string, items: TaskMessage[]): Promise<TaskMessage[]> {
  const missing = new Set(items.flatMap(item => item.group_id && !items.some(other => other.id === item.selected_version_id) ? [item.group_id] : []))
  const extra = await Promise.all([...missing].map(group => selectedAnswer(taskId, group)))
  return Promise.all([...items, ...extra].map(async message => {
    if (!message.truncated || !isAgentMessage(message) || materialReceipt(message)) return message
    return { ...message, text: await fullText(taskId, message.id), truncated: false }
  }))
}

export function TaskReply({ snapshot, scroll, visible, locate, execution, tutoring }: {
  snapshot: Snapshot; scroll: RefObject<HTMLDivElement | null>
  visible: boolean
  locate?: ApprovalLocation | { messageId: string }
  tutoring?: { modelId: string; revision: number; continueWith(objectId: string): void }
  execution: {
    underMessage(message: TaskMessage, visible: ReadonlyMap<string, TaskMessage>): ReactNode
    history(run: import('../../shared/types').Run): ReactNode
    unplaced(visible: ReadonlyMap<string, TaskMessage>): ReactNode
    openContent(): void
    openMaterial(target: MaterialLocation): void
    openPage?(page: NonNullable<TaskMessage['learning_page']>): void
    replyToQuestion?(id: string): void
  }
}) {
  const taskId = snapshot.task.id
  const study = useContext(StudyContext)
  const composer = useContext(MessageComposer)
  const menu = useWorkspaceMenu()
  const [switching, setSwitching] = useState(false)
  const [historical, setHistorical] = useState<string>()
  const submission = useLearningSubmission(taskId, 'reply-version', { onAccepted: () => setHistorical(undefined),
    explain: () => translate("未能生成新版本，请核对原回答、资料和模型状态。") })
  const locked = switching || submission.busy || !!submission.pending || !!snapshot.harness?.runs.some(run => ['running','waiting','queued'].includes(run.state))
  const [items, setItems] = useState<TaskMessage[]>([])
  const [older, setOlder] = useState<string | null>(null)
  const [ready, setReady] = useState(false), [loading, setLoading] = useState(false)
  const [error, setError] = useState(''), [retry, setRetry] = useState(0)
  const after = useRef<string | null>(null), loaded = useRef(false), mounted = useRef(false), readingOlder = useRef(false)
  const position = useRef<{ follow?: boolean; id?: string; offset?: number; jump?: string; approvalId?: string } | null>(null)
  const located = useRef<typeof locate>(undefined)
  const tail = useRef<HTMLDivElement>(null)
  const shown = useRef(new Map<string, HTMLElement>())
  const reading = useRef<{ id: string; offset: number } | null>(null)
  const watermark = snapshot.records.at(-1)?.id
  useEffect(() => {
    const viewport = scroll.current, thread = tail.current?.parentElement
    if (!visible || !viewport || !thread) return
    const atEnd = () => viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 72
    let following = atEnd()
    const track = () => {
      following = atEnd()
      reading.current = following ? null : capturePosition()
    }
    track()
    const resize = new ResizeObserver(() => {
      if (position.current || readingOlder.current) return
      const anchor = reading.current
      if (anchor) {
        const node = shown.current.get(anchor.id)
        if (node) viewport.scrollTop += node.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.offset
      } else if (following && thread.querySelector('.agent-work:not(.agent-history), .reply-stream')) {
        viewport.scrollTop = viewport.scrollHeight
      }
    })
    viewport.addEventListener('scroll', track)
    resize.observe(thread)
    return () => { resize.disconnect(); viewport.removeEventListener('scroll', track) }
  }, [scroll, visible])
  const loadedGroups = useRef(new Set<string>())
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  const materialEntries = new Map<string, string>(), receiptAliases = new Map<string, string>()
  for (const item of items) if (materialReceipt(item) && item.learning_document_id) materialEntries.set(item.learning_document_id, item.id)
  const visibleItems = items.filter(item => {
    if (composer && item.group_id && item.selected_version_id !== item.id && item.id !== historical) return false
    if (composer && item.retry_of && items.some(reply => reply.reply_to === item.id) && item.id !== historical) return false
    if (materialReceipt(item) && item.learning_document_id) {
      const entry = materialEntries.get(item.learning_document_id)
      if (entry && entry !== item.id) { receiptAliases.set(item.id, entry); return false }
    }
    return isAgentMessage(item)
  }).sort((left, right) => (left.group_sequence ?? left.sequence) - (right.group_sequence ?? right.sequence))
  const shownMessage = (id: string) => shown.current.get(receiptAliases.get(id) ?? id)

  const merge = (batch: TaskMessage[]) => setItems(previous => {
    const ordered = new Map(previous.map(item => [item.id, item]))
    const choices = new Map(batch.filter(item => item.group_id).map(item => [item.group_id, item.selected_version_id]))
    for (const message of batch) ordered.set(message.id, message)
    for (const item of ordered.values()) if (item.group_id && choices.has(item.group_id) && choices.get(item.group_id) !== item.selected_version_id)
      ordered.set(item.id, { ...item, selected_version_id: choices.get(item.group_id) })
    return [...ordered.values()].sort((left, right) => left.sequence - right.sequence)
  })
  useLayoutEffect(() => { loadedGroups.current = new Set(items.flatMap(item => item.group_id ? [item.group_id] : [])) }, [items])
  useEffect(() => {
    if (!composer || !visible || locked) return
    const keyboard = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.key.toLowerCase() !== 'c'
        || document.querySelector('[role=dialog]') || event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest('textarea,input,select'))) return
      const button = [...scroll.current?.querySelectorAll<HTMLButtonElement>('.reply-continue:enabled') ?? []].at(-1)
      if (button) { event.preventDefault(); button.click() }
    }
    document.addEventListener('keydown', keyboard)
    return () => document.removeEventListener('keydown', keyboard)
  }, [composer, visible, locked, scroll])
  async function changeVersion(message: TaskMessage, target?: string) {
    if (locked || !message.group_id || !message.question_id || !composer?.choose || !snapshot.workspace_generation) return
    setSwitching(true); setError('')
    try {
      if (target) {
        await studyWrite({ type: 'host.messages.versions', action: 'select', task_id: taskId, group_id: message.group_id, version_id: target,
          expected_selection: message.id, operation_key: crypto.randomUUID(), workspace_generation: snapshot.workspace_generation, expected_epoch: snapshot.runtime_epoch })
        const current = await selectedAnswer(taskId, message.group_id)
        const batch = await readAgentMessages(taskId, [current])
        position.current = { jump: current.id }; setHistorical(undefined); merge(batch)
      } else {
        if (!tutoring?.modelId) { setError(translate("请先配置模型。")); return }
        const text = await fullText(taskId, message.question_id)
        if (!mounted.current) return
        await submission.submit({ type: 'request.submit', task_id: taskId, expected_thread: snapshot.agent_thread, expected_epoch: snapshot.runtime_epoch, request_key: crypto.randomUUID(),
          text, model_config_id: tutoring.modelId, resource_ids: [], import_ids: [], learning_workspace: { delivery: 'sidebar', ...(!text.trim() ? { continue_task: true } : {}) },
          reply_intent: { kind: message.kind === 'message.assistant.partial' ? 'continue' : 'regenerate', parent_message_id: message.question_id, base_version_id: message.id } })
      }
    } catch { setError(translate("回答版本已变化或不可用，请刷新后重试。")) }
    finally { setSwitching(false) }
  }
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
          const changed = (page.selected_groups ?? []).filter(group => loadedGroups.current.has(group))
          const selected = await Promise.all(changed.map(group => selectedAnswer(taskId, group)))
          const batch = await readAgentMessages(taskId, [...page.items, ...selected])
          if (stale) return
          after.current = page.update_cursor
          const viewport = scroll.current
          if (!loaded.current) setOlder(page.older_cursor)
          if (batch.length) {
            const nearEnd = !viewport || viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 72
            if (!position.current) position.current = !loaded.current || nearEnd ? { follow: true } : reading.current ?? capturePosition()
            merge(batch)
          }
          loaded.current = true
          setReady(true); setError('')
          if (!page.more_updates) break
        } while (!stale)
      } catch { if (!stale) setError(translate("无法读取对话。")) }
    }
    void sync()
    return () => { stale = true }
  }, [taskId, watermark, snapshot.record_total, snapshot.task.revision, retry, scroll, visible])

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
    if (anchor.follow && tail.current) {
      reading.current = null
      viewport.scrollTop = viewport.scrollHeight
    }
    if (anchor.id && anchor.offset !== undefined) {
      const message = shownMessage(anchor.id)
      if (message) {
        reading.current = { id: anchor.id, offset: anchor.offset }
        viewport.scrollTop += message.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.offset
      }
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
    } catch { if (mounted.current) setError(translate("无法读取更早的消息。")) }
    finally { readingOlder.current = false; if (mounted.current) setLoading(false) }
  }

  useEffect(() => {
    if (!visible || !locate || located.current === locate || !ready || loading) return
    if (composer && historical !== locate.messageId) { setHistorical(locate.messageId); return }
    located.current = locate
    void history(locate.messageId, 'approvalId' in locate ? locate.approvalId : undefined)
  }, [locate, ready, loading, visible, historical, composer])

  const byId = new Map(visibleItems.map(item => [item.id, item]))
  const streams = new Map(snapshot.harness?.runs.flatMap(run => run.preview?.text ? [[run.message_id, {
    text: run.preview.text, active: run.state === 'running' || run.wait_reason === 'model_generating'
  }] as const] : []))
  const revisions = new Map(items.flatMap(item => item.retry_of && streams.has(item.id) ? [[item.retry_of, streams.get(item.id)] as const] : []))
  const resolved = new Set(items.filter(item => item.role === 'user').map(item => item.reference_message_id))
  const helpPlaced = new Set<string>()
  const historyPlaced = new Set<string>()
  const answered = new Set(visibleItems.filter(message => message.role === 'assistant').map(message => message.run_id))
  const runs = new Map(snapshot.harness?.runs.map(run => [run.id, run]))
  return <section className="task-reply" aria-label={translate("任务对话")}>
    {submission.notice && <p role="alert">{submission.notice}</p>}
    <SubmissionRecovery submission={submission} />
    {error && <p role="alert" className="conversation-error">{error} <button onClick={() => { setError(''); setRetry(value => value + 1) }}>{translate("重试")}</button></p>}
    {!visibleItems.length && !error && <div className="agent-ready"><b>Pliuna</b><p>{ready ? translate('选中讲义内容或引用资料向我提问。输入 / 可以调出命令。') : translate('正在读取请求…')}</p></div>}
    {older && <button type="button" className="conversation-history" disabled={loading} onClick={() => void history()}>{loading ? translate("正在读取…") : translate("加载更早消息")}</button>}
    {visibleItems.map(message => {
      const learningReceipt = materialReceipt(message)
      const controls = message.group_id && message.selected_version_id === message.id && !message.learning_object_id && composer?.choose
        ? { locked, generate: () => void changeVersion(message), select: (id: string) => void changeVersion(message, id) } : undefined
      const stream = composer && message.role === 'user' && (!message.retry_of || !byId.has(message.retry_of)) && streams.get(message.id)
      const revision = composer && revisions.get(message.id)
      const parent = message.edit_parent_id ?? message.reference_message_id
      const passages = message.learning_selection ? [message.learning_selection, ...message.learning_selection.additional_selections ?? []] : []
      const objectId = message.learning_guidance_origin && message.learning_object_id
      const showHelp = objectId && tutoring && snapshot.task.state === 'active' && !helpPlaced.has(objectId)
      if (showHelp) helpPlaced.add(objectId)
      const label = message.role === 'user' ? translate("学习请求") : message.delivery === 'learning-clarification' ? translate("Agent 需要确认") : message.delivery === 'learning-action' ? translate("操作结果") : message.delivery === 'learning-material' ? translate("学习材料回执") : isPublicationReceipt(message) ? translate("发布回执") : translate("Agent 消息")
      const run = message.run_id && (runs.get(message.run_id) ?? message.execution)
      const continuation = message.role === 'user' && !message.text.trim() && !message.retry_of
      const Entry = continuation ? 'div' : 'article'
      const history = message.role === 'assistant' && !revision && run && !historyPlaced.has(run.id) && !['queued','running','waiting'].includes(run.state) ? run : null
      if (history) historyPlaced.add(history.id)
      return <Fragment key={message.id}>
        {history && execution.history(history)}
        <Entry ref={node => { if (node) shown.current.set(message.id, node); else shown.current.delete(message.id) }} tabIndex={-1} data-run-id={message.run_id ?? undefined} data-request-id={message.request_id ?? undefined} className={continuation ? 'agent-continuation' : 'agent-message'} data-author={continuation ? undefined : message.role} data-delivery={message.delivery} aria-label={continuation ? undefined : label} onContextMenu={event => {
        if (!message.text.trim() || message.truncated) return
        const copy = { label: translate('复制'), icon: 'copy' as const, run: () => navigator.clipboard.writeText(message.text).catch(() => setError(translate('复制失败'))) }
        const choose = composer?.choose
        if (message.role === 'user') {
          menu?.open(event, { title: translate('我的提问'), icon: 'edit', quick: [
            { label: translate('编辑后重发'), short: translate('编辑'), icon: 'edit', disabled: !choose, run: () => choose?.(message) },
            { label: translate('再问一次'), short: translate('再问'), icon: 'refresh', disabled: !choose || locked || !tutoring?.modelId,
              run: () => tutoring && submission.submit({ type: 'request.submit', task_id: taskId, expected_thread: snapshot.agent_thread, expected_epoch: snapshot.runtime_epoch, request_key: crypto.randomUUID(), text: message.text, model_config_id: tutoring.modelId, resource_ids: [], import_ids: [], learning_workspace: { delivery: 'sidebar' } }) }, copy
          ] })
          return
        }
        const card = event.currentTarget.querySelector<HTMLButtonElement>('[data-message-card]')
        const selection = document.getSelection()
        const excerpt = selection?.rangeCount && event.currentTarget.contains(selection.getRangeAt(0).commonAncestorContainer) ? selection.toString().trim() : ''
        const read = event.currentTarget.querySelector<HTMLButtonElement>('[data-read-aloud]')
        menu?.open(event, { title: translate('Agent 的回答 · {0} 字', message.text.length), icon: 'chat', quick: [
          copy, { label: translate('引用并追问'), short: translate('追问'), icon: 'chat', disabled: !choose, run: () => choose?.(message) },
          { label: translate('重新生成'), short: translate('重试'), icon: 'refresh', disabled: !controls || locked, run: controls?.generate },
          { label: translate('从消息制卡'), short: translate('存卡'), icon: 'cards', disabled: !card, run: () => card?.click() }
        ], items: [
          { label: translate('存为笔记'), icon: 'edit', disabled: !study || snapshot.task_archived || snapshot.task.state !== 'active', run: () => study?.saveReply({ id: message.id, text: excerpt || message.text }) },
          { label: translate('讲得更简单一点'), icon: 'refresh', disabled: !choose, run: () => choose?.(message, translate('讲得更简单一点')) },
          { label: translate('举个具体例子'), icon: 'help', disabled: !choose, run: () => choose?.(message, translate('举个具体例子')) },
          { label: read?.innerText || translate('朗读'), icon: 'sound', separator: true, disabled: !read, run: () => read?.click() }
        ] })
      }}>
          {composer && parent && message.role === 'user' && <button type="button" className="conversation-reference" onClick={() => composer.locate(parent)}>{message.edit_parent_id ? translate("编辑自") : translate("引用")}：{byId.get(parent)?.text.slice(0, 42) || translate("查看原消息")}</button>}
          {message.skill_name && <span className="agent-skill-chip"><WorkspaceIcon name="sparkle" />/{message.skill_name}</span>}
          {message.automatic_skill && <span className="agent-skill-chip" title={translate('我的技能')}><WorkspaceIcon name="sparkle" />
            {translate('自动调用 /{0}', message.automatic_skill.name)}{message.automatic_skill.files > 0 && ` · ${translate('技能包 · {0} 个文件', message.automatic_skill.files)}`}
          </span>}
          {(passages.length > 0 || !!message.practice_previews?.length || !!message.material_reference_names?.length || !!message.note_previews?.length) && <PassageList>
          {message.practice_previews?.map((text, index) => <div key={`practice-${index}`} className="passage-reference" aria-label={translate('练习引用')}>
            <span className="passage-chip" title={text}><WorkspaceIcon name="help" /><span>{text}</span></span>
          </div>)}
          {message.note_previews?.map((text, index) => <div key={`note-${index}`} className="passage-reference">
            <span className="passage-chip" title={text}><WorkspaceIcon name="edit" /><span>{text}</span></span>
          </div>)}
          {message.material_reference_names?.map((name,index) => <div key={`material-${index}`} className="passage-reference">
            <span className="passage-chip" title={name}><WorkspaceIcon name="doc"/><span>{name}</span></span>
          </div>)}
          {passages.map((passage,index) => {
            const label = passages.length > 1 ? translate('讲义选段 {0}', index + 1) : translate('讲义选段')
            const preview = message.learning_selection_previews?.[index]
            return <div key={index} className="passage-reference">
              <button type="button" className="passage-chip" aria-label={label} title={preview || label}
                onClick={() => execution.openMaterial({documentId:passage.document_id, version:passage.version, blockId:passage.block_id, selection:passage.selection})}>
                {passages.length > 1 ? <strong>{index + 1}</strong> : <WorkspaceIcon name="doc" />}
                <span>{preview || translate('讲义选段')}</span>
              </button>
            </div>
          })}</PassageList>}
          {message.retry_of && composer ? <small>{items.find(item => item.id === message.retry_of)?.kind === 'message.assistant.partial' ? translate("继续生成") : translate("重新生成")}</small> : learningReceipt ? <button type="button" className="agent-receipt-link" onClick={() => execution.openMaterial({ quiz: message.quiz_only, requestId: learningReceipt, documentId: message.learning_document_id, blockId: message.learning_document_block_id, receiptId: message.id })}><WorkspaceIcon name={message.quiz_only ? 'help' : 'doc'} /><span>{message.learning_document_title || translate("查看学习材料")}</span></button> :
            revision ? <div className="reply-stream" aria-busy={revision.active}>{message.kind === 'message.assistant.partial' && message.text}{revision.text}</div> : message.text.trim() && <LearningMessageText taskId={taskId} message={message} />}
          {isPublicationReceipt(message) && <button type="button" className="conversation-reference" onClick={() => message.learning_page && execution.openPage ? execution.openPage(message.learning_page) : execution.openContent()}>{translate("查看已发布内容")}</button>}
          {message.delivery === 'learning-clarification' && execution.replyToQuestion && snapshot.task.state === 'active' &&
            (resolved.has(message.id) ? <small>{translate("已回答")}</small> : <button type="button" className="conversation-reference" onClick={() => execution.replyToQuestion?.(message.id)}>{translate("回答此问题")}</button>)}
          {showHelp && <LearningHelp taskId={taskId} objectId={objectId} modelId={tutoring.modelId} revision={tutoring.revision}
            visible={visible} onContinue={() => tutoring.continueWith(objectId)} />}
          {stream && <div className="reply-stream" aria-busy={stream.active}>{stream.text}</div>}
          {message.role === 'user' ? <>{!continuation && !message.retry_of && <MessageActions message={message} />}{execution.underMessage(message, byId)}</>
            : revision ? revision.active && <small>{translate("正在生成…")}</small> : <MessageActions message={message} controls={controls}
              saveNote={study && !snapshot.task_archived && snapshot.task.state === 'active' ? () => study.saveReply({ id: message.id, text: message.text }) : undefined}>
              {execution.underMessage(message, byId)}</MessageActions>}
      </Entry>
      {message.role === 'user' && run && !answered.has(run.id) && !['queued', 'running'].includes(run.state) && execution.history(run)}
      </Fragment>
    })}
    {execution.unplaced(byId)}
    <div ref={tail} />
  </section>
}

type MessageTextProps = { taskId: string; message: Pick<TaskMessage, 'id' | 'kind' | 'text' | 'role' | 'truncated' | 'sources' | 'delivery' | 'learning_fragment'> }

export function LearningMessageText(props: MessageTextProps) {
  return <MessageTextBody key={JSON.stringify([props.taskId, props.message.id])} {...props} />
}

function MessageTextBody({ taskId, message }: MessageTextProps) {
  const [result, setResult] = useState<TaskMessageText | null>(null)
  const [loading, setLoading] = useState(false), [error, setError] = useState(false)
  const [source, setSource] = useState<{ key: string; value?: LearningSource; error?: true } | null>(null)
  const owner = { message_id: message.id }, fragment = useLearningFragment(taskId, owner, message.delivery === 'learning-text' && message.learning_fragment === true)
  const trigger = useRef<{ root: Element; index: number; key: string } | null>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (source && !source.value && !source.error) closeButton.current?.focus()
    if (!source && trigger.current) {
      const { root, index, key } = trigger.current
      trigger.current = null
      const button = root.querySelectorAll<HTMLElement>('button[data-learning-source]')[index]
      if (button?.dataset.learningSource === key) button.focus()
    }
  }, [source])
  function closeSource() {
    setSource(null)
  }
  function openSource(key: string, button: HTMLElement) {
    const root = button.closest('article') ?? button.closest('.formatted-content')
    trigger.current = root ? { root, index: Array.from(root.querySelectorAll('button[data-learning-source]')).indexOf(button), key } : null
    const pending = { key }
    setSource(pending)
    void hostRequest<LearningSource>({ type: 'host.learning.source', task_id: taskId, message_id: message.id, source_key: key })
      .then(value => setSource(current => current === pending ? { key, value } : current), () => setSource(current => current === pending ? { key, error: true } : current))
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
  const markup = useMemo(() => message.role === 'assistant'
    ? renderExplanationMarkup(body, { sources: message.kind === 'harness.answer' ? message.sources ?? [] : undefined }) : null,
  [body, message.kind, message.role, message.sources])
  return <>
    {!!message.sources?.length && <CitationPreview task={taskId} message={message.id}/>}
    {fragment ? <LearningPresentation taskId={taskId} owner={owner} fragment={fragment} sources={message.sources} onSource={openSource} />
      : markup === null ? <p className="task-reply-text">{body}</p> : <div className="task-reply-text task-reply-markup formatted-content"
      dangerouslySetInnerHTML={{ __html: markup }} onClick={event => {
        const target = event.target
        if (!(target instanceof Element)) return
        const button = target.closest<HTMLElement>('button[data-learning-source]')
        if (button?.dataset.learningSource) openSource(button.dataset.learningSource, button)
      }} />}
    {source && <section className="notice reply-source" aria-label={translate("引用原文")} onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); closeSource() }
    }}>
      <button ref={closeButton} type="button" onClick={closeSource}>{translate("关闭原文")}</button>
      {source.error ? <p role="status">{translate("来源已失效或无法读取。")}</p> : source.value ? <>
        <strong>{citationLabel({ ...source.value, page: source.value.original_pdf?.page })}</strong>
        {source.value.original_pdf ? <CitationContent source={source.value}/> : <div className="reply-source-scroll" tabIndex={0}><CitationReader task={taskId} source={source.value}/></div>}
        {source.value.original_pdf && <MaterialBinaryPreview key={source.key} taskId={taskId} resourceId={source.value.original_pdf.resource_id} expectedVersion={source.value.original_pdf.version} name={source.value.label} mime="application/pdf" byteLength={source.value.original_pdf.byte_length} initialPage={source.value.original_pdf.page} />}
      </> : <p role="status">{translate("正在读取引用…")}</p>}
    </section>}
    {message.kind === 'message.assistant.partial' && <p className="task-reply-partial">{translate("回复未完成，已收到的文字保留。")}</p>}
    {!fragment && (!result && message.truncated || !!result?.next_cursor) && <button type="button" className="conversation-reference" disabled={loading} onClick={() => void read()}>{loading ? translate("正在读取…") : error ? translate("读取失败，重试") : result ? translate("继续读取") : translate("展开原文")}</button>}
    {result && <button type="button" className="conversation-reference" disabled={loading} onClick={() => { setResult(null); setError(false) }}>{translate("收起原文")}</button>}
  </>
}

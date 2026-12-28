import { language, translate } from './i18n'
import { usePageMotion } from './page-motion'
import { hostRequest } from './host-request'
import { useContext, useEffect, useRef, useState } from 'react'
import type { HostRequest, Run, RunTimeline, Snapshot, TaskMessage } from '../../shared/types'
import { RequestLinks, type ApprovalLocation, type RequestActionHandler } from './RequestLinks'
import { AgentDialog } from './Dialog'
import { AgentThreads, threadName, type ThreadEdit } from './AgentThreads'
import { WorkspaceIcon } from './WorkspaceIcon'
import { ApprovalCard, approvalLabel } from './ApprovalCard'
import { TaskUsageAction } from './RequestUsage'
import { viewTitle } from './TaskInspector'
import type { RequestQueueState } from './task-status'
import { TaskReply } from './TaskReply'
import { LearningContinuityPanel } from './LearningContinuity'
import type { MaterialLocation } from './LearningMaterialWorkspace'
import { PaneToggle, useAgentVisible } from './WorkspaceLayout'
import { StudyContext, StudyContextBar } from './StudyWorkspace'
import { useCardDrafts } from './CardDrafts'
import { formatDeliveryNotice, harnessBlockedNotice, modelErrorMessage } from './model-errors'

type Tool = 'usage' | 'learning' | 'threads' | null
export function runStatus(run?: Run) {
  if (!run) return translate("就绪")
  if (run.state === 'running' || run.state === 'waiting') return ({ approval: translate("等待你批准"), paused: translate("已暂停"), surface_host: translate("正在检查内容更新"), context_compacting: translate("正在整理上下文"), model_queue: translate("等待服务名额"), model_generating: translate("正在生成"), ending_cleanup: translate("正在结束执行") } as Record<string, string>)[run.wait_reason ?? ''] ?? translate("正在执行")
  if (run.state === 'completed') return run.primary_reason === 'context_organized' ? translate("上下文已整理") : run.primary_reason === 'fixture_complete' ? translate("示例执行已完成") : translate("本次执行已完成")
  return ({ failed: translate("本次执行失败"), cancelled: translate("本次执行已停止"), interrupted: translate("本次执行中断"), queued: translate("待执行"), partial: translate("已部分交付"), blocked: translate("本次交付受阻") } as Record<string, string>)[run.state] ?? translate("本次执行已结束")
}
type SurfaceUpdate = Snapshot['surface_updates'][number]
function toolLabel(name: string) {
  const labels: Record<string, string> = {
    list_skill_files: translate('浏览技能包'), read_skill_file: translate('读取技能文件'), run_skill_script: translate('运行技能脚本'),
    list_skills: translate('查找技能'), load_skill: translate('加载技能'), read_skill_resource: translate('读取技能参考资料'),
    list_user_skills: translate('查找技能'), activate_skill: translate('自动调用技能'),
    list_plugins: translate('查看可用插件'), invoke_plugin: translate('调用插件'),
    await_plugin_approval: translate('等待审批'), continue_plugin: translate('继续执行插件'),
    list_request_materials: translate('查看资料列表'), read_request_material: translate('读取资料'),
    content_read: translate('读取内容'), content_submit: translate('提交内容'),
    content_list: translate('查看讲义列表'), content_find: translate('定位讲义段落'), content_status: translate('检查修订结果'),
    search_request_material: translate('搜索资料'), read_study_goal: translate('查看学习目标'), update_study_goal: translate('修改学习目标'),
    list_study_plans: translate('查看学习计划'), create_study_plan: translate('创建学习计划'), update_study_plan: translate('修改学习计划'),
    read_study_progress: translate('查看学习进度'), read_study_activity: translate('查看学习日历'), list_study_sections: translate('查看小节进度'),
    plan_learning_material: translate('规划讲义'), publish_learning_unit: translate('编写小节'),
    publish_learning_material: translate('发布讲义'), deliver_learning_reply: translate('整理答复'),
    read_work_history: translate('回顾任务记录'), read_delivery_outcome: translate('检查交付结果'),
    read_review_counts: translate('练习统计'), read_practice_stats: translate('练习统计'), list_questions: translate('查看题库'), read_question: translate('查看题目'),
    list_mistakes: translate('查看错题本'), read_mistake: translate('读取错题'), change_mistake_state: translate('更新错题状态'),
    list_flashcards: translate('查看闪卡列表'), read_flashcard: translate('查看闪卡'), create_flashcard: translate('创建闪卡'), update_flashcard: translate('编辑闪卡'),
    review_queue: translate('查看复习队列'), review_history: translate('查看复习历史'),
    search_notes: translate('检索笔记'), read_note: translate('读取笔记'), create_note: translate('新建笔记'), update_note: translate('编辑笔记'),
    list_note_sources: translate('查看笔记来源'), read_note_source: translate('核对笔记引用'),
    create_question: translate('创建题目'), update_question: translate('修改题目'), delete_question: translate('申请删除题目'),
    list_quizzes: translate('查看试卷列表'), read_quiz: translate('查看试卷'), create_quiz: translate('创建试卷'),
    update_quiz: translate('修改试卷'), delete_quiz: translate('申请删除试卷'),
    read_learning_practice: translate('查看练习记录'), read_learning_attempt: translate('查看作答记录'), await_learning_answer: translate('等待作答')
  }
  return Object.hasOwn(labels, name) ? labels[name] : translate('工具调用')
}

function WorkHistory({ taskId, run, epoch, onRequestAction }: { taskId: string; run: Run; epoch: string; onRequestAction: RequestActionHandler }) {
  const [expanded, setExpanded] = useState(false)
  const [steps, setSteps] = useState<RunTimeline['items'] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!expanded || steps || failed) return
    let cancelled = false
    async function load() {
      const records: RunTimeline['items'] = []
      let after: number | null = 0
      while (!cancelled && after !== null) {
        const page: RunTimeline = await hostRequest({ type: 'host.run.timeline', task_id: taskId, run_id: run.id, after })
        records.push(...page.items)
        after = page.next
      }
      if (!cancelled) setSteps(records)
    }
    void load().catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true }
  }, [expanded, failed, steps, taskId, run.id])
  const labels: Record<string, string> = {
    'work.started': translate('开始处理'), 'model.requested': translate('请求模型生成'), 'approval.requested': translate('请求模型审批'),
    'wait.opened': translate('等待处理'), 'wait.resolved': translate('继续执行'), 'run.paused': translate('已暂停'),
    'run.resumed': translate('继续执行'), 'delivery.confirmed': translate('已交付结果'), 'run.ended': runStatus(run)
  }
  const time = expanded && steps ? new Intl.DateTimeFormat(language(), { hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false }) : null
  return <div className="agent-work agent-history" data-run-id={run.id}>
    <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <WorkspaceIcon name="flow" />{translate('工作过程')}<span className="agent-work-chevron" aria-hidden="true" />
    </button>
    {expanded && (failed ? <button type="button" onClick={() => setFailed(false)}>{translate('重试')}</button> : !steps ? <small role="status">{translate('加载中…')}</small> :
      <ol aria-label={translate('工作过程')} tabIndex={0}>{steps.map(step => {
        const error = step.status && !['ok','reused'].includes(step.status)
        return <li key={step.cursor} data-state={error ? 'failed' : 'done'}>
          <WorkspaceIcon name={error ? 'help' : step.tool ? 'check' : step.kind === 'model.requested' ? 'sparkle' : 'clock'} />
          <div><span>{step.tool ? toolLabel(step.tool) : labels[step.kind] ?? translate('工具调用')}</span>
            {error && <small> · {translate('未完成')}</small>}
            {step.tool && <code>{step.tool}</code>}
          </div>
          <time>{time?.format(step.created_at)}</time>
        </li>
      })}</ol>)}
    {expanded && <RequestLinks taskId={taskId} epoch={epoch} runId={run.id} open={onRequestAction} />}
  </div>
}

function AgentActivity({ run, approval }: { run: import('../../shared/types').HarnessRunProjection; approval?: string }) {
  const { activity } = run
  const [expanded, setExpanded] = useState(true)
  if (run.preview?.text || !['running', 'waiting'].includes(run.state)) return null
  const tools = activity?.tools ?? []
  const active = tools.find(tool => tool.state === 'running')
  const thinking = tools.length ? translate('正在分析工具结果') : translate('思考中')
  const label = approval ?? (run.state === 'waiting' ? runStatus(run) : active ? toolLabel(active.name)
    : activity?.thinking ? thinking : translate('正在处理…'))
  const awaiting = !approval && !active && !tools.length && (run.state === 'running' || run.wait_reason === 'model_generating')
  const header = <><WorkspaceIcon name="sparkle" /><span role="status">{label}</span></>
  return <div className="agent-work" data-waiting={run.state === 'waiting'} data-awaiting={awaiting}>
    {tools.length ? <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {header}<span className="agent-work-chevron" aria-hidden="true" />
    </button> : <div>{header}</div>}
    {awaiting && <small>{translate('等待回复')}</small>}
    {expanded && tools.length > 0 && <ol aria-label={translate('工具调用')}>
      {tools.map(tool => <li key={tool.id} data-state={tool.state}>
        <WorkspaceIcon name={tool.state === 'done' ? 'check' : tool.state === 'failed' ? 'help' : 'refresh'} />
        <div><span>{toolLabel(tool.name)}</span><code>{tool.name}</code></div>
        <small>{tool.state === 'done' ? translate('已完成') : tool.state === 'failed' ? translate('未完成') : translate('正在执行')}</small>
      </li>)}
    </ol>}
  </div>
}

function discardLabel(update: SurfaceUpdate, views: Snapshot['views']) {
  const { input } = update.request as { input: { operations: { type: string; view_id?: string }[] } }
  const removing = input.operations.some(op => op.type === 'view.remove')
  const operation = removing ? translate("移除内容并清空草稿") : translate("替换内容并清空草稿")
  const targets = input.operations.filter(op => op.type === 'view.remove' || op.type === 'view.replace')
  const index = targets.length === 1 ? views.findIndex(view => view.id === targets[0]?.view_id) : -1
  return index >= 0 ? `${operation}：《${viewTitle(views[index]!, index)}》` : operation
}

export function AgentPanel({ snapshot, run, locate, busy, queue, onRequestAction, act, onConfirmSurface, onOpenContent, onOpenMaterial, onOpenPage, onReplyToQuestion, modelId, learning }: {
  snapshot: Snapshot | null; run?: Run; locate?: ApprovalLocation | { messageId: string }; busy: boolean
  queue: RequestQueueState | null; onRequestAction: RequestActionHandler
  act(request: HostRequest): Promise<boolean>
  onConfirmSurface(update: SurfaceUpdate): void
  onOpenContent(): void
  onOpenMaterial(target: MaterialLocation): void
  onOpenPage?(page: NonNullable<TaskMessage['learning_page']>): void
  onReplyToQuestion?(id: string): void
  modelId: string
  learning?: { continueWith(objectId: string): void }
}) {
  const visible = useAgentVisible()
  const drafts = useCardDrafts()
  const [tool, setTool] = useState<Tool>(null), [menu, setMenu] = useState(false)
  const [learningRevision, setLearningRevision] = useState(0)
  const menuRoot = useRef<HTMLDivElement>(null), chatScroll = useRef<HTMLDivElement>(null)
  const current = run ?? snapshot?.runs[0]
  useEffect(() => {
    const streaming = snapshot?.harness?.runs.filter(item => item.state === 'running' && item.preview) ?? []
    if (!visible || !snapshot || busy || menu || streaming.length !== 1) return
    const stop = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.isComposing || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey
        || document.querySelector('[role=dialog]') || event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest('textarea,input,select'))) return
      event.preventDefault()
      void act({ type: 'run.cancel', task_id: snapshot.task.id, run_id: streaming[0]!.id })
    }
    document.addEventListener('keydown', stop)
    return () => document.removeEventListener('keydown', stop)
  }, [visible, snapshot, busy, menu, act])
  const pending = snapshot?.approvals.filter(p => p.decision === 'pending' && p.validity === 'valid') ?? []
  const approvals = pending.filter(p => p.handling === 'awaiting_human')
  const surfaceChecks = snapshot?.surface_updates.filter(update => update.reset_requires_confirmation) ?? []
  const needsDecision = approvals.length > 0 || surfaceChecks.length > 0
  const streaming = !!run && snapshot?.harness?.runs.some(item => item.id === run.id && item.preview?.text &&
    (item.state === 'running' || item.wait_reason === 'model_generating'))
  const status = !snapshot ? translate("未选择任务") : needsDecision ? translate("等待你确认") : queue?.unknown ? translate("发送结果待核对") : queue?.confirmation ? translate("需要你确认") : pending.length ? translate("正在评估权限") : snapshot.surface_updates.length ? translate("正在检查内容更新") : !run && queue?.pending ? translate("等待材料与排队") : runStatus(current)
  const phase = queue?.unknown || queue?.confirmation || needsDecision || current?.state === 'failed' || current?.state === 'interrupted' ? 'attention' : run ? 'running' : current?.state === 'completed' ? 'done' : 'idle'
  const queueAttention = !!queue && (queue.unknown || queue.confirmation > 0 || queue.pending > 0 && !run)
  const announceStatus = snapshot && (queueAttention || needsDecision || phase === 'running' || phase === 'attention' || !!pending.length || !!snapshot.surface_updates.length)
  const decide = (approvalId: string, decision: 'approve' | 'deny') => {
    if (snapshot && !busy) void act({ type: 'approval.decide', task_id: snapshot.task.id, approval_id: approvalId, decision })
  }
  useEffect(() => { if (locate) { setTool(null); setMenu(false) } }, [locate])
  useEffect(() => {
    if (!menu) return
    menuRoot.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
    const dismiss = (event: PointerEvent) => { if (!menuRoot.current?.contains(event.target as Node)) setMenu(false) }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [menu])
  const runs = new Map(snapshot?.runs.map(item => [item.id, item]))
  const byMessage = new Map([...snapshot?.runs ?? []].reverse().filter(item => item.message_id).map(item => [item.message_id!, item]))
  const harnessByMessage = new Map(snapshot?.harness?.runs.map(item => [item.message_id, item]))
  const byRequest = new Map(snapshot?.message_requests?.map(item => [item.id, item]))
  const open = (value: Tool) => { setMenu(false); setTool(value) }
  const approvalCard = (p: Snapshot['approvals'][number]) => <ApprovalCard key={p.id} id={p.id} label={approvalLabel(p)} busy={busy} proceed={translate("批准")} reject={translate("拒绝")} onProceed={() => decide(p.id, 'approve')} onReject={() => decide(p.id, 'deny')} />
  const approvalMessage = (p: Snapshot['approvals'][number], visible: ReadonlyMap<string, TaskMessage>) => {
    const target = locate && 'approvalId' in locate && locate.approvalId === p.id ? locate.messageId : undefined
    if (target && visible.has(target) && p.message_ids?.includes(target)) return target
    return (p.message_ids ?? []).filter(id => visible.has(id)).sort((left, right) => visible.get(right)!.sequence - visible.get(left)!.sequence)[0]
  }
  const underMessage = (message: TaskMessage, visible: ReadonlyMap<string, TaskMessage>) => {
    if (message.role !== 'user') return drafts && modelId && message.text && message.delivery !== 'learning-material' && message.kind !== 'message.assistant.partial'
      ? <button data-message-card onClick={() => drafts.generate({ message_id: message.id }, modelId)}>{translate("从消息制卡")}</button> : null
    const execution = byMessage.get(message.id) ?? (message.execution && (runs.get(message.execution.id) ?? message.execution))
    const request = (message.request_id ? byRequest.get(message.request_id) : null) ?? message.request_state
    const harness = harnessByMessage.get(message.id) ?? (execution && 'engine' in execution && execution.engine === 'harness' ? execution as import('../../shared/types').HarnessRunProjection : undefined)
    const live = execution && ['running', 'waiting'].includes(execution.state) && execution.wait_reason !== 'ending_cleanup'
    const notice = formatDeliveryNotice(request) ?? (request?.state === 'rejected' ? modelErrorMessage(request.code ?? 'REQUEST_START_FAILED')
      : request?.state === 'confirmation_required' ? translate("请求需要确认")
      : execution && execution.state !== 'completed' ? (execution.state === 'failed' && execution.primary_reason ? modelErrorMessage(execution.primary_reason)
        : ((harness && (execution.state === 'blocked' || execution.state === 'partial')) ? harnessBlockedNotice(execution.primary_reason) : undefined)
          ?? runStatus(execution))
      : request?.state === 'queued' ? translate("等待执行") : request?.state === 'cancelled' ? translate("已取消") : null)
    const messageNotice = live && execution?.id === current?.id ? null : notice
    const showControls = !!execution && (!!live || !!messageNotice)
    const review = pending.find(item => item.message_ids?.includes(message.id))
    return <>
      {live && harness && <AgentActivity key={harness.id} run={harness} approval={review && (review.handling === 'awaiting_human' ? translate('等待你批准') : translate('正在评估权限'))} />}
      {(messageNotice || showControls) && <div className="conversation-actions" data-execution={execution?.state ?? request?.state}>
        {messageNotice && <small role="status">{messageNotice}</small>}
        {harness?.missing_requirement_ids.length && !['queued','running','waiting'].includes(harness.state) ? <small>{translate("未交付：")}{harness.missing_requirement_ids.map(id => id === 'reply' ? translate("答复") : id).join('、')}</small> : null}
        {harness?.state === 'running' && <button type="button" disabled={busy} onClick={() => snapshot && void act({ type: 'harness.pause', task_id: snapshot.task.id, run_id: harness.id })}>{translate("暂停")}</button>}
        {harness?.wait_reason === 'paused' && <button type="button" disabled={busy} onClick={() => snapshot && void act({ type: 'harness.resume', task_id: snapshot.task.id, run_id: harness.id })}>{translate("继续")}</button>}
        {live && <button type="button" disabled={busy} onClick={() => snapshot && void act({ type: 'run.cancel', task_id: snapshot.task.id, run_id: execution.id })}>{translate("停止本次执行")}</button>}
      </div>}
      {approvals.filter(p => p.message_ids?.includes(message.id)).map(p => approvalMessage(p, visible) === message.id ? approvalCard(p) :
        <button key={p.id} type="button" className="conversation-reference" onClick={() => document.getElementById(`approval-${p.id}`)?.focus()}>{translate("查看待审批操作")}</button>)}
    </>
  }

  const study = useContext(StudyContext)
  const threads = snapshot?.agent_threads ?? []
  const threadIndex = threads.findIndex(item => item.id === snapshot?.agent_thread)
  const threadTitle = threadIndex >= 0 ? threadName(threads[threadIndex]!) : ''
  const threadToggle = useRef<HTMLButtonElement>(null)
  const browsing = tool === 'threads' && !!snapshot
  usePageMotion(chatScroll, browsing ? '' : snapshot?.agent_thread ?? '')
  function closeThreads() {
    setTool(null)
    requestAnimationFrame(() => threadToggle.current?.focus())
  }
  const threadBusy = !!(run || queue?.pending || queue?.confirmation || queue?.unknown)
  const readOnly = !snapshot?.workspace_generation || snapshot.task_archived || snapshot.task.state !== 'active'
  async function changeThread(change?: string | ThreadEdit) {
    if (!snapshot?.workspace_generation || !snapshot.agent_thread || threadBusy || readOnly || busy) return false
    if (typeof change !== 'object') setTool(null)
    if (change === snapshot.agent_thread) return true
    return act({ type: 'host.messages.thread', task_id: snapshot.task.id, expected_thread: snapshot.agent_thread,
      workspace_generation: snapshot.workspace_generation, expected_epoch: snapshot.runtime_epoch, operation_key: crypto.randomUUID(),
      ...(typeof change === 'string' ? {target:change} : change) })
  }
  return <>
    <header className="agent-heading" data-phase={phase} data-generating={!!streaming && !needsDecision && !queueAttention}>
    {browsing ? <div className="thread-heading"><button type="button" className="agent-icon" aria-label={translate('返回对话')} title={translate('返回对话')} onClick={closeThreads}><WorkspaceIcon name="chevron" /></button>
      <strong>{translate('会话列表')}</strong><small>{threads.length}</small></div> : <>
      <b><WorkspaceIcon name="sparkle" /><span>{translate("学习 Agent")}{(threads.length > 1 || threads[threadIndex]?.title) && <small title={threadTitle}>{threadTitle}</small>}</span></b>
      {(phase === 'idle' || phase === 'done') && !announceStatus && !queueAttention && <span className="agent-status">{translate("空闲")}</span>}
      {announceStatus && <span className="agent-status" role="status" title={status}>{streaming && !needsDecision && !queueAttention && !pending.length && !snapshot.surface_updates.length ? translate('正在回复') : status}</span>}
    </>}
    <div className="agent-actions">
      {snapshot?.agent_thread && <>
        {!readOnly && <button type="button" className={browsing ? 'agent-icon thread-new' : 'agent-icon'} aria-label={translate('新建会话')} title={threadBusy ? translate('请等待 Agent 完成或停止后再切换会话。') : translate('新建会话')} disabled={busy || threadBusy} onClick={() => changeThread()}><WorkspaceIcon name="plus" />{browsing && <span>{translate('新建会话')}</span>}</button>}
        {!browsing && <button type="button" ref={threadToggle} className="agent-icon" aria-label={translate('会话列表')} title={translate('会话列表')} onClick={() => open('threads')}><WorkspaceIcon name="clock" /></button>}
      </>}
      <PaneToggle side="right" collapseOnly />
      {snapshot && <div className="agent-menu-root" ref={menuRoot} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMenu(false) }}>
        <button className="agent-icon" aria-label={translate("更多 Agent 操作")} aria-expanded={menu} aria-haspopup="menu" onClick={() => setMenu(value => !value)}><WorkspaceIcon name="more" /></button>
        {menu && <div className="agent-menu" role="menu" aria-label={translate('更多 Agent 操作')}
          onClick={() => menuRoot.current?.querySelector<HTMLButtonElement>('.agent-icon')?.focus()}
          onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setMenu(false); menuRoot.current?.querySelector<HTMLButtonElement>('.agent-icon')?.focus() }
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault()
          const choices = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')], index = choices.indexOf(document.activeElement as HTMLButtonElement)
          choices[event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length]?.focus()
        } }}>
        <button role="menuitem" onClick={() => open('usage')}><WorkspaceIcon name="usage" />{translate("任务模型用量")}</button>
        {learning && <><div role="separator" /><button role="menuitem" onClick={() => open('learning')}><WorkspaceIcon name="book" />{translate("学习记录与复习")}</button></>}
      </div>}</div>}
    </div></header>
    <StudyContextBar />
    {snapshot && surfaceChecks.length > 0 && <section className="agent-approvals" aria-label={translate("待确认草稿")}>
      {surfaceChecks.map(update => <ApprovalCard key={update.action_id} id={update.action_id} label={discardLabel(update, snapshot.views)} busy={busy} proceed={translate("确认清空")} reject={translate("取消")} onProceed={() => onConfirmSurface(update)} onReject={() => void act({ type: 'surface.respond', task_id: snapshot.task.id, action_id: update.action_id, proceed: false, confirm_discard: false })} />)}
    </section>}
    <div ref={chatScroll} className="agent-state-scroll agent-learning-thread" data-agent-view="chat">
      {snapshot ? <>
        <TaskReply key={snapshot.history_reset} snapshot={snapshot} scroll={chatScroll} visible={visible} locate={locate} tutoring={learning && { modelId, revision: (snapshot.record_total ?? snapshot.records.length) + learningRevision, continueWith: learning.continueWith }} execution={{ underMessage, history: run => <WorkHistory key={run.id + run.state} epoch={snapshot.runtime_epoch} onRequestAction={onRequestAction} taskId={snapshot.task.id} run={run} />, openContent: onOpenContent, openMaterial: onOpenMaterial, openPage: onOpenPage, replyToQuestion: onReplyToQuestion, unplaced: visible => {
          const remaining = approvals.filter(p => !approvalMessage(p, visible))
          return remaining.length ? <section className="conversation-approvals" aria-label={translate("待审批操作")}>{remaining.map(approvalCard)}</section> : null
        } }} />
      </> : <div className="agent-ready"><b>Pliuna</b><p>{translate('你好，今天想学什么？可以先写下问题，创建任务后再发送。')}</p></div>}
      <div ref={study?.setSuggestions} />
    </div>
    {tool === 'threads' && snapshot && <AgentThreads threads={threads} current={snapshot.agent_thread} busy={busy} locked={threadBusy} readOnly={!!readOnly}
      close={closeThreads} select={changeThread} edit={changeThread} />}
    {tool === 'usage' && snapshot && <TaskUsageAction taskId={snapshot.task.id} epoch={snapshot.runtime_epoch} closeDialog={() => setTool(null)} />}
    {tool === 'learning' && snapshot && learning && <AgentDialog icon={<WorkspaceIcon name="book" />} title={translate("学习记录与复习")} close={() => setTool(null)}>
      <LearningContinuityPanel taskId={snapshot.task.id} enabled={snapshot.task.state === 'active' && !snapshot.task_archived} revision={snapshot.harness?.cursor} onLocated={() => {
        setLearningRevision(value => value + 1); setTool(null)
      }} />
    </AgentDialog>}
  </>
}

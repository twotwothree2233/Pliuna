import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { flowGroups, type ExecutionFlowQuery, type FlowDetail, type FlowDetailPage, type FlowGroup, type FlowOperation, type FlowOverview, type FlowPage, type FlowResult, type FlowSummary, type FlowTarget, type FlowTodo } from '../../shared/execution-flow'
import { hostRequest } from './ModelSettings'
import { useWorkspaceContentVisible } from './WorkspaceLayout'
import { WorkspaceIcon } from './WorkspaceIcon'
import { ExecutionFlowRead, type ReadFailure } from './execution-flow-read'

export type FlowApproval = { approvalId: string; messageId?: string }
export type FlowNavigation = FlowTodo | FlowResult | FlowOperation | { kind: 'record' | 'surface' | 'pause' | 'resume'; id: string }
const titles = { attention: '待你处理', active: '进行中', ended: '最近结束' } satisfies Record<FlowGroup, string>
const states = { ready: '待执行', queued: '排队中', running: '正在执行', waiting: '等待中', paused: '已暂停', completed: '已完成', partial: '部分完成', blocked: '受阻', failed: '失败', cancelled: '已取消' }
const reasons = new Map(Object.entries({ materials_pending: '等待材料导入', checking_input: '正在检查材料', 'learning.answer': '等待对应练习提交', approval: '等待审批', surface_host: '等待内容确认', approval_evaluating: '正在评估权限', REQUEST_CONFIGURATION_CHANGED: '模型配置已变更', REQUEST_MATERIALS_INCOMPLETE: '材料需确认', WORKSPACE_RESTORED: '工作区已恢复', USER_CANCELLED: '用户停止了执行' }))
reasons.set('HARNESS_OUTCOME_UNDECLARED', '收尾未完成')
reasons.set('HARNESS_EMPTY_ANSWER', '模型没有返回回复')
reasons.set('harness.input', '等待输入')
reasons.set('harness.host-tool', '等待宿主核对')
reasons.set('MODEL_STREAM_INTERRUPTED', '模型响应中断')
reasons.set('MODEL_STREAM_MISSING_FINISH', '模型响应提前断开')
reasons.set('MODEL_TIMEOUT', '模型响应超时')
reasons.set('MODEL_OUTPUT_TOKEN_LIMIT', '模型响应被截断')
reasons.set('MODEL_REFUSAL', '模型拒绝继续')
const todos = { approval: '查看审批', practice: '打开原练习', queue: '确认原请求', surface: '查看内容确认', clarification: '查看澄清' }
const sectionNames = { todo: '待处理事项', work: '工作', waits: '等待', delivery: '交付', dependencies: '交付依赖', operations: '待核对的操作' }
const empty = (status: string) => <p className="execution-flow-feedback" role="status">{status}</p>
const sameTarget = (a: FlowTarget | null, b: FlowTarget | null) => a?.kind === b?.kind && a?.id === b?.id

export function ExecutionFlow({ taskId, epoch, focus, paused, onRemember, onNavigate }: {
  taskId: string; epoch: string; focus?: FlowTarget; paused: boolean; onRemember(target: FlowTarget | null): void
  onNavigate(action: FlowNavigation, source: FlowSummary): void | Promise<void>
}) {
  const visible = useWorkspaceContentVisible() && !paused
  const reader = useMemo(() => new ExecutionFlowRead(taskId, epoch, hostRequest), [taskId, epoch])
  const [overview, setOverview] = useState<FlowOverview | null>(null), [failure, setFailure] = useState<ReadFailure | null>(null)
  const [detail, setDetail] = useState<FlowDetail | null>(null), [detailFailure, setDetailFailure] = useState<ReadFailure | null>(null)
  const [selection, setSelection] = useState<FlowTarget | null>(focus ?? null)
  const [pending, setPending] = useState<string | null>(null), [actionError, setActionError] = useState('')
  const root = useRef<HTMLElement>(null), heading = useRef<HTMLHeadingElement>(null)
  const focusBefore = useRef<{ node: HTMLElement; request?: string; control?: string } | null>(null)
  const requestedFocus = useRef(Boolean(focus)), mounted = useRef(false)
  const selected = useRef<FlowTarget | null>(selection); selected.current = selection
  const wake = useRef<() => void>(() => {})
  const loadInProgress = useRef(false)
  const latestSelected = useRef<FlowSummary | undefined>(undefined)
  const groupCursors = useRef<Partial<Record<FlowGroup, string>>>({})
  const lostTarget = useRef(false)

  const rememberFocus = () => {
    const node = document.activeElement
    if (node instanceof HTMLElement && root.current?.contains(node)) focusBefore.current = { node,
      request: node.closest<HTMLElement>('[data-flow-request]')?.dataset.flowRequest, control: node.dataset.flowControl }
  }
  function select(target: FlowTarget | null, jump = false) {
    const former = selected.current
    if (sameTarget(former, target)) return
    reader.cancel('detail'); selected.current = target; requestedFocus.current = jump; lostTarget.current = false
    sectionCursors.current = {}; latestSelected.current = undefined; setDetail(null); setDetailFailure(null); setSelection(target); onRemember(target)
    wake.current()
  }
  const acceptExternal = useEffectEvent((target: FlowTarget) => select(target, true))
  useEffect(() => { if (focus) acceptExternal(focus) }, [focus])
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  function report(reason: ReadFailure) {
    rememberFocus(); setFailure(reason)
    if (reason === 'offline') setDetailFailure('offline')
    if (reason === 'generation') {
      groupCursors.current = {}; sectionCursors.current = {}; latestSelected.current = undefined; lostTarget.current = false
      setDetailFailure('generation')
      setOverview(null); setDetail(null); setPending(null)
    }
  }
  const base = { type: 'host.execution.flow', task_id: taskId } as const
  const readOverview = () => reader.read<FlowOverview>('overview', { ...base, mode: 'overview', cursors: { ...groupCursors.current } }, value => {
    rememberFocus()
    for (const key of flowGroups) {
      if (value.groups[key].reset) delete groupCursors.current[key]
    }
    setOverview(value); setFailure(null)
  }, report)

  const readDetail = (target: FlowTarget, page?: FlowDetailPage, cursor?: string) => {
    const locator: FlowTarget = lostTarget.current && latestSelected.current ? { kind: 'request', id: latestSelected.current.request_id } : target
    const locate = !page && locator.kind !== 'request' && locator.kind !== 'run'
    const query: ExecutionFlowQuery = locate ? { ...base, mode: 'locate', target: locator } : { ...base, mode: 'detail', target: locator, ...(page && cursor ? { cursors: { [page]: cursor } } : {}) }
    return reader.read<FlowDetail>('detail', query, value => {
      if (!sameTarget(selected.current, target)) return
      rememberFocus(); latestSelected.current = value.request; setDetailFailure(null)
      if (page && value[page].reset) sectionCursors.current = {}
      setDetail(value)
    }, reason => {
      if (reason === 'generation' || reason === 'offline') report(reason)
      setDetailFailure(reason)
      if (reason === 'unavailable') {
        if (latestSelected.current && locator.kind !== 'request' && locator.kind !== 'run') { lostTarget.current = true; wake.current() }
        else { latestSelected.current = undefined; setDetail(null) }
      }
    })
  }
  const overviewEvent = useEffectEvent(() => readOverview())
  const detailEvent = useEffectEvent((target: FlowTarget) => refreshDetail(target))
  const sectionCursors = useRef<Partial<Record<FlowDetailPage, string>>>({})
  function refreshDetail(target: FlowTarget) {
    const entries = Object.entries(sectionCursors.current) as [FlowDetailPage, string][]
    // Only the selected detail is polled; pending actions are always read from the current host page.
    return entries.length ? readDetail(target, entries[0]![0], entries[0]![1]) : readDetail(target)
  }
  useEffect(() => {
    let disposed = false, inFlight = false, generation = 0, rerun = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const active = () => visible && !disposed && !document.hidden && navigator.onLine
    const schedule = (delay: number) => { clearTimeout(timer); if (active()) timer = setTimeout(tick, delay) }
    async function tick() {
      if (!active()) return
      if (inFlight || loadInProgress.current) { rerun = true; return }
      const cycle = generation
      inFlight = true; rerun = false
      try {
        const sameScope = await overviewEvent()
        const target = selected.current
        if (sameScope && cycle === generation && active() && target && !loadInProgress.current) await detailEvent(target)
      } finally { inFlight = false; schedule(rerun || cycle !== generation ? 0 : 900) }
    }
    const update = () => {
      generation++; clearTimeout(timer); reader.changeConnection(active())
      if (!navigator.onLine) report('offline')
      if (active()) schedule(0)
    }
    wake.current = () => { rerun = true; schedule(0) }
    document.addEventListener('visibilitychange', update); window.addEventListener('offline', update); window.addEventListener('online', update)
    update()
    return () => {
      disposed = true; reader.changeConnection(false); clearTimeout(timer); wake.current = () => {}
      document.removeEventListener('visibilitychange', update); window.removeEventListener('offline', update); window.removeEventListener('online', update)
    }
  }, [reader, visible])

  useLayoutEffect(() => {
    if (!visible) return
    const saved = focusBefore.current; focusBefore.current = null
    const locate = (id: string) => [...(root.current?.querySelectorAll<HTMLElement>('[data-flow-request]') ?? [])].find(row => row.dataset.flowRequest === id)
    if (requestedFocus.current && detail) {
      const node = locate(detail.request.request_id)?.querySelector<HTMLElement>('[data-flow-control="expand"]')
      if (node) { requestedFocus.current = false; node.focus({ preventScroll: true }); node.scrollIntoView({ block: 'nearest' }); return }
    }
    if (!saved || saved.node.isConnected && !(saved.node as HTMLButtonElement).disabled || document.activeElement !== document.body && document.activeElement !== saved.node) return
    const row = saved.request && locate(saved.request)
    const next = row && ([...row.querySelectorAll<HTMLElement>('[data-flow-control]')].find(control => control.dataset.flowControl === saved.control && !(control as HTMLButtonElement).disabled) ?? row.querySelector<HTMLElement>('[data-flow-control="expand"]'))
    ;(next || heading.current)?.focus({ preventScroll: true })
    next && next.scrollIntoView({ block: 'nearest' })
  })

  const usable = visible && !failure && !!overview && !pending
  const sourceOf = (summary: FlowSummary) => detail?.request.request_id === summary.request_id ? detail.request : summary
  async function more(key: FlowGroup | FlowDetailPage, cursor: string) {
    if (!usable || loadInProgress.current) return
    loadInProgress.current = true; setPending(key)
    try {
      if ((flowGroups as readonly string[]).includes(key)) {
        groupCursors.current = { ...groupCursors.current, [key]: cursor }
        await readOverview()
      }
      else if (selected.current) {
        sectionCursors.current = { [key]: cursor }
        await readDetail(selected.current, key as FlowDetailPage, cursor)
      }
    } finally { loadInProgress.current = false; if (mounted.current) { setPending(null); wake.current() } }
  }
  async function navigate(action: FlowNavigation, summary: FlowSummary) {
    if (!usable || loadInProgress.current || !navigator.onLine || document.hidden) return
    loadInProgress.current = true; setPending(action.id); setActionError('')
    try { await onNavigate(action, summary) }
    catch { if (mounted.current) setActionError('操作入口已变化。请按当前状态重新查看。') }
    finally { loadInProgress.current = false; if (mounted.current) { setPending(null); wake.current() } }
  }
  const control = (action: FlowNavigation, summary: FlowSummary, text: ReactNode) => <button type="button" data-flow-control={`${action.kind}-${action.id}`} disabled={!usable || !!detailFailure && detail?.request.request_id === summary.request_id} onClick={() => void navigate(action, summary)}>{text}</button>
  const details = (value: FlowDetail) => {
    const summary = value.request
    const section = <T extends { id: string }>(key: FlowDetailPage, page: FlowPage<T>, row: (item: T) => ReactNode) => page.total > 0 && <section key={key} aria-label={sectionNames[key]}>
      <h4>{sectionNames[key]} <span>{page.total}</span></h4>
      {page.reset && <small>列表已更新，从第一页显示。</small>}
      <ul>{page.items.map(item => <li key={item.id}>{row(item)}</li>)}</ul>
      {sectionCursors.current[key] && <button type="button" disabled={!usable} onClick={() => { sectionCursors.current = {}; wake.current() }}>返回首页</button>}
      {page.next_cursor && <button type="button" disabled={!usable} onClick={() => void more(key, page.next_cursor!)}>下一页{sectionNames[key]}</button>}
    </section>
    return <div className="execution-flow-detail">
      <div className="execution-flow-links">{control({ kind: 'message', id: summary.message_id, version: 1 }, summary, '原消息')}
        {value.matched_reply && control({ kind: 'message', id: value.matched_reply.message_id, version: 1 }, summary, '查看澄清回复')}
        {value.matched_reply?.state && <small>{{ pending: '答复待处理', processed: '答复已处理', linked: '答复已交给续办任务', unavailable: '答复不可投递' }[value.matched_reply.state]}</small>}
        {control({ kind: 'record', id: summary.run_id }, summary, '执行记录')}
        {summary.can_pause && control({ kind: 'pause', id: summary.run_id }, summary, '暂停')}
        {summary.can_resume && control({ kind: 'resume', id: summary.run_id }, summary, '继续')}
      </div>
      {detailFailure && empty(detailFailure === 'unavailable' ? '此执行在当前工作区不可用。' : '详情尚未更新。')}
      {value.located_todo && !value.todo.items.some(item => item.id === value.located_todo!.id) && control(value.located_todo, summary, todos[value.located_todo.kind])}
      {section('todo', value.todo, item => control(item, summary, todos[item.kind]))}
      {!failure && !detailFailure && summary.state === 'completed' && (!summary.reply || summary.reply === 'missing') && !summary.unknown && !summary.delivered && empty('已结束 · 无正式交付')}
      {section('delivery', value.delivery, item => <><span>{item.label ?? '成果'}</span>{item.result ? control(item.result, summary, item.result.kind === 'history' ? `打开版本 ${item.result.version}` : item.result.kind === 'material' ? '查看材料版本' : item.result.kind === 'form-feedback' ? '查看作答反馈' : '查看正式回复') : <small>{item.confirmed ? '已交付 · 暂不可读' : item.required ? '未交付' : '可选 · 未交付'}</small>}</>)}
      {section('operations', value.operations, item => <><span>结果待核对</span>{control(item, summary, '查看原操作')}</>)}
      {section('work', value.work, item => <><span>{item.label ?? (item.lane === 'background' ? '后台工作' : '工作')}</span><small>{item.reason && reasons.get(item.reason) || states[item.state]}</small></>)}
      {section('waits', value.waits, item => reasons.get(item.reason) ?? '等待中')}
      {section('dependencies', value.dependencies, item => <span>{item.slot} 等待 {item.needs}</span>)}
    </div>
  }
  function requestRow(row: FlowSummary) {
    const summary = sourceOf(row), expanded = detail?.request.request_id === row.request_id || selection?.kind === 'request' && selection.id === row.request_id || selection?.kind === 'run' && selection.id === row.run_id
    const reply = failure || expanded && detailFailure ? undefined : summary.reply
    const replyExplanation = reply === 'missing' ? '未发送回复' : reply === 'pending' ? '回复待核对' : reply === 'unavailable' ? '回复暂不可读' : ''
    const reason = summary.undeclared && summary.reason === 'HARNESS_OUTCOME_UNDECLARED' ? '' : reasons.get(summary.reason ?? '')
    const facts = [reason, summary.undeclared ? `${summary.undeclared} 项收尾未完成` : '', replyExplanation,
      summary.unknown ? '结果待核对' : '', summary.running ? `${summary.running} 项工作正在执行` : '', summary.delivered ? `已交付 ${summary.delivered} 项` : ''].filter(Boolean).join(' · ')
    const buttonId = `flow-button-${row.request_id}`, detailId = `flow-detail-${row.request_id}`
    return <article key={row.request_id} className="execution-flow-request" data-flow-request={row.request_id} data-state={summary.unknown ? 'unknown' : summary.state}>
      <h4><button type="button" id={buttonId} data-flow-control="expand" aria-expanded={expanded} aria-controls={expanded ? detailId : undefined}
        onClick={() => select(expanded ? null : { kind: 'request', id: row.request_id })}><strong>{row.excerpt || '原请求'}</strong><span>{reply === 'missing' ? '已结束' : states[summary.state]}<WorkspaceIcon name="chevron" /></span></button></h4>
      {(facts || summary.first_todo) && <div className="execution-flow-summary">
        {facts && <span>{facts}</span>}
        {summary.first_todo && control(summary.first_todo, summary, todos[summary.first_todo.kind])}
        {summary.todo_count > 1 && <button type="button" onClick={() => select({ kind: 'request', id: row.request_id }, true)}>查看全部 {summary.todo_count} 项</button>}
      </div>}
      {expanded && <div id={detailId} role="region" aria-labelledby={buttonId}>{detail?.request.request_id === summary.request_id ? details(detail) : empty(detailFailure ? '无法读取执行详情。' : '正在读取详情…')}</div>}
    </article>
  }

  const activeSummary = detail?.request
  const emptyBoard = overview && flowGroups.every(key => overview.groups[key].total === 0)
  return <section className="execution-flow" aria-labelledby="execution-flow-heading" ref={root}>
    <header><h2 id="execution-flow-heading" ref={heading} tabIndex={-1}>执行流程</h2>{failure && <button type="button" onClick={() => wake.current()} disabled={!navigator.onLine}>重新读取</button>}</header>
    {failure && empty(failure === 'offline' ? '连接已断开，执行流程尚未更新。' : failure === 'generation' ? '正在同步当前工作区…' : '无法读取执行流程，暂保留上次结果。')}
    {actionError && <p className="execution-flow-feedback" role="alert">{actionError}</p>}
    {!overview && !failure && empty('正在读取执行流程…')}
    {emptyBoard && !failure && empty('这个任务还没有执行记录。')}
    {selection && !detail && detailFailure === 'unavailable' && empty('此执行在当前工作区不可用。')}
    {overview && flowGroups.map(key => {
      const current = overview.groups[key]
      const rows = current.items.filter(row => row.request_id !== activeSummary?.request_id || activeSummary.group === key)
      if (activeSummary?.group === key && !rows.some(row => row.request_id === activeSummary.request_id)) rows.unshift(activeSummary)
      return <section className="execution-flow-group" key={key} aria-labelledby={`flow-group-${key}`}>
        <h3 id={`flow-group-${key}`}>{titles[key]} <span>{current.total}</span></h3>
        {rows.length ? rows.map(requestRow) : <p className="execution-flow-empty">{key === 'attention' ? '暂无待办' : key === 'active' ? '暂无进行中的请求' : '暂无结束的请求'}</p>}
        {groupCursors.current[key] && <button type="button" disabled={!usable} onClick={() => { delete groupCursors.current[key]; wake.current() }}>返回{titles[key]}首页</button>}
        {current.next_cursor && <button type="button" disabled={!usable} onClick={() => void more(key, current.next_cursor!)}>下一页{titles[key]}请求</button>}
      </section>
    })}
  </section>
}

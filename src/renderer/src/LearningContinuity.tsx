import { translate, language } from './i18n'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { LearningContinuityCommand, LearningContinuityReceipt, LearningContinuityView, LearningResume, LearningReview } from '../../shared/learning-continuity'
import { reviewPageSize } from '../../shared/learning-continuity'
import { renderExplanationMarkup } from '../../shared/formatted-content'
import { InlineMarkup } from './InlineMarkup'
import { hostRequest } from './ModelSettings'
import { useSubmissionWorkspace } from './submission-workspace'
import { submissionFailure, useLearningSubmission } from './use-learning-submission'
import { SubmissionRecovery } from './SubmissionRecovery'
import { useWindowDraft } from './use-window-draft'

const message = (error: unknown) => (error as { code?: string })?.code === 'LEARNING_REVIEW_CHANGED' ? translate("这项安排已经更新，请选择当前版本。") : translate("操作暂不可用，请查看原结果。")
const commandKey = (generation: string, task: string) => `pliuna.learning.operation.v2:${JSON.stringify([generation, task])}`
const savedKey = (key: string) => { try { return localStorage.getItem(key) } catch { return null } }
const saveKey = (key: string, value: string | null) => { try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key) } catch { /* Keep the in-window identity. */ } }
type CommandState = { pending: string | null; busy: boolean; unconfirmed?: boolean }
const idle: CommandState = { pending: null, busy: false }
const commands = new Map<string, { state: CommandState; listeners: Set<() => void>; confirmed?: () => void }>()
function commandState(slot: string) {
  let entry = commands.get(slot)
  if (!entry) { entry = { state: { ...idle, pending: savedKey(slot) }, listeners: new Set() }; commands.set(slot, entry) }
  return entry
}

export function useLearningCommand(task: string) {
  const { generation, epoch: expected_epoch, beginLocate } = useSubmissionWorkspace()
  const slot = commandKey(generation, task), entry = generation && expected_epoch ? commandState(slot) : undefined
  const current = useRef({ entry, expected_epoch }); current.current = { entry, expected_epoch }
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const state = useSyncExternalStore(update => {
    entry?.listeners.add(update)
    return () => { entry?.listeners.delete(update) }
  }, () => entry?.state ?? idle)
  const [feedback, setFeedback] = useState<{ slot: string; text: string }>()
  const notice = (text: string) => { if (entry === current.current.entry && expected_epoch === current.current.expected_epoch) setFeedback({ slot, text }) }
  const update = (next: Partial<CommandState>) => {
    if (!entry) return
    const previous = entry.state.pending
    entry.state = { ...entry.state, ...next }
    if (next.pending !== undefined) {
      entry.state.unconfirmed = false
      if (next.pending || savedKey(slot) === previous) saveKey(slot, next.pending)
      if (!next.pending) entry.confirmed = undefined
    }
    for (const listener of entry.listeners) listener()
  }
  const identity = { type: 'host.learning.continuity' as const, task_id: task, expected_epoch }
  const settle = (key: string, confirmed: boolean) => {
    if (!entry || entry.state.pending !== key) return false
    const notify = entry.confirmed
    update({ pending: null })
    if (confirmed) notify?.()
    return confirmed && entry === current.current.entry && expected_epoch === current.current.expected_epoch
  }
  async function run(action: LearningContinuityCommand, onConfirmed?: () => void) {
    if (!entry || entry.state.busy || entry.state.pending) return false
    const saved = savedKey(slot)
    if (saved) { update({ pending: saved }); return false }
    const operation_key = crypto.randomUUID()
    entry.confirmed = () => {
      if (entry !== current.current.entry || expected_epoch !== current.current.expected_epoch) return
      notice('')
      onConfirmed?.()
    }
    update({ pending: operation_key, busy: true }); notice('')
    try {
      const receipt = await hostRequest<LearningContinuityReceipt>({ ...identity, operation_key, ...action })
      if (receipt?.operation_key !== operation_key || receipt.state !== 'confirmed') { notice(translate("回执无法关联，请核对原操作。")); return false }
      return settle(operation_key, true)
    } catch (error) {
      const failure = submissionFailure(error)
      if (failure === 'rejected' || failure === 'not_dispatched') update({ pending: null })
      notice(failure === 'workspace_changed' ? translate("工作区已变化，请刷新后核对。")
        : failure === 'unknown' ? translate("操作结果未知，请核对原操作。") : message(error))
      return false
    } finally { update({ busy: false }) }
  }
  async function check(onLocated?: () => void, abandon = false) {
    if (!entry || entry.state.busy) return false
    const operation_key = entry.state.pending ?? savedKey(slot)
    if (!operation_key) return false
    const locate = beginLocate?.(() => mounted.current && entry === current.current.entry && expected_epoch === current.current.expected_epoch && entry.state.pending === operation_key)
    update({ busy: true, ...(entry.state.pending ? {} : { pending: operation_key }) })
    try {
      const original = await hostRequest<LearningContinuityReceipt | null>({ ...identity, operation_key, action: abandon ? 'abandon' : 'status' })
      if (original === null) {
        update({ unconfirmed: true })
        notice(translate("暂未查到回执。可继续核对，或放弃尚未生效的操作。")); return false
      }
      if (original.operation_key !== operation_key || !['confirmed', 'abandoned'].includes(original.state)) {
        notice(translate("回执无法关联，请继续核对。")); return false
      }
      if (original.state === 'abandoned') {
        settle(operation_key, false); notice(translate("原操作已放弃，可以重新提交。")); return false
      }
      if (original.resume_object_id) {
        const { resume } = await hostRequest<LearningContinuityView>({ type: identity.type, task_id: task, action: 'view' })
        if (!mounted.current || entry !== current.current.entry || expected_epoch !== current.current.expected_epoch || entry.state.pending !== operation_key) return false
        if (!resume?.available || resume.object_id !== original.resume_object_id) {
          settle(operation_key, true)
          notice(translate("原操作已确认，续学点已变化或不可用。"))
          return true
        }
        if (!await locate?.(resume).catch(() => false)) {
          notice(translate("原操作已确认，暂时无法定位。请再次核对。")); return false
        }
        onLocated?.()
      }
      const confirmed = settle(operation_key, true)
      notice(translate("原操作已确认。"))
      return confirmed
    } catch { notice(translate("仍无法查询原操作。")); return false }
    finally { update({ busy: false }) }
  }
  return { run, check, ...state, notice: feedback?.slot === slot ? feedback.text : '' }
}

export function CommandRecovery({ command, onLocated, reload, label = translate("核对原操作") }: {
  command: ReturnType<typeof useLearningCommand>; onLocated?(): void; reload?(): void; label?: string
}) {
  if (!command.pending) return null
  const check = (abandon: boolean) => void command.check(onLocated, abandon).then(reload)
  return <div className="inline-actions">
    <button type="button" disabled={command.busy} onClick={() => check(false)}>{label}</button>
    {command.unconfirmed && <button type="button" disabled={command.busy} onClick={() => check(true)}>{translate("放弃原操作")}</button>}
  </div>
}

const reviewLabels = () => ({ scheduled: translate("已安排"), due: translate("待复习"), completed: translate("已完成"), skipped: translate("已跳过"), cancelled: translate("已取消") })
const factLabels = () => ({ chat: translate("聊天尝试"), formal: translate("正式作答"), transfer: translate("迁移尝试"), recall: translate("复习回忆"), 'self-assessment': translate("自评") })
const modeLabels = () => ({ direct: translate("直接回答"), explain: translate("解释"), hint: translate("提示"), example: translate("示范") })
const localDate = (timestamp: number) => {
  const date = new Date(timestamp)
  return new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}
type OpenReview = { available: boolean; explanation?: string; question?: string; attempted?: boolean; point?: LearningResume }

export function LearningContinuityPanel({ taskId, enabled, onLocated, revision }: { taskId: string; enabled: boolean; onLocated(): void; revision?: number }) {
  const { beginLocate } = useSubmissionWorkspace()
  const [value, setValue] = useState<LearningContinuityView | null>(null), [error, setError] = useState('')
  const [editNote, setEditNote] = useState<{ id: string; note: string }>(), [editing, setEditing] = useState<{ id: string; revision: number; date: string }>()
  const [review, setReview] = useState<{ plan: LearningReview; mode: 'recall' | 'direct'; data: OpenReview }>(), [attempt, setAttempt] = useState('')
  const command = useLearningCommand(taskId), currentReview = useRef(0), navigation = useRef(0)
  const [reviewLimit, setReviewLimit] = useState(reviewPageSize), [refresh, setRefresh] = useState(0)
  const reload = () => setRefresh(n => n + 1)
  useEffect(() => {
    let current = true, timer: ReturnType<typeof setTimeout>
    async function read() {
      try {
        const view = await hostRequest<LearningContinuityView>({ type: 'host.learning.continuity', task_id: taskId, action: 'view', review_limit: reviewLimit })
        if (current) { setValue(view); setError('') }
      } catch { if (current) setError(translate("暂时无法读取学习记录。")) }
      if (current) timer = setTimeout(read, 3500)
    }
    void read()
    return () => { current = false; clearTimeout(timer) }
  }, [taskId, revision, reviewLimit, refresh])
  useEffect(() => {
    if (review && value && !value.reviews.some(item => item.id === review.plan.id && item.revision === review.plan.revision && item.available)) {
      currentReview.current++; setReview(undefined)
    }
  }, [value, review])
  useEffect(() => () => { currentReview.current++ }, [taskId])
  useEffect(() => () => { navigation.current++ }, [taskId, value?.resume?.object_id, value?.resume?.available])
  async function act(action: LearningContinuityCommand, onConfirmed?: () => void) {
    const ok = await command.run(action, onConfirmed)
    reload()
    return ok
  }
  const noteDraft = editNote?.id === value?.resume?.object_id ? editNote : undefined
  function saveNote(point: LearningResume) {
    if (!noteDraft) return setEditNote({ id: point.object_id, note: point.note })
    void act({ action: 'resume.save', object_id: point.object_id, note: noteDraft.note }, () => {
      setEditNote(current => current === noteDraft ? undefined : current)
    })
  }
  function recordRecall(plan: LearningReview) {
    const version = currentReview.current
    void act({ action: 'review.recall', plan_id: plan.id, revision: plan.revision, response: attempt }, () => {
      if (version !== currentReview.current) return
      setReview(current => current && { ...current, data: { ...current.data, attempted: true } })
      setAttempt(current => current === attempt ? '' : current)
      void openReview(plan, 'recall')
    })
  }
  async function openReview(plan: LearningReview, mode: 'recall' | 'direct') {
    const version = ++currentReview.current
    try {
      const data = await hostRequest<OpenReview>({ type: 'host.learning.continuity', task_id: taskId, action: 'review.open', plan_id: plan.id, revision: plan.revision, mode })
      if (version === currentReview.current) {
        setReview({ plan, mode, data })
        if (review?.plan.id !== plan.id) setAttempt('')
        setError('')
      }
    } catch (reason) { if (version === currentReview.current) setError(message(reason)); reload() }
  }
  const [locating, setLocating] = useState(false), [navigationError, setNavigationError] = useState(false)
  async function go(point: LearningResume, plan?: LearningReview) {
    const version = ++navigation.current, reviewVersion = currentReview.current
    const current = () => version === navigation.current && (!plan || reviewVersion === currentReview.current)
    const locate = beginLocate?.(current)
    const jump = async () => {
      if (!current()) return
      setLocating(true); setNavigationError(false)
      try {
        if (await locate?.(point, plan && { plan_id: plan.id, revision: plan.revision })) onLocated()
        else if (current()) setNavigationError(true)
      }
      catch { if (current()) setNavigationError(true) }
      finally { setLocating(false) }
    }
    if (plan || await command.run({ action: 'resume.open', object_id: point.object_id })) await jump()
  }
  return <div className="learning-continuity-body">
      {(error || command.notice) && <p role="status">{error || command.notice}</p>}
      {navigationError && <p role="status">{translate("暂时无法定位原学习内容。")}</p>}
      <CommandRecovery command={command} onLocated={onLocated} reload={reload} />
      {value && <>
        <section aria-label={translate("本任务的辅导偏好")}>
          <h4>{translate("本任务的辅导偏好")}</h4>
          <div className="agent-preferences">
            {([null, ...Object.keys(modeLabels())] as (keyof ReturnType<typeof modeLabels> | null)[]).map(mode =>
              <button key={mode ?? 'auto'} aria-pressed={(value.preference ?? null) === mode} disabled={!enabled} aria-disabled={command.busy || !!command.pending}
                onClick={() => { if (!command.busy && !command.pending && (value.preference ?? null) !== mode) void act({ action: 'preference.save', mode }) }}>
                {mode ? modeLabels()[mode] : translate('自动')}
              </button>)}
          </div>
        </section>
        {!value.resume && !value.reviews.length && !value.facts.length && <p className="agent-empty">{translate('暂无学习记录')}</p>}
        {value.resume && <section aria-label={translate("续学点")}><h4>{translate("续学点")}</h4>{!noteDraft ? <p><InlineMarkup text={value.resume.note || translate("已保存学习位置")} /></p>
          : <label>{translate("续学备注")} <input maxLength={240} value={noteDraft.note} onChange={event => setEditNote({ ...noteDraft, note: event.target.value })} /></label>}
          {!value.resume.available && <p>{translate("材料权限或版本已变化。原对话仍可查看。")}</p>}
          <div className="inline-actions"><button disabled={!enabled || !value.resume.available || command.busy || !!command.pending || locating} onClick={() => void go(value.resume!)}>{translate("回到续学点")}</button>
            <button disabled={!enabled || !value.resume.available || command.busy || !!command.pending} onClick={() => saveNote(value.resume!)}>{noteDraft ? translate("保存备注") : translate("编辑备注")}</button>
            <button disabled={!enabled || command.busy} onClick={() => void act({ action: 'resume.remove' })}>{translate("移除续学点")}</button></div>
        </section>}
        {value.reviews.length > 0 && <section aria-label={translate("复习安排")}><h4>{translate("复习安排")}</h4><ul className="learning-review-list">
          {value.reviews.map(plan => {
            const active = plan.status === 'scheduled' || plan.status === 'due'
            const ref = { plan_id: plan.id, revision: plan.revision }
            return <li key={plan.id}><p><strong><InlineMarkup text={plan.label || translate("复习原学习对象")} /></strong> · {reviewLabels()[plan.status]} · <time dateTime={new Date(plan.due_at).toISOString()}>{new Date(plan.due_at).toLocaleString(language())}</time></p>
              {!plan.available && <p>{translate("原材料或题目已变化。")}</p>}
              <div className="inline-actions">
                {active && <><button disabled={!plan.available} onClick={() => void openReview(plan, 'recall')}>{translate("先回忆")}</button>
                  <button disabled={!plan.available} onClick={() => void openReview(plan, 'direct')}>{translate("直接查看")}</button>
                  <button disabled={!enabled || command.busy || !!command.pending} onClick={() => setEditing({ id: plan.id, revision: plan.revision, date: localDate(plan.due_at) })}>{translate("改期")}</button>
                  <button disabled={!enabled || command.busy} onClick={() => void act({ action: 'review.skip', ...ref })}>{translate("跳过")}</button>
                  <button disabled={!enabled || command.busy} onClick={() => void act({ action: 'review.cancel', ...ref })}>{translate("取消复习")}</button></>}
                {!active && <button disabled={!enabled || command.busy} onClick={() => void act({ action: 'review.remove', ...ref })}>{translate("移除记录")}</button>}
              </div>
              {active && editing?.id === plan.id && <div className="inline-actions"><label>{translate("复习时间")} <input type="datetime-local" value={editing.date} onChange={event => setEditing({ ...editing, date: event.target.value })} /></label>
                {editing.revision !== plan.revision && !command.pending && <span role="status">{translate("复习安排已更新，请重新点击“改期”查看最新时间。")}</span>}
                <button disabled={!enabled || command.busy || !!command.pending || editing.revision !== plan.revision || !Number.isFinite(Date.parse(editing.date))}
                  onClick={() => void act({ action: 'review.reschedule', plan_id: editing.id, revision: editing.revision, due_at: Date.parse(editing.date) }, () => {
                    setEditing(current => current === editing ? undefined : current)
                  })}>{translate("保存新时间")}</button></div>}
              {review?.plan.id === plan.id && <div className="learning-review-open">
                {review.data.available && review.data.question && <div className="formatted-content" dangerouslySetInnerHTML={{ __html: renderExplanationMarkup(review.data.question) }} />}
                {!review.data.available ? <p>{translate("原学习内容已不可用。")}</p> : review.data.explanation ? <div className="formatted-content" dangerouslySetInnerHTML={{ __html: renderExplanationMarkup(review.data.explanation) }} />
                  : review.data.attempted || review.mode === 'direct' ? <p>{translate("目前没有可揭晓的解释。")}</p>
                    : <><label>{translate("先回忆，再对照")}<textarea rows={3} value={attempt} onChange={event => setAttempt(event.target.value)} /></label>
                      <button disabled={!enabled || !attempt.trim() || command.busy || !!command.pending} onClick={() => recordRecall(plan)}>{translate("记录回忆并对照")}</button></>}
                {review.data.attempted && attempt && <label>{translate("未提交的补充")}<textarea rows={3} readOnly value={attempt} /></label>}
                <div className="inline-actions">{review.data.available && review.data.point?.available && <button disabled={locating} onClick={() => void go(review.data.point!, plan)}>{translate("定位原题")}</button>}<button onClick={() => { currentReview.current++; setReview(undefined) }}>{translate("关闭复习")}</button>
                  {active && <button disabled={!enabled || command.busy || !review.data.available || review.mode === 'recall' && !review.data.attempted} onClick={() => void act({ action: 'review.complete', ...ref })}>{translate("结束本次复习")}</button>}</div>
              </div>}
            </li>
          })}
        </ul>{value.more_reviews && <button type="button" onClick={() => setReviewLimit(n => n + reviewPageSize)}>{translate("加载更多复习安排")}</button>}</section>}
        {value.facts.length > 0 && <section aria-label={translate("学习事实")}><h4>{translate("学习事实")}</h4><ul className="learning-review-list">{value.facts.map(fact => <li key={fact.id}>
          <p><strong>{factLabels()[fact.kind]}</strong> · {new Date(fact.at).toLocaleString(language())}{fact.kind !== 'self-assessment' && ` · ${fact.help.length ? translate("用过帮助") : translate("无已记录帮助")}`}</p>
          {fact.response && <p className="task-reply-text"><InlineMarkup text={fact.response} /></p>}{fact.method && <p>{translate("使用方法：")}<InlineMarkup text={fact.method} /></p>}
          {fact.result && fact.result !== 'unassessed' && <p>{translate("本次反馈：")}{({ correct: translate("正确"), partial: translate("部分正确"), incorrect: translate("需要修正") })[fact.result]}</p>}
        </li>)}</ul></section>}
      </>}
  </div>
}

export function LearningPracticeActions({ taskId, objectId, modelId, transfer, refresh }: { taskId: string; objectId: string; modelId: string; transfer: boolean; refresh?(): void }) {
  const { epoch: expected_epoch } = useSubmissionWorkspace()
  const [draft, setDraft, draftVersion] = useWindowDraft(taskId, `continue:${objectId}`, {
    form: undefined as 'chat' | 'transfer' | 'save' | 'schedule' | 'self' | undefined, response: '', method: '', time: localDate(Date.now() + 86_400_000),
  })
  const { form, response, method, time } = draft
  const [notice, setNotice] = useState('')
  const command = useLearningCommand(taskId)
  const submission = useLearningSubmission(taskId, `continue:${objectId}`, {
    draftVersion,
    onAccepted: (_key, sameDraft) => {
      if (sameDraft) choose(undefined)
      setNotice(translate("尝试已发送；反馈会回到这条作答。")); refresh?.()
    },
  })
  const { pending, busy } = submission
  const choose = (kind: typeof form) => { setDraft(old => old.form === kind ? old : { ...old, form: kind, response: '', method: '' }); setNotice('') }
  async function submit() {
    if (busy || command.busy || !form) return
    if (form === 'chat' || form === 'transfer') {
      if (!modelId || pending || !response.trim()) return
      setNotice('')
      await submission.submit({ type: 'request.submit', task_id: taskId, request_key: crypto.randomUUID(), expected_epoch, model_config_id: modelId,
        text: response, resource_ids: [], import_ids: [], learning_guidance: { kind: 'continue', object_id: objectId, attempt: form, ...(method.trim() ? { method } : {}) } })
      return
    }
    const action: LearningContinuityCommand = form === 'save' ? { action: 'resume.save', object_id: objectId, note: response }
      : form === 'self' ? { action: 'self-assess', object_id: objectId, response }
        : { action: 'review.schedule', object_id: objectId, label: response, due_at: Date.parse(time) }
    const sentDraft = draftVersion()
    await command.run(action, () => {
      if (sentDraft === draftVersion()) choose(undefined)
      setNotice(translate("已保存。")); refresh?.()
    })
  }
  return <div className="learning-practice-actions">
    <div className="inline-actions">
      {modelId && <button type="button" disabled={busy} onClick={() => choose(transfer ? 'transfer' : 'chat')}>{transfer ? translate("提交新题尝试") : translate("发送我的尝试")}</button>}
      <button type="button" disabled={busy} onClick={() => choose('save')}>{translate("保存续学点")}</button>
      <button type="button" disabled={busy} onClick={() => choose('schedule')}>{translate("安排复习")}</button>
      <button type="button" disabled={busy} onClick={() => choose('self')}>{translate("记录自评")}</button>
    </div>
    {form && <div className="learning-practice-form">
      <label>{form === 'self' ? translate("我理解了什么、哪里还有疑问") : form === 'save' ? translate("续学备注") : form === 'schedule' ? translate("复习主题") : translate("这次尝试")}
        <textarea rows={2} maxLength={form === 'save' || form === 'schedule' ? 240 : 20_000} value={response} onChange={event => setDraft({ ...draft, response: event.target.value })} /></label>
      {form === 'transfer' && <label>{translate("选择的方法（可选）")} <input maxLength={2000} value={method} onChange={event => setDraft({ ...draft, method: event.target.value })} /></label>}
      {form === 'schedule' && <label>{translate("复习时间")} <input type="datetime-local" value={time} onChange={event => setDraft({ ...draft, time: event.target.value })} /></label>}
      <div className="inline-actions"><button type="button" disabled={busy || command.busy || !!pending || !!command.pending || (form === 'schedule' ? !Number.isFinite(Date.parse(time)) : form !== 'save' && !response.trim())} onClick={() => void submit()}>{form === 'chat' || form === 'transfer' ? translate("发送并获取反馈") : translate("确认保存")}</button>
        <button type="button" onClick={() => choose(undefined)}>{translate("取消")}</button></div>
    </div>}
    <SubmissionRecovery submission={submission} label={translate("核对原尝试")} />
    <CommandRecovery command={command} />
    {(submission.notice || notice || command.notice) && <p role="status">{submission.notice || notice || command.notice}</p>}
  </div>
}

import { useEffect, useRef, useState } from 'react'
import type { LearningContinuityCommand, LearningContinuityReceipt, LearningContinuityView, LearningResume, LearningReview } from '../../shared/learning-continuity'
import { renderContentMarkup } from '../../shared/formatted-content'
import { hostRequest } from './ModelSettings'

const message = (error: unknown) => (error as { code?: string })?.code === 'LEARNING_REVIEW_CHANGED' ? '这项安排已经更新，请选择当前版本。' : '操作暂不可用，请查看原结果。'
const commandKey = (task: string) => `pliuna.learning.operation.${task}`
const savedKey = (key: string) => { try { return localStorage.getItem(key) } catch { return null } }
const saveKey = (key: string, value: string | null) => { try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key) } catch { /* Host receipt is the source of truth. */ } }
const status = (task_id: string, operation_key: string) => hostRequest<LearningContinuityReceipt | null>({ type: 'host.learning.continuity', task_id, operation_key, action: 'status' })

export function useLearningCommand(task: string) {
  const key = commandKey(task)
  const [pending, setPending] = useState(() => savedKey(key)), [busy, setBusy] = useState(false), [notice, setNotice] = useState('')
  const inFlight = useRef(false)
  async function run(action: LearningContinuityCommand) {
    if (inFlight.current || savedKey(key)) { setPending(savedKey(key)); return false }
    inFlight.current = true; setBusy(true); setNotice('')
    const operation_key = crypto.randomUUID()
    saveKey(key, operation_key); setPending(operation_key)
    try {
      await hostRequest<LearningContinuityReceipt>({ type: 'host.learning.continuity', task_id: task, operation_key, ...action })
      saveKey(key, null); setPending(null); return true
    } catch (error) {
      if (!/UNKNOWN_RESULT|CONNECTION_LOST|OFFLINE|NETWORK|Failed to fetch/u.test(String(error))) { saveKey(key, null); setPending(null) }
      setNotice(message(error)); return false
    } finally { inFlight.current = false; setBusy(false) }
  }
  async function check() {
    const operation_key = savedKey(key)
    if (!operation_key || inFlight.current) return
    setBusy(true); inFlight.current = true
    try {
      const original = await status(task, operation_key)
      setNotice(original ? '原操作已确认。' : '宿主未收到原操作，可以重新选择。')
      saveKey(key, null); setPending(null)
    } catch { setNotice('仍无法查询原操作。') }
    finally { setBusy(false); inFlight.current = false }
  }
  return { run, check, busy, pending, notice }
}

const reviewLabels = { scheduled: '已安排', due: '待复习', completed: '已完成', skipped: '已跳过', cancelled: '已取消' }
const factLabels = { chat: '聊天尝试', formal: '正式作答', transfer: '迁移尝试', recall: '复习回忆', 'self-assessment': '自评' }
const modeLabels = { direct: '直接回答', explain: '解释', hint: '提示', example: '示范' }
const localDate = (timestamp: number) => {
  const date = new Date(timestamp)
  return new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}
type OpenReview = { available: boolean; explanation?: string; question?: string; attempted?: boolean; point?: LearningResume }

export function LearningContinuityPanel({ taskId, enabled, locate, revision }: { taskId: string; enabled: boolean; locate(point: LearningResume): void; revision?: number }) {
  const [value, setValue] = useState<LearningContinuityView | null>(null), [error, setError] = useState(''), [open, setOpen] = useState(false)
  const [editNote, setEditNote] = useState<string>(), [editing, setEditing] = useState<{ id: string; date: string }>(), [review, setReview] = useState<{ plan: LearningReview; mode: 'recall' | 'direct'; data: OpenReview }>(), [attempt, setAttempt] = useState('')
  const command = useLearningCommand(taskId), currentReview = useRef(0)
  const details = useRef<HTMLDetailsElement>(null)
  const reload = () => hostRequest<LearningContinuityView>({ type: 'host.learning.continuity', task_id: taskId, action: 'view' }).then(value => { setValue(value); setError('') }, () => setError('暂时无法读取学习记录。'))
  useEffect(() => {
    let current = true, timer: ReturnType<typeof setTimeout>
    async function read() {
      try {
        const view = await hostRequest<LearningContinuityView>({ type: 'host.learning.continuity', task_id: taskId, action: 'view' })
        if (current) { setValue(view); setError('') }
      } catch { if (current) setError('暂时无法读取学习记录。') }
      if (current) timer = setTimeout(read, open ? 3500 : 15000)
    }
    void read()
    return () => { current = false; clearTimeout(timer) }
  }, [open, taskId, revision])
  useEffect(() => {
    if (review && value && !value.reviews.some(item => item.id === review.plan.id && item.revision === review.plan.revision && item.available)) {
      currentReview.current++; setReview(undefined)
    }
  }, [value, review])
  async function act(action: LearningContinuityCommand) {
    const ok = await command.run(action)
    await reload()
    return ok
  }
  async function openReview(plan: LearningReview, mode: 'recall' | 'direct') {
    const version = ++currentReview.current
    try {
      const data = await hostRequest<OpenReview>({ type: 'host.learning.continuity', task_id: taskId, action: 'review.open', plan_id: plan.id, revision: plan.revision, mode })
      if (version === currentReview.current) { setReview({ plan, mode, data }); if (review?.plan.id !== plan.id) setAttempt(''); setError('') }
    } catch (reason) { if (version === currentReview.current) setError(message(reason)); await reload() }
  }
  const due = value?.reviews.filter(entry => entry.status === 'due').length ?? 0
  return <details ref={details} className="learning-continuity" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>学习记录与复习{due > 0 ? ` · ${due} 项待复习` : ''}</summary>
    {open && <div className="learning-continuity-body">
      {(error || command.notice) && <p role="status">{error || command.notice}</p>}
      {(command.pending || savedKey(commandKey(taskId))) && <button disabled={command.busy} onClick={() => void command.check().then(reload)}>核对原操作</button>}
      {value && <>
        <label>本任务的辅导偏好 <select value={value.preference ?? ''} disabled={!enabled || command.busy} onChange={event => void act({ action: 'preference.save', mode: (event.target.value || null) as typeof value.preference })}>
          <option value="">无已保存偏好</option>{Object.entries(modeLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        {value.resume && <section aria-label="续学点"><h4>续学点</h4>{editNote === undefined ? <p>{value.resume.note || '已保存学习位置'}</p>
          : <label>续学备注 <input maxLength={240} value={editNote} onChange={event => setEditNote(event.target.value)} /></label>}
          {!value.resume.available && <p>材料权限或版本已变化。原对话仍可查看。</p>}
          <div className="inline-actions"><button disabled={!enabled || !value.resume.available || command.busy} onClick={() => { const point = value.resume!; void act({ action: 'resume.open', object_id: point.object_id }).then(ok => { if (ok) { if (details.current) details.current.open = false; locate(point) } }) }}>回到续学点</button>
            <button disabled={!enabled || !value.resume.available || command.busy} onClick={() => { const point = value.resume!; if (editNote === undefined) setEditNote(point.note); else void act({ action: 'resume.save', object_id: point.object_id, note: editNote }).then(ok => { if (ok) setEditNote(undefined) }) }}>{editNote === undefined ? '编辑备注' : '保存备注'}</button>
            <button disabled={!enabled || command.busy} onClick={() => void act({ action: 'resume.remove' })}>移除续学点</button></div>
        </section>}
        {value.reviews.length > 0 && <section aria-label="复习安排"><h4>复习安排</h4><ul className="learning-review-list">
          {value.reviews.map(plan => {
            const active = plan.status === 'scheduled' || plan.status === 'due'
            const ref = { plan_id: plan.id, revision: plan.revision }
            return <li key={plan.id}><p><strong>{plan.label || '复习原学习对象'}</strong> · {reviewLabels[plan.status]} · <time dateTime={new Date(plan.due_at).toISOString()}>{new Date(plan.due_at).toLocaleString()}</time></p>
              {!plan.available && <p>原材料或题目已变化。</p>}
              <div className="inline-actions">
                {active && <><button disabled={!plan.available} onClick={() => void openReview(plan, 'recall')}>先回忆</button>
                  <button disabled={!plan.available} onClick={() => void openReview(plan, 'direct')}>直接查看</button>
                  <button disabled={!enabled || command.busy} onClick={() => setEditing({ id: plan.id, date: localDate(plan.due_at) })}>改期</button>
                  <button disabled={!enabled || command.busy} onClick={() => void act({ action: 'review.skip', ...ref })}>跳过</button>
                  <button disabled={!enabled || command.busy} onClick={() => void act({ action: 'review.cancel', ...ref })}>取消复习</button></>}
                {!active && <button disabled={!enabled || command.busy} onClick={() => void act({ action: 'review.remove', ...ref })}>移除记录</button>}
              </div>
              {editing?.id === plan.id && <div className="inline-actions"><label>复习时间 <input type="datetime-local" value={editing.date} onChange={event => setEditing({ id: plan.id, date: event.target.value })} /></label>
                <button disabled={!enabled || command.busy || !Number.isFinite(Date.parse(editing.date))} onClick={() => void act({ action: 'review.reschedule', ...ref, due_at: Date.parse(editing.date) }).then(ok => { if (ok) setEditing(undefined) })}>保存新时间</button></div>}
              {review?.plan.id === plan.id && <div className="learning-review-open">
                {review.data.available && review.data.question && <div className="formatted-content" dangerouslySetInnerHTML={{ __html: renderContentMarkup(review.data.question) }} />}
                {!review.data.available ? <p>原学习内容已不可用。</p> : review.data.explanation ? <div className="formatted-content" dangerouslySetInnerHTML={{ __html: renderContentMarkup(review.data.explanation) }} />
                  : review.data.attempted || review.mode === 'direct' ? <p>目前没有可揭晓的解释。</p>
                    : <><label>先回忆，再对照<textarea rows={3} value={attempt} onChange={event => setAttempt(event.target.value)} /></label>
                      <button disabled={!enabled || !attempt.trim() || command.busy} onClick={() => void act({ action: 'review.recall', ...ref, response: attempt }).then(ok => { if (ok) void openReview(plan, 'recall') })}>记录回忆并对照</button></>}
                <div className="inline-actions">{review.data.point?.material_question && <button onClick={() => { if (details.current) details.current.open = false; locate(review.data.point!) }}>定位原题</button>}<button onClick={() => { currentReview.current++; setReview(undefined) }}>关闭复习</button>
                  {active && <button disabled={!enabled || command.busy || !review.data.available || review.mode === 'recall' && !review.data.attempted} onClick={() => void act({ action: 'review.complete', ...ref })}>结束本次复习</button>}</div>
              </div>}
            </li>
          })}
        </ul></section>}
        {value.facts.length > 0 && <section aria-label="学习事实"><h4>学习事实</h4><ul className="learning-review-list">{value.facts.map(fact => <li key={fact.id}>
          <p><strong>{factLabels[fact.kind]}</strong> · {new Date(fact.at).toLocaleString()}{fact.kind !== 'self-assessment' && ` · ${fact.help.length ? '用过帮助' : '无已记录帮助'}`}</p>
          {fact.response && <p className="task-reply-text">{fact.response}</p>}{fact.method && <p>使用方法：{fact.method}</p>}
          {fact.result && fact.result !== 'unassessed' && <p>本次反馈：{({ correct: '正确', partial: '部分正确', incorrect: '需要修正' })[fact.result]}</p>}
        </li>)}</ul></section>}
      </>}
    </div>}
  </details>
}

export function LearningPracticeActions({ taskId, objectId, modelId, transfer, refresh }: { taskId: string; objectId: string; modelId: string; transfer: boolean; refresh?(): void }) {
  const [form, setForm] = useState<'chat' | 'transfer' | 'save' | 'schedule' | 'self'>(), [response, setResponse] = useState(''), [method, setMethod] = useState(''), [time, setTime] = useState(() => localDate(Date.now() + 86_400_000))
  const [notice, setNotice] = useState(''), [busy, setBusy] = useState(false)
  const command = useLearningCommand(taskId), attemptKey = `pliuna.learning.attempt.${taskId}:${objectId}`
  const [pending, setPending] = useState(() => savedKey(attemptKey))
  const choose = (kind: typeof form) => { setForm(kind); setResponse(''); setMethod(''); setNotice('') }
  async function submit() {
    if (busy || command.busy || !form) return
    if (form === 'chat' || form === 'transfer') {
      if (!modelId || savedKey(attemptKey) || !response.trim()) return
      const request_key = crypto.randomUUID()
      saveKey(attemptKey, request_key); setPending(request_key); setBusy(true)
      try {
        await hostRequest({ type: 'request.submit', task_id: taskId, request_key, model_config_id: modelId, text: response, resource_ids: [], import_ids: [],
          learning_guidance: { kind: 'continue', object_id: objectId, attempt: form, ...(method.trim() ? { method } : {}) } })
        saveKey(attemptKey, null); setPending(null); choose(undefined); setNotice('尝试已发送；反馈会回到这条作答。'); refresh?.()
      } catch (error) {
        if (!/UNKNOWN_RESULT|CONNECTION_LOST|OFFLINE|NETWORK|Failed to fetch/u.test(String(error))) { saveKey(attemptKey, null); setPending(null) }
        setNotice(message(error))
      } finally { setBusy(false) }
      return
    }
    const action: LearningContinuityCommand = form === 'save' ? { action: 'resume.save', object_id: objectId, note: response }
      : form === 'self' ? { action: 'self-assess', object_id: objectId, response }
        : { action: 'review.schedule', object_id: objectId, label: response, due_at: Date.parse(time) }
    if (await command.run(action)) { choose(undefined); setNotice('已保存。'); refresh?.() }
  }
  async function checkAttempt() {
    const request_key = savedKey(attemptKey)
    if (!request_key || busy) return
    setBusy(true)
    try {
      const receipt = await hostRequest({ type: 'host.learning.continuity', task_id: taskId, action: 'attempt-status', request_key })
      if (receipt) choose(undefined)
      setNotice(receipt ? '已找到原尝试。' : '宿主未收到原尝试，可以继续编辑。')
      saveKey(attemptKey, null); setPending(null); refresh?.()
    } catch { setNotice('仍无法查询原尝试。') }
    finally { setBusy(false) }
  }
  return <div className="learning-practice-actions">
    <div className="inline-actions">
      {modelId && <button type="button" disabled={busy} onClick={() => choose(transfer ? 'transfer' : 'chat')}>{transfer ? '提交新题尝试' : '发送我的尝试'}</button>}
      <button type="button" disabled={busy} onClick={() => choose('save')}>保存续学点</button>
      <button type="button" disabled={busy} onClick={() => choose('schedule')}>安排复习</button>
      <button type="button" disabled={busy} onClick={() => choose('self')}>记录自评</button>
    </div>
    {form && <div className="learning-practice-form">
      <label>{form === 'self' ? '我理解了什么、哪里还有疑问' : form === 'save' ? '续学备注' : form === 'schedule' ? '复习主题' : '这次尝试'}
        <textarea rows={2} maxLength={form === 'save' || form === 'schedule' ? 240 : 20_000} value={response} onChange={event => setResponse(event.target.value)} /></label>
      {form === 'transfer' && <label>选择的方法（可选） <input maxLength={2000} value={method} onChange={event => setMethod(event.target.value)} /></label>}
      {form === 'schedule' && <label>复习时间 <input type="datetime-local" value={time} onChange={event => setTime(event.target.value)} /></label>}
      <div className="inline-actions"><button type="button" disabled={busy || command.busy || !!pending || !!command.pending || (form === 'schedule' ? !Number.isFinite(Date.parse(time)) : form !== 'save' && !response.trim())} onClick={() => void submit()}>{form === 'chat' || form === 'transfer' ? '发送并获取反馈' : '确认保存'}</button>
        <button type="button" onClick={() => choose(undefined)}>取消</button></div>
    </div>}
    {pending && <button type="button" disabled={busy} onClick={() => void checkAttempt()}>核对原尝试</button>}
    {command.pending && <button type="button" disabled={command.busy} onClick={() => void command.check()}>核对原操作</button>}
    {(notice || command.notice) && <p role="status">{notice || command.notice}</p>}
  </div>
}

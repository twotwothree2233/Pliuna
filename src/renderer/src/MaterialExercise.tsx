import { useEffect, useRef, useState } from 'react'
import type { MaterialQuestion } from '../../shared/learning-presentation'
import type { LearningPracticeRequest, PracticeReceipt, PracticeResponse, PracticeState } from '../../shared/learning-practice'
import { renderContentMarkup } from '../../shared/formatted-content'
import { hostRequest } from './ModelSettings'
import { useLearningCommand } from './LearningContinuity'

export type SelectedExercise = { question: MaterialQuestion; label: string }
type PracticeAction = LearningPracticeRequest extends infer R ? R extends LearningPracticeRequest ? Omit<R, 'type' | 'task_id' | 'question'> : never : never
const api = <T,>(task_id: string, question: MaterialQuestion, action: PracticeAction) => hostRequest<T>({ type: 'host.learning.practice', task_id, question, ...action } as LearningPracticeRequest)
const storage = () => window.pliuna.transport === 'web' ? sessionStorage : localStorage
const local = (key: string, content?: unknown) => { try {
  if (content === null) storage().removeItem(key)
  else if (content !== undefined) storage().setItem(key, JSON.stringify(content))
  else return JSON.parse(storage().getItem(key) ?? 'null')
} catch { /* The host still has confirmed state. */ } }
export const questionKey = (q: MaterialQuestion) => `${q.document_id}:${q.block_id}:${q.question_revision}`
const pendingKey = (task: string, q: MaterialQuestion) => `learning-practice:${task}:${questionKey(q)}`
const unknownResult = (e: unknown) => /UNKNOWN_RESULT|CONNECTION_LOST|OFFLINE|NETWORK|Failed to fetch|SHUTTING_DOWN/u.test(String(e))
const draftChanged = (e: unknown) => (e as { code?: string })?.code === 'LEARNING_DRAFT_CHANGED'
const markup = (text: string) => <div className="formatted-content" dangerouslySetInnerHTML={{ __html: renderContentMarkup(text) }} />

function usePracticeState(task: string, question: MaterialQuestion, cursor?: number) {
  const [state, setState] = useState<PracticeState>(), [failed, setFailed] = useState(false), [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout>
    const read = async () => {
      try { const value = await api<PracticeState>(task, question, { action: 'view' }); if (live) { setState(value); setFailed(false) } }
      catch { if (live) { setState(undefined); setFailed(true) } }
      if (live) timer = setTimeout(read, 2750)
    }
    void read()
    return () => { live = false; clearTimeout(timer) }
  }, [task, question.document_id, question.block_id, question.question_revision, cursor, tick])
  return { state, failed, setState, reload: () => setTick(n => n + 1) }
}

type Pending = { intent_key: string; response: PracticeResponse; mode: 'formal' | 'formative' }
function useSubmission(task_id: string, question: MaterialQuestion, model_config_id: string, reload: () => void) {
  const key = pendingKey(task_id, question), [pending, setPending] = useState<Pending | null>(() => local(key)), [notice, setNotice] = useState(''), [busy, setBusy] = useState(false)
  const running = useRef(false)
  const mark = (next: Pending | null) => { local(key, next); setPending(next) }
  async function execute(value?: Pending, lookup = false) {
    if (!value || running.current) return false
    const { intent_key, response, mode } = value
    running.current = true; setBusy(true); setNotice('')
    try {
      if (lookup) {
        const original = mode === 'formal' ? await api<PracticeReceipt | null>(task_id, question, { action: 'receipt', intent_key }) : null
        const found = await hostRequest<{ request_id: string } | null>({ type: 'host.learning.request', task_id, request_key: intent_key })
        if (found && (mode === 'formative' || original)) { mark(null); reload(); setNotice(mode === 'formal' ? '已确认原作答。' : '已请求提示性反馈。'); return true }
        if (!found && !original) { mark(null); setNotice('宿主未收到原操作。可以再次提交。'); return false }
      }
      if (mode === 'formal') await api<PracticeReceipt>(task_id, question, { action: 'submit', intent_key, response })
      await hostRequest({ type: 'request.submit', task_id, request_key: intent_key, model_config_id,
        text: mode === 'formative' && 'text' in response ? response.text : '请给这道原题的作答反馈。', resource_ids: [], import_ids: [],
        learning_feedback: { material_question: question, intent_key, ...(mode === 'formative' ? { formative: true } : {}) } })
      mark(null); reload(); setNotice(mode === 'formal' ? '作答已提交。' : '已请求提示性反馈。'); return true
    } catch (e) {
      if (!lookup && !unknownResult(e)) mark(null)
      setNotice(lookup || unknownResult(e) ? '结果待确认。请核对原操作。' : '未能提交。请确认题目和模型仍可用。')
      return false
    } finally { running.current = false; setBusy(false) }
  }
  const submit = (mode: Pending['mode'], response: PracticeResponse) => {
    if (running.current || pending) return Promise.resolve(false)
    const next = { intent_key: crypto.randomUUID(), mode, response }; mark(next); return execute(next)
  }
  return { submit, busy, pending, notice, check: () => execute(pending ?? undefined, true) }
}

export function MaterialExercisePane({ task, selected, modelId, active, cursor, close }: { task: string; selected: SelectedExercise; modelId: string; active: boolean; cursor?: number; close(): void }) {
  const { question, label } = selected, { state, failed, reload } = usePracticeState(task, question, cursor)
  const [edit, setEdit] = useState<{ text: string; base: number }>(), [notice, setNotice] = useState(''), [saving, setSaving] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null), focused = useRef(false), composing = useRef(false)
  const submission = useSubmission(task, question, modelId, reload)
  const stored = state?.draft?.response, storedText = stored && 'text' in stored ? stored.text : '', text = edit?.text ?? storedText
  const blocked = !active || !state || failed || saving || submission.busy || Boolean(submission.pending)
  useEffect(() => { if (state && field.current && !focused.current) { field.current.focus(); focused.current = true } }, [state])
  const save = async () => {
    if (blocked || !edit) return false
    setSaving(true); setNotice('')
    try {
      const next = await api<NonNullable<PracticeState['draft']>>(task, question, { action: 'draft', expected_revision: edit.base, response: { text } })
      setEdit({ text, base: next.revision })
      // Keep the field stable while the canonical draft is reloaded.
      setNotice('草稿已保存。'); reload(); return true
    } catch (e) { setNotice(draftChanged(e) ? '另一个窗口已保存草稿。可保留当前输入，或读取宿主草稿。' : '草稿保存待确认。请重新读取原题。'); reload(); return false }
    finally { setSaving(false) }
  }
  return <section className="composer material-answer-pane" aria-label="自由作答">
    <div className="composer-materials"><strong>作答：{label}</strong><button type="button" onClick={close}>返回提问</button></div>
    {state && !state.question.choices && <>
      <label className="visually-hidden" htmlFor="material-answer">自由作答</label><textarea ref={field} id="material-answer" rows={3} maxLength={20000} value={text} disabled={blocked}
        onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
        onChange={event => setEdit({ text: event.target.value, base: edit?.base ?? state.draft?.revision ?? 0 })} placeholder="写下你的解法或目前的思路…" />
      <div className="inline-actions">
        <button type="button" disabled={blocked || !edit || text === storedText} onClick={() => { if (!composing.current) void save() }}>保存草稿</button>
        <button type="button" disabled={blocked || !modelId || !text.trim()} onClick={() => { if (!composing.current) void submission.submit('formative', { text }) }}>就此求助</button>
        <button type="button" className="primary" disabled={blocked || !modelId || !text.trim()} onClick={() => { if (!composing.current) void submission.submit('formal', { text }) }}>正式提交</button>
        {edit && edit.base !== (state.draft?.revision ?? 0) && text !== storedText && <button type="button" onClick={() => { setEdit(undefined); setNotice('') }}>读取宿主草稿</button>}
      </div>
    </>}
    {submission.pending && <button type="button" disabled={submission.busy} onClick={() => void submission.check()}>核对原作答</button>}
    {(failed || submission.notice || notice) && <p role="status">{failed ? '暂时无法读取原题。' : submission.notice || notice}</p>}
  </section>
}

export function MaterialExerciseBlock({ task, question, modelId, cursor, active, onAnswer, selectedRevision }: {
  task: string; question: MaterialQuestion; modelId: string; cursor?: number; active: boolean; selectedRevision?: number;
  onAnswer?(selected: SelectedExercise): void
}) {
  const [history, setHistory] = useState<number | null>(), current = usePracticeState(task, question, cursor), visibleRevision = history === null ? undefined : history ?? selectedRevision
  useEffect(() => { setHistory(undefined) }, [selectedRevision])
  return <>
    <ExerciseRevision key={questionKey(question)} task={task} question={question} modelId={modelId} active={active} current={current} onAnswer={onAnswer} />
    {!!current.state?.history.length && <label className="material-question-history">历史题面 <select aria-label="历史题面" value={visibleRevision === question.question_revision ? '' : visibleRevision ?? ''} onChange={event => setHistory(Number(event.target.value) || null)}>
      <option value="">选择版本…</option>{current.state.history.map(revision => <option key={revision} value={revision}>第 {revision} 版</option>)}
    </select></label>}
    {visibleRevision !== undefined && visibleRevision !== question.question_revision && current.state?.history.includes(visibleRevision) &&
      <OldExercise key={visibleRevision} task={task} question={{ ...question, question_revision: visibleRevision }} cursor={cursor} modelId={modelId} active={active} onAnswer={onAnswer} />}
  </>
}
function OldExercise({ task, question, modelId, cursor, active, onAnswer }: Omit<Parameters<typeof MaterialExerciseBlock>[0], 'selectedRevision'>) {
  const current = usePracticeState(task, question, cursor)
  return <ExerciseRevision task={task} question={question} modelId={modelId} active={active} current={current} onAnswer={onAnswer} />
}
function ExerciseRevision({ task, question, modelId, active, current, onAnswer }: {
  task: string; question: MaterialQuestion; modelId: string; active: boolean; current: ReturnType<typeof usePracticeState>;
  onAnswer?(selected: SelectedExercise): void
}) {
  const { state, failed, setState, reload } = current, [selected, setSelected] = useState<number>(), [busy, setBusy] = useState(false), [notice, setNotice] = useState('')
  const [review, setReview] = useState(false), [when, setWhen] = useState(''), [help, setHelp] = useState(false)
  const [openedTransfer, setOpenedTransfer] = useState<MaterialQuestion>()
  const reviewCommand = useLearningCommand(task), submission = useSubmission(task, question, modelId, reload)
  if (!state) return <p role="status">{failed ? '这道题已不可用。' : '正在读取练习…'}</p>
  const body = state.question, draft = state.draft, option = selected ?? (draft && 'choice' in draft.response ? draft.response.choice : undefined)
  async function act(action: PracticeAction) {
    setBusy(true); setNotice('')
    try {
      if (action.action === 'help') setState(await api<PracticeState>(task, question, action))
      else if (action.action === 'transfer.open') setOpenedTransfer((await api<{ question: MaterialQuestion }>(task, question, action)).question)
      else { await api(task, question, action); if (action.action === 'stop') { setHelp(false); setReview(false) } }
      reload()
    } catch (e) { setNotice(draftChanged(e) ? '草稿已在另一窗口修改。请重新选择。' : '这项操作暂不可用。'); reload() }
    finally { setBusy(false) }
  }
  async function schedule() {
    setBusy(true)
    try {
      const { object_id } = await api<{ object_id: string }>(task, question, { action: 'review' })
      if (await reviewCommand.run({ action: 'review.schedule', object_id, label: body.label, due_at: Date.parse(when) })) { setReview(false); setNotice('复习已安排。'); reload() }
    } catch { setNotice('无法安排这道题的复习。') }
    finally { setBusy(false) }
  }
  const locked = !active || failed || busy || submission.busy || !!submission.pending
  const hint = state.help?.help.hint, solution = state.help?.help.solution, transfer = state.help?.help.transfer
  const helpLabels = { hint: '看提示', solution: '看解法', transfer: '练一道变式' } as const
  return <section className="material-exercise" aria-label={body.label}>
    <h4>{body.label}{!state.current && ` · 第 ${question.question_revision} 版`}</h4>{markup(body.question)}
    {body.choices ? <fieldset disabled={locked}><legend className="visually-hidden">选择答案</legend>{body.choices.map((label, index) => <label key={index}><input type="radio" name={`${task}:${questionKey(question)}`} checked={option === index} onChange={() => setSelected(index)} />{label}</label>)}</fieldset>
      : <button type="button" disabled={locked} onClick={() => onAnswer?.({ question, label: body.label })}>{state.draft ? '继续自由作答' : '自由作答'}</button>}
    {body.choices && <div className="inline-actions">
      <button type="button" disabled={locked || option === undefined || selected === undefined} onClick={() => void act({ action: 'draft', response: { choice: option! }, expected_revision: draft?.revision ?? 0 })}>保存选择</button>
      <button type="button" className="primary" disabled={locked || !modelId || option === undefined} onClick={() => void submission.submit('formal', { choice: option! })}>正式提交</button>
    </div>}
    {submission.pending && <button type="button" disabled={submission.busy} onClick={() => void submission.check()}>核对原作答</button>}
    {state.attempts.map(attempt => <div className="material-exercise-attempt" key={attempt.intent_key}>
      <strong>{attempt.kind === 'formal' ? '已提交的作答' : '求助时的尝试'}</strong>
      <p>{'choice' in attempt.response ? body.choices?.[attempt.response.choice] : attempt.response.text}</p>
      {attempt.feedback ? <div aria-label={attempt.kind === 'formal' ? '作答反馈' : '提示性反馈'}>{markup(attempt.feedback)}</div>
        : <p role="status">{['failed', 'blocked', 'cancelled', 'partial'].includes(attempt.state) ? attempt.kind === 'formal' ? '反馈未生成，原作答已保存。' : '反馈未生成。' : '等待反馈…'}</p>}
    </div>)}
    <details open={help || undefined} onToggle={event => setHelp(event.currentTarget.open)}><summary>题目帮助</summary>
      <div className="inline-actions">{Object.entries({ hint, solution, transfer }).map(([name, value]) => {
        const purpose = name as keyof typeof helpLabels
        const requiresAnswer = purpose === 'solution' && body.reveal === 'after_submit' && !state.attempts.some(attempt => attempt.kind === 'formal')
        const candidate = value?.candidate_id
        return <button key={name} type="button" disabled={locked || !modelId || requiresAnswer || ['locked', 'preparing'].includes(value?.state ?? '') || purpose !== 'transfer' && value?.state === 'opened'}
          onClick={() => void act(purpose === 'transfer' && value?.state === 'opened' && candidate ? { action: 'transfer.open', candidate_id: candidate }
            : { action: 'help', purpose, model_config_id: modelId, ...(value?.state === 'ready' && candidate ? { candidate_id: candidate } : { operation_key: crypto.randomUUID() }) })}>
          {purpose === 'transfer' && value?.state === 'opened' ? '打开变式题' : helpLabels[purpose]}{value?.state === 'preparing' ? ' · 准备中' : requiresAnswer ? ' · 提交后可看' : ''}</button>
      })}
      <button type="button" disabled={locked} onClick={() => void act({ action: 'stop' })}>停止本题辅助</button>
      <button type="button" disabled={locked} onClick={() => setReview(value => !value)}>安排复习</button></div>
      {hint?.text && <div aria-label="题目提示">{markup(hint.text)}</div>}{solution?.text && <div aria-label="题目解法">{markup(solution.text)}</div>}
      {openedTransfer && <MaterialExerciseBlock key={questionKey(openedTransfer)} task={task} question={openedTransfer} modelId={modelId} active={active} onAnswer={onAnswer} />}
      {review && <div className="inline-actions"><label>复习时间 <input type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} /></label><button type="button" disabled={locked || reviewCommand.busy || !!reviewCommand.pending || !Number.isFinite(Date.parse(when))} onClick={() => void schedule()}>确认安排</button></div>}
      {reviewCommand.pending && <button type="button" disabled={reviewCommand.busy} onClick={() => void reviewCommand.check()}>核对复习安排</button>}
    </details>
    {(failed || submission.notice || notice || reviewCommand.notice) && <p role="status">{failed ? '暂时无法重新读取原题。' : submission.notice || notice || reviewCommand.notice}</p>}
  </section>
}

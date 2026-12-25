import { translate } from './i18n'
import { useEffect, useRef, useState } from 'react'
import type { MaterialQuestion } from '../../shared/learning-presentation'
import type { LearningPracticeRequest, PracticeResponse, PracticeState } from '../../shared/learning-practice'
import { PracticeContent } from './PracticeContent'
import { InlineMarkup } from './InlineMarkup'
import { hostRequest } from './ModelSettings'
import { CommandRecovery, useLearningCommand } from './LearningContinuity'
import { useSubmissionWorkspace } from './submission-workspace'
import { useLearningSubmission } from './use-learning-submission'
import { SubmissionRecovery } from './SubmissionRecovery'
import { useWindowDraft } from './use-window-draft'
import { FeedbackProgress } from './FeedbackProgress'
import { AnswerFeedback } from './AnswerFeedback'

export type SelectedExercise = { question: MaterialQuestion; label: string }
export type QuizMark = 'selected' | 'submitted' | 'correct' | 'incorrect' | 'partial' | 'empty'
export type MarkQuestion = (question: MaterialQuestion, mark: QuizMark) => void
type PracticeAction = LearningPracticeRequest extends infer R ? R extends LearningPracticeRequest ? Omit<R, 'type' | 'task_id' | 'question'> : never : never
const api = <T,>(task_id: string, question: MaterialQuestion, action: PracticeAction) => hostRequest<T>({ type: 'host.learning.practice', task_id, question, ...action } as LearningPracticeRequest)
export const questionKey = (q: MaterialQuestion) => `${q.document_id}:${q.block_id}:${q.question_revision}`
const draftChanged = (e: unknown) => (e as { code?: string })?.code === 'LEARNING_DRAFT_CHANGED'

function usePracticeState(task: string, question: MaterialQuestion, cursor?: number) {
  const [pages, setPages] = useState<string[]>([]), before = pages.at(-1)
  useEffect(() => { setPages([]); setState(undefined) }, [task, question.document_id, question.block_id, question.question_revision])
  const [state, setState] = useState<PracticeState>(), [failed, setFailed] = useState(false), [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout>
    const read = async () => {
      try { const value = await api<PracticeState>(task, question, { action: 'view', ...(before ? { before } : {}) }); if (live) { setState(value); setFailed(false) } }
      catch { if (live) { setState(undefined); setFailed(true) } }
      if (live) timer = setTimeout(read, 2750)
    }
    void read()
    return () => { live = false; clearTimeout(timer) }
  }, [task, question.document_id, question.block_id, question.question_revision, cursor, tick, before])
  return { state, failed, reload: () => setTick(n => n + 1),
    older: state?.next_before ? () => setPages([...pages, state.next_before!]) : undefined,
    newer: before ? () => setPages(pages.slice(0, -1)) : undefined }
}

function useSubmission(task_id: string, question: MaterialQuestion, model_config_id: string, reload: () => void, scope: string) {
  const { epoch: expected_epoch } = useSubmissionWorkspace()
  const [accepted, setAccepted] = useState(false)
  const submittedIntent = useRef<string | undefined>(undefined)
  const submission = useLearningSubmission(task_id, `practice:${questionKey(question)}:${scope}`, {
    onAccepted: () => { reload(); setAccepted(true) },
  })
  const submit = (mode: 'formal' | 'formative' | 'previous', response?: PracticeResponse, previous?: { intent_key: string; answer_id?: string }) => {
    const request_key = crypto.randomUUID(), intent_key = previous?.intent_key ?? crypto.randomUUID()
    submittedIntent.current = mode === 'formal' ? intent_key : undefined
    setAccepted(false)
    return submission.submit({ type: 'request.submit', task_id, request_key, expected_epoch, model_config_id,
      text: mode === 'formative' && response && 'text' in response ? response.text : translate("请给这道原题的作答反馈。"), resource_ids: [], import_ids: [],
      learning_feedback: { material_question: question, intent_key, ...(mode === 'formative' ? { formative: true } : mode === 'formal' ? { response: response! } : { answer_id: previous?.answer_id }) } })
  }
  return { ...submission, submitPractice: submit, submittedIntent, accepted, notice: submission.notice || (accepted ? translate("已确认提交。") : '') }
}

export function MaterialExercisePane({ task, selected, modelId, active, cursor, close }: { task: string; selected: SelectedExercise; modelId: string; active: boolean; cursor?: number; close(): void }) {
  const { question, label } = selected, { state, failed, reload } = usePracticeState(task, question, cursor)
  const [edit, setEdit] = useWindowDraft<{ text: string; base: number } | undefined>(task, `free:${questionKey(question)}`, undefined)
  const [notice, setNotice] = useState(''), [saving, setSaving] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null), focused = useRef(false), composing = useRef(false)
  const submission = useSubmission(task, question, modelId, reload, 'free')
  const stored = state?.draft?.response, storedText = stored && 'text' in stored ? stored.text : '', text = edit?.text ?? storedText
  const blocked = !active || !state || failed || saving || submission.busy || Boolean(submission.pending)
  useEffect(() => { if (state && field.current && !focused.current) { field.current.focus(); focused.current = true } }, [state])
  const save = async () => {
    if (blocked || !edit) return false
    setSaving(true); setNotice('')
    try {
      const next = await api<NonNullable<PracticeState['draft']>>(task, question, { action: 'draft', expected_revision: edit.base, response: { text } })
      setEdit(current => current === edit ? { text, base: next.revision } : current)
      // Keep the field stable while the canonical draft is reloaded.
      setNotice(translate("草稿已保存。")); reload(); return true
    } catch (e) { setNotice(draftChanged(e) ? translate("另一个窗口已保存草稿。可保留当前输入，或读取宿主草稿。") : translate("草稿保存待确认。请重新读取原题。")); reload(); return false }
    finally { setSaving(false) }
  }
  return <section className="composer material-answer-pane" aria-label={translate("自由作答")}>
    <div className="composer-materials"><strong>{translate("作答：")}<InlineMarkup text={label} /></strong><button type="button" onClick={close}>{translate("返回提问")}</button></div>
    {state && !state.question.choices && <>
      <label className="visually-hidden" htmlFor="material-answer">{translate("自由作答")}</label><textarea ref={field} id="material-answer" rows={3} maxLength={20000} value={text} disabled={!active || failed || saving}
        onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
        onChange={event => setEdit({ text: event.target.value, base: edit?.base ?? state.draft?.revision ?? 0 })} placeholder={translate("写下你的解法或目前的思路…")} />
      <div className="inline-actions">
        <button type="button" disabled={blocked || !edit || text === storedText} onClick={() => { if (!composing.current) void save() }}>{translate("保存草稿")}</button>
        <button type="button" disabled={blocked || !modelId || !text.trim()} onClick={() => { if (!composing.current) void submission.submitPractice('formative', { text }) }}>{translate("就此求助")}</button>
        <button type="button" className="primary" disabled={blocked || !modelId || !text.trim()} onClick={() => { if (!composing.current) void submission.submitPractice('formal', { text }) }}>{translate("正式提交")}</button>
        {edit && edit.base !== (state.draft?.revision ?? 0) && text !== storedText && <button type="button" onClick={() => { setEdit(undefined); setNotice('') }}>{translate("读取宿主草稿")}</button>}
      </div>
    </>}
    <SubmissionRecovery submission={submission} label={translate("核对原作答")} retryDisabled={!active} />
    {(failed || submission.notice || notice) && <p role="status">{failed ? translate("暂时无法读取原题。") : submission.notice || notice}</p>}
  </section>
}

type ExportFeedback = (answerId: string, feedbackId: string) => void

export function MaterialExerciseBlock({ task, question, modelId, cursor, active, onAnswer, selectedRevision, locateRequest, onExportFeedback, markQuestion }: {
  markQuestion?: MarkQuestion
  task: string; question: MaterialQuestion; modelId: string; cursor?: number; active: boolean; selectedRevision?: number;
  onAnswer?(selected: SelectedExercise): void
  locateRequest(requestId: string): void
  onExportFeedback?: ExportFeedback
}) {
  const [history, setHistory] = useState<number | null>(), current = usePracticeState(task, question, cursor), visibleRevision = history === null ? undefined : history ?? selectedRevision
  useEffect(() => { setHistory(undefined) }, [selectedRevision])
  return <>
    <ExerciseRevision key={questionKey(question)} task={task} question={question} modelId={modelId} active={active} current={current} onAnswer={onAnswer} locateRequest={locateRequest} onExportFeedback={onExportFeedback} markQuestion={markQuestion} />
    {!!current.state?.history.length && <label className="material-question-history">{translate("历史题面")} <select aria-label={translate("历史题面")} value={visibleRevision === question.question_revision ? '' : visibleRevision ?? ''} onChange={event => setHistory(Number(event.target.value) || null)}>
      <option value="">{translate("选择版本…")}</option>{current.state.history.map(revision => <option key={revision} value={revision}>{translate("第")} {revision} {translate("版")}</option>)}
    </select></label>}
    {visibleRevision !== undefined && visibleRevision !== question.question_revision && current.state?.history.includes(visibleRevision) &&
      <OldExercise key={visibleRevision} task={task} question={{ ...question, question_revision: visibleRevision }} cursor={cursor} modelId={modelId} active={active} onAnswer={onAnswer} locateRequest={locateRequest} onExportFeedback={onExportFeedback} />}
  </>
}
function OldExercise({ task, question, modelId, cursor, active, onAnswer, locateRequest, onExportFeedback }: Omit<Parameters<typeof MaterialExerciseBlock>[0], 'selectedRevision'>) {
  const current = usePracticeState(task, question, cursor)
  return <ExerciseRevision task={task} question={question} modelId={modelId} active={active} current={current} onAnswer={onAnswer} locateRequest={locateRequest} onExportFeedback={onExportFeedback} />
}
function ExerciseRevision({ task, question, modelId, active, current, onAnswer, locateRequest, onExportFeedback, markQuestion }: {
  markQuestion?: MarkQuestion
  task: string; question: MaterialQuestion; modelId: string; active: boolean; current: ReturnType<typeof usePracticeState>;
  onAnswer?(selected: SelectedExercise): void
  locateRequest(requestId: string): void
  onExportFeedback?: ExportFeedback
}) {
  const { state, failed, reload } = current, [selected, setSelected] = useWindowDraft<number | undefined>(task, `choice:${questionKey(question)}`, undefined)
  const { askPractice } = useSubmissionWorkspace()
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState('')
  const [review, setReview] = useState(false), [when, setWhen] = useState(''), [help, setHelp] = useState(false)
  const reviewVersion = useRef(0)
  const [openedTransfer, setOpenedTransfer] = useState<MaterialQuestion>()
  const reviewCommand = useLearningCommand(task), submission = useSubmission(task, question, modelId, reload, 'exercise')
  const latest = state?.attempts.find(attempt => attempt.kind === 'formal')
  const [retryIntent, setRetryIntent] = useState<string>()
  const retrying = !!markQuestion && !!latest && retryIntent === latest.intent_key
  const choicesRef = useRef<HTMLFieldSetElement>(null)
  const result = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!latest || latest.intent_key !== submission.submittedIntent.current) return
    submission.submittedIntent.current = undefined
    const node = result.current, viewport = node?.closest('.learning-scroll')
    if (!markQuestion || !node || !viewport || !node.getClientRects().length || document.activeElement?.closest('.agent,[role=dialog]')) return
    if (node.getBoundingClientRect().top + Math.min(180, node.clientHeight) > viewport.getBoundingClientRect().bottom) {
      node.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' })
    }
  }, [latest?.intent_key, markQuestion, submission.submittedIntent])
  const grade = latest?.assessment?.result
  const mark: QuizMark = state?.has_formal ? grade && grade !== 'unassessed' ? grade : 'submitted'
    : selected !== undefined || state?.draft ? 'selected' : 'empty'
  const firstPage = !current.newer
  useEffect(() => {
    if (markQuestion && state && firstPage) markQuestion(question, mark)
  }, [markQuestion, !!state, firstPage, mark, question.block_id, question.document_id, question.question_revision])
  if (!state) return <p role="status">{failed ? translate("这道题已不可用。") : translate("正在读取练习…")}</p>
  const body = state.question, draft = state.draft
  const reviewed = markQuestion && firstPage && !retrying && latest && 'choice' in latest.response && grade && grade !== 'unassessed' ? latest.response.choice : undefined
  const option = reviewed ?? selected ?? (!retrying && draft && 'choice' in draft.response ? draft.response.choice : undefined)
  const correct = reviewed !== undefined ? latest?.assessment?.correct : undefined
  async function act(action: PracticeAction) {
    setBusy(true); setNotice('')
    try {
      if (action.action === 'transfer.open') setOpenedTransfer((await api<{ question: MaterialQuestion }>(task, question, action)).question)
      else {
        await api(task, question, action)
        if (action.action === 'draft') setNotice(translate('草稿已保存。'))
        if (action.action === 'stop') { setHelp(false); setReview(false) }
      }
      reload()
    } catch (e) { setNotice(draftChanged(e) ? translate("草稿已在另一窗口修改。请重新选择。") : translate("这项操作暂不可用。")); reload() }
    finally { setBusy(false) }
  }
  async function schedule() {
    const sentVersion = reviewVersion.current
    setBusy(true)
    try {
      const { object_id } = await api<{ object_id: string }>(task, question, { action: 'review' })
      await reviewCommand.run({ action: 'review.schedule', object_id, label: body.label, due_at: Date.parse(when) }, () => {
        if (sentVersion === reviewVersion.current) setReview(false)
        setNotice(translate("复习已安排。")); reload()
      })
    } catch { setNotice(translate("无法安排这道题的复习。")) }
    finally { setBusy(false) }
  }
  const awaitingResult = !!markQuestion && firstPage && submission.accepted && !!submission.submittedIntent.current && latest?.intent_key !== submission.submittedIntent.current
  const locked = !active || failed || busy || submission.busy || !!submission.pending || awaitingResult
  const hint = state.help?.help.hint, solution = state.help?.help.solution, transfer = state.help?.help.transfer
  const helpLabels = { hint: translate("看提示"), solution: translate("看解法"), transfer: translate("练一道变式") } as const
  return <section className="material-exercise" aria-label={body.label}>
    <h4><PracticeContent text={body.label} />{!state.current && translate(" · 第 {0} 版", question.question_revision)}</h4><PracticeContent text={body.question} />
    {body.choices ? <fieldset ref={choicesRef} disabled={locked || reviewed !== undefined}><legend className="visually-hidden">{translate("选择答案")}</legend>{body.choices.map((label, index) => <label key={index}
      data-verdict={index === reviewed ? grade : correct === label ? 'correct' : undefined}>
      <input type="radio" name={`${task}:${questionKey(question)}`} checked={option === index} onChange={() => { setSelected(index); setNotice('') }} />
      <span className="choice-number" aria-hidden="true">{index < 26 ? String.fromCharCode(65 + index) : index + 1}</span><PracticeContent text={label} />
      {(index === reviewed || correct === label) && <small className="choice-verdict">{index === reviewed && grade !== 'correct' ? translate('你的答案') : translate('正确答案')}</small>}
    </label>)}</fieldset>
      : <button type="button" disabled={locked} onClick={() => onAnswer?.({ question, label: body.label })}>{state.draft ? translate("继续自由作答") : translate("自由作答")}</button>}
    {body.choices && reviewed === undefined && <div className="inline-actions">
      <button type="button" disabled={locked || option === undefined || selected === undefined || !!draft && 'choice' in draft.response && draft.response.choice === option} onClick={() => void act({ action: 'draft', response: { choice: option! }, expected_revision: draft?.revision ?? 0 })}>{translate("保存选择")}</button>
      <button type="button" className="primary" disabled={locked || !modelId || option === undefined} onClick={() => { setNotice(''); void submission.submitPractice('formal', { choice: option! }) }}>{awaitingResult ? translate('等待判分') : translate("正式提交")}</button>
      {markQuestion && active && <button type="button" disabled={locked} onClick={() => askPractice?.(task, { ...question, kind: 'quiz', id: questionKey(question), question: body.question, choices: body.choices })}>{translate('问 Agent')}</button>}
      {retrying && <button type="button" disabled={locked} onClick={() => setRetryIntent(undefined)}>{translate('查看上次作答')}</button>}
    </div>}
    <SubmissionRecovery submission={submission} label={translate("核对原作答")} retryDisabled={!active} />
    {!retrying && state.attempts.map((attempt, index) => {
      const response = 'choice' in attempt.response ? body.choices?.[attempt.response.choice] ?? '' : attempt.response.text
      const inlineResult = attempt === latest && reviewed !== undefined
      const confirmed = !!attempt.feedback && attempt.latest_request?.request_id === attempt.feedback_request_id
      const content = <div className="material-exercise-attempt" key={attempt.intent_key} ref={attempt === latest ? result : undefined}>
      {!markQuestion && <><strong>{attempt.kind === 'formal' ? translate("已提交的作答") : translate("求助时的尝试")}</strong><PracticeContent text={response} /></>}
      {attempt.assessment && <div className="quiz-result" role={markQuestion && attempt === latest ? 'status' : undefined} data-result={attempt.assessment.result}>
        <b>{{ correct: translate("回答正确"), incorrect: translate("回答错误 · 已收进错题本"), partial: translate("部分正确"), unassessed: attempt.in_progress ? translate("等待判分") : translate("尚未判定") }[attempt.assessment.result]}</b>
        {!markQuestion && attempt.assessment.correct && <div>{translate("正确答案：")}<PracticeContent text={attempt.assessment.correct} /></div>}
        {inlineResult && active && <button type="button" disabled={locked || attempt.in_progress} onClick={() => {
          setRetryIntent(attempt.intent_key); setSelected(undefined); setNotice(''); setHelp(false)
          requestAnimationFrame(() => {
            const field = choicesRef.current
            if (!field?.getClientRects().length) return
            field.closest('.material-exercise')?.scrollIntoView({ block: 'start' })
            field.querySelector('input')?.focus({ preventScroll: true })
          })
        }}>{translate('重新作答')}</button>}
      </div>}
      {markQuestion ? <AnswerFeedback response={inlineResult ? undefined : response} correct={attempt.assessment?.correct} result={attempt.assessment?.result}
        explanation={attempt.feedback} label={attempt.kind === 'formal' ? translate('作答反馈') : translate('提示性反馈')} />
        : attempt.feedback && <div aria-label={attempt.kind === 'formal' ? translate("作答反馈") : translate("提示性反馈")}><PracticeContent text={attempt.feedback} /></div>}
      {attempt.latest_request ? !(markQuestion && confirmed && attempt.latest_request.state === 'completed') && <FeedbackProgress progress={attempt.latest_request} confirmed={confirmed} locate={locateRequest} />
        : !attempt.feedback && attempt.answer_id && <p>{translate("尚未请求反馈。")}</p>}
      {attempt.kind === 'formal' && attempt.feedback && attempt.answer_id && attempt.feedback_id && onExportFeedback &&
        <button type="button" onClick={() => onExportFeedback(attempt.answer_id!, attempt.feedback_id!)}>{translate("导出这份反馈")}</button>}
      {attempt.answer_id && !attempt.in_progress &&
        <button type="button" disabled={locked || !modelId} onClick={() => void submission.submitPractice('previous', undefined, attempt)}>{markQuestion && attempt.feedback ? translate('重新生成解析') : translate("请求原作答反馈")}</button>}
      {markQuestion && active && attempt.answer_id && <button type="button" onClick={() => askPractice?.(task, { ...question, kind: 'quiz', id: attempt.answer_id!, question: body.question,
        choices: body.choices, response, correct: attempt.assessment?.correct, result: attempt.assessment?.result, feedback: attempt.feedback })}>{translate('问 Agent')}</button>}
      </div>
      return markQuestion && index > 0 && attempt !== latest && !attempt.in_progress
        ? <details key={attempt.intent_key} className="quiz-past"><summary>{attempt.kind === 'formal' ? translate('已提交的作答') : translate('求助时的尝试')}<PracticeContent text={response} /></summary>{content}</details>
        : content
    })}
    {!retrying && (current.older || current.newer) && <div className="inline-actions">
      {current.newer && <button type="button" onClick={current.newer}>{translate("查看较新作答")}</button>}
      {current.older && <button type="button" onClick={current.older}>{translate("查看更早作答")}</button>}
    </div>}
    <details open={help || undefined} onToggle={event => setHelp(event.currentTarget.open)}><summary>{translate("题目帮助")}</summary>
      <div className="inline-actions">{Object.entries({ hint, solution, transfer }).map(([name, value]) => {
        const purpose = name as keyof typeof helpLabels
        const requiresAnswer = purpose === 'solution' && body.reveal === 'after_submit' && !state.has_formal
        const candidate = value?.candidate_id
        return <button key={name} type="button" disabled={locked || !modelId || requiresAnswer || ['locked', 'preparing'].includes(value?.state ?? '') || purpose !== 'transfer' && value?.state === 'opened'}
          onClick={() => void act(purpose === 'transfer' && value?.state === 'opened' && candidate ? { action: 'transfer.open', candidate_id: candidate }
            : { action: 'help', purpose, model_config_id: modelId, ...(value?.state === 'ready' && candidate ? { candidate_id: candidate } : { operation_key: crypto.randomUUID() }) })}>
          {purpose === 'transfer' && value?.state === 'opened' ? translate("打开变式题") : helpLabels[purpose]}{value?.state === 'preparing' ? translate(" · 准备中") : requiresAnswer ? translate(" · 提交后可看") : ''}</button>
      })}
      <button type="button" disabled={locked} onClick={() => void act({ action: 'stop' })}>{translate("停止本题辅助")}</button>
      <button type="button" disabled={locked} onClick={() => setReview(value => !value)}>{translate("安排复习")}</button></div>
      {hint?.text && <div aria-label={translate("题目提示")}><PracticeContent text={hint.text} /></div>}{solution?.text && <div aria-label={translate("题目解法")}><PracticeContent text={solution.text} /></div>}
      {openedTransfer && <MaterialExerciseBlock key={questionKey(openedTransfer)} task={task} question={openedTransfer} modelId={modelId} active={active} onAnswer={onAnswer} locateRequest={locateRequest} onExportFeedback={onExportFeedback} />}
      {review && <div className="inline-actions"><label>{translate("复习时间")} <input type="datetime-local" value={when} onChange={event => { reviewVersion.current++; setWhen(event.target.value) }} /></label><button type="button" disabled={locked || reviewCommand.busy || !!reviewCommand.pending || !Number.isFinite(Date.parse(when))} onClick={() => void schedule()}>{translate("确认安排")}</button></div>}
      <CommandRecovery command={reviewCommand} label={translate("核对复习安排")} />
    </details>
    {(failed || notice || reviewCommand.notice || submission.notice && !(markQuestion && submission.accepted && latest)) && <p role="status">{failed ? translate("暂时无法重新读取原题。") : notice || reviewCommand.notice || submission.notice}</p>}
  </section>
}

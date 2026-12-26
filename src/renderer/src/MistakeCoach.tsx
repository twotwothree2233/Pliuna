import { useEffect, useRef, useState } from 'react'
import type { Mistake, SimilarQuestion } from '../../shared/mistakes'
import { PracticeContent } from './PracticeContent'
import { AnswerFeedback } from './AnswerFeedback'
import { WorkspaceIcon } from './WorkspaceIcon'
import { hostRequest } from './host-request'
import { language, translate } from './i18n'
import { modelErrorMessage } from './model-errors'
import { useSubmissionWorkspace } from './submission-workspace'

type Mode = 'explain' | 'practice'

export function MistakeCoach({ item }: { item: Mistake }) {
  const { epoch, modelId, configureModel, askPractice } = useSubmissionWorkspace()
  const [mode, setMode] = useState<Mode>()
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [lesson, setLesson] = useState(''), [partial, setPartial] = useState('')
  const [quiz, setQuiz] = useState<SimilarQuestion>()
  const [choice, setChoice] = useState<number>(), [submitted, setSubmitted] = useState(false)
  const cancel = useRef<(() => void) | undefined>(undefined)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const details = root.current?.closest('details')
    const stop = () => { if (!details?.open) cancel.current?.() }
    details?.addEventListener('toggle', stop)
    return () => { details?.removeEventListener('toggle', stop); cancel.current?.() }
  }, [epoch, modelId])

  async function generate(action: Mode) {
    if (!modelId || cancel.current) return
    const base = { type: 'host.learning.mistake.assist', task_id: item.task_id, request_id: crypto.randomUUID(), expected_epoch: epoch } as const
    let timer: number | undefined
    const finish = () => {
      cancel.current = undefined
      window.clearTimeout(timer)
      setBusy(false); setPartial('')
    }
    const stop = () => {
      finish()
      void hostRequest({ ...base, action: 'cancel' }).catch(() => {})
    }
    cancel.current = stop
    setError(''); setBusy(true)
    const progress = async () => {
      const update = await hostRequest<{ text: string }>({ ...base, action: 'progress' }).catch(() => null)
      if (cancel.current !== stop) return
      if (update?.text) setPartial(update.text)
      timer = window.setTimeout(progress, 160)
    }
    if (action === 'explain') timer = window.setTimeout(progress, 160)
    try {
      const result = await hostRequest<{ text: string } | SimilarQuestion>({ ...base, action, id: item.id, expected_revision: item.revision,
        model_config_id: modelId, language: language(), ...(action === 'practice' && quiz ? { previous: quiz.question } : {}) })
      if (cancel.current !== stop) return
      if ('text' in result) setLesson(result.text)
      else { setQuiz(result); setChoice(undefined); setSubmitted(false) }
    } catch (reason) {
      if (cancel.current !== stop) return
      const code = (reason as { code?: string }).code
      setError(code === 'MISTAKE_INVALID_RESULT' ? translate('生成内容不可用，请重试。') : code === 'MISTAKE_CHANGED' ? translate('错题已更新，请重新打开错题本。') : modelErrorMessage(reason))
    } finally { if (cancel.current === stop) finish() }
  }

  function toggle(next: Mode) {
    cancel.current?.(); setError('')
    setMode(mode === next ? undefined : next)
    if (mode !== next && !(next === 'explain' ? lesson : quiz)) void generate(next)
  }
  const explanation = busy ? partial : lesson
  return <div className="mistake-coach" ref={root}>
    <div className="coach-tools">
      <button aria-expanded={mode === 'explain'} onClick={() => toggle('explain')}><WorkspaceIcon name="sparkle" />{translate('AI 讲解')}</button>
      <button aria-expanded={mode === 'practice'} onClick={() => toggle('practice')}><WorkspaceIcon name="book" />{translate('同类练习')}</button>
      {busy && <button onClick={() => cancel.current?.()}>{translate('停止生成')}</button>}
    </div>
    {mode && <div className="coach-body">
      {!modelId && <button onClick={configureModel}>{translate('配置模型')}</button>}
      {busy && <small role="status">{translate('生成中')}</small>}
      {error && <div role="alert">{error}</div>}
      {mode === 'explain' && explanation && <div className="answer-explanation"><PracticeContent text={explanation} /></div>}
      {mode === 'practice' && quiz && !busy && <>
        <fieldset disabled={submitted}>
          <legend><PracticeContent text={quiz.question} /></legend>
          {quiz.choices.map((option, index) => {
            const verdict = !submitted ? undefined : index === quiz.answer ? 'correct' : index === choice ? 'incorrect' : undefined
            return <label key={index} data-verdict={verdict}>
              <input type="radio" name={`coach-${item.id}`} checked={choice === index} onChange={() => setChoice(index)} />
              <PracticeContent text={option} />
              {verdict && <small>{verdict === 'correct' ? translate('正确答案') : translate('你的答案')}</small>}
            </label>
          })}
        </fieldset>
        {submitted && <><strong role="status">{choice === quiz.answer ? translate('回答正确') : translate('回答错误')}</strong>
          <AnswerFeedback explanation={quiz.explanation} /></>}
      </>}
      {!busy && <div className="coach-tools">
        {mode === 'practice' && quiz && <button className="primary" disabled={choice === undefined} onClick={() => {
          if (submitted) setChoice(undefined)
          setSubmitted(!submitted)
        }}>{submitted ? translate('重新作答') : translate('提交答案')}</button>}
        {modelId && <button onClick={() => generate(mode)}>{error || !(mode === 'practice' ? quiz : lesson) ? translate('重试') : mode === 'practice' ? translate('再来一题') : translate('重新生成')}</button>}
        {mode === 'practice' && quiz && <button onClick={() => askPractice?.(item.task_id, { kind: 'variant', id: item.id, question: quiz.question, choices: quiz.choices,
          ...(submitted && choice !== undefined ? { response: quiz.choices[choice], result: choice === quiz.answer ? 'correct' : 'incorrect', correct: quiz.choices[quiz.answer], feedback: quiz.explanation } : {}) })}>{translate('追问这道题')}</button>}
      </div>}
    </div>}
  </div>
}

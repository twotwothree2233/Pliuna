import { memo } from 'react'
import { PracticeContent } from './PracticeContent'
import { translate } from './i18n'
import { WorkspaceIcon } from './WorkspaceIcon'

export const AnswerFeedback = memo(function AnswerFeedback({ response, correct, explanation, card, label, result }: {
  response?: string; correct?: string; explanation?: string; card?: boolean; label?: string; result?: string
}) {
  return <>
    {response !== undefined && <div className="mistake-answers" data-result={result}>
      {!card && <div><small>{translate('你的答案')}</small><PracticeContent text={response} /></div>}
      {correct && (card || correct !== response) && <div className="answer-key"><small>{card ? translate('背面') : translate('正确答案')}</small><PracticeContent text={correct} /></div>}
    </div>}
    {explanation && <div className="answer-explanation" aria-label={label ?? translate('作答反馈')}>
      <strong><WorkspaceIcon name="book" />{translate('答案解析')}</strong>
      <PracticeContent text={explanation} />
    </div>}
  </>
})

import { translate } from './i18n'
import type { useLearningSubmission } from './use-learning-submission'

export function SubmissionRecovery({ submission, label = translate("核对原请求"), disabled = false, retryDisabled = false }: {
  submission: ReturnType<typeof useLearningSubmission>; label?: string; disabled?: boolean; retryDisabled?: boolean
}) {
  if (!submission.pending) return null
  return <><button type="button" disabled={disabled || submission.busy} onClick={() => void submission.check()}>{label}</button>
    {submission.canRetry && <button type="button" disabled={disabled || retryDisabled || submission.busy} onClick={() => void submission.retry()}>{translate("用原内容重试")}</button>}
    <button type="button" disabled={disabled || submission.busy} onClick={() => void submission.abandon()}>{translate("放弃原提交")}</button></>
}

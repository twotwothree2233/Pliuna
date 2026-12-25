import { translate } from './i18n'
import type { LearningFeedbackProgress } from '../../shared/learning-practice'

const labels = (): Record<LearningFeedbackProgress['state'], string> => ({
  queued: translate("排队等待"), confirmation_required: translate("待本人确认"), running: translate("处理中"), waiting: translate("等待输入"),
  completed: translate("已结束"), partial: translate("部分完成"), blocked: translate("已阻塞"), failed: translate("失败"), cancelled: translate("已取消"), rejected: translate("已拒绝"),
})

export function FeedbackProgress({ progress, confirmed, locate }: {
  progress: LearningFeedbackProgress; confirmed: boolean; locate(requestId: string): void
}) {
  const ended = ['completed', 'partial', 'blocked', 'failed', 'cancelled', 'rejected'].includes(progress.state)
  return <div className="feedback-progress">
    <p role="status">{translate("反馈请求")}{labels()[progress.state]}{ended && !confirmed ? translate("，没有就地反馈") : ''}{progress.reason ? `（${progress.reason}）` : ''}。</p>
    {progress.state === 'confirmation_required' && <button type="button" onClick={() => locate(progress.request_id)}>{translate("查看待确认反馈请求")}</button>}
  </div>
}

import type { LearningFeedbackProgress } from '../../shared/learning-practice'

const labels: Record<LearningFeedbackProgress['state'], string> = {
  queued: '排队等待', confirmation_required: '待本人确认', running: '处理中', waiting: '等待输入',
  completed: '已结束', partial: '部分完成', blocked: '已阻塞', failed: '失败', cancelled: '已取消', rejected: '已拒绝',
}

export function FeedbackProgress({ progress, confirmed, locate }: {
  progress: LearningFeedbackProgress; confirmed: boolean; locate(requestId: string): void
}) {
  const ended = ['completed', 'partial', 'blocked', 'failed', 'cancelled', 'rejected'].includes(progress.state)
  return <div className="feedback-progress">
    <p role="status">反馈请求{labels[progress.state]}{ended && !confirmed ? '，没有就地反馈' : ''}{progress.reason ? `（${progress.reason}）` : ''}。</p>
    {progress.state === 'confirmation_required' && <button type="button" onClick={() => locate(progress.request_id)}>查看待确认反馈请求</button>}
  </div>
}

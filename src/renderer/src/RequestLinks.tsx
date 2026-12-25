import type { FlowDetail, FlowOperation, FlowResult, FlowSummary, FlowTodo } from '../../shared/execution-flow'
import { translate } from './i18n'
import { useEffect, useState } from 'react'
import { hostRequest } from './host-request'

export type ApprovalLocation = { approvalId: string; messageId?: string }
export type RequestAction = Exclude<FlowTodo, { kind: 'queue' }> | FlowOperation | FlowResult
export type RequestActionHandler = (action: RequestAction, source: FlowSummary) => Promise<void>

export function RequestLinks({ taskId, epoch, runId, open }: { taskId: string; epoch: string; runId: string; open: RequestActionHandler }) {
  const [detail, setDetail] = useState<FlowDetail>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    void hostRequest<FlowDetail>({ type: 'host.execution.flow', task_id: taskId, mode: 'detail', target: { kind: 'run', id: runId } })
      .then(result => { if (active && result.task_id === taskId && result.runtime_epoch === epoch && result.request.run_id === runId) setDetail(result) })
      .catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [taskId, epoch, runId])
  if (failed) return <small role="alert">{translate('暂时无法读取原记录。')}</small>
  if (!detail) return null
  const labels = {
    approval: translate('查看审批'), practice: translate('打开原练习'), surface: translate('查看内容确认'), clarification: translate('查看澄清'),
    material: translate('查看材料版本'), 'form-feedback': translate('查看作答反馈'), message: translate('查看正式回复'),
  }
  const link = (action: RequestAction, label: string) => <button key={`${action.kind}:${action.id}`} onClick={() => void open(action, detail.request).catch(() => setFailed(true))}>{label}</button>
  return <div className="inline-actions">
    {detail.todo.items.map(item => item.kind !== 'queue' && link(item, labels[item.kind]))}
    {detail.operations.items.map(item => link(item, translate('查看原操作')))}
    {detail.delivery.items.map(({ result }) => result && link(result, result.kind === 'history' ? translate('打开版本 {0}', result.version) : labels[result.kind]))}
  </div>
}

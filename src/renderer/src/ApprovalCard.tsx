import { translate } from './i18n'
import type { Snapshot } from '../../shared/types'

const actionLabels = (): Record<string, string> => ({
  'task_data.replace': translate("更新任务数据"), 'task_data.remove': translate("移除任务数据"), 'plugin.invoke': translate("调用插件"),
  'content.delete': translate("删除章节内容"), 'content.move': translate("移动章节内容"), 'view.create': translate("新增内容"), 'view.replace': translate("替换内容"), 'view.remove': translate("移除内容"), 'layout.set': translate("调整内容布局")
})

export function approvalLabel(approval: Pick<Snapshot['approvals'][number], 'summary'>) {
  const { type, target, operations } = approval.summary ?? { type: '' }
  if (type === 'surface.update') {
    const label = operations?.map(op => actionLabels()[op]).filter(Boolean).join('、') || translate("更新任务内容")
    return target ? `${label}：${target}` : label
  }
  const label = actionLabels()[type] ?? translate("执行本次操作")
  return target ? `${label}：${type === 'plugin.invoke' ? target.replace(/^plugin:/, '') : target}` : label
}

export function ApprovalCard({ id, label, busy, proceed, reject, onProceed, onReject }: {
  id: string; label: string; busy: boolean; proceed: string; reject: string; onProceed(): void; onReject(): void
}) {
  return <article className="approval-card" id={`approval-${id}`} aria-labelledby={`approval-label-${id}`} tabIndex={-1}>
    <b id={`approval-label-${id}`}>{label}</b>
    <div className="approval-actions">
      <button type="button" disabled={busy} onClick={onReject}>{reject}</button>
      <button type="button" className="primary" disabled={busy} onClick={onProceed}>{proceed}</button>
    </div>
  </article>
}

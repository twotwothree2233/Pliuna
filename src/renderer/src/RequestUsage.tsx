import { useEffect, useState } from 'react'
import type { TaskUsageSummary } from '../../shared/types'
import { language, translate } from './i18n'
import { hostRequest } from './ModelSettings'
import { AgentDialog } from './Dialog'
import { WorkspaceIcon } from './WorkspaceIcon'

export function TaskUsageAction({ taskId, epoch, closeDialog }: { taskId: string; epoch: string; closeDialog(): void }) {
  const key = JSON.stringify([taskId, epoch])
  const [result, setResult] = useState<{ key: string; usage: TaskUsageSummary | null } | null>(null)
  useEffect(() => {
    let stale = false, pending = false
    async function refresh() {
      if (stale || pending || document.hidden) return
      pending = true
      try {
        const usage = await hostRequest<TaskUsageSummary>({ type: 'host.task.usage', task_id: taskId })
        if (!stale && usage.task_id === taskId) {
          setResult(old => old?.key === key && old.usage?.through_sequence === usage.through_sequence ? old : { key, usage })
        }
      } catch { if (!stale) setResult({ key, usage: null }) }
      finally { pending = false }
    }
    void refresh()
    const timer = setInterval(refresh, 1000)
    return () => { stale = true; clearInterval(timer) }
  }, [key, taskId])

  const usage = result?.key === key ? result.usage : undefined
  const missing = usage === undefined ? translate('正在查询用量。') : !usage ? translate('暂时无法读取此任务的用量。') : !usage.reported_requests ? translate('此任务暂无实报 Token。') : ''
  const pendingCount = usage ? usage.dispatched_requests - usage.reported_requests : 0
  const tokens = new Intl.NumberFormat(language())
  const percent = new Intl.NumberFormat(language(), { style: 'percent', maximumFractionDigits: 1 })
  const ratio = usage?.cache_hit_ratio
  const cache = ratio == null ? translate('未上报') : ratio > 0 && ratio < 0.001 ? '<0.1%' : percent.format(ratio)
  return <AgentDialog icon={<WorkspaceIcon name="usage" />} title={translate('任务模型用量')} close={closeDialog}>
    {missing || !usage ? <p className="agent-empty" role="status">{missing}</p> : <dl className="agent-usage-facts">
      <div className="usage-total"><dt>{pendingCount ? translate('已上报 Token 小计') : translate('累计 Token')}</dt><dd>{tokens.format(usage.input_tokens + usage.output_tokens)}</dd>
        {usage.input_tokens + usage.output_tokens > 0 && <dd className="usage-bar" aria-hidden="true"><i style={{flex:usage.input_tokens}} /><i style={{flex:usage.output_tokens}} /></dd>}
      </div>
      <div className="usage-input"><dt>{translate('输入')}</dt><dd>{tokens.format(usage.input_tokens)}</dd></div>
      <div className="usage-output"><dt>{translate('输出')}</dt><dd>{tokens.format(usage.output_tokens)}</dd></div>
      <div className="usage-cache"><dt>{translate('缓存命中率')}{ratio != null && <small>{translate('（{0} 个命中输入）', tokens.format(usage.cached_input_tokens))}</small>}
        {ratio != null && usage.cache_reported_requests < usage.reported_requests && <small>{translate('仅统计已上报缓存的请求')}</small>}
      </dt><dd>{cache}</dd></div>
    </dl>}
    {pendingCount > 0 && <p>{pendingCount} {translate('个已派发请求尚无实报用量。')}</p>}
  </AgentDialog>
}

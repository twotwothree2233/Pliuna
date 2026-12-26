import { translate } from './i18n'
import type { Run } from '../../shared/types'
import { modelErrorMessage } from './model-errors'
import { useEffect, useState } from 'react'
import { hostRequest } from './ModelSettings'
import { RecordBrowser } from './TaskInspector'

export function requestStateLabel(state: string) {
  const labels: Record<string, string> = {
    running: translate('运行中'), waiting: translate('等待中'), paused: translate('已暂停'), completed: translate('已完成'),
    partial: translate('部分完成'), blocked: translate('已阻塞'), failed: translate('失败'), cancelled: translate('已取消'),
    interrupted: translate('已中断'), ended: translate('已结束'), success: translate('已完成'), queued: translate('排队等待'),
  }
  return labels[state] ?? state
}

export function RunOutcome({ run, taskId }: { run: Run; taskId?: string }) {
  const [page, setPage] = useState<{ items: { id: string; kind: 'action' | 'call'; state: string; result: string | null }[]; total: number; offset: number } | null>(null)
  const [selected, setSelected] = useState<{ id: string; kind: 'action' | 'call' } | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  async function load(offset = 0) {
    if (!taskId) return
    setBusy(true); setError(''); setSelected(null)
    try { setPage(await hostRequest({ type: 'host.run.results', task_id: taskId, run_id: run.id, offset })) }
    catch (e) { setError(String(e)) } finally { setBusy(false) }
  }
  useEffect(() => { void load() }, [run.id, run.state, taskId])
  let budget: Record<string, unknown> = {}
  try { budget = JSON.parse(run.budget_json ?? '{}') } catch {}
  return <section className="notice run-outcome" aria-label={translate('最近 Run 结果')}>
    <strong>{translate('最近 Run ·')} {run.state}</strong>
    <p>{run.primary_reason === 'model_stop' ? translate("模型已交还控制权；模型声称完成不代表所有业务已执行。") : run.primary_reason === 'fixture_complete' ? translate("开发夹具完成，不是来自真实模型。") : modelErrorMessage(run.primary_reason ?? translate("无结束原因"))}</p>
    {budget.model_requests != null && <><small>{translate("模型请求")} {String(budget.model_requests)} {translate("· 工具请求")} {String(budget.tool_requests)} {translate("· 累计 token")} {String(budget.tokens ?? translate("未知"))}（{budget.accounting === 'provider-usage' ? translate("服务报告") : budget.accounting === 'mixed' ? translate("估算与服务报告") : translate("估算")}）</small><small>{translate("每次发送的历史均计入用量。未报告的用量不按零计算。")}</small></>}
    <small>{translate("已提交结果保留；不会重放失败或中断请求。继续需明确发送新 Run。")}</small>
    {page && <p>{translate("宿主原结果核对（不是模型答复）：共")} {page.total} {translate("项，本页已结束且 success 的动作")} {page.items.filter(item => item.kind === 'action' && item.state === 'ended' && item.result === 'success').length} {translate("项。Run 失败不撤销这些成功动作；是否交付、对象及版本请查询原结果，不代表整个任务完成。")}</p>}
    {taskId && <><header className="queue-toolbar"><h3>{translate('操作结果')} {page?.total}</h3><button disabled={busy} aria-label={translate('查看本 Run 原操作结果')} onClick={() => void load()}>{translate('刷新')}</button></header>{error && <p role="alert">{error}</p>}{page && <><p>{translate("原操作")} {page.total} {translate("项；每页最多 50 项。success 仅表示该项成功，不等于整个目标完成。")}</p>
      {page.items.map(item => <button key={item.kind + item.id} disabled={busy} onClick={() => setSelected(item)}>{item.kind} · {requestStateLabel(item.result ?? item.state)} · {item.id.slice(0, 8)}</button>)}{page.offset > 0 && <button disabled={busy} onClick={() => void load(Math.max(0, page.offset - 50))}>{translate("上一页原结果")}</button>}{page.offset + page.items.length < page.total && <button disabled={busy} onClick={() => void load(page.offset + 50)}>{translate("下一页原结果")}</button>}</>}{selected && <RecordBrowser key={selected.kind + selected.id} taskId={taskId} kind={selected.kind} label={translate("本 Run 原操作")} initialId={selected.id} />}</>}
  </section>
}

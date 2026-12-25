import { translate } from './i18n'
import { useEffect, useState, type ReactNode } from 'react'
import { helpPurposes, type GuidanceState, type HelpPurpose } from '../../shared/learning-guidance'
import { renderExplanationMarkup } from '../../shared/formatted-content'
import { hostRequest } from './ModelSettings'
import { LearningPresentation, useLearningFragment } from './LearningPresentation'
import { LearningPracticeActions } from './LearningContinuity'

const labels = (): Record<HelpPurpose, string> => ({ hint: translate("看提示"), example: translate("看示范"), solution: translate("看解法"), representation: translate("讲这段"), transfer: translate("试一道新题") })

export function LearningHelp({ taskId, objectId, modelId, revision, children, visible = true, onContinue }: { taskId: string; objectId: string; modelId: string; revision?: number; visible?: boolean; children?(state: GuidanceState): ReactNode; onContinue?(): void }) {
  const [value, setValue] = useState<GuidanceState | null>(null), [error, setError] = useState('')
  const [pending, setPending] = useState<HelpPurpose | 'stop' | null>(null)
  const [showTransfer, setShowTransfer] = useState(true)
  const owner = { object_id: objectId, purpose: 'representation' as const }
  const representation = useLearningFragment(taskId, owner, visible && value?.id === objectId && value.help.representation?.state === 'opened', revision)
  const preparing = helpPurposes.some(purpose => value?.help[purpose]?.state === 'preparing')
  useEffect(() => {
    if (!visible) return
    let current = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const result = await hostRequest<GuidanceState | null>({ type: 'host.learning.guidance', task_id: taskId, object_id: objectId })
        if (current) {
          setValue(result)
          if (helpPurposes.some(purpose => result?.help[purpose]?.state === 'preparing')) timer = setTimeout(poll, 1100)
        }
      } catch { if (current) setValue(null) }
    }
    void poll()
    return () => { current = false; clearTimeout(timer) }
  }, [taskId, objectId, revision, visible, preparing])
  if (!value || value.id !== objectId || helpPurposes.every(purpose => value.help[purpose]?.state === 'unavailable')) return null
  async function act(purpose: HelpPurpose | 'stop') {
    setPending(purpose); setError('')
    try {
      if (purpose === 'stop') await hostRequest({ type: 'host.learning.stop', task_id: taskId, object_id: objectId })
      else await hostRequest({ type: 'host.learning.help', task_id: taskId, object_id: objectId, purpose, model_config_id: modelId })
      if (purpose === 'transfer') setShowTransfer(true)
      setValue(await hostRequest<GuidanceState | null>({ type: 'host.learning.guidance', task_id: taskId, object_id: objectId }))
    } catch { setError(translate("暂时无法取用。请确认仍在学习原题。")) }
    finally { setPending(null) }
  }
  return <section className="notice learning-help" aria-label={translate("本题补充帮助")}>
    <div className="inline-actions">
      {onContinue && <button type="button" onClick={onContinue}>{translate("继续辅导")}</button>}
      {helpPurposes.map(purpose => {
        const state = value.help[purpose]?.state
        if (!state || state === 'unavailable') return null
        if (purpose === 'transfer' && state === 'opened') return <button key={purpose} type="button" onClick={() => setShowTransfer(value => !value)}>{showTransfer ? translate("返回原解释") : translate("查看新题")}</button>
        return <button key={purpose} type="button" disabled={!!pending || state === 'opened' || state === 'locked' || state === 'failed' || !modelId && state !== 'ready'} onClick={() => void act(purpose)}>
          {labels()[purpose]}{state === 'preparing' ? translate(" · 准备中") : state === 'ready' ? translate(" · 已备好") : state === 'locked' ? translate(" · 揭晓后可用") : state === 'failed' ? translate(" · 准备失败") : ''}
        </button>
      })}
      <button type="button" disabled={!!pending} onClick={() => void act('stop')}>{translate("停止本题辅导")}</button>
    </div>
    {error && <p role="status">{error}</p>}
    {helpPurposes.map(purpose => {
      const item = value.help[purpose]
      return item?.state === 'opened' && (purpose !== 'transfer' || showTransfer) && (purpose === 'representation' && representation ? <LearningPresentation key={purpose} taskId={taskId} fragment={representation} owner={owner} />
        : item.text && <div key={purpose} className="formatted-content" aria-label={labels()[purpose]} dangerouslySetInnerHTML={{ __html: renderExplanationMarkup(item.text) }} />)
    })}
    <LearningPracticeActions taskId={taskId} objectId={objectId} modelId={modelId} transfer={showTransfer && value.help.transfer?.state === 'opened'} />
    {children?.(value)}
  </section>
}

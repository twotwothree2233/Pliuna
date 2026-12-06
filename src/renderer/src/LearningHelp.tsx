import { useEffect, useState, type ReactNode } from 'react'
import { helpPurposes, type GuidanceState, type HelpPurpose } from '../../shared/learning-guidance'
import { renderContentMarkup } from '../../shared/formatted-content'
import { hostRequest } from './ModelSettings'
import { LearningPresentation, useLearningFragment } from './LearningPresentation'
import { LearningPracticeActions } from './LearningContinuity'

const labels: Record<HelpPurpose, string> = { hint: '看提示', example: '看示范', solution: '看解法', representation: '换种看法', transfer: '试一道新题' }

export function LearningHelp({ taskId, objectId, modelId, revision, children }: { taskId: string; objectId: string; modelId: string; revision?: number; children?(state: GuidanceState): ReactNode }) {
  const [value, setValue] = useState<GuidanceState | null>(null), [error, setError] = useState('')
  const [pending, setPending] = useState<HelpPurpose | 'stop' | null>(null)
  const [showTransfer, setShowTransfer] = useState(true)
  const owner = { object_id: objectId, purpose: 'representation' as const }
  const representation = useLearningFragment(taskId, owner, value?.id === objectId && value.help.representation?.state === 'opened', revision)
  useEffect(() => {
    let current = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const result = await hostRequest<GuidanceState | null>({ type: 'host.learning.guidance', task_id: taskId, object_id: objectId })
        if (current) setValue(result)
      } catch { if (current) setValue(null) }
      if (current) timer = setTimeout(poll, 1100)
    }
    void poll()
    return () => { current = false; clearTimeout(timer) }
  }, [taskId, objectId, revision])
  if (!value || value.id !== objectId || helpPurposes.every(purpose => value.help[purpose]?.state === 'unavailable')) return null
  async function act(purpose: HelpPurpose | 'stop') {
    setPending(purpose); setError('')
    try {
      if (purpose === 'stop') await hostRequest({ type: 'host.learning.stop', task_id: taskId, object_id: objectId })
      else await hostRequest({ type: 'host.learning.help', task_id: taskId, object_id: objectId, purpose, model_config_id: modelId })
      if (purpose === 'transfer') setShowTransfer(true)
      setValue(await hostRequest<GuidanceState | null>({ type: 'host.learning.guidance', task_id: taskId, object_id: objectId }))
    } catch { setError('暂时无法取用。请确认仍在学习原题。') }
    finally { setPending(null) }
  }
  return <section className="notice learning-help" aria-label="本题补充帮助">
    <div className="inline-actions">
      {helpPurposes.map(purpose => {
        const state = value.help[purpose]?.state
        if (!state || state === 'unavailable') return null
        if (purpose === 'transfer' && state === 'opened') return <button key={purpose} type="button" onClick={() => setShowTransfer(value => !value)}>{showTransfer ? '返回原解释' : '查看新题'}</button>
        return <button key={purpose} type="button" disabled={!!pending || state === 'opened' || state === 'locked' || state === 'failed' || !modelId && state !== 'ready'} onClick={() => void act(purpose)}>
          {labels[purpose]}{state === 'preparing' ? ' · 准备中' : state === 'ready' ? ' · 已备好' : state === 'locked' ? ' · 揭晓后可用' : state === 'failed' ? ' · 准备失败' : ''}
        </button>
      })}
      <button type="button" disabled={!!pending} onClick={() => void act('stop')}>停止本题辅导</button>
    </div>
    {error && <p role="status">{error}</p>}
    {helpPurposes.map(purpose => {
      const item = value.help[purpose]
      return item?.state === 'opened' && (purpose !== 'transfer' || showTransfer) && (purpose === 'representation' && representation ? <LearningPresentation key={purpose} taskId={taskId} fragment={representation} owner={owner} />
        : item.text && <div key={purpose} className="formatted-content" aria-label={labels[purpose]} dangerouslySetInnerHTML={{ __html: renderContentMarkup(item.text) }} />)
    })}
    <LearningPracticeActions taskId={taskId} objectId={objectId} modelId={modelId} transfer={showTransfer && value.help.transfer?.state === 'opened'} />
    {children?.(value)}
  </section>
}

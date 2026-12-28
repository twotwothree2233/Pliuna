import { useEffect, useState } from 'react'
import { translate } from './i18n'

type Phase = 'busy' | 'long'

export function scheduleFeedback(show: (phase: Phase) => void) {
  const busy = setTimeout(() => show('busy'), 100)
  const long = setTimeout(() => show('long'), 1000)
  return () => { clearTimeout(busy); clearTimeout(long) }
}

export function useBusyPhase(active: boolean) {
  const [phase, setPhase] = useState<Phase>()
  useEffect(() => {
    setPhase(undefined)
    if (active) return scheduleFeedback(setPhase)
  }, [active])
  return active ? phase : undefined
}

export function OperationStatus({ stage, skeleton = false }: { stage: string; skeleton?: boolean }) {
  const phase = useBusyPhase(true)
  if (!phase) return null
  return <div role="status" className="operation-status" data-phase={phase}>
    {phase === 'long' ? stage : translate('正在处理…')}
    {skeleton && <span aria-hidden="true" className="skel" />}
  </div>
}

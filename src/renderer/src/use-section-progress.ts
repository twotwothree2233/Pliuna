import { useEffect, useRef, useState } from 'react'
import type { ReadingProgress } from '../../shared/learning-practice'
import type { LearningFragmentRef } from '../../shared/learning-presentation'
import type { HostCapabilities } from '../../shared/types'
import { hostRequest } from './host-request'

export function useSectionProgress(task: string, fragment: LearningFragmentRef | null, host?: HostCapabilities) {
  const document = fragment?.document_id, version = fragment?.version
  const enabled = host?.features.some(feature => feature.id === 'host.learning.reading.progress' && feature.available)
  const identity = enabled && document && version ? JSON.stringify([task, document, version, host?.workspace_generation, host?.runtime_epoch]) : undefined
  const [state, setState] = useState<{ identity: string; value: ReadingProgress }>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [retry, setRetry] = useState(0)
  const generation = useRef(0)
  const progress = state?.identity === identity ? state?.value : undefined
  const reload = () => setRetry(value => value + 1)
  useEffect(() => {
    const current = ++generation.current
    setError(''); setPending(false)
    if (!identity || !document || !version) return
    let timer: ReturnType<typeof setTimeout>
    async function read() {
      try {
        const value = await hostRequest<ReadingProgress>({ type: 'host.learning.reading', action: 'progress', task_id: task, document_id: document!, version: version! })
        if (generation.current !== current) return
        setState(previous => previous && previous.identity === identity && previous.value.revision === value.revision && previous.value.total === value.total &&
          JSON.stringify(previous.value.completed_keys) === JSON.stringify(value.completed_keys) ? previous : { identity: identity!, value })
        timer = setTimeout(read, 3000)
      } catch (reason) { if (generation.current === current) setError(String(reason)) }
    }
    void read()
    return () => { clearTimeout(timer); generation.current++ }
  }, [identity, retry])
  async function toggle(section_key: string) {
    if (!identity || !host || !document || !version || !progress || pending) return
    const current = ++generation.current
    const operation_key = crypto.randomUUID(), workspace_generation = host.workspace_generation
    setPending(true); setError('')
    try {
      const value = await hostRequest<ReadingProgress>({ type: 'host.learning.reading', task_id: task, document_id: document, version, section_key,
        action: progress.completed_keys.includes(section_key) ? 'reopen' : 'complete', expected_revision: progress.revision,
        operation_key, workspace_generation, expected_epoch: host.runtime_epoch }).catch(async reason => {
        if (reason.code === 'REVISION_CONFLICT' || reason.code === 'SOURCE_STALE' || reason.code === 'READ_ONLY') throw reason
        const status = await hostRequest<{ state: string; receipt?: ReadingProgress }>({ type: 'host.operation.status', operation_key, workspace_generation })
        if (status.state === 'confirmed' && status.receipt) return status.receipt
        throw reason
      })
      if (generation.current === current) { setState({ identity, value }); reload() }
      return value
    } catch (reason) {
      if (generation.current === current) { setError(String(reason)); setPending(false) }
    }
  }
  return { progress, error, pending, reload, toggle }
}

import type { FlowRate, FlowUndo } from '../../shared/card-flow'
import type { HostCapabilities } from '../../shared/types'

export type PendingFlow = FlowRate | FlowUndo
const prefix = (generation: string) => `pliuna:flow:pending:${generation}:`
const slot = (request: PendingFlow) => prefix(request.workspace_generation) + request.operation_key

export function rememberFlow(request: PendingFlow) {
  localStorage.setItem(slot(request), JSON.stringify(request))
}

export function forgetFlow(request: PendingFlow) {
  localStorage.removeItem(slot(request))
}

export function pendingFlow(host: HostCapabilities) {
  const entries: PendingFlow[] = []
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix(host.workspace_generation))) continue
    try {
      const request = JSON.parse(localStorage.getItem(key) ?? 'null') as PendingFlow | null
      if (request && (request.action === 'rate' || request.action === 'undo') && request.workspace_generation === host.workspace_generation &&
        key === slot(request) && typeof request.operation_key === 'string' && Number.isSafeInteger(request.expected_flow_revision)) entries.push(request)
    } catch { continue }
  }
  return entries.sort((left, right) => right.expected_flow_revision - left.expected_flow_revision)
}

export const flowChannel = (generation: string) => `pliuna:flow:changes:${generation}`
export function notifyFlow(generation: string, revision?: number) {
  if (typeof BroadcastChannel === 'undefined') return
  const channel = new BroadcastChannel(flowChannel(generation))
  channel.postMessage({ revision })
  channel.close()
}

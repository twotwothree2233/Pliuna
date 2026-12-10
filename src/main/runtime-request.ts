import { randomUUID } from 'node:crypto'
import type { HostResponse } from '../shared/types'

export type PendingRuntimeRequest = { resolve(response: HostResponse): void; timer?: ReturnType<typeof setTimeout> }
type RuntimeTransport = { postMessage(message: { id: string; request: unknown }): void }

export function forwardRuntimeRequest(runtime: RuntimeTransport | undefined, pending: Map<string, PendingRuntimeRequest>, request: unknown, timeout?: number): HostResponse | Promise<HostResponse> {
  if (!runtime) return { ok: false, error: { code: 'OFFLINE', message: 'Runtime unavailable before forwarding.', requestDispatch: 'not_dispatched' } }
  return new Promise(resolve => {
    const id = randomUUID()
    const unknown = (code: string, message: string) => {
      const entry = pending.get(id)
      if (!entry) return
      clearTimeout(entry.timer); pending.delete(id)
      resolve({ ok: false, error: { code, message, requestDispatch: 'unknown' } })
    }
    const timer = timeout === undefined ? undefined : setTimeout(() => unknown('UNKNOWN_RESULT', 'Response timeout. Query the original request.'), timeout)
    pending.set(id, { resolve, timer })
    try { runtime.postMessage({ id, request }) }
    catch { unknown('CONNECTION_LOST', 'Unable to confirm forwarding. Query the original request.') }
  })
}

export function disconnectRuntimeRequests(pending: Map<string, PendingRuntimeRequest>): void {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer)
    entry.resolve({ ok: false, error: { code: 'CONNECTION_LOST', message: 'Runtime disconnected. Query the original request.', requestDispatch: 'unknown' } })
  }
  pending.clear()
}

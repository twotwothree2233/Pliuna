import type { HarnessRun, HarnessWork } from './kernel'
import type { SegmentLedger } from './segments'
import { ContractError } from '../../shared/validation'

type Attempt = Awaited<ReturnType<SegmentLedger['acquire']>>
type Claim = Parameters<SegmentLedger['acquire']>[2]

/** Own one active segment. The enclosing tool can survive a voluntary release. */
export async function acquireToolAttempt(segments: SegmentLedger, run: HarnessRun, work: HarnessWork, claim: Claim, execution: AbortController, storageOpen: () => boolean) {
  const attempt: Attempt = await segments.acquire(run, work, claim, execution.signal)
  const live = segments.keepAlive(run, work, attempt, claim.leaseMs, execution.signal)
  const lost = () => execution.abort(live.signal.reason)
  live.signal.addEventListener('abort', lost, { once: true })
  if (live.signal.aborted) lost()
  let closed = false
  const release = () => { if (storageOpen()) segments.settle(attempt) }
  return {
    id: attempt.id,
    valid: () => {
      live.signal.throwIfAborted()
      if (closed) throw new ContractError('HARNESS_LEASE_EXPIRED', 'This tool attempt has already released its lease')
      segments.qualify(run, work, attempt)
    },
    dispatched: () => segments.dispatched(run, work, attempt),
    release,
    close: (released = false) => {
      if (closed) return
      closed = true
      live.signal.removeEventListener('abort', lost)
      live.close()
      if (!released) release()
    },
  }
}

/** Release scheduler capacity even if an adapter ignores its cancellation signal. */
export async function runAbortableTool<T>(signal: AbortSignal, action: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try { return await Promise.race([stopped, Promise.resolve().then(() => { signal.throwIfAborted(); return action() })]) }
  finally { signal.removeEventListener('abort', abort) }
}

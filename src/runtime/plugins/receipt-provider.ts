import { ContractError } from '../../shared/validation'
import type { VerifiedPluginReceipt } from './calls'
import type { PluginCopy } from './package'
import type { PluginProcesses } from './process'

export type ReceiptIdentity = { operation_id: string; task_id: string; package_digest: string; capability: string }
type Lookup = { kind: 'confirmed'; receipt: VerifiedPluginReceipt } |
  { kind: 'not_registered' | 'no_receipt' | 'invalid_receipt' | 'provider_unavailable' }

/** Host configuration only. Installing or granting a plugin cannot add an entry. */
export class PluginReceiptProviders {
  private readonly enabled = new Set<string>()
  constructor(raw?: string) {
    if (raw === undefined || raw === '') return
    try {
      const entries: unknown = JSON.parse(raw)
      if (!Array.isArray(entries)) throw Error()
      for (const entry of entries) {
        if (!entry || Object.keys(entry).sort().join(',') !== 'capability,package_digest'
          || typeof entry.package_digest !== 'string' || !/^[a-f0-9]{64}$/.test(entry.package_digest)
          || typeof entry.capability !== 'string' || !entry.capability || entry.capability.length > 200) throw Error()
        this.enabled.add(this.key(entry.package_digest, entry.capability))
      }
    } catch { throw new ContractError('PLUGIN_RECEIPT_CONFIG_INVALID', 'Set PLIUNA_PLUGIN_RECEIPT_PROVIDERS to an array of exact package_digest and capability pairs.') }
  }

  allows(digest: string, capability: string) { return this.enabled.has(this.key(digest, capability)) }
  private key(digest: string, capability: string) { return JSON.stringify([digest, capability]) }
}

export class PluginReceiptLookup {
  private readonly pending = new Map<string, { controller: AbortController; query: Promise<Lookup>; callers: number }>()
  constructor(private providers: PluginReceiptProviders, private processes: Pick<PluginProcesses, 'lookupReceipt'>) {}

  lookup(copy: PluginCopy, identity: ReceiptIdentity, capabilityId: string, signal?: AbortSignal): Promise<Lookup> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (copy.digest !== identity.package_digest || !this.providers.allows(copy.digest, identity.capability)) return Promise.resolve({ kind: 'not_registered' })
    const key = JSON.stringify([identity.task_id, identity.operation_id, copy.digest, identity.capability])
    let entry = this.pending.get(key)
    if (!entry) {
      const controller = new AbortController()
      const query = this.processes.lookupReceipt(copy, identity, controller.signal).then((value): Lookup => {
      if (value === null) return { kind: 'no_receipt' }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { kind: 'invalid_receipt' }
      const row = value as Record<string, unknown>, { execution, data } = row
      if (execution !== 'success' && execution !== 'not_executed') return { kind: 'invalid_receipt' }
      const fields = ['execution', ...Object.keys(identity), ...(execution === 'success' ? ['data'] : [])]
      if (Object.keys(row).sort().join(',') !== fields.sort().join(',') || Object.entries(identity).some(([key, expected]) => row[key] !== expected))
        return { kind: 'invalid_receipt' }
      const binding = { operationId: identity.operation_id, task: identity.task_id, packageDigest: copy.digest, capability: capabilityId }
      return { kind: 'confirmed', receipt: execution === 'success' ? { ...binding, execution, data } : { ...binding, execution } }
      }, (error): Lookup => ({ kind: error instanceof ContractError && error.code === 'PLUGIN_RECEIPT_INVALID' ? 'invalid_receipt' : 'provider_unavailable' }))
      entry = { controller, query, callers: 0 }
      this.pending.set(key, entry)
    }
    const flight = entry
    flight.callers++
    return new Promise((resolve, reject) => {
      let waiting = true
      const leave = () => {
        if (!waiting) return false
        waiting = false
        signal?.removeEventListener('abort', abort)
        if (--flight.callers === 0) {
          if (this.pending.get(key) === flight) this.pending.delete(key)
          flight.controller.abort()
        }
        return true
      }
      const abort = () => { if (leave()) reject(signal?.reason) }
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) { abort(); return }
      void flight.query.then(value => { if (leave()) resolve(value) }, error => { if (leave()) reject(error) })
    })
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value !== null && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, part]) => JSON.stringify(key) + ':' + canonical(part)).join(',') + '}'
  return JSON.stringify(value)
}

function argumentKey(name: string, args: string) {
  try { return `${name}\0${canonical(JSON.parse(args))}` }
  catch { return `${name}\0${args}` }
}

const legacyExecutions = ['not_executed', 'success', 'partial', 'failure', 'cancelled', 'unknown'] as const
const legacyDeliveries = ['not_applicable', 'pending', 'delivered', 'failed'] as const
const harnessStatuses = ['ok', 'invalid', 'failed', 'blocked', 'reused'] as const
const enumValue = <T extends string>(value: unknown, allowed: readonly T[]) => allowed.find(item => item === value)
type Message = { role?: string; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[]; tool_call_id?: string; content?: string }
type CallLink = { tool: string; call_identity?: number; call_occurrence?: number }

export function learningBaselineToolTrace() {
  const calls = new Map<string, number>(), results = new Map<string, number>()
  const occurrences = new Map<string, number>()
  let occurrence = 0, retainedResultBytes = 0
  const occurrenceKey = (id: string, identity: number) => `${identity}\0${id}`
  return {
    finish(name: string, args: string, providerId?: string) {
      const key = argumentKey(name, args), previous = calls.get(key)
      const identity = previous ?? calls.size + 1
      if (previous === undefined) calls.set(key, identity)
      const ordinal = ++occurrence
      if (providerId) {
        const linked = occurrenceKey(providerId, identity)
        occurrences.set(linked, occurrences.has(linked) ? 0 : ordinal)
      }
      return { identity, occurrence: ordinal, duplicate: previous !== undefined }
    },
    receipts(messages: Message[], toolName: (name: unknown) => string) {
      const preceding = new Map<string, CallLink>()
      return messages.flatMap(message => {
        if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
          for (const call of message.tool_calls) {
            if (typeof call.id !== 'string') continue
            const { name, arguments: args } = call.function ?? {}
            const identity = typeof name === 'string' && typeof args === 'string' ? calls.get(argumentKey(name, args)) : undefined
            const ordinal = identity === undefined ? undefined : occurrences.get(occurrenceKey(call.id, identity))
            preceding.set(call.id, { tool: toolName(name), ...(identity === undefined ? {} : { call_identity: identity }),
              ...(ordinal ? { call_occurrence: ordinal } : {}) })
          }
        }
        if (message.role !== 'tool') return []
        const match = preceding.get(message.tool_call_id ?? '') ?? { tool: 'other' }
        let receipt: Record<string, unknown> = {}
        try { receipt = JSON.parse(message.content ?? '') ?? {} } catch { /* Leave unobserved fields absent. */ }
        const status = enumValue(receipt.status, harnessStatuses), execution = enumValue(receipt.execution, legacyExecutions)
        const delivery = enumValue(receipt.delivery, legacyDeliveries)
        const truncated = typeof receipt.truncated === 'boolean' ? receipt.truncated : undefined
        const error = receipt.error as { code?: unknown } | undefined
        const code = receipt.code ?? error?.code
        let resultIdentity: number | undefined
        if (match.call_identity !== undefined && Object.hasOwn(receipt, 'data') && truncated !== true
          && (status === 'ok' || status === 'reused' || execution === 'success' && delivery === 'delivered')
          && Buffer.byteLength(message.content ?? '') <= 128 * 1024) {
          try {
            const key = canonical(receipt.data)
            resultIdentity = results.get(key)
            const bytes = Buffer.byteLength(key)
            if (resultIdentity === undefined && retainedResultBytes + bytes <= 2 * 1024 * 1024) {
              results.set(key, resultIdentity = results.size + 1)
              retainedResultBytes += bytes
            }
          } catch { /* Deep or otherwise uncomparable results have no identity. */ }
        }
        return [{ fields: receipt.fields, observation: { ...match, ...(status ? { status } : {}), ...(execution ? { execution } : {}),
          ...(delivery ? { delivery } : {}), ...(truncated === undefined ? {} : { truncated }),
          ...(typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,71}$/.test(code) ? { code } : {}),
          ...(resultIdentity === undefined ? {} : { result_identity: resultIdentity }) } }]
      })
    }
  }
}

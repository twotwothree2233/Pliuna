export type ParameterShape = 'valid-json' | 'incomplete-json' | 'invalid-json' | 'wrong-wire-type'

export function toolParameterShape(value: string): ParameterShape {
  try { JSON.parse(value); return 'valid-json' }
  catch (error) {
    const message = String((error as Error).message)
    return !value.trim() || /unexpected end|unterminated/iu.test(message) || Number(/\bposition (\d+)\b/u.exec(message)?.[1]) === value.length
      ? 'incomplete-json' : 'invalid-json'
  }
}

export function collectWireParameters() {
  const calls = new Map<number, { parts: string[]; invalid: boolean }>()
  return {
    add(callsDelta: unknown[]) {
      for (const raw of callsDelta) {
        const call = raw as { index?: number; function?: { arguments?: unknown } } | null
        if (typeof call?.index !== 'number' || !Number.isSafeInteger(call.index) || call.index < 0) continue
        let item = calls.get(call.index)
        if (!item) calls.set(call.index, item = { parts: [], invalid: false })
        const args = call.function?.arguments
        if (typeof args === 'string') item.parts.push(args)
        else if (args !== undefined) item.invalid = true
      }
    },
    finish() {
      return [...calls].map(([index, entry]) => {
        const text = entry.parts.join('')
        return { index, bytes: Buffer.byteLength(text), shape: entry.invalid ? 'wrong-wire-type' as const : toolParameterShape(text) }
      })
    },
  }
}

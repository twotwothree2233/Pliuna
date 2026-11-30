import defaults from '../../shared/contracts/development-defaults.json'

export interface JsonRepair {
  rule: 'leading_bom' | 'json_fence' | 'trailing_comma' | 'extra_closing_delimiter' | 'invalid_escape'
  offsets: number[]
}

type JsonFailure = { kind: 'invalid_json' | 'size_limit' } | { kind: 'duplicate_key' | 'depth_limit'; offset: number }
type NormalizedJson = JsonFailure | { kind: 'parsed'; value: unknown; repairs: JsonRepair[] }

export const toolInputJsonDepth = 128
const maxInvalidEscapes = 8
const whitespace = (char: string | undefined): boolean => char === ' ' || char === '\t' || char === '\r' || char === '\n'
const skipWhitespace = (text: string, start: number): number => {
  while (whitespace(text[start])) start++
  return start
}

function fence(text: string, start: number): { opening: number; body: number; closing: number; end: number } | undefined {
  const opening = skipWhitespace(text, start)
  const header = /^```(?:json)?[ \t]*\r?\n/.exec(text.slice(opening))
  if (!header) return
  const body = opening + header[0].length
  let end = text.length
  while (end > body && whitespace(text[end - 1])) end--
  const closing = end - 3
  if (closing < body || text.slice(closing, end) !== '```') return
  const line = text.lastIndexOf('\n', closing - 1) + 1
  if (line < body || !/^[ \t]*$/.test(text.slice(line, closing))) return
  return { opening, body, closing, end: line }
}

function parse(text: string): { value: unknown } | undefined {
  try { return { value: JSON.parse(text) } } catch { return undefined }
}

type ResourcePath = 'root' | 'content' | 'value'
type Container = { end: '}' | ']'; keys?: Set<string>; resourcePath?: ResourcePath; field?: string }
type Scan = { kind: 'scanned'; duplicate?: number; punctuation?: JsonRepair; invalidEscapes: number[]; bundleEscape: boolean } | JsonFailure
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
function resourcePath(stack: Container[]): ResourcePath | undefined {
  if (!stack.length) return 'root'
  const parent = stack.at(-1)
  if (parent?.resourcePath === 'root' && parent.field === 'content') return 'content'
  if (parent?.resourcePath === 'content' && parent.field === 'value') return 'value'
}

function scan(text: string, resourceContent: boolean): Scan {
  const stack: Container[] = []
  let previous: string | undefined, beforeComma: string | undefined, comma = 0
  let duplicate: number | undefined, repair: JsonRepair | undefined
  let bundleEscape = false
  const invalidEscapes: number[] = []
  for (let offset = 0; offset < text.length; offset++) {
    const char = text[offset]!
    if (whitespace(char)) continue
    if (char === '"') {
      const start = offset
      const parent = stack.at(-1)
      const isText = parent?.resourcePath === 'content' && parent.field === 'text'
      const isBundle = parent?.resourcePath === 'value' && (parent.field === 'html' || parent.field === 'css')
      offset++
      let closed = false
      while (offset < text.length) {
        const value = text[offset]!
        if (value === '"') { closed = true; break }
        if (value.charCodeAt(0) < 0x20) return { kind: 'invalid_json' }
        if (value !== '\\') { offset++; continue }
        const escapeOffset = offset
        const escaped = text[++offset]
        if (escaped === undefined) return { kind: 'invalid_json' }
        if ('"\\/bfnrt'.includes(escaped)) { offset++; continue }
        if (escaped === 'u') {
          const digits = text.slice(offset + 1, offset + 5)
          if (!/^[0-9a-fA-F]{4}$/.test(digits)) return { kind: 'invalid_json' }
          offset += 5
          continue
        }
        if ((!isText && !isBundle) || !/^[a-zA-Z]$/.test(escaped) || invalidEscapes.length === maxInvalidEscapes) return { kind: 'invalid_json' }
        invalidEscapes.push(escapeOffset)
        bundleEscape ||= isBundle
        offset++
      }
      if (!closed) return { kind: 'invalid_json' }
      const keys = parent?.keys
      if (keys && text[skipWhitespace(text, offset + 1)] === ':') {
        const key = parse(text.slice(start, offset + 1))?.value
        if (typeof key !== 'string') return { kind: 'invalid_json' }
        if (keys.has(key)) duplicate ??= start
        keys.add(key)
        parent.field = key
      }
    } else if (char === '{' || char === '[') {
      if (stack.length === toolInputJsonDepth) return { kind: 'depth_limit', offset }
      stack.push(char === '{' ? { end: '}', keys: new Set(), resourcePath: resourceContent ? resourcePath(stack) : undefined } : { end: ']' })
    } else if (char === '}' || char === ']') {
      if (stack.pop()?.end !== char) return { kind: 'invalid_json' }
      if (previous === ',') {
        if (repair || beforeComma === '{' || beforeComma === '[') return { kind: 'invalid_json' }
        repair = { rule: 'trailing_comma', offsets: [comma] }
      }
      if (stack.length === 0) {
        const extra = skipWhitespace(text, offset + 1)
        if (extra === text.length) break
        if (repair || text[extra] !== char || skipWhitespace(text, extra + 1) !== text.length) return { kind: 'invalid_json' }
        repair = { rule: 'extra_closing_delimiter', offsets: [extra] }
        break
      }
    } else if (char === ',') {
      beforeComma = previous
      comma = offset
      const parent = stack.at(-1)
      if (parent) parent.field = undefined
    }
    previous = char
  }
  return { kind: 'scanned', duplicate, punctuation: repair, invalidEscapes, bundleEscape }
}

export function normalizeToolInputJson(original: string, resourceContent = false, strictOnly = false): NormalizedJson {
  if (Buffer.byteLength(original) > defaults.transport.rpc_message_bytes) return { kind: 'size_limit' }
  const strict = parse(original)
  if (strictOnly && !strict) return { kind: 'invalid_json' }
  const repairs: JsonRepair[] = []
  let start = 0, end = original.length
  if (!strict) {
    if (original[0] === '\uFEFF') {
      repairs.push({ rule: 'leading_bom', offsets: [0] })
      start = 1
    }
    const wrapper = fence(original, start)
    if (wrapper) {
      repairs.push({ rule: 'json_fence', offsets: [wrapper.opening, wrapper.closing] })
      start = wrapper.body
      end = wrapper.end
    }
  }

  const text = original.slice(start, end)
  const scanned = scan(text, resourceContent)
  if (scanned.kind === 'depth_limit') return { kind: 'depth_limit', offset: start + scanned.offset }
  if (scanned.kind !== 'scanned') return scanned
  const { punctuation, invalidEscapes } = scanned
  if (punctuation?.rule === 'trailing_comma' && invalidEscapes.length) return { kind: 'invalid_json' }
  const offset = punctuation?.offsets[0]
  let candidate = offset === undefined ? text : text.slice(0, offset) + text.slice(offset + 1)
  for (const position of [...invalidEscapes].reverse()) candidate = candidate.slice(0, position) + '\\' + candidate.slice(position)
  if (invalidEscapes.length && Buffer.byteLength(candidate) > defaults.transport.rpc_message_bytes) return { kind: 'size_limit' }
  const parsed = strict ?? parse(candidate)
  if (!parsed) return { kind: 'invalid_json' }
  if (scanned.duplicate !== undefined) return { kind: 'duplicate_key', offset: start + scanned.duplicate }
  if (invalidEscapes.length) {
    const content = object(parsed.value) ? parsed.value.content : undefined
    if (!object(content) || (scanned.bundleEscape
      ? content.type !== 'json' || !object(content.value) || content.value.profile !== 'managed-v1'
      : content.type !== 'text')) return { kind: 'invalid_json' }
  }
  if (punctuation && offset !== undefined) repairs.push({ rule: punctuation.rule, offsets: [start + offset] })
  if (invalidEscapes.length) repairs.push({ rule: 'invalid_escape', offsets: invalidEscapes.map(value => start + value) })
  return { kind: 'parsed', value: parsed.value, repairs }
}

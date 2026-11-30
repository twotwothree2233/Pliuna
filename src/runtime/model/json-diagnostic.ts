import type { InputIssue } from '../../shared/input-diagnostic'

const resourceHtmlPath = '/content/value/html'
type ResourcePath = '' | '/content' | '/content/value' | typeof resourceHtmlPath

function resourceField(path: ResourcePath, key: string): ResourcePath | undefined {
  if (path === '' && key === 'content') return '/content'
  if (path === '/content' && key === 'value') return '/content/value'
  if (path === '/content/value' && key === 'html') return resourceHtmlPath
}

function htmlAttributeQuote(text: string, start: number, quote: number): boolean {
  const tag = text.lastIndexOf('<', quote)
  if (tag <= start || text.lastIndexOf('>', quote) > tag) return false
  const before = text.slice(tag, quote)
  if (!/^<[a-z][\w:.-]*(?:\s|\\[tnr])/i.test(before) || !/(?:\s|\\[tnr])[\w:.-]+\s*=\s*$/.test(before)) return false
  const close = text.indexOf('"', quote + 1)
  // Require a matching quote followed by a tag close or another attribute.
  return close !== -1 && /^(?:\s|\\[tnr])*(?:\/?>|[\w:.-]+\s*=)/.test(text.slice(close + 1))
}

// Used only after JSON.parse fails; never repairs or returns executable input.
function jsonFailure(text: string, resource = false): { offset: number; invalidEscape?: string; html?: 'syntax' | 'attribute_quote' } {
  let offset = 0
  let invalidEscape: string | undefined
  let html: 'syntax' | 'attribute_quote' | undefined
  const space = () => { while (/[ \t\r\n]/.test(text[offset] ?? '') && offset < text.length) offset++ }
  const stop = (): never => { throw offset }
  const string = () => {
    if (text[offset++] !== '"') { offset--; stop() }
    while (offset < text.length) {
      const char = text[offset++]!
      if (char === '"') return
      if (char.charCodeAt(0) < 32) { offset--; stop() }
      if (char === '\\') {
        const escaped = text[offset++]
        if (escaped === 'u') {
          for (let i = 0; i < 4; i++) if (!/[0-9a-f]/i.test(text[offset++] ?? '')) { invalidEscape = '\\u'; offset--; stop() }
        } else if (!escaped || !'"\\/bfnrt'.includes(escaped)) {
          invalidEscape = escaped && /^[a-zA-Z]$/.test(escaped) ? '\\' + escaped : '\\'
          offset--; stop()
        }
      }
    }
    stop()
  }
  const value = (path?: ResourcePath): { start: number; quote: number } | undefined => {
    space()
    const char = text[offset]
    if (char === '"') {
      const start = offset
      if (path === resourceHtmlPath) html = 'syntax'
      string()
      if (path === resourceHtmlPath) { html = undefined; return { start, quote: offset - 1 } }
      return
    }
    if (char === '{' || char === '[') {
      const object = char === '{', end = object ? '}' : ']'
      offset++; space()
      if (text[offset] === end) { offset++; return }
      while (offset < text.length) {
        let field: ResourcePath | undefined
        if (object) {
          const start = offset
          string()
          if (path !== undefined) field = resourceField(path, JSON.parse(text.slice(start, offset)))
          space(); if (text[offset] !== ':') stop(); offset++
        }
        const htmlString = value(field); space()
        if (text[offset] === end) { offset++; return }
        if (text[offset] !== ',') {
          if (htmlString && htmlAttributeQuote(text, htmlString.start, htmlString.quote)) {
            html = 'attribute_quote'
            offset = htmlString.quote
          }
          stop()
        }
        offset++; space()
      }
      stop()
    }
    for (const literal of ['true', 'false', 'null']) if (char === literal[0]) {
      for (const expected of literal) if (text[offset++] !== expected) { offset--; stop() }
      return
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(offset))
    if (!number) stop()
    offset += number![0].length
  }
  try { value(resource ? '' : undefined); space(); if (offset !== text.length) stop() } catch { /* Do not expose parsed text. */ }
  return { offset: Math.min(offset, text.length), invalidEscape, html }
}
export const jsonFailureOffset = (text: string): number => jsonFailure(text).offset

export function jsonDiagnostic(text: string, layer: string, failureOffset?: number): string {
  const { offset, line, column } = jsonLocation(text, failureOffset)
  return `${layer}: invalid JSON at offset ${offset} (zero-based UTF-16 code units), line ${line}, column ${column} (one-based); no input was executed`
}

export function jsonLocation(text: string, offset = jsonFailureOffset(text)): { offset: number; line: number; column: number } {
  const lines = text.slice(0, offset).split('\n')
  return { offset, line: lines.length, column: lines.at(-1)!.length + 1 }
}

export function jsonIssue(text: string, path: string, expected = 'Valid JSON', preciseEscape = false): InputIssue {
  const { offset, invalidEscape: escape } = jsonFailure(text)
  const invalidEscape = preciseEscape ? escape : undefined
  const { line, column } = jsonLocation(text, offset)
  if (invalidEscape) return { code: 'INVALID_JSON_ESCAPE', path, expected: 'A valid JSON escape: \", \\, \\/, \\b, \\f, \\n, \\r, \\t or \\u followed by four hexadecimal digits',
    fix: 'To keep a literal backslash, double it in this JSON text. For a Unicode escape, supply all four hexadecimal digits.', observed: invalidEscape, location: { line, column } }
  return { code: 'INVALID_JSON', path, expected, fix: 'Correct the JSON syntax at the reported line and column. Do not wrap it in prose or Markdown.', location: { line, column } }
}

export function resourceInputJsonDiagnostic(text: string, field: string): { message: string; problem: InputIssue } {
  const { offset, html } = jsonFailure(text, true)
  const { line, column } = jsonLocation(text, offset)
  const attribute = html === 'attribute_quote'
  const reason = attribute ? 'An unescaped HTML attribute double quote ended the inner JSON string early.' : undefined
  const shape = html ? 'Pass input and input.content.value as objects, with input.content.value.html as a string.' : 'Pass input as a structured object and preserve the resource content type.'
  return {
    message: jsonDiagnostic(text, field, offset) + (reason ? `. ${resourceHtmlPath}: ${reason}` : ''),
    problem: {
      code: attribute ? 'INVALID_JSON_UNESCAPED_QUOTE' : 'INVALID_JSON', path: html ? resourceHtmlPath : '',
      expected: html ? 'An HTML string in the resource content object' : 'Valid JSON for the resource input',
      ...(reason ? { observed: reason } : {}), location: { line, column },
      fix: `Resubmit only this failed write (operation: resource.create). ${shape} Omit input_json. Preserve the original content and encode the tool arguments only once.`
    }
  }
}

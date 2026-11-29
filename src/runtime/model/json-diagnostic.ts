// Used only after JSON.parse fails; never repairs or returns executable input.
export function jsonFailureOffset(text: string): number {
  let offset = 0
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
          for (let i = 0; i < 4; i++) if (!/[0-9a-f]/i.test(text[offset++] ?? '')) { offset--; stop() }
        } else if (!escaped || !'"\\/bfnrt'.includes(escaped)) { offset--; stop() }
      }
    }
    stop()
  }
  const value = (): void => {
    space()
    const char = text[offset]
    if (char === '"') return string()
    if (char === '{' || char === '[') {
      const object = char === '{', end = object ? '}' : ']'
      offset++; space()
      if (text[offset] === end) { offset++; return }
      while (offset < text.length) {
        if (object) { string(); space(); if (text[offset] !== ':') stop(); offset++ }
        value(); space()
        if (text[offset] === end) { offset++; return }
        if (text[offset] !== ',') stop()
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
  try { value(); space(); if (offset !== text.length) stop() } catch { /* Offset alone is safe to disclose. */ }
  return Math.min(offset, text.length)
}

export function jsonDiagnostic(text: string, layer: string): string {
  const { offset, line, column } = jsonLocation(text)
  return `${layer}: invalid JSON at offset ${offset} (zero-based UTF-16 code units), line ${line}, column ${column} (one-based); no input was executed`
}

export function jsonLocation(text: string, offset = jsonFailureOffset(text)): { offset: number; line: number; column: number } {
  const lines = text.slice(0, offset).split('\n')
  return { offset, line: lines.length, column: lines.at(-1)!.length + 1 }
}

export function jsonIssue(text: string, path: string, expected = 'Valid JSON'): import('../../shared/input-diagnostic').InputIssue {
  const { line, column } = jsonLocation(text)
  return { code: 'INVALID_JSON', path, expected, fix: 'Correct the JSON syntax at the reported line and column. Do not wrap it in prose or Markdown.', location: { line, column } }
}

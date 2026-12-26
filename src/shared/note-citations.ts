import type { NoteLocation } from './annotations'

export function noteLink(label: string, ref: NoteLocation) {
  const safe = label.replace(/[\[\]\\`*_~|<>$\r\n]/g, ' ').replace(/\s+/g, ' ').trim() || String(ref.part)
  const range = ref.selection ? [ref.selection.start.block_id, ref.selection.start.offset, ref.selection.end.block_id, ref.selection.end.offset] : ref.end_line ? [ref.end_line] : []
  const path = [ref.kind, ref.id, ref.version, ref.part, ref.line ?? 1, ...range].map(value => encodeURIComponent(value).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/')
  return `[${safe}](note-source:${path})`
}

export function noteLocation(url: string): NoteLocation | undefined {
  const match = /^note-source:(lesson|resource)\/([^/\s]+)\/([^/\s]+)\/([1-9]\d*)\/([1-9]\d*)(?:\/([^/\s]+)(?:\/(\d+)\/([^/\s]+)\/(\d+))?)?$/.exec(url)
  if (!match) return
  try {
    const kind = match[1] === 'lesson' ? 'lesson' : 'resource'
    const ref: NoteLocation = { kind, id: decodeURIComponent(match[2]!), version: decodeURIComponent(match[3]!), part: Number(match[4]), line: Number(match[5]) }
    if (match[6]) {
      if (kind === 'lesson' && match[8]) ref.selection = { start: { block_id: decodeURIComponent(match[6]), offset: Number(match[7]) }, end: { block_id: decodeURIComponent(match[8]), offset: Number(match[9]) } }
      else if (kind === 'resource' && !match[8] && /^[1-9]\d*$/.test(match[6])) ref.end_line = Number(match[6])
      else return
    }
    return ref
  } catch { return }
}

export function noteQuote(text: string, label: string, ref?: NoteLocation) {
  const literal = (value: string) => value.replace(/[\\`*_\[\]<>$~|#]/g, '\\$&')
  const quote = literal(text.trim().replace(/\r\n?/g, '\n')).replace(/^/gm, '> ')
  return `${quote}\n\n${ref ? noteLink(label, ref) : `— ${literal(label)}`}`
}

import type { LearningFragmentRef } from './learning-presentation'
import type { StudyWrite } from './study-home'

export const annotationColors = { y: '重点', g: '已理解', p: '疑问', b: '定义' } as const
export type Ink = keyof typeof annotationColors
export type NoteReference = { id: string; text: string; color: Ink; passage_index?: number }
export type NoteSource = { kind: 'lesson' | 'resource'; id: string; version: string; part?: number }
export type NoteLocation = NoteSource & { part: number; line?: number; end_line?: number; selection?: Pick<Anchor, 'start' | 'end'> }
export type NoteExcerpt = { title: string; text: string }
export type NoteDestination =
  | { kind: 'lesson'; document_id: string; version: string; block_id: string; section_key?: string; selection?: NoteLocation['selection'] }
  | { kind: 'resource'; title: string; page: number; line: number; before: string; text: string; after: string; pdfBytes?: number }
export type NoteAssistRequest = { type: 'host.learning.note.assist'; task_id: string; request_id: string; expected_epoch: string } & (
  { action: 'match'; id: string; version: string; page: number; text: string; prefix: string } |
  { action: 'locate' | 'preview'; ref: NoteLocation } |
  { action: 'progress' | 'cancel' } |
  { action: 'generate'; model_config_id: string; instruction: string; text: string; quote: string; language: 'zh-CN' | 'en'; sources?: NoteSource[] })
export type StandaloneNote = { id: string; note: string; color: Ink; revision: number; updated_at: number; task_id?: string | null; card_id?: string | null; message_id?: string | null }
export type NoteRequest = { type: 'host.learning.note' } & (
  { action: 'image_get'; task_id: string; image_id: string; part: number } |
  (StudyWrite & { action: 'image_put'; task_id: string; image_id?: string; part: number; mime: string; data: string; final: boolean }) |
  { action: 'list'; task_id?: string; cursor?: number } | (StudyWrite & (
    { action: 'create'; note: string; color: Ink; task_id?: string | null; message_id?: string } |
    { action: 'update'; id: string; expected_revision: number; note: string; color: Ink; task_id?: string | null } |
    { action: 'remove'; id: string; expected_revision: number })))
export type Point = { block_id: string; offset: number }
export type Anchor = LearningFragmentRef & { start: Point; end: Point; quote: string; prefix: string; suffix: string }
export type Annotation = { id: string; revision: number; anchor: Anchor; color: Ink; note: string; card_ids: string[]; created_at: number; updated_at: number; undo_until: number | null; anchor_state: 'exact' | 'ambiguous' | 'missing' }
export type Resolution = { state: Annotation['anchor_state']; candidates: Anchor[] }
export type AnnotationChange = { action: 'create'; anchor: Anchor; color: Ink; note?: string } | ({ id: string; expected_revision: number } & (
  { action: 'update'; patch: { color?: Ink; note?: string } } | { action: 'remove' | 'restore' } | { action: 'reanchor'; anchor: Anchor }))
export type AnnotationRequest = { type: 'host.learning.annotation'; task_id: string } & (
  { action: 'list'; document_id?: string; version?: string; has_note?: boolean; has_card?: boolean; color?: Ink; cursor?: string; limit?: number }
  | { action: 'get'; id: string } | { action: 'resolve'; id: string; target_version: string } | (AnnotationChange & StudyWrite))

export type TextPiece<Node> = { node: Node; block_id: string; offset: number; text: string }
export type Projection = LearningFragmentRef & { text: string; blocks: { id: string; start: number; length: number }[] }

export function projectText<Node>(ref: LearningFragmentRef, roots: { id: string; root: Node }[], inspect: (node: Node) => { tag: string; text?: string; children?: Node[] }) {
  const pieces: TextPiece<Node>[] = [], blocks: Projection['blocks'] = []
  let text = ''
  for (const { id, root } of roots) {
    let body = '', separate = false
    function visit(node: Node) {
      const part = inspect(node)
      if (['button', 'annotation', 'sup', 'script', 'style'].includes(part.tag)) return
      if (part.text) {
        if (!part.text.trim() && part.text.includes('\n')) { separate = true; return }
        if (body && separate) body += '\n'
        separate = false
        pieces.push({ node, block_id: id, offset: body.length, text: part.text })
        body += part.text
      }
      for (const child of part.children ?? []) visit(child)
      if (/^(p|li|br|pre|h[1-6]|caption|td|th|blockquote)$/.test(part.tag)) separate = true
    }
    visit(root)
    if (!body) continue
    if (text) text += '\n'
    blocks.push({ id, start: text.length, length: body.length })
    text += body
  }
  return { document_id: ref.document_id, version: ref.version, blocks, text, pieces }
}

export function anchorFor(doc: Projection, start: Point, end: Point): Anchor | undefined {
  const first = doc.blocks.find(block => block.id === start.block_id), last = doc.blocks.find(block => block.id === end.block_id)
  if (!first || !last || start.offset < 0 || start.offset >= first.length || end.offset <= 0 || end.offset > last.length) return
  const from = first.start + start.offset, to = last.start + end.offset
  const quote = doc.text.slice(from, to)
  if (!quote.trim() || quote.length > 16384 || /[\uD800-\uDFFF]/u.test(quote)) return
  return { document_id: doc.document_id, version: doc.version, start, end, quote,
    prefix: doc.text.slice(Math.max(0, from - 40), from).replace(/^[\uDC00-\uDFFF]/, ''), suffix: doc.text.slice(to, to + 40).replace(/[\uD800-\uDBFF]$/, '') }
}

export function resolveAnchor(doc: Projection, anchor: Anchor): Resolution {
  const candidates: Anchor[] = []
  if (doc.document_id !== anchor.document_id) return { state: 'missing', candidates }
  if (doc.version === anchor.version) {
    const match = anchorFor(doc, anchor.start, anchor.end)
    if (match?.quote === anchor.quote) return { state: 'exact', candidates: [match] }
    return { state: 'missing', candidates }
  }
  for (let from = doc.text.indexOf(anchor.quote); from >= 0; from = doc.text.indexOf(anchor.quote, from + 1)) {
    const to = from + anchor.quote.length
    const first = doc.blocks.find(block => block.start <= from && from < block.start + block.length)
    const last = doc.blocks.find(block => block.start < to && to <= block.start + block.length)
    if (!first || !last) continue
    const match = anchorFor(doc, { block_id: first.id, offset: from - first.start }, { block_id: last.id, offset: to - last.start })
    if (match) candidates.push(match)
    if (candidates.length >= 32) return { state: 'ambiguous', candidates }
  }
  if (!candidates.length) return { state: 'missing', candidates }
  const stable = candidates.filter(item => item.start.block_id === anchor.start.block_id && item.end.block_id === anchor.end.block_id)
  const pool = stable.length ? stable : candidates
  const contextual = pool.filter(item => item.prefix === anchor.prefix && item.suffix === anchor.suffix)
  return contextual.length === 1 || pool.length === 1 ? { state: 'exact', candidates: contextual.length ? contextual : pool } : { state: 'ambiguous', candidates }
}

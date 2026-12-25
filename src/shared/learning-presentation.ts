/** The host stores the body separately from the versioned reference clients receive. */
export type LearningFragmentRef = { document_id: string; version: string }
export type LearningDeliveryKind = 'learning-text' | 'learning-feedback' | 'learning-action' | 'learning-artifact' | 'learning-sidebar' | 'learning-clarification' | 'learning-coordination' | 'learning-material'
export type LearningMediaKind = 'table' | 'groups' | 'image' | 'frames' | 'audio' | 'prediction' | 'steps' | 'vector_transform'
export type VectorPair = [number, number]
export type CitationSpan = { key: string; start: number; end: number }
export function citationProjection(text: string, sources?: readonly { key:string }[]) {
  if (!sources?.length) return {}
  const keys = new Set(sources.map(source => source.key))
  const spans = Array.from(text.matchAll(/\[\[(S\d+\.\d+)\]\]/g)).flatMap(match => keys.has(match[1]!) ? [{ key: match[1]!, start: match.index, end: match.index + match[0].length }] : [])
  return { source_keys: [...keys], ...(spans.length ? { citation_spans: spans } : {}) }
}
export type LearningLink = {
  from: LearningFragmentRef & { block_id:string; revision:number; label:string }
  to: import('./types').SourceRef; label:string; precision:'range' | 'page'; page?:number
}
export type LearningLinksRequest = { type:'host.learning.links'; task_id:string; cursor?:string; limit?:number } & (
  | { action:'forward'; ref:LearningFragmentRef & { block_id?:string } }
  | { action:'reverse'; ref:{ resource_id:string; version:string; page?:number; start_offset?:number; end_offset?:number; document_id?:string; document_version?:string } }
)
export type LearningBlockKind = 'markdown' | 'exercise' | LearningMediaKind
export type LearningBlockMeta = { id: string; revision: number; kind: LearningBlockKind; title?: string; locator?: string; expand_label?: string; source_keys?:string[]; citation_spans?:CitationSpan[] }
type MaterialPosition = LearningFragmentRef & { block_id: string; fragment_id?: string }
export type LearningPassage = MaterialPosition & { selection: Pick<import('./annotations').Anchor, 'start' | 'end'> }
export type LearningMaterialFocus = MaterialPosition & { selection?: LearningPassage['selection']; additional_selections?: LearningPassage[] }
export type LearningFrame = { label: string; description: string; position: number }
export type LearningGroup = { label: string; count: number }
export type MaterialQuestion = { document_id: string; block_id: string; question_revision: number }
export type MaterialExercise = { kind: 'exercise'; label: string; question: string; choices?: string[]; correct_choice?: number; reveal?: 'on_request' | 'after_submit'; rubric?: string; solution?: string }
export type LearningBlock =
  | { kind: 'markdown'; text: string; expand_label?: string }
  | MaterialExercise
  | { kind: 'table'; label: string; fallback: string; columns: string[]; rows: string[][] }
  | { kind: 'groups'; label: string; fallback: string; conditioning: string; inside: LearningGroup[]; outside: LearningGroup[]; favorable: number }
  | { kind: 'image' | 'audio'; label: string; fallback: string; material_key?: string; caption?: string }
  | { kind: 'frames'; label: string; fallback: string; diagram?: 'pendulum'; frames: LearningFrame[] }
  | { kind:'steps'; label:string; fallback:string; steps:string[] }
  | { kind:'vector_transform'; label:string; fallback:string; matrix:[VectorPair,VectorPair]; vector:VectorPair; range:number }
  | { kind: 'prediction'; label: string; fallback: string; choices: { label: string; feedback: string }[] }
export type LearningTable = Extract<LearningBlock, { kind: 'table' }>
export type LearningFragment = LearningFragmentRef & { blocks: (LearningBlockMeta & { fallback: string; available?: boolean; table?: LearningTable })[] }
export type LearningFragmentOwner = { message_id: string } | { object_id: string; purpose: 'representation'; candidate_id?: string } | { material_id: string }
export type LearningFragmentQuery = LearningFragmentRef & LearningFragmentOwner
export type LearningPresentationRequest = {
  task_id: string
} & (| ({ type: 'host.learning.fragment'; version?: string } & LearningFragmentOwner)
  | ({ type: 'host.learning.block'; block_id: string } & LearningFragmentQuery)
  | ({ type: 'host.learning.fragment.export' } & LearningFragmentQuery)
  | ({ type: 'host.learning.predict'; block_id: string; choice: number } & LearningFragmentQuery)
  | ({ type: 'host.learning.media'; block_id: string; offset: number } & LearningFragmentQuery))
export type LearningMediaResource = { resource_id: string; version: string; mime: string; byte_length: number }
export type LearningMaterial = LearningFragmentRef & { title: string; request_id: string; receipt_id: string; learning_object_id?: string; published_units: number; required_units: number; sources: (import('./types').SourceLines & { key: string; resource_id: string; label: string; page?: number })[] }
export type LearningMaterialPage = { materials: LearningMaterial[]; next_before: number | null }
export type LearningMediaChunk = { mime: string; base64: string; offset: number; next_offset: number | null; byte_length: number }

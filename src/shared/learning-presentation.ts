/** The host stores the body separately from the versioned reference clients receive. */
export type LearningFragmentRef = { document_id: string; version: string }
export type LearningDeliveryKind = 'learning-text' | 'learning-feedback' | 'learning-action' | 'learning-artifact' | 'learning-sidebar' | 'learning-clarification' | 'learning-coordination' | 'learning-material'
export type LearningMediaKind = 'table' | 'groups' | 'image' | 'frames' | 'audio' | 'prediction'
export type LearningBlockKind = 'markdown' | 'exercise' | LearningMediaKind
export type LearningBlockMeta = { id: string; revision: number; kind: LearningBlockKind; title?: string; locator?: string; expand_label?: string }
export type LearningMaterialFocus = { document_id: string; version: string; block_id: string; fragment_id?: string }
export type LearningFrame = { label: string; description: string; position: number }
export type LearningGroup = { label: string; count: number }
export type MaterialQuestion = { document_id: string; block_id: string; question_revision: number }
export type MaterialExercise = { kind: 'exercise'; label: string; question: string; choices?: string[]; reveal?: 'on_request' | 'after_submit'; rubric?: string; solution?: string }
export type LearningBlock =
  | { kind: 'markdown'; text: string; expand_label?: string }
  | MaterialExercise
  | { kind: 'table'; label: string; fallback: string; columns: string[]; rows: string[][] }
  | { kind: 'groups'; label: string; fallback: string; conditioning: string; inside: LearningGroup[]; outside: LearningGroup[]; favorable: number }
  | { kind: 'image' | 'audio'; label: string; fallback: string; material_key?: string; caption?: string }
  | { kind: 'frames'; label: string; fallback: string; diagram?: 'pendulum'; frames: LearningFrame[] }
  | { kind: 'prediction'; label: string; fallback: string; choices: { label: string; feedback: string }[] }
export type LearningFragment = LearningFragmentRef & { blocks: (LearningBlockMeta & { fallback: string; available?: boolean })[] }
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
export type LearningMaterial = LearningFragmentRef & { title: string; request_id: string; receipt_id: string; learning_object_id?: string; published_units: number; required_units: number; sources: { key: string; label: string; page?: number }[] }
export type LearningMaterialPage = { materials: LearningMaterial[]; next_before: number | null }
export type LearningMediaChunk = { mime: string; base64: string; offset: number; next_offset: number | null; byte_length: number }

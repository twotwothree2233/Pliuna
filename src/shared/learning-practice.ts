import type { GuidanceState } from './learning-guidance'
import type { MaterialExercise, MaterialQuestion } from './learning-presentation'
import type { IpcRequest } from './contracts.generated'

type Workspace = NonNullable<Extract<IpcRequest, { type: 'request.submit' }>['learning_workspace']>
export type PracticeReference = NonNullable<Workspace['practice']>[number]
export type BankEntry = { id: string; revision: number; title: string; document: string | null; token: string | null; choices?: string[] }
export type BankPage = { items: BankEntry[]; next_cursor: number | null }
export type BankRequest = { type: 'host.learning.bank'; task_id: string; kind: 'question' | 'quiz' } & (
  | { action: 'list'; cursor: number }
  | (import('./study-home').StudyWrite & { action: 'decide'; id: string; revision: number; token: string | null; confirm: boolean })
)

export type PublicExercise = Omit<MaterialExercise, 'rubric' | 'solution' | 'correct_choice'>
export type Assessment = { result: 'unassessed' | 'correct' | 'partial' | 'incorrect'; reason?: string; correct?: string; feedback_ref?: string; graded_at?: number }
export type ReadingAnchor = { document_id: string; block_id?: string; section_key?: string }
export type PracticeResponse = { choice: number } | { text: string }
export type PracticeReceipt = { answer_id: string; question: MaterialQuestion; response: PracticeResponse; assessment: Assessment }
export type LearningFeedbackProgress = {
  request_id: string
  state: 'queued' | 'confirmation_required' | 'running' | 'waiting' | 'completed' | 'partial' | 'blocked' | 'failed' | 'cancelled' | 'rejected'
  reason: string | null
}
export type PracticeState = {
  has_formal: boolean; next_before?: string
  question: PublicExercise; current: boolean; history: number[]; help: GuidanceState | null; review_object?: string
  draft: { revision: number; response: PracticeResponse } | null
  attempts: { intent_key: string; kind: 'formal' | 'formative'; response: PracticeResponse; assessment?: Assessment; state: string; in_progress: boolean; request_id?: string; latest_request: LearningFeedbackProgress | null; feedback?: string; feedback_id?: string; feedback_request_id?: string; answer_id?: string }[]
}
export type LearningPracticeRequest = { type: 'host.learning.practice'; task_id: string; question: MaterialQuestion } & (
  | { action: 'view'; before?: string }
  | { action: 'stop' | 'review' }
  | { action: 'transfer.open'; candidate_id: string }
  | { action: 'draft'; response: PracticeResponse; expected_revision: number }
  | { action: 'submit'; request_key: string; intent_key: string; expected_epoch: string; response: PracticeResponse }
  | { action: 'receipt'; intent_key: string; expected_epoch: string }
  | { action: 'help'; purpose: 'hint' | 'solution' | 'transfer'; model_config_id: string; prepare?: true; candidate_id?: string; operation_key?: string }
)
export type ReadingProgress = { revision: number; completed_keys: string[]; total: number; last_read_at: number | null }
export type SectionChange = { action: 'complete' | 'reopen'; document_id: string; version: string; section_key: string; expected_revision: number; workspace_generation: string; expected_epoch: string; operation_key: string }
export type LearningReadingRequest = { type: 'host.learning.reading'; task_id: string } & (
  | { action: 'progress'; document_id: string; version: string }
  | SectionChange
  | { action: 'view' }
  | { action: 'save'; anchor: ReadingAnchor }
)

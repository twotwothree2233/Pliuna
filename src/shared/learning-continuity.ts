import type { MaterialQuestion } from './learning-presentation'
import type { GuidanceSelection, HelpMode, HelpPurpose } from './learning-guidance'

export type LearningHelpUse = { object_id: string; purpose: HelpPurpose | 'reply'; at: number }
export type LearningAttemptKind = 'chat' | 'transfer' | 'recall' | 'formal' | 'self-assessment'
export type LearningFact = { id: string; object_id: string; kind: LearningAttemptKind; at: number; help: LearningHelpUse[];
  material_question?: MaterialQuestion; response?: string; method?: string; answer_id?: string; request_id?: string; feedback_id?: string; result?: 'correct' | 'partial' | 'incorrect' | 'unassessed'; assessment?: import('./learning-practice').Assessment }
export type LearningResume = { object_id: string; note: string; available: boolean; origin_request_id?: string; origin_message_id?: string; selection?: GuidanceSelection; material_question?: MaterialQuestion; transfer_question?: MaterialQuestion }
export type LearningReview = { id: string; object_id: string; revision: number; due_at: number; status: 'scheduled' | 'due' | 'completed' | 'skipped' | 'cancelled'; label: string; available: boolean }
export const reviewPageSize = 40
export type LearningContinuityView = { resume: LearningResume | null; preference: HelpMode | null; reviews: LearningReview[]; more_reviews: boolean; facts: LearningFact[] }
export type LearningContinuityCommand =
  | { action: 'resume.save'; object_id: string; note: string }
  | { action: 'resume.remove' }
  | { action: 'resume.open'; object_id: string }
  | { action: 'preference.save'; mode: HelpMode | null }
  | { action: 'review.schedule'; object_id: string; label: string; due_at: number }
  | { action: 'review.reschedule'; plan_id: string; revision: number; due_at: number }
  | { action: 'review.cancel' | 'review.skip' | 'review.remove' | 'review.complete'; plan_id: string; revision: number }
  | { action: 'review.recall'; plan_id: string; revision: number; response: string }
  | { action: 'self-assess'; object_id: string; response: string }
export type LearningContinuityRequest = { type: 'host.learning.continuity'; task_id: string } & (
  | { action: 'view'; review_limit?: number }
  | { action: 'abandon'; operation_key: string; expected_epoch: string }
  | { action: 'status'; operation_key: string; expected_epoch: string }
  | { action: 'attempt-status'; request_key: string }
  | { action: 'resume.source'; object_id: string }
  | { action: 'review.source'; plan_id: string; revision: number; object_id: string }
  | { action: 'review.open'; plan_id: string; revision: number; mode: 'direct' | 'recall' }
  | (LearningContinuityCommand & { operation_key: string; expected_epoch: string })
)
export type LearningContinuityReceipt = { operation_key: string; state: 'confirmed' | 'abandoned'; plan?: { id: string; revision: number }; fact_id?: string; resume_object_id?: string }

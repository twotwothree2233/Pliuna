import type { MaterialQuestion } from './learning-presentation'
import type { StudyWrite } from './study-home'

export type MistakeKind = 'quiz' | 'card'
export type SimilarQuestion = { question: string; choices: string[]; answer: number; explanation: string }
export type MistakeAssistRequest = { type: 'host.learning.mistake.assist'; task_id: string; request_id: string; expected_epoch: string } & (
  | { action: 'progress' | 'cancel' }
  | { action: 'explain' | 'practice'; id: string; expected_revision: number; model_config_id: string; language: 'zh-CN' | 'en'; previous?: string })
export type MistakeState = 'open' | 'mastered' | 'dismissed'
export type MistakeEvent = { attempt_id: string; at: number; prompt: string; response: string; correct?: string; explanation?: string; feedback_ref?: string }
export type Mistake = MistakeEvent & { id: string; task_id: string; task_title: string; revision: number; count: number; state: MistakeState; kind: MistakeKind;
  source_ref: { question?: MaterialQuestion; card_id?: string; document_id?: string; block_id?: string }; last_at: number; last_attempt_ref: string }
type Page = { cursor?: number; limit?: number }
export type MistakeRequest = { type: 'host.learning.mistake' } & (
  | ({ action: 'list'; scope: string; kind?: MistakeKind; state?: MistakeState; order?: 'recent' | 'frequent' } & Page)
  | ({ task_id: string; id: string } & ({ action: 'get' } | ({ action: 'history' } & Page) | (StudyWrite & { action: 'master' | 'reopen' | 'dismiss' | 'retry'; expected_revision: number }))))

import type { StudyTarget, StudyWrite } from './study-home'
import type { Faces } from './cards'

export type CardSource = StudyTarget | { annotation_id: string; revision: number } | { message_id: string } | import('./annotations').Anchor
export type CardProposal = { draft_id: string; revision: number; source: CardSource; items: (Faces & { id: string })[]; selected: string[];
  state: 'generating' | 'ready' | 'evaluating' | 'manual' | 'committed' | 'discarded' | 'denied' | 'failed';
  approval_id: string; mode: 'manual' | 'assisted'; reason: string; model: string; card_ids: string[] }
export type CardDraftRequest = { type: 'host.learning.card'; task_id: string } & (
  | { action: 'draft_get'; draft_id: string } | { action: 'draft_list' }
  | (StudyWrite & ({ action: 'draft'; source_refs: CardSource[]; count: number; model_config_id: string; automatic?: boolean }
    | ({ draft_id: string; expected_revision: number } & ({ action: 'discard' } | { action: 'commit'; approval_id: string; selected_ids: string[] })))))

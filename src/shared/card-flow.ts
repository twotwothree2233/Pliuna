import type { Flashcard, Rating } from './cards'
import type { StudyWrite } from './study-home'

export type NewCardPolicy = 'unlimited' | 'target' | 'limit'
export type FlowKind = 'formal' | 'reinforcement' | 'extra'
export type FlowIntent = 'auto' | 'retry' | 'extra'
export type FlowTime = { elapsed_ms: number; active_ranges: { start: number; end: number }[] }
export type FlowUndo = StudyWrite & { action: 'undo'; expected_flow_revision: number; event_id: string }
export type FlowRate = StudyWrite & FlowTime & {
  action: 'rate'; expected_flow_revision: number; item_id: string; task_id: string; card_id: string; expected_revision: number
  rating: Rating
}
export type CardFlowRequest = { type: 'host.learning.card_flow' } & (
  | FlowRate
  | FlowUndo
  | (StudyWrite & FlowTime & { action: 'checkpoint'; item_id: string })
  | { action: 'status'; scope?: string }
  | { action: 'get'; resolve_item_id?: string }
  | (StudyWrite & { action: 'open' } & (
    | { intent?: 'auto' }
    | { intent: 'retry'; expected_flow_revision: number; task_id: string; card_id: string }
    | { intent: 'extra'; expected_flow_revision: number }
  ))
)
export type FlowTicket = {
  item_id: string; card_id: string; revision: number; kind: FlowKind; origin: FlowIntent; issued_at: number
  eligible?: FlowStatus['counts']
  checkpoint?: FlowTime
  today_offset?: number
  restored?: boolean
}
export type FlowStatus = {
  learnable: number
  flow_revision: number; server_now: number; wake_at: number | null; deferred_new: number
  counts: { old: number; fresh: number; reinforcement: number }
  stats: { studied: number; answers: number; first_seen: number; streak: number; active_ms: number
    formal: number; formal_old: number; reinforcement: number; extra: number; forgotten: number; formal_recall: number | null; first_recall: number | null }
}
export type FlowPreview = { rating: Rating; hint: 'soon' | 'later' | 'interval' | 'end_reinforcement' | 'finish_extra'; interval_ms: number | null }
export type FlowSnapshot = FlowStatus & {
  undo_event_id?: string
  extra_available?: number
  state: 'ready' | 'waiting' | 'empty' | 'stale'
  reason?: 'no_cards' | 'limit' | 'cooldown' | 'caught_up'
  resolved?: 'accepted' | 'reverted' | 'unseen'
  current?: FlowTicket & { card: Flashcard; task_title: string; intervals: number[] | null; previews: FlowPreview[] }
}
export type FlowRateResult = {
  event_id: string; kind: FlowKind; snapshot: FlowSnapshot
  formal: Pick<Flashcard, 'due_at' | 'state' | 'mastered' | 'weak'> | null
}

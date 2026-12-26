import type { StudyWrite } from './study-home'
import type { Annotation } from './annotations'

export const ratings = [1, 2, 3, 4] as const
export type Rating = typeof ratings[number]
export type Mode = 'due' | 'new' | 'weak'
export type Faces = { front: string; back: string }
export type Draft = Faces & { annotation_id: string; revision: number }
export function fromAnnotation(item: Pick<Annotation, 'id' | 'revision' | 'note' | 'anchor'>): Draft {
  const text = item.anchor.quote.trim(), note = item.note.trim(), question = /[?？]$/.test(note)
  const chars = Array.from(text)
  return { annotation_id: item.id, revision: item.revision,
    front: question ? note : `「${chars.slice(0, 24).join('')}${chars.length > 24 ? '…' : ''}」说的是什么？`,
    back: note && !question ? `${text}\n\n${note}` : text }
}
export type Flashcard = Faces & { id: string; task_id: string; revision: number; source_refs: import('./card-drafts').CardSource[];
  state: 'new' | 'learning' | 'review' | 'relearning'; due_at: number; mastered: boolean; weak: boolean; removed: boolean }
export type Queue = { items: Flashcard[]; counts: Record<Mode, number>; deferred_new: number; next_due: number | null; today: number; round_id: string | null }
export type Round = { round_id: string; revision: number; state: 'active' | 'finished'; remaining: number;
  current?: Flashcard & { item_id: string; intervals: number[] }; summary: { rated: number; mastered: number; active_ms: number;
    streak: number; longest_streak: number; distribution: number[]; next_due_buckets: number[]; weak_count: number;
    timeline: { card_id: string; front: string; due_at: number; rating: Rating }[] } }
type Page = { cursor?: string; limit?: number }
type Edit = { id: string; expected_revision: number }
export type CardChange = ({ action: 'create'; note?: { id: string; revision: number } } & Faces) | { action: 'commit'; items: Draft[] }
  | (Edit & ({ action: 'update'; patch: Faces } | { action: 'remove' | 'restore' }))
export type CardRequest =
  | ({ type: 'host.learning.card'; task_id: string } & (({ action: 'list'; removed?: boolean } & Page) | { action: 'get'; id: string } | (StudyWrite & CardChange)))
  | ({ type: 'host.learning.review' } & (({ action: 'queue'; scope: string; mode: Mode; as_of?: number } & Page)
    | ({ action: 'history'; task_id: string; card_id: string } & Page)
    | (StudyWrite & { action: 'rate'; task_id: string; round_id: string; item_id: string; card_id: string; rating: Rating; elapsed_ms: number; expected_revision: number })))
  | ({ type: 'host.learning.round' } & ({ action: 'get'; round_id: string } | (StudyWrite & ({ action: 'start'; scope: string; mode: Mode; limit: number; from_round?: string; retry_card_id?: string } | { action: 'finish'; round_id: string }))))

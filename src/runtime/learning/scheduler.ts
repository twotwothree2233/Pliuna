import { createEmptyCard, fsrs, State, type CardInput } from 'ts-fsrs'
import type { Rating } from '../../shared/cards'

export const algorithm = 'ts-fsrs@5.4.2/default-weights/retention-0.9/no-fuzz/1m,10m/10m'
const scheduler = fsrs({ request_retention: 0.9, maximum_interval: 36500, enable_fuzz: false,
  enable_short_term: true, learning_steps: ['1m', '10m'], relearning_steps: ['10m'] })
export function initial(now: number) { return JSON.stringify(createEmptyCard(new Date(now))) }
export function describe(schedule: string, rating: Rating | null) {
  const card: CardInput = JSON.parse(schedule)
  const state = (['new', 'learning', 'review', 'relearning'] as const)[Number(card.state)]!
  return { due_at: new Date(card.due).getTime(), state, mastered: card.state === State.Review && card.scheduled_days >= 21,
    weak: state === 'learning' || state === 'relearning' || (rating !== null && rating <= 2) }
}
export function scheduleNext(schedule: string, rating: Rating, now: number) {
  const after = JSON.stringify(scheduler.next(JSON.parse(schedule), new Date(now), rating).card)
  return { after, ...describe(after, rating) }
}

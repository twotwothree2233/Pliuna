import { describe, expect, it } from 'vitest'
import { initial, scheduleNext } from '../../src/runtime/learning/scheduler'
import { ratings } from '../../src/shared/cards'

const now = Date.parse('2026-01-01T00:00:00Z')
describe('ts-fsrs 5.4.2', () => {
  it('replays all four ratings without fuzz or a wall clock', () => {
    const schedule = initial(now)
    const results = ratings.map(rating => scheduleNext(schedule, rating, now))
    expect(results.map(result => result.due_at - now)).toEqual([60000, 360000, 600000, 691200000])
    expect(results).toEqual(ratings.map(rating => scheduleNext(schedule, rating, now)))
    expect(results.map(result => result.weak)).toEqual([true, true, true, false])
  })

  it('requires a 21-day review interval and reopens weak cards after a lapse', () => {
    const first = scheduleNext(initial(now), 4, now)
    expect(first.mastered).toBe(false)
    const next = scheduleNext(first.after, 4, first.due_at)
    expect(next).toMatchObject({ state: 'review', mastered: true, due_at: Date.parse('2026-03-16T00:00:00Z') })
    const lapse = scheduleNext(next.after, 1, next.due_at)
    expect(lapse).toMatchObject({ state: 'relearning', mastered: false, weak: true, due_at: next.due_at + 600000 })
  })
})

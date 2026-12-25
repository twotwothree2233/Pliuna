import { heartbeatMs, lateAfterMs, localDate, shiftDay, type Day } from '../../shared/study-home'
import { ContractError } from '../../shared/validation'

export type Interval = { start: number; end: number }
export function mergeIntervals(intervals: Interval[]) {
  const result: Interval[] = []
  for (const interval of intervals.sort((left, right) => left.start - right.start)) {
    if (interval.end <= interval.start) continue
    const previous = result.at(-1)
    if (previous && previous.end >= interval.start) previous.end = Math.max(previous.end, interval.end)
    else result.push({ ...interval })
  }
  return result
}

export function studyDays(timezone: string, intervals: Interval[], attempts: number[]) {
  const dateOf = localDate(timezone), days = new Map<string, Day>()
  function day(date: string) {
    const value = days.get(date) ?? { date, active_ms: 0, attempts: 0, mastered: null }
    days.set(date, value)
    return value
  }
  for (const { start, end } of mergeIntervals(intervals)) {
    let cursor = start
    while (cursor < end) {
      const date = dateOf(cursor)
      let low = cursor, high = end
      if (dateOf(end - 1) !== date) {
        while (high - low > 1) {
          const middle = Math.floor((high + low) / 2)
          if (dateOf(middle) === date) low = middle
          else high = middle
        }
      }
      day(date).active_ms += high - cursor
      cursor = high
    }
  }
  for (const time of attempts) day(dateOf(time)).attempts++
  return days
}

export function calendarRange(from: string, to: string, days: Map<string, Day>) {
  if (from > to || Date.parse(to) - Date.parse(from) > 125 * 86400000) throw new ContractError('INVALID_REQUEST', '学习日历一次最多查询 126 天')
  const result: Day[] = []
  for (let date = from; date <= to; date = shiftDay(date, 1)) {
    result.push(days.get(date) ?? { date, active_ms: 0, attempts: 0, mastered: null })
    if (date === to) break
  }
  return result
}

export function studyStreak(today: string, days: Map<string, Day>) {
  let date = days.has(today) ? today : shiftDay(today, -1), count = 0
  while (days.has(date)) { count++; date = shiftDay(date, -1) }
  return count
}

export function clampInterval(interval: Interval, boundary: number, now: number) {
  const end = Math.min(interval.end, now)
  const start = Math.max(interval.start, boundary, now - lateAfterMs, end - heartbeatMs)
  return { start, end: Math.max(start, end) }
}

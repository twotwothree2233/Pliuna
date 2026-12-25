import { expect, test } from 'vitest'
import { calendarRange, clampInterval, studyDays, studyStreak } from '../../src/runtime/learning/study-calendar'
import { shiftDay, studyTick } from '../../src/shared/study-home'

test('foreground ticks end on hide, idle cutoff, or an interrupted timer', () => {
  expect(studyTick(0, 0, 30000, false)).toEqual({ action: 'heartbeat', active_interval: { start: 0, end: 30000 } })
  expect(studyTick(30000, 0, 32000, true)).toEqual({ action: 'end', active_interval: { start: 30000, end: 32000 } })
  expect(studyTick(90000, 0, 121000, false)).toEqual({ action: 'end', active_interval: { start: 90000, end: 120000 } })
  expect(studyTick(90000, 89000, 180000, false)).toEqual({ action: 'end', active_interval: { start: 90000, end: 90000 } })
})

test('overlapping clients count once and split at local midnight', () => {
  const midnight = Date.parse('2026-12-15T16:00:00Z')
  const intervals = [{ start: midnight - 10000, end: midnight + 5000 }, { start: midnight - 5000, end: midnight + 20000 }]
  const days = studyDays('Asia/Shanghai', intervals, [midnight])
  expect(days.get('2026-12-15')?.active_ms).toBe(10000)
  expect(days.get('2026-12-16')).toMatchObject({ active_ms: 20000, attempts: 1 })
  expect(studyDays('UTC', intervals, []).size).toBe(1)
})

test.each([['2026-03-08T05:00:00Z', 23], ['2026-11-01T04:00:00Z', 25]] as const)('New York local day from %s', (date, hours) => {
  const start = Date.parse(date), length = hours * 3600000
  const days = studyDays('America/New_York', [{ start, end: start + length + 1 }], [])
  expect([...days.values()].map(day => day.active_ms)).toEqual([length, 1])
})

test('attempts count for streaks, empty today allows yesterday but no gaps', () => {
  const days = studyDays('UTC', [], ['2026-12-10', '2026-12-12', '2026-12-13'].map(Date.parse))
  expect(studyStreak('2026-12-13', days)).toBe(2)
  expect(studyStreak('2026-12-14', days)).toBe(2)
  expect(studyStreak('2026-12-15', days)).toBe(0)
  expect(calendarRange('2026-12-10', shiftDay('2026-12-10', 125), days)).toHaveLength(126)
  expect(() => calendarRange('2026-12-10', shiftDay('2026-12-10', 126), days)).toThrow()
  expect(calendarRange('9999-12-31', '9999-12-31', days)).toHaveLength(1)
})

test('heartbeats cannot extend past now, backfill a disconnect or overlap a prior boundary', () => {
  expect(clampInterval({ start: 0, end: 150000 }, 0, 100000)).toEqual({ start: 70000, end: 100000 })
  expect(clampInterval({ start: 0, end: 50000 }, 0, 100000)).toEqual({ start: 65000, end: 65000 })
  expect(clampInterval({ start: 70000, end: 99000 }, 90000, 100000)).toEqual({ start: 90000, end: 99000 })
})

import { expect, test } from 'vitest'
import { reminderDay } from '../../src/renderer/src/review-reminder'

test('reminder uses workspace wall time and resets at local midnight', () => {
  const zone = 'Asia/Shanghai'
  expect(reminderDay(new Date('2026-12-17T12:59Z'), zone, '21:00')).toBeNull()
  expect(reminderDay(new Date('2026-12-17T13:00Z'), zone, '21:00')).toBe('2026-12-17')
  expect(reminderDay(new Date('2026-12-17T16:00Z'), zone, '21:00')).toBeNull()
  expect(reminderDay(new Date('2026-12-17T16:00Z'), zone, '00:00')).toBe('2026-12-18')
})

test('both occurrences of a repeated hour share the same reminder day', () => {
  for (const instant of ['2026-11-01T05:30Z','2026-11-01T06:30Z']) {
    expect(reminderDay(new Date(instant), 'America/New_York', '01:30')).toBe('2026-11-01')
  }
})

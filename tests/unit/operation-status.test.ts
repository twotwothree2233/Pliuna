import { expect, test, vi } from 'vitest'
import { scheduleFeedback } from '../../src/renderer/src/OperationStatus'

test('short operations never flash and slow operations advance only while pending', () => {
  vi.useFakeTimers()
  try {
    const show = vi.fn()
    const finish = scheduleFeedback(show)
    vi.advanceTimersByTime(99)
    finish()
    vi.advanceTimersByTime(1500)
    expect(show).not.toHaveBeenCalled()
    const cancel = scheduleFeedback(show)
    vi.advanceTimersByTime(100)
    expect(show.mock.calls).toEqual([['busy']])
    cancel()
    vi.advanceTimersByTime(1000)
    expect(show).toHaveBeenCalledTimes(1)
    const end = scheduleFeedback(show)
    vi.advanceTimersByTime(1000)
    expect(show.mock.calls).toEqual([['busy'], ['busy'], ['long']])
    end()
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

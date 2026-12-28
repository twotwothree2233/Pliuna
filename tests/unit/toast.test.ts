import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createToastQueue } from '../../src/renderer/src/Toast'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

test('keeps the three newest notices and disposes each timer independently', () => {
  const queue = createToastQueue()
  const action = { label: 'Undo', run: vi.fn() }
  queue.notify({ message: 'first' })
  const dismiss = queue.notify({ message: 'second' })
  queue.notify({ message: 'third' })
  queue.notify({ message: 'fourth', action })
  expect(queue.snapshot().map(item => item.message)).toEqual(['second', 'third', 'fourth'])
  expect(vi.getTimerCount()).toBe(3)
  dismiss()
  vi.advanceTimersByTime(2599)
  expect(queue.snapshot().map(item => item.message)).toEqual(['third', 'fourth'])
  vi.advanceTimersByTime(1)
  expect(queue.snapshot().map(item => item.message)).toEqual(['fourth'])
  vi.advanceTimersByTime(2399)
  expect(queue.snapshot()).toHaveLength(1)
  vi.advanceTimersByTime(1)
  expect(queue.snapshot()).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
})

test('a pending action runs once and rejection reports an error, never success', async () => {
  const queue = createToastQueue()
  const run = vi.fn().mockRejectedValue(new Error('check revision'))
  queue.notify({ message: 'saved', action: { label: 'Undo', run } })
  const id = queue.snapshot()[0]!.id
  const pending = queue.perform(id)
  expect(queue.snapshot()[0]!.busy).toBe(true)
  await Promise.all([pending, queue.perform(id)])
  expect(run).toHaveBeenCalledTimes(1)
  expect(queue.snapshot()).toMatchObject([{ message: 'check revision', tone: 'danger' }])
  queue.reset()
  expect(vi.getTimerCount()).toBe(0)
})

test('expired and dismissed actions do not run or survive a context change', async () => {
  const queue = createToastQueue()
  const action = { label: 'Undo', run: vi.fn(), until: Date.now() + 1000 }
  queue.notify({ message: 'first', action })
  const id = queue.snapshot()[0]!.id
  vi.setSystemTime(action.until)
  await queue.perform(id)
  expect(queue.snapshot()).toEqual([])
  queue.notify({ message: 'next', action })
  expect(queue.snapshot()[0]!.action).toBeUndefined()
  queue.reset()
  await queue.perform(id)
  expect(action.run).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test('modal time does not consume the undo window or extend a server deadline', async () => {
  const queue = createToastQueue()
  const action = { label: 'Undo', run: vi.fn() }
  queue.notify({ message: 'before', action })
  const id = queue.snapshot()[0]!.id
  vi.advanceTimersByTime(1200)
  queue.pauseActions(true)
  queue.notify({ message: 'during', action })
  queue.notify({ message: 'deadline', action: { ...action, until: Date.now() + 1000 } })
  vi.advanceTimersByTime(6000)
  expect(queue.snapshot().map(item => item.message)).toEqual(['before', 'during'])
  await queue.perform(id)
  expect(action.run).not.toHaveBeenCalled()
  queue.pauseActions(false)
  vi.advanceTimersByTime(3799)
  expect(queue.snapshot()).toHaveLength(2)
  vi.advanceTimersByTime(1)
  expect(queue.snapshot().map(item => item.message)).toEqual(['during'])
  await queue.perform(queue.snapshot()[0]!.id)
  expect(action.run).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

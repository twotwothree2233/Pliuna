import { expect, test } from 'vitest'
import type { LibraryItem } from '../../src/shared/library'
import { bindingRestriction } from '../../src/renderer/src/library-binding'

test('library links require an active task and a ready original; unbinding does not require a usable original', () => {
  const item = { title: 'notes.txt', media_type: 'text/plain', accessible: true, processing: 'done', job: { completed: 4 } } as LibraryItem
  expect(bindingRestriction(item, '', true)).toBe('未选择任务')
  expect(bindingRestriction(item, 'task', false)).toBe('任务只读')
  expect(bindingRestriction({ ...item, bound: true }, 'task', false)).toBe('任务只读')
  expect(bindingRestriction(item, 'task', true)).toBeUndefined()
  for (const processing of ['running', 'queued', 'failed', 'cancelled'] as const) {
    expect(bindingRestriction({ ...item, processing }, 'task', true)).toBeTruthy()
    const job = { ...item.job!, state: processing, summary_model: 'model' }
    expect(bindingRestriction({ ...item, processing, job }, 'task', true)).toBeUndefined()
    expect(bindingRestriction({ ...item, processing, job: { ...job, completed: 3 } }, 'task', true)).toBeTruthy()
    expect(bindingRestriction({ ...item, processing, job, accessible: false }, 'task', true)).toBe('原件不可访问')
  }
  expect(bindingRestriction({ ...item, job: undefined }, 'task', true)).toBe('未处理')
  expect(bindingRestriction({ ...item, accessible: false }, 'task', true)).toBe('原件不可访问')
  expect(bindingRestriction({ ...item, accessible: false, bound: true }, 'task', true)).toBeUndefined()
  expect(bindingRestriction({ ...item, removed: true }, 'task', true)).toBeTruthy()
  expect(bindingRestriction({ ...item, task_only: true }, 'task', true)).toBeTruthy()
})

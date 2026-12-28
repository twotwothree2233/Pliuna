import { expect, test } from 'vitest'
import { unsupportedTextExtraction, type LibraryItem } from '../../src/shared/library'
import { bindingRestriction, playableMaterial } from '../../src/renderer/src/library-binding'

test.each(['recording.wav', 'lecture.mp4'])('playable original %s does not require text extraction', title => {
  const item = { title, media_type: 'application/octet-stream', accessible: true, processing: 'failed', job: { completed: 1, error: unsupportedTextExtraction } } as LibraryItem
  expect(bindingRestriction(item, 'task', true)).toBeUndefined()
  expect(bindingRestriction({ ...item, title: 'notes.bin' }, 'task', true)).toBe('处理失败')
  expect(bindingRestriction({ ...item, job: { ...item.job!, completed: 0 } }, 'task', true)).toBe('处理失败')
  for (const completed of [0, 1]) {
    const corrupted = { ...item, job: { ...item.job!, completed, error: '原件不可读或校验失败，请重新导入' } }
    expect(playableMaterial(corrupted)).toBe(false)
    expect(bindingRestriction(corrupted, 'task', true)).toBe('处理失败')
    expect(bindingRestriction({ ...corrupted, bound: true }, 'task', true)).toBeUndefined()
  }
  expect(bindingRestriction(item, '', true)).toBe('未选择任务')
  expect(bindingRestriction(item, 'task', false)).toBe('任务只读')
  expect(bindingRestriction({ ...item, accessible: false }, 'task', true)).toBe('原件不可访问')
  expect(bindingRestriction({ ...item, removed: true }, 'task', true)).toBe('不可绑定')
  expect(bindingRestriction({ ...item, task_only: true }, 'task', true)).toBe('不可绑定')
  expect(bindingRestriction({ ...item, processing: 'running' }, 'task', true)).toBe('处理中')
  expect(bindingRestriction({ ...item, processing: 'cancelled' }, 'task', true)).toBe('已取消')
  for (const state of ['queued', 'running', 'cancelled'] as const) {
    expect(playableMaterial({ ...item, processing: state, job: { ...item.job!, state, completed: 0, error: null } })).toBe(false)
  }
})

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

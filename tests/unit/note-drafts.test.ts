import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { NoteDrafts } from '../../src/renderer/src/note-drafts'

const value = { text: '**正文**\n\n> 摘录', color: 'b', revision: 3 } as const
const open = () => new NoteDrafts('workspace', 'task')

beforeEach(() => {
  const records: Record<string, string> = {}
  vi.stubGlobal('localStorage', Object.assign(records, {
    getItem: (key: string) => records[key] ?? null,
    setItem: (key: string, raw: string) => { records[key] = raw },
    removeItem: (key: string) => { delete records[key] }
  }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

test('drafts preserve Markdown and base revision only in their own workspace and task', () => {
  const drafts = open()
  expect(drafts.save('note', value, true)).toBe(true)
  expect(open().get('note')).toMatchObject(value)
  expect(new NoteDrafts('other', 'task').size).toBe(0)
  expect(new NoteDrafts('workspace', 'task2').size).toBe(0)
  drafts.save('note', value, false)
  expect(open().size).toBe(0)
})

test('another window cannot silently overwrite or discard a newer draft', () => {
  const first = open()
  first.save('new', value, true)
  const second = open()
  first.save('new', { ...value, text: 'latest' }, true)
  expect(second.save('new', { ...value, text: 'other' }, true)).toBe(false)
  expect(second.get('new')?.text).toBe('other')
  second.discard('new')
  expect(open().get('new')?.text).toBe('latest')
})

test('storage errors keep the in-memory draft and the last successful checkpoint', () => {
  const drafts = open()
  drafts.save('reply:message', value, true)
  vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('quota') })
  expect(drafts.save('reply:message', { ...value, text: 'longer' }, true)).toBe(false)
  expect(drafts.get('reply:message')?.text).toBe('longer')
  expect(open().get('reply:message')).toMatchObject(value)
})

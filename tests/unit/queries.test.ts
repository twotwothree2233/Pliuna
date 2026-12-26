import { closeStorageFixture, fixturePluginStorageAction, fixtureStorageOperation, openStorageFixture, publishStorageFixtureView } from '../helpers/business-fixture'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { SubmissionFixtureStore as RuntimeStore } from '../helpers/submission-store'
import { currentWorkspacePageSql, learningIdentity, workspaceResourceSql } from '../../src/runtime/learning/harness-identity'
import type { PluginCalls } from '../../src/runtime/plugins/calls'
import type { PluginControl } from '../../src/runtime/plugins/control'
import type { PluginProcesses } from '../../src/runtime/plugins/process'
import type { Bundle } from '../../src/shared/contracts.generated'
import type { Snapshot, TaskListItem, TaskMessagePage, TaskMessageText } from '../../src/shared/types'
import installedSummary from '../fixtures/contracts/13-installed-summary.json'
let store: RuntimeStore, db: Database.Database, directory: string, task: Snapshot, other: Snapshot
beforeEach(() => {
  vi.useFakeTimers(); directory = mkdtempSync(join(tmpdir(), 'pliuna-query-')); store = new RuntimeStore(directory)
  task = store.create('查询测试'); other = store.create('另一个任务'); db = new Database(join(directory, 'pliuna.sqlite'))
})
afterEach(() => { db.close(); store.close(); rmSync(directory, { recursive: true, force: true }); vi.useRealTimers() })
const query = (q: unknown, taskId = task.task.id): any => store.handle({ type: 'task.query', task_id: taskId, query: q })
const list = (kind: string, extra = {}): any => query({ type: 'list', input: { kind, ...extra } })
const read = (kind: string, id: string, extra = {}): any => query({ type: 'read', input: { target: { kind, id }, ...extra } })
const pageBundle = (title: string): Bundle => ({ profile: 'managed-v1', html: `<h1 id="lesson">${title}</h1>`, css: '',
  state: { schema: { type: 'object', properties: {}, additionalProperties: false }, initial: {}, compatibility_version: 'v1' },
  forms: [], behaviors: [], references: [], export: [{ id: 'lesson', category: 'learning', source: { type: 'element', element_id: 'lesson' } }] })
const pageHistory = (view: string) => db.prepare('SELECT id,bundle_resource_id FROM view_history WHERE view_id=? ORDER BY view_revision').all(view) as { id: string; bundle_resource_id: string }[]
function data(id: string, value: unknown) { db.prepare('INSERT INTO task_data (id,task_id,revision,schema_json,value_json,references_json) VALUES (?,?,1,?,?,?)').run(id, task.task.id, '{"type":"string"}', JSON.stringify(value), '[]') }

it('organizes running tasks without changing execution, revision or approval', () => {
  const task_id = task.task.id, run = openStorageFixture(store, task_id)
  db.prepare("INSERT INTO actions(id,task_id,run_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES ('hold',?,?,'mutation','waiting','{}','{}',1,'now')").run(task_id, run)
  db.prepare("INSERT INTO approvals VALUES ('manual','hold','pending','valid','manual','awaiting_human','2099-01-01',NULL,'{}')").run()
  const state = () => [db.prepare('SELECT * FROM tasks WHERE id=?').get(task_id), db.prepare('SELECT * FROM runs WHERE id=?').get(run), db.prepare('SELECT * FROM approvals WHERE id=?').get('manual')]
  const before = state()
  expect(store.handle({ type: 'host.task.organize', task_id, field: 'pinned', value: true })).toEqual({ task_id, pinned: true, archived: false })
  expect(store.handle({ type: 'host.task.organize', task_id, field: 'archived', value: true })).toEqual({ task_id, pinned: true, archived: true })
  expect(store.handle({ type: 'host.task.organize', task_id, field: 'archived', value: false })).toEqual({ task_id, pinned: true, archived: false })
  expect(() => store.handle({ type: 'host.task.organize', task_id, field: 'pinned', value: 1 })).toThrow()
  expect(() => fixtureStorageOperation(store, task_id, run, { type: 'write', input: { type: 'host.task.organize', task_id, field: 'pinned', value: false } })).toThrow()
  expect(state()).toEqual(before)
})

it('pages 501 objects without gaps, with bounded signed cursors and no full snapshot', () => {
  for (let i = 0; i < 501; i++) data('data-' + i, 'x'.repeat(10000))
  vi.spyOn(store, 'snapshot').mockImplementation(() => { throw Error('must not snapshot') })
  const ids: string[] = []; let cursor: string | null = null
  do { const page = list('task_data', cursor ? { cursor } : {}); expect(page.items.length).toBeLessThanOrEqual(50); ids.push(...page.items.map((x: any) => x.id)); cursor = page.next_cursor; if (cursor) expect(cursor.length).toBeLessThanOrEqual(200) } while (cursor)
  expect(ids).toHaveLength(501); expect(new Set(ids).size).toBe(501); expect(ids.at(-1)).toBe('data-500')
})
it('rejects cross-task, changed filter, forged and old-runtime cursors', () => {
  data('one', 'a'); data('two', 'b'); const cursor = list('task_data', { limit: 1 }).next_cursor
  expect(() => query({ type: 'list', input: { kind: 'task_data', cursor } }, other.task.id)).toThrow('Cursor')
  expect(() => list('task_data', { cursor: cursor.slice(0, -2) + 'xx' })).toThrow('Cursor')
  const tasks = store.handle({ type: 'host.tasks.page', input: { kind: 'task', limit: 1 } }) as any
  expect(() => store.handle({ type: 'host.tasks.page', input: { kind: 'task', cursor: tasks.next_cursor, filters: { name_query: '查询' } } })).toThrow('Cursor')
  store.close(); store = new RuntimeStore(directory)
  expect(() => list('task_data', { cursor })).toThrow('Cursor')
})
it('sorts the full filtered task list before paging and preserves pin order after restore', () => {
  const first = store.create('Same title').task.id, second = store.create('Same title').task.id, third = store.create('Same title').task.id
  const organize = (task_id: string, field: 'pinned' | 'archived', value: boolean) => store.handle({ type: 'host.task.organize', task_id, field, value })
  const page = (cursor?: string, archived = false, name_query = 'same') => store.handle({ type: 'host.tasks.page', archived, input: { kind: 'task', limit: 1, filters: { name_query }, ...(cursor ? { cursor } : {}) } }) as { items: import('../../src/shared/types').TaskListItem[]; next_cursor: string | null }
  expect(page().items[0]?.id).toBe(first)
  organize(second, 'pinned', true); organize(third, 'pinned', true)
  const pinned = page()
  expect(pinned.items[0]).toMatchObject({ id: third, pinned: true, archived: false })
  expect(() => page(pinned.next_cursor!, true)).toThrow(/Cursor/)
  expect(() => page(pinned.next_cursor!, false, 'other')).toThrow(/Cursor/)
  expect(page(pinned.next_cursor!).items[0]?.id).toBe(second)
  expect(page(page(pinned.next_cursor!).next_cursor!).items[0]?.id).toBe(first)
  organize(second, 'archived', true)
  expect(() => page(pinned.next_cursor!)).toThrow(/Cursor/)
  expect(page(undefined, true).items[0]).toMatchObject({ id: second, pinned: true, archived: true })
  expect(page(page().next_cursor!).items[0]?.id).toBe(first)
  organize(second, 'archived', false)
  expect(page(page().next_cursor!).items[0]?.id).toBe(second)
  organize(third, 'pinned', false); organize(second, 'pinned', false)
  expect(page().items[0]?.id).toBe(first)
  expect(page(page().next_cursor!).items[0]?.id).toBe(second)
})
it('orders archived tasks by recorded archive time across pages without replacing an existing timestamp', () => {
  const first = task.task.id, second = other.task.id, legacy = store.create('旧任务').task.id
  db.prepare('INSERT INTO task_organization (task_id,archived) VALUES (?,1)').run(legacy)
  const organize = (task_id: string, value: boolean) => store.handle({ type: 'host.task.organize', task_id, field: 'archived', value })
  const page = (cursor?: string) => store.handle({ type: 'host.tasks.page', archived: true, input: { kind: 'task', limit: 1, ...(cursor ? { cursor } : {}) } }) as { items: TaskListItem[]; next_cursor: string | null }
  const oldest = Date.parse('2026-11-19T09:00:00Z'), newest = Date.parse('2026-11-20T09:00:00Z')
  vi.setSystemTime(oldest); organize(first, true)
  vi.setSystemTime(newest); organize(second, true); organize(first, true)
  const top = page()
  expect(top.items[0]).toMatchObject({ id: second, archived_at: newest })
  const next = page(top.next_cursor!)
  expect(next.items[0]).toMatchObject({ id: first, archived_at: oldest })
  expect(page(next.next_cursor!).items[0]).toMatchObject({ id: legacy, archived_at: null })
  vi.setSystemTime(newest + 1); organize(first, false); organize(first, true)
  expect(page().items[0]).toMatchObject({ id: first, archived_at: newest + 1 })
  expect(() => page(top.next_cursor!)).toThrow(/Cursor/)
})
it('binds model cursors to their Run and separates host cursors', () => {
  data('one', 'a'); data('two', 'b'); const first = openStorageFixture(store, task.task.id)
  const page = fixtureStorageOperation(store, task.task.id, first, { type: 'list', input: { kind: 'task_data', limit: 1 } }) as any
  expect(() => list('task_data', { cursor: page.next_cursor })).toThrow('Cursor')
  closeStorageFixture(store, task.task.id, first)
  const second = openStorageFixture(store, task.task.id)
  expect(() => fixtureStorageOperation(store, task.task.id, second, { type: 'list', input: { kind: 'task_data', cursor: page.next_cursor } })).toThrow('Cursor')
})
it('reads historical records outside the former 200 window and applies message filtering', () => {
  const insert = db.prepare('INSERT INTO records VALUES (?,?,?,?,?,?)')
  for (let i = 0; i < 501; i++) insert.run('event-' + i, task.task.id, i + 1, i % 2 ? 'message.user' : 'test.event', JSON.stringify({ text: '正文 ' + i }), '2026-01-01T00:00:00.000Z')
  expect(list('event', { limit: 200 }).items).toHaveLength(200)
  expect(list('message').items.every((x: any) => x.kind === 'message.user')).toBe(true)
  expect(read('event', 'event-0').data.payload.text).toBe('正文 0')
  expect(() => read('message', 'event-0')).toThrow('unavailable')
  expect(() => query({ type: 'read', input: { target: { kind: 'event', id: 'event-0' } } }, other.task.id)).toThrow('unavailable')
})
it('round trips long Unicode and escaped single-line JSON without splitting characters', () => {
  const value = '中文😀\\\n"'.repeat(12000); data('long', value)
  let result = read('task_data', 'long'), text = ''; let count = 0
  do {
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(32768)
    expect(result.representation).toContain('application/json'); text += result.data.text; count++
    if (!result.next_cursor) break
    expect(result.next_cursor.length).toBeLessThanOrEqual(200)
    result = read('task_data', 'long', { cursor: result.next_cursor })
  } while (count < 100)
  expect(count).toBeGreaterThan(1); expect(JSON.parse(text).value).toBe(value)
})
it('rejects changed versions and changed mutable content during continuation', () => {
  data('long', '中'.repeat(30000)); const result = read('task_data', 'long')
  db.prepare('UPDATE task_data SET value_json=?,revision=2 WHERE id=?').run('"changed"', 'long')
  expect(() => read('task_data', 'long', { cursor: result.next_cursor })).toThrow('Content changed')
  expect(() => query({ type: 'read', input: { target: { kind: 'task_data', id: 'long', expected_revision: 1 } } })).toThrow('revision changed')
  expect(read('task_data', 'long').data.value).toBe('changed')
})
it('supports inclusive line ranges, rejects invalid bounds and never mixes range with cursor', () => {
  data('lines', 'text'); const whole = read('task_data', 'lines').data
  const expected = JSON.stringify(whole, null, 2).split('\n').slice(1, 3).join('\n') + '\n'
  expect(read('task_data', 'lines', { range: { start_line: 2, end_line: 3 } }).data.text).toBe(expected)
  expect(() => read('task_data', 'lines', { range: { start_line: 3, end_line: 2 } })).toThrow('Start line')
  expect(() => read('task_data', 'lines', { range: { start_line: 100, end_line: 101 } })).toThrow('Start line')
  expect(() => read('task_data', 'lines', { range: { start_line: 1, end_line: 2 }, cursor: 'bad' })).toThrow()
})
it('filters only documented metadata and enforces limits', () => {
  expect(list('task', { filters: { name_query: '查询', status: 'active' } }).items).toHaveLength(1)
  expect(list('task', { filters: { name_query: '不存在' } }).items).toHaveLength(0)
  expect(() => list('task_data', { filters: { status: 'active' } })).toThrow('Filter')
  expect(() => list('event', { filters: { since: 'invalid' } })).toThrow('Filter')
  expect(() => list('event', { limit: 201 })).toThrow()
  expect(list('resource').items).toEqual([])
})
it('queries original successful, rejected and interrupted operations without replay or private bindings', async () => {
  const run = openStorageFixture(store, task.task.id)
  publishStorageFixtureView(store, task.task.id, run, { profile: 'managed-v1', html: '<h1>Fixture</h1>', css: '',
    state: { schema: { type: 'object', properties: {}, additionalProperties: false }, initial: {}, compatibility_version: 'v1' },
    forms: [], behaviors: [], references: [], export: [] })
  const actions = list('action').items; expect(actions).toHaveLength(1)
  const action = read('action', actions[0].id).data
  expect(action.result).toBe('success'); expect(action.source.type).toBe('plugin')
  const insert = db.prepare("INSERT INTO actions (id,task_id,kind,state,source_json,request_json,commit_valid,result,result_json,created_at) VALUES (?,?,'mutation','ended','{\"type\":\"plugin\"}','{}',0,?,?,?)")
  insert.run('denied', task.task.id, 'not_executed', '{"code":"APPROVAL_DENIED"}', '2026-01-02T00:00:00Z')
  insert.run('interrupted', task.task.id, 'cancelled', '{"code":"CANCELLED"}', '2026-01-03T00:00:00Z')
  db.prepare("INSERT INTO approvals VALUES ('approval','denied','deny','revoked','manual','resolved',?,'{}',?)").run('2026-01-04', '{"private":"PRIVATE_BINDING_SENTINEL"}')
  const before = db.prepare('SELECT count(*) n FROM actions').get()
  for (let i = 0; i < 3; i++) expect(read('action', 'denied').data.result_data.code).toBe('APPROVAL_DENIED')
  expect(read('action', 'interrupted').data.result).toBe('cancelled')
  expect(JSON.stringify(read('approval', 'approval'))).not.toContain('PRIVATE_BINDING')
  expect(read('approval', 'approval').data).toMatchObject({ action_state: 'ended', action_result: 'not_executed', result_data: { code: 'APPROVAL_DENIED' } })
  expect(db.prepare('SELECT count(*) n FROM actions').get()).toEqual(before)
  expect(() => query({ type: 'read', input: { target: { kind: 'action', id: 'denied' } } }, other.task.id)).toThrow('unavailable')
})
it('keeps fixed-page results live after insertion without claiming a long-lived snapshot', () => {
  data('one', 'a'); data('two', 'b'); const first = list('task_data', { limit: 1 }); data('three', 'c')
  const next = list('task_data', { cursor: first.next_cursor }); expect(next.consistency).toBe('live'); expect(next.items.map((x: any) => x.id)).toEqual(['two', 'three'])
})
it('pages runs, actions and approvals and detects state changes without a numeric revision', () => {
  const record = db.prepare("INSERT INTO records VALUES (?,?,?,'message.user',?,?)")
  const request = db.prepare("INSERT INTO requests VALUES (?,?,'started','{}',?,?)")
  const run = db.prepare("INSERT INTO harness_runs VALUES (?,?,?,?,?,'harness',?,1,?,?,'completed',NULL,?)")
  const action = db.prepare("INSERT INTO actions (id,task_id,kind,state,source_json,request_json,result_json,commit_valid,created_at) VALUES (?,?,'mutation','ended',?,?,?,0,?)")
  const approval = db.prepare("INSERT INTO approvals VALUES (?,?, 'deny','revoked','manual','resolved','2026-01-04',NULL,'{}')")
  for (let i = 0; i < 201; i++) {
    const time = '2026-01-01T00:00:00.000Z', requestId = 'request-' + i, runId = 'run-' + i, recordId = 'input-' + i, taskId = task.task.id
    record.run(recordId, taskId, i + 1, JSON.stringify({ text: 'Fixture', request_id: requestId }), time)
    request.run(requestId, taskId, JSON.stringify({ binding_version: 1, user_record_id: recordId }), time)
    run.run(runId, taskId, requestId, recordId, requestId, requestId, learningIdentity.id, learningIdentity.version, Date.parse(time))
    action.run('action-' + i, taskId, JSON.stringify({ harness: { run_id: runId, request_id: requestId } }), JSON.stringify({ text: '中'.repeat(20000) }), '{}', time)
    approval.run('approval-' + i, 'action-' + i)
  }
  for (const kind of ['run', 'action', 'approval']) {
    const ids = new Set<string>(); let cursor: string | null = null
    do { const page = list(kind, cursor ? { cursor } : {}); for (const item of page.items) ids.add(item.id); cursor = page.next_cursor } while (cursor)
    expect(ids.size).toBe(201)
  }
  const prior = read('action', 'action-0')
  expect(prior.metadata.state).toBe('ended'); expect(prior.next_cursor).toBeTruthy()
  db.prepare("UPDATE actions SET result='failure' WHERE id='action-0'").run()
  expect(() => read('action', 'action-0', { cursor: prior.next_cursor })).toThrow('Content changed')
})
it('pages the object directory stably and rechecks task visibility after deletion', () => {
  const ids: string[] = []; let cursor: string | null = null
  do { const page = list('object_type', { limit: 2, ...(cursor ? { cursor } : {}) }); ids.push(...page.items.map((x: any) => x.id)); cursor = page.next_cursor } while (cursor)
  expect(ids).toEqual([...new Set(ids)].sort()); expect(ids).toContain('approval')
  data('one', 'a'); data('two', 'b'); const prior = list('task_data', { limit: 1 })
  store.handle({ type: 'task.delete', task_id: task.task.id })
  expect(() => list('task_data', { cursor: prior.next_cursor })).toThrow('not found')
})
it('discovers exact per-operation contracts without returning unrelated write branches', () => {
  const items = list('object_type').items
  const entry = items.find((item: any) => item.id === 'task_data.replace')
  expect(entry.contract_target).toEqual({ kind: 'object_type', id: 'task_data.replace' })
  expect(entry).not.toHaveProperty('input_schema')
  const contract = read(entry.contract_target.kind, entry.contract_target.id).data
  expect(contract.operation).toBe('task_data.replace')
  expect(contract.input_schema.required).toEqual(['id', 'expected_revision', 'value', 'references'])
  expect(JSON.stringify(contract)).not.toMatch(/surface.update|view_op|forms/)
})
it('pages all answers while the snapshot keeps a recent window and true total', async () => {
  const run = openStorageFixture(store, task.task.id)
  publishStorageFixtureView(store, task.task.id, run, { profile: 'managed-v1', css: '',
    html: '<label for="response">Answer</label><textarea id="response"></textarea><button id="submit" type="button">Submit</button>',
    state: { schema: { type: 'object', properties: { response: { type: 'string' } }, required: ['response'], additionalProperties: false }, initial: { response: '' }, compatibility_version: 'form-v1' },
    forms: [{ id: 'reflection', fields: ['/response'] }], behaviors: [{ type: 'input', element_id: 'response', field: '/response', control: 'textarea' }, { type: 'submit', element_id: 'submit', form_id: 'reflection' }],
    references: [], export: [],
  })
  const view = store.snapshot(task.task.id).views[0]!
  store.handle({ type: 'draft.save', task_id: task.task.id, view_id: view.id, view_revision: 1, expected_state_revision: 1, fields: [{ path: '/response', value: '正式答案' }] })
  for (let i = 0; i < 201; i++) store.handle({ type: 'answer.submit', task_id: task.task.id, view_id: view.id, view_revision: 1, expected_state_revision: 2, form_id: 'reflection' })
  const snapshot = store.snapshot(task.task.id)
  expect(snapshot.answer_total).toBe(201); expect(snapshot.answers).toHaveLength(200)
  const ids: string[] = []; let cursor: string | null = null
  do { const page = list('answer', cursor ? { cursor } : {}); ids.push(...page.items.map((x: any) => x.id)); cursor = page.next_cursor } while (cursor)
  expect(new Set(ids).size).toBe(201); expect(read('answer', ids[0]!).data.value.response).toBe('正式答案')
})
it('keeps cursors within the wire limit for long IDs and refuses deleted anchors', () => {
  data('中'.repeat(190), 'first'); data('second', 'second')
  const page = list('task_data', { limit: 1 })
  expect(page.next_cursor.length).toBeLessThanOrEqual(200)
  expect(list('task_data', { cursor: page.next_cursor }).items[0].id).toBe('second')
  db.prepare('DELETE FROM task_data WHERE id=?').run('中'.repeat(190))
  expect(() => list('task_data', { cursor: page.next_cursor })).toThrow('anchor changed')
})

it('locates recent saved messages outside mixed-event windows without reading their payload', () => {
  const insert = db.prepare('INSERT INTO records VALUES (?,?,?,?,?,?)')
  const time = '2026-01-01T00:00:00.000Z', taskId = task.task.id
  db.prepare("INSERT INTO requests VALUES ('request-latest',?,'started','{}','{}',?)").run(taskId, time)
  insert.run('user-latest', taskId, 1, 'message.user', JSON.stringify({ text: 'latest request', request_id: 'request-latest' }), time)
  db.prepare("INSERT INTO harness_runs VALUES ('run-latest',?,'request-latest','user-latest','key','harness','target',1,?,?,'completed',NULL,0)")
    .run(taskId, learningIdentity.id, learningIdentity.version)
  insert.run('reply-latest', taskId, 2, 'harness.answer', JSON.stringify({ text: '中文'.repeat(30000), run_id: 'run-latest', request_id: 'request-latest', reply_to: 'user-latest' }), time)
  db.prepare("INSERT INTO harness_events(run_id,kind,ref_id,created_at) VALUES ('run-latest','delivery.confirmed','reply-latest',0)").run()
  for (let i = 3; i < 450; i++) insert.run('event-latest-' + i, taskId, i, i % 2 ? 'material.imported' : 'test.event', '{}', time)
  expect(store.snapshot(task.task.id).records.some(row => row.id === 'reply-latest')).toBe(false)
  const latest = () => store.handle({ type: 'host.messages.latest', task_id: task.task.id }) as any
  expect(latest()).toEqual({ request: { id: 'user-latest', kind: 'message.user', created_at: time }, reply: { id: 'reply-latest', kind: 'harness.answer', created_at: time } })
  expect(JSON.stringify(latest())).not.toContain('latest request')
  expect(store.handle({ type: 'host.messages.latest', task_id: other.task.id })).toEqual({ request: null, reply: null })
  insert.run('partial-latest', taskId, 450, 'message.assistant.partial', '{"text":"partial"}', time)
  expect(latest().reply.id).toBe('reply-latest')
  expect(() => store.handle({ type: 'host.messages.latest', task_id: task.task.id, extra: true })).toThrow()
  expect(() => store.handle({ type: 'host.messages.latest', task_id: 'missing-task' })).toThrow()
})

it('pages old and new conversation messages independently and reads long originals within their task', () => {
  const task_id = task.task.id, long = '🗒️汉\n\t\0'.repeat(24000)
  const insert = db.prepare('INSERT INTO records VALUES (?,?,?,?,?,?)')
  function append(n: number, text: string, kind = 'message.user') {
    insert.run(`msg-${n}`, task_id, n, kind, JSON.stringify({ text }), '2026-01-01T00:00:00.000Z')
    db.prepare('UPDATE tasks SET next_sequence=? WHERE id=?').run(n + 1, task_id)
  }
  const page = (opts = {}, id = task_id) => store.handle({ type: 'host.messages.page', task_id: id, ...opts }) as TaskMessagePage
  const original = (message_id: string, cursor?: string, id = task_id) => store.handle({ type: 'host.messages.read', task_id: id, message_id, cursor }) as TaskMessageText
  for (let n = 1; n <= 40; n++) append(n, n === 40 ? long : n === 38 ? '' : '\t'.repeat(1024))
  const tail = page()
  expect(tail.items.at(-1)).toMatchObject({ id: 'msg-40', truncated: true })
  expect(long.startsWith(tail.items.at(-1)!.text)).toBe(true)
  expect(original('msg-38')).toEqual({ text: '', next_cursor: null })
  expect(Buffer.byteLength(JSON.stringify(tail))).toBeLessThan(64 * 1024)
  expect(tail.older_cursor).toBeTruthy()
  append(41, 'Tool internals', 'model.tool_result')
  for (let n = 42; n <= 78; n++) append(n, `After ${n}`)
  expect(() => page({ before: tail.older_cursor }, other.task.id)).toThrow(/Cursor/)
  expect(() => page({ after: tail.update_cursor }, other.task.id)).toThrow(/Cursor/)
  expect(() => page({ after: tail.older_cursor })).toThrow(/Cursor/)
  expect(() => original('msg-40', undefined, other.task.id)).toThrow(/Message is unavailable/)
  expect(() => original('msg-41')).toThrow(/Message is unavailable/)

  let chunk = original('msg-40'), combined = chunk.text
  expect(() => original('msg-39', chunk.next_cursor!)).toThrow(/Cursor/)
  while (chunk.next_cursor) {
    chunk = original('msg-40', chunk.next_cursor)
    expect(Buffer.byteLength(chunk.text)).toBeLessThanOrEqual(8192)
    combined += chunk.text
  }
  expect(combined).toBe(long)
  const ids = tail.items.map(item => item.sequence)
  let older = tail.older_cursor
  while (older) {
    const history = page({ before: older })
    ids.unshift(...history.items.map(item => item.sequence)); older = history.older_cursor
  }
  let next = page({ after: tail.update_cursor })
  expect(next.more_updates).toBe(true)
  for (;;) {
    ids.push(...next.items.map(item => item.sequence))
    if (!next.more_updates) break
    next = page({ after: next.update_cursor })
  }
  expect(ids).toEqual(Array.from({ length: 78 }, (_, n) => n + 1).filter(n => n !== 41))
  expect(page({ after: next.update_cursor }).items).toEqual([])
})


it('keeps retired executions out of the workspace while preserving original facts', () => {
  const run = openStorageFixture(store, task.task.id)
  const action = fixtureStorageOperation(store, task.task.id, run, { type: 'write', input: {
    type: 'resource.create', display_name: 'fixture', content: { type: 'text', text: 'fixture' },
  } }) as { operation_id: string }
  closeStorageFixture(store, task.task.id, run)
  expect(() => store.handle({ type: 'host.run.activity', task_id: task.task.id, run_id: run }))
    .toThrow(expect.objectContaining({ code: 'HARNESS_RUN_NOT_FOUND' }))
  expect(() => read('action', action.operation_id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
  expect(db.prepare('SELECT result FROM actions WHERE id=?').get(action.operation_id)).toEqual({ result: 'success' })
  expect(() => query({ type: 'read', input: { target: { kind: 'action', id: action.operation_id } } }, other.task.id)).toThrow()
})

it('does not expose a retired summary through either query route', () => {
  const taskId = task.task.id, insert = db.prepare('INSERT INTO records VALUES (?,?,?,?,?,?)')
  insert.run('legacy-summary', taskId, 9, 'context.summary.installed', JSON.stringify(installedSummary), installedSummary.installed_at)
  expect(list('summary')).toEqual({ items: [], next_cursor: null })
  expect(list('event').items).not.toContainEqual(expect.objectContaining({ id: 'legacy-summary' }))
  for (const kind of ['summary', 'event']) expect(() => read(kind, 'legacy-summary')).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
  expect(db.prepare('SELECT kind FROM records WHERE id=?').pluck().get('legacy-summary')).toBe('context.summary.installed')
})

it('hides retired editing records and candidate Bundles without hiding ordinary resources', () => {
  const taskId = task.task.id, run = openStorageFixture(store, taskId), at = new Date().toISOString()
  const create = (title: string, value: unknown) => fixtureStorageOperation(store, taskId, run, { type: 'write', input: {
    type: 'resource.create', display_name: title, content: { type: 'json', value },
  } }) as { operation_id: string; data: { id: string } }
  const candidate = create('Neutral filename', pageBundle('Retired candidate')), abandoned = create('Another filename', pageBundle('Abandoned assembly'))
  const ordinary = create('Content candidate', { data: 'Ordinary notes' })
  db.prepare(`UPDATE actions SET source_json=json_object('type','worker','owner',json_object('run_id',?)) WHERE id=?`).run(run, abandoned.operation_id)
  const event = db.prepare('INSERT INTO records VALUES (?,?,(SELECT max(sequence)+1 FROM records WHERE task_id=?),?,?,?)')
  event.run('retired-edit', taskId, taskId, 'content.operations.submitted', JSON.stringify({ source: { run_id: run }, bundle_resource_id: candidate.data.id }), at)
  event.run('nested-owner', taskId, taskId, 'fixture.event', JSON.stringify({ source: { run_id: run } }), at)
  event.run('ordinary-event', taskId, taskId, 'fixture.event', '{}', at)
  expect(list('event').items.map((item: { id: string }) => item.id)).toContain('ordinary-event')
  for (const id of ['retired-edit', 'nested-owner']) {
    expect(list('event').items.map((item: { id: string }) => item.id)).not.toContain(id)
    expect(() => read('event', id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
  }
  expect(list('resource').items.map((item: { id: string }) => item.id)).toEqual([ordinary.data.id])
  expect(read('resource', ordinary.data.id).data.content.value).toEqual({ data: 'Ordinary notes' })
  for (const { data: { id } } of [candidate, abandoned]) {
    expect(() => read('resource', id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
    expect(db.prepare('SELECT id FROM resources WHERE id=?').pluck().get(id)).toBe(id)
  }
})

it('installs the derivation lookup on reopen and probes by output ID', () => {
  const taskId = task.task.id
  store.close()
  db.exec('DROP INDEX records_derivation_output')
  store = new RuntimeStore(directory)
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT r.id FROM task_resources t JOIN resources r ON r.id=t.resource_id
    WHERE t.task_id=? AND ${workspaceResourceSql('t.task_id', 'r.id')}`).all(taskId) as { detail: string }[]
  expect(plan.map(step => step.detail)).toContainEqual(expect.stringMatching(/SEARCH derivation USING INDEX records_derivation_output \(task_id=\? AND <expr>=\?\)/))
})

it('only shows and exports plugin pages whose publication belongs to the current workspace', async () => {
  const taskId = task.task.id, run = openStorageFixture(store, taskId), at = new Date().toISOString()
  const publish = (title: string) => {
    const result = publishStorageFixtureView(store, taskId, run, pageBundle(title)) as { action_id: string; views: { view_id: string }[] }
    return { action: result.action_id, view: result.views[0]!.view_id }
  }
  const independent = publish('Independent plugin'), retired = publish('Runner-owned plugin'), nested = publish('Nested plugin')
  db.prepare('UPDATE surfaces SET layout_json=? WHERE id=?').run(JSON.stringify({ slots: [{ id: 'main', groups: [{
    id: 'columns', type: 'responsive_columns', views: [retired.view, independent.view, nested.view], column_weights: [1, 3, 2],
  }] }] }), task.surface.id)
  const imported = fixtureStorageOperation(store, taskId, run, { type: 'write', input: {
    type: 'resource.create', display_name: 'Reference text', content: { type: 'text', text: 'Ordinary reference' },
  } }) as { data: { id: string } }
  db.prepare(`INSERT INTO calls (id,task_id,run_id,parent_call_id,capability_id,state,dispatch,delivery,input_json,limits_json,commit_valid,created_at)
    VALUES ('runner-call',?,?,NULL,'plugin:fixture','ended','sent','delivered','{}','{}',0,?),
           ('nested-call',?,NULL,'runner-call','plugin:fixture','ended','sent','delivered','{}','{}',0,?)`).run(taskId, run, at, taskId, at)
  db.prepare("UPDATE actions SET call_id='runner-call',source_json=json_set(source_json,'$.owner.run_id',?) WHERE id=?").run(run, retired.action)
  db.prepare("UPDATE actions SET call_id='nested-call' WHERE id=?").run(nested.action)
  closeStorageFixture(store, taskId, run)
  store.close()
  // Simulate an existing current-format database from before the index was added.
  db.exec('DROP TRIGGER workspace_page_publication_insert; DROP TRIGGER workspace_page_publication_update; DROP TABLE workspace_page_publications')
  store = new RuntimeStore(directory)

  const checkExport = (view: string) => store.handle({ type: 'export.check', task_id: taskId, view_ids: [view], answer_ids: [] })
  expect(store.snapshot(taskId).views.map(view => view.id)).toEqual([independent.view])
  const layout = store.snapshot(taskId).surface.layout
  expect(layout?.slots[0]?.groups[0]).toMatchObject({ views: [independent.view], column_weights: [3] })
  expect(read('surface', task.surface.id).data.layout).toEqual(layout)
  expect(list('view').items.map((view: { id: string }) => view.id)).toEqual([independent.view])
  expect(checkExport(independent.view)).toMatchObject({ complete: true })
  expect(db.prepare('SELECT count(*) FROM workspace_page_publications WHERE task_id=?').pluck().get(taskId)).toBe(3)
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT ${currentWorkspacePageSql('?', '?', '1')}`).all(taskId, independent.view, taskId, independent.view) as { detail: string }[]
  expect(plan.map(step => step.detail)).toContainEqual(expect.stringMatching(/SEARCH page USING PRIMARY KEY \(task_id=\? AND view_id=\? AND view_revision=\?\)/))
  const currentResource = pageHistory(independent.view)[0]!.bundle_resource_id
  expect(list('resource').items.map((item: { id: string }) => item.id).sort()).toEqual([currentResource, imported.data.id].sort())
  expect(read('resource', currentResource).data.content.value.html).toContain('Independent plugin')
  expect(read('resource', imported.data.id).data.content.text).toBe('Ordinary reference')
  const callback = store as unknown as { pluginProcesses: PluginProcesses; plugins: PluginControl; pluginCalls: PluginCalls;
    interactions: { pluginCallback(identity: { task_id: string; instance_id: string; digest: string; call_id: string }, method: string, params: Record<string, unknown>): Promise<{ base64: string }> } }
  const identity = { task_id: taskId, instance_id: 'plugin-instance', digest: 'fixture', call_id: 'live-plugin-call' }
  const controller = new AbortController()
  vi.spyOn(callback.pluginProcesses, 'live').mockReturnValue(true)
  vi.spyOn(callback.plugins, 'available').mockReturnValue(true)
  vi.spyOn(callback.pluginCalls, 'source').mockReturnValue({ task: taskId, instance: identity.instance_id, digest: identity.digest,
    controller, settled: Promise.resolve(), source: { run_id: null, chain: [], signal: controller.signal, valid() {}, async approve() {}, checkApproval() {} } })
  db.prepare(`INSERT INTO calls (id,task_id,capability_id,state,dispatch,delivery,input_json,limits_json,commit_valid,created_at)
    VALUES (?,?, 'plugin:fixture','executing','sent','pending','{}','{}',1,?)`).run(identity.call_id, taskId, at)
  const readBytes = (resource_id: string) => callback.interactions.pluginCallback(identity, 'resources.read_bytes', { task_id: taskId, resource_id, offset: 0, length: 256 })
  expect(Buffer.from((await readBytes(imported.data.id)).base64, 'base64').toString()).toBe('Ordinary reference')
  const activeRun = openStorageFixture(store, taskId)
  const publishFromResource = (id: string) => fixtureStorageOperation(store, taskId, activeRun, { type: 'write', input: {
    type: 'surface.update', surface_id: task.surface.id, expected_revision: store.snapshot(taskId).surface.revision,
    operations: [{ type: 'view.create', client_ref: 'reuse', slot_id: 'main', bundle: { type: 'resource', resource: { kind: 'resource', id } } }],
  } })
  for (const page of [retired, nested]) {
    const history = pageHistory(page.view)[0]!
    expect(() => read('action', page.action)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
    expect(() => read('view', page.view)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
    expect(() => checkExport(page.view)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
    expect(() => read('resource', history.bundle_resource_id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
    expect(() => readBytes(history.bundle_resource_id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
    await expect(store.handle({ type: 'task.query', task_id: taskId, query: { type: 'read', input: {
      target: { kind: 'resource', id: history.bundle_resource_id }, content: { max_chars: 10 },
    } } })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(() => publishFromResource(history.bundle_resource_id)).toThrow(expect.objectContaining({ code: 'RESOURCE_MISSING' }))
  }
  const inFlight = readBytes(currentResource)
  db.prepare("UPDATE actions SET source_json=json_set(source_json,'$.owner.run_id',?) WHERE id=?").run(run, independent.action)
  await expect(inFlight).rejects.toMatchObject({ code: 'PLUGIN_SOURCE_INVALID' })
  expect(db.prepare('SELECT count(*) FROM views').pluck().get()).toBe(3)
})

it('checks each plugin page revision against its own publisher after restart', async () => {
  const taskId = task.task.id, run = openStorageFixture(store, taskId)
  publishStorageFixtureView(store, taskId, run, pageBundle('Original plugin page'))
  const checkExport = (view: string) => store.handle({ type: 'export.check', task_id: taskId, view_ids: [view], answer_ids: [] })
  const replace = async (title: string) => {
    const { surface, views: [view] } = store.snapshot(taskId)
    const replacing = fixturePluginStorageAction(store, taskId, { type: 'write', input: { type: 'surface.update', surface_id: surface.id,
      expected_revision: surface.revision, operations: [{ type: 'view.replace', view_id: view!.id, expected_view_revision: view!.revision,
        state_transition: { type: 'preserve', expected_state_revision: view!.state_revision, compatibility_version: 'v1' },
        bundle: { type: 'inline', bundle: pageBundle(title) } }],
    } })
    const approval = store.snapshot(taskId).approvals.find(item => item.decision === 'pending')!
    store.handle({ type: 'approval.decide', task_id: taskId, approval_id: approval.id, decision: 'approve' })
    return await replacing as { action_id: string }
  }
  const view = store.snapshot(taskId).views[0]!.id
  await replace('Authorized replacement')
  expect(read('view', view).data.revision).toBe(2)
  expect(checkExport(view)).toMatchObject({ complete: true })
  const retired = await replace('Retired Runner replacement')
  db.prepare("UPDATE actions SET source_json=json_set(source_json,'$.owner.run_id',?) WHERE id=?").run(run, retired.action_id)
  closeStorageFixture(store, taskId, run)
  store.close(); store = new RuntimeStore(directory)

  const [original, authorized, hidden] = pageHistory(view)
  expect(store.snapshot(taskId).views).toEqual([])
  expect(list('view').items).toEqual([])
  expect(() => read('view', view)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
  expect(() => checkExport(view)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
  expect(list('view_history').items.map((item: { revision: number }) => item.revision)).toEqual([1, 2])
  expect(read('view_history', original!.id).data.revision).toBe(1)
  expect(read('resource', authorized!.bundle_resource_id).data.content.value.html).toContain('Authorized replacement')
  expect(() => read('view_history', hidden!.id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
  expect(() => read('resource', hidden!.bundle_resource_id)).toThrow(expect.objectContaining({ code: 'NOT_FOUND' }))
})

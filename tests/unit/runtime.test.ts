import { closeStorageFixture, fixtureStorageOperation, openStorageFixture } from '../helpers/business-fixture'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { SubmissionFixtureStore as RuntimeStore } from '../helpers/submission-store'
import type { Snapshot } from '../../src/shared/types'
const paths: string[] = [], stores: RuntimeStore[] = []
function open(path = mkdtempSync(join(tmpdir(), 'pliuna-test-'))) { if (!paths.includes(path)) paths.push(path); const store = new RuntimeStore(path); stores.push(store); return { path, store } }
function task(store: RuntimeStore) { return store.handle({ type: 'task.create', title: '核心链路' }) as Snapshot }
async function surface(store: RuntimeStore, taskId: string) {
  const source = openStorageFixture(store, taskId), { surface } = store.snapshot(taskId)
  const bundle = { profile: 'managed-v1', html: '<label for="response">Answer</label><input id="response"><button id="send" type="button">Send</button>', css: '',
    state: { schema: { type: 'object', properties: { response: { type: 'string', minLength: 1 } }, required: ['response'], additionalProperties: false }, initial: { response: '' }, compatibility_version: 'reflection' },
    forms: [{ id: 'reflection', fields: ['/response'] }], behaviors: [{ type: 'input', element_id: 'response', field: '/response', control: 'text' }, { type: 'submit', element_id: 'send', form_id: 'reflection' }], references: [], export: [] }
  try { fixtureStorageOperation(store, taskId, source, { type: 'write', input: { type: 'surface.update', surface_id: surface.id, expected_revision: surface.revision,
    operations: [{ type: 'view.create', client_ref: 'fixture', slot_id: 'main', bundle: { type: 'inline', bundle } }] } }) }
  finally { closeStorageFixture(store, taskId, source) }
  return store.snapshot(taskId)
}
afterEach(() => { for (const s of stores.splice(0)) { try { s.close() } catch {} }; for (const p of paths.splice(0)) rmSync(p, { recursive: true, force: true }); vi.useRealTimers() })
describe('runtime persistence and transaction invariants', () => {
  it('rejects missing and stale submission identities before resolving business IDs', () => {
    const { store } = open(), task_id = randomUUID(), request_key = randomUUID(), intent_key = randomUUID()
    const question = { document_id: 'missing-document', block_id: 'missing-block', question_revision: 1 }
    const calls = [
      { type: 'request.submit', task_id, request_key, model_config_id: 'missing-model', text: 'study', resource_ids: [], import_ids: [] },
      { type: 'host.learning.practice', action: 'submit', task_id, question, request_key, intent_key, response: { text: 'answer' } },
      { type: 'host.learning.practice', action: 'receipt', task_id, question, intent_key },
      { type: 'host.learning.request', task_id, request_key },
      { type: 'host.learning.request.abandon', task_id, request_key },
      { type: 'answer.submit', protocol: 'managed-answer/v2', task_id, request_key, intent_key, view_id: randomUUID(), view_revision: 1, expected_state_revision: 1, form_id: 'response' },
      { type: 'answer.status', protocol: 'managed-answer/v2', task_id, request_key },
    ]
    for (const call of calls) {
      expect(() => store.handleWire(call)).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
      expect(() => store.handleWire({ ...call, expected_epoch: randomUUID() })).toThrow(expect.objectContaining({ code: 'WORKSPACE_CHANGED' }))
      const { intent_key: intent, request_key: key, ...noKey } = call
      expect(() => store.handleWire({ ...noKey, expected_epoch: store.epoch })).toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
    }
  })
  it('bounds desktop data metadata and reads omitted objects only by task and exact revision', () => {
    const { store, path } = open(), t = task(store), other = task(store)
    const db = new Database(join(path, 'pliuna.sqlite'))
    const insert = db.prepare('INSERT INTO task_data (id,task_id,revision,schema_json,value_json,references_json) VALUES (?,?,1,?,?,?)')
    for (let i = 0; i < 201; i++) insert.run(`data-${i}`, t.task.id, '{"type":"string"}', JSON.stringify(`value-${i}`), '[]')
    db.close()
    const data = store.snapshot(t.task.id).task_data
    expect(data.total).toBe(201); expect(data.items).toHaveLength(200)
    expect(data.items[0]!.id).toBe('data-200')
    expect(data.items.some(x => x.id === 'data-0')).toBe(false)
    expect(store.handle({ type: 'task.data.read', task_id: t.task.id, id: 'data-0', expected_revision: 1 })).toMatchObject({ value: 'value-0', revision: 1 })
    expect(store.snapshot(other.task.id).task_data).toEqual({ items: [], total: 0 })
    store.handle({ type: 'task.delete', task_id: t.task.id })
    expect(() => store.handle({ type: 'task.data.read', task_id: t.task.id, id: 'data-0', expected_revision: 1 })).toThrow('not found')
  })
  it('creates isolated tasks and rejects unknown IPC fields', () => {
    const { store } = open(); const t = task(store)
    expect(store.snapshot(t.task.id).views).toEqual([])
    expect(() => store.handle({ type: 'task.snapshot', task_id: t.task.id, sql: 'SELECT *' })).toThrow()
    expect(() => store.handle({ type: 'task.snapshot', task_id: 'unknown' })).toThrow()
  })
  it('publishes bundle, saves raw draft, and commits identical answers independently', async () => {
    vi.useFakeTimers(); const { store } = open(), t = task(store), s = await surface(store, t.task.id), v = s.views[0]!
    expect(store.handle({ type: 'operation.list', task_id: t.task.id, limit: 10 })).toMatchObject([{ result: 'success', state: 'ended' }])
    const save = { type: 'draft.save', task_id: t.task.id, view_id: v.id, view_revision: 1, expected_state_revision: 1, fields: [{ path: '/response', value: '我的回答' }] }
    expect(store.handle(save)).toEqual({ state_revision: 2 })
    expect(() => store.handle(save)).toThrow('Content or draft changed')
    const submit = { type: 'answer.submit', task_id: t.task.id, view_id: v.id, view_revision: 1, expected_state_revision: 2, form_id: 'reflection' }
    const a = store.handle(submit), b = store.handle(submit)
    expect(a).not.toEqual(b)
    const snapshot = store.snapshot(t.task.id)
    expect(snapshot.answers).toHaveLength(2)
    expect(snapshot.records.filter(r => r.kind === 'answer.submitted')).toHaveLength(2)
    expect(snapshot.answers[0]!.value).toEqual({ response: '我的回答' })
  })
  it('rejects cross-task draft access and undeclared edits', async () => {
    vi.useFakeTimers(); const { store } = open(), t = task(store), other = task(store), s = await surface(store, t.task.id), v = s.views[0]!
    const save = { type: 'draft.save', task_id: other.task.id, view_id: v.id, view_revision: 1, expected_state_revision: 1, fields: [{ path: '/response', value: 'bad' }] }
    expect(() => store.handle(save)).toThrow('not found')
    expect(() => store.handle({ ...save, task_id: t.task.id, fields: [{ path: '/prompt', value: 'overwrite' }] })).toThrow('Unknown fixed field: /prompt')
  })
  it('invalid formal answers do not create answers or events', async () => {
    vi.useFakeTimers(); const { store } = open(), t = task(store), s = await surface(store, t.task.id), v = s.views[0]!
    expect(() => store.handle({ type: 'answer.submit', task_id: t.task.id, view_id: v.id, view_revision: 1, expected_state_revision: 1, form_id: 'reflection' })).toThrow()
    expect(store.snapshot(t.task.id).answers).toHaveLength(0)
    expect(store.snapshot(t.task.id).records.some(r => r.kind === 'answer.submitted')).toBe(false)
  })
  it('keeps draft input while stopped and allows submission only after resuming', async () => {
    vi.useFakeTimers(); const { store } = open(), t = task(store), s = await surface(store, t.task.id), v = s.views[0]!
    store.handle({ type: 'task.stop', task_id: t.task.id })
    store.handle({ type: 'draft.save', task_id: t.task.id, view_id: v.id, view_revision: 1, expected_state_revision: 1, fields: [{ path: '/response', value: 'stopped answer' }] })
    const answer = { type: 'answer.submit', task_id: t.task.id, view_id: v.id, view_revision: 1, expected_state_revision: 2, form_id: 'reflection' }
    expect(() => store.handle(answer)).toThrow(expect.objectContaining({ code: 'REQUEST_TASK_INACTIVE' }))
    expect(() => store.handle({ type: 'request.submit', task_id: t.task.id, text: 'again', model_config_id: 'fixture', resource_ids: [], import_ids: [] })).toThrow(expect.objectContaining({ code: 'REQUEST_TASK_INACTIVE' }))
    expect(store.snapshot(t.task.id).answers).toHaveLength(0)
    store.handle({ type: 'task.resume', task_id: t.task.id })
    store.handle(answer)
    expect(store.snapshot(t.task.id).answers).toHaveLength(1)
    expect(store.snapshot(t.task.id).runs).toHaveLength(0)
  })
  it('restarts with data only and marks unfinished Runs interrupted', async () => {
    vi.useFakeTimers(); const { store, path } = open(), t = task(store)
    await surface(store, t.task.id)
    const unfinished = openStorageFixture(store, t.task.id)
    const epoch = store.epoch; store.close(); stores.splice(stores.indexOf(store), 1)
    const next = open(path).store
    expect(next.epoch).not.toBe(epoch)
    expect(next.snapshot(t.task.id).runs).toEqual([])
    const restored = new Database(join(path, 'pliuna.sqlite'))
    expect(restored.prepare('SELECT state, primary_reason FROM runs WHERE id=?').get(unfinished)).toEqual({ state: 'interrupted', primary_reason: 'runtime_restart' })
    restored.close()
    await vi.advanceTimersByTimeAsync(500)
    expect(next.snapshot(t.task.id).views).toHaveLength(1)
  })
  it('rolls back answer and event together on database failure', async () => {
    vi.useFakeTimers(); const { store, path } = open(), t = task(store), s = await surface(store, t.task.id), v = s.views[0]!
    store.handle({ type: 'draft.save', task_id: t.task.id, view_id: v.id, view_revision: 1, expected_state_revision: 1, fields: [{ path: '/response', value: 'answer' }] })
    const db = new Database(join(path, 'pliuna.sqlite'))
    db.exec("CREATE TRIGGER fail_answer BEFORE INSERT ON answers BEGIN SELECT RAISE(ABORT,'injected'); END")
    expect(() => store.handle({ type: 'answer.submit', task_id: t.task.id, view_id: v.id, view_revision: 1, expected_state_revision: 2, form_id: 'reflection' })).toThrow('injected')
    expect(store.snapshot(t.task.id).records.some(r => r.kind === 'answer.submitted')).toBe(false)
    db.close()
  })
  it('publication database failure keeps old surface and traces orphaned files', async () => {
    vi.useFakeTimers(); const { store, path } = open(), t = task(store)
    const db = new Database(join(path, 'pliuna.sqlite'))
    db.exec("CREATE TRIGGER fail_view BEFORE INSERT ON views BEGIN SELECT RAISE(ABORT,'injected view failure'); END")
    await expect(surface(store, t.task.id)).rejects.toThrow()
    expect(store.snapshot(t.task.id).views).toHaveLength(0)
    expect(store.snapshot(t.task.id).surface.revision).toBe(1)
    expect(store.handle({ type: 'operation.list', task_id: t.task.id, limit: 10 })).toMatchObject([{ result: 'not_executed' }])
    expect(db.prepare('SELECT state FROM staging').all()).toEqual([{ state: 'invalid' }])
    expect(db.prepare('SELECT count(*) AS count FROM resources').get()).toEqual({ count: 0 })
    db.close()
  })
  it('detects corrupted immutable bundle instead of rendering altered content', async () => {
    vi.useFakeTimers(); const { store, path } = open(), t = task(store)
    await surface(store, t.task.id)
    const db = new Database(join(path, 'pliuna.sqlite'))
    const resource = db.prepare('SELECT storage_key FROM resources').get() as { storage_key: string }
    writeFileSync(join(path, 'resources', resource.storage_key), 'corrupted')
    expect(() => store.snapshot(t.task.id)).toThrow(expect.objectContaining({ code: 'RESOURCE_CORRUPT' }))
    db.close()
  })
  it('deletes a task and never restores it on restart', async () => {
    vi.useFakeTimers(); const { store, path } = open(), t = task(store); await surface(store, t.task.id)
    store.handle({ type: 'task.delete', task_id: t.task.id })
    expect(store.tasks()).toHaveLength(0)
    expect(() => store.snapshot(t.task.id)).toThrow()
    store.close(); stores.splice(stores.indexOf(store), 1)
    expect(open(path).store.tasks()).toHaveLength(0)
  })
})

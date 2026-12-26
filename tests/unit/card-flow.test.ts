import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { RuntimeStore } from '../../src/runtime/store'
import { runtimeFeatures } from '../../src/runtime/features'
import { recordMistake } from '../../src/runtime/learning/mistakes'
import { reportFlow, seedFlow } from '../helpers/card-flow-load'
import { upgradeCandidate } from '../../src/runtime/storage/schema-upgrade'
import type { HostCapabilities } from '../../src/shared/types'
import { ratings, type Flashcard, type Rating } from '../../src/shared/cards'
import type { FlowRate, FlowRateResult, FlowSnapshot, FlowStatus } from '../../src/shared/card-flow'
import { algorithm, scheduleNext } from '../../src/runtime/learning/scheduler'
import { taskReviewMetrics } from '../../src/runtime/learning/review-metrics'

const type = 'host.learning.card_flow'
const roots: string[] = [], stores = new Set<RuntimeStore>(), connections: Database.Database[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores) store.close()
  stores.clear()
  for (const connection of connections.splice(0)) if (connection.open) connection.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-card-flow-'))
  roots.push(root)
  return root
}
function database(root: string) {
  const db = new Database(join(root, 'pliuna.sqlite'), { fileMustExist: true })
  connections.push(db)
  return db
}
function fixture(root = workspace(), readOnly = false) {
  const features = runtimeFeatures(readOnly ? { PLIUNA_CARD_FLOW: 'readonly' } : {}, root)
  const store = new RuntimeStore(root, undefined, features)
  stores.add(store)
  const host = store.handle({ type: 'host.capabilities' }) as HostCapabilities
  const key = () => ({ workspace_generation: host.workspace_generation, expected_epoch: host.runtime_epoch, operation_key: crypto.randomUUID() })
  const create = (task_id: string, front: string) => (store.handle({ type: 'host.learning.card', action: 'create', task_id, front, back: '答案', ...key() }) as { card: Flashcard }).card
  const open = (intent = {}) => store.handle({ type, action: 'open', ...key(), ...intent }) as FlowSnapshot
  const status = (scope?: string) => store.handle({ type, action: 'status', ...(scope ? { scope } : {}) }) as FlowStatus
  const request = (snapshot: FlowSnapshot, rating: Rating): FlowRate & { type: string } => {
    const current = snapshot.current!
    return { type, action: 'rate', ...key(), item_id: current.item_id, card_id: current.card_id, task_id: current.card.task_id,
      expected_revision: current.revision, expected_flow_revision: snapshot.flow_revision, rating, elapsed_ms: 0, active_ranges: [] }
  }
  const rate = (snapshot: FlowSnapshot, rating: Rating) => store.handle(request(snapshot, rating)) as FlowRateResult
  const undo = (snapshot: FlowSnapshot) => store.handle({ type, action: 'undo', ...key(), event_id: snapshot.undo_event_id, expected_flow_revision: snapshot.flow_revision }) as FlowSnapshot
  const close = () => { store.close(); stores.delete(store) }
  return { root, store, key, host, create, open, status, close, request, rate, undo }
}

it.each(ratings)('F15: undo formal rating %i after restart restores one ticket, quota, history and mistakes', rating => {
  const session = fixture()
  const task_id = session.store.create('撤销').task.id
  const first = session.create(task_id, '原题')
  session.create(task_id, '下一题')
  const start = session.open(), result = session.rate(start, rating)
  session.close()
  const { open, key, store, rate, undo } = fixture(session.root)
  const next = open()
  expect(next.undo_event_id).toBe(result.event_id)
  const command = { type, action: 'undo', ...key(), event_id: result.event_id, expected_flow_revision: next.flow_revision }
  const restored = store.handle(command) as FlowSnapshot
  expect(restored).toMatchObject({ flow_revision: next.flow_revision + 1, current: { card_id: first.id, revision: 3, restored: true, card: { state: 'new' } }, stats: { answers: 0, first_seen: 0, studied: 0 } })
  expect(restored.current?.item_id).not.toBe(start.current?.item_id)
  expect(restored.undo_event_id).toBeUndefined()
  expect(store.handle(command)).toEqual(restored)
  expect(() => undo(next)).toThrow(/刷新/)
  expect(() => rate(next, 1)).toThrow(/刷新/)
  expect(store.handle({ type, action: 'get', resolve_item_id: start.current!.item_id })).toMatchObject({ resolved: 'reverted' })
  expect(store.handle({ type: 'host.learning.review', action: 'history', task_id, card_id: first.id })).toMatchObject({ items: [] })
  expect(store.handle({ type: 'host.learning.mistake', action: 'list', scope: 'global' })).toMatchObject({ items: [] })
  expect(rate(restored, 4).snapshot.current?.card.front).toBe('下一题')
})

it('F15: undo extra and reinforcement restores plans and the pre-existing mastered mistake without overwriting later edits', () => {
  const { store, key, open, create, rate, undo } = fixture()
  const task_id = store.create('短期').task.id
  const card = create(task_id, '测试')
  create(task_id, '间隔')
  const first = rate(open(), 1).snapshot
  const list = () => (store.handle({ type: 'host.learning.mistake', action: 'list', scope: 'global' }) as { items: { id: string; revision: number }[] }).items
  const mark = () => {
    const item = list()[0]!
    store.handle({ type: 'host.learning.mistake', action: 'master', task_id, id: item.id, expected_revision: item.revision, ...key() })
  }
  mark()
  expect(() => undo(first)).toThrow(/刷新/)
  expect(open().undo_event_id).toBeUndefined()
  const drill = rate(first, 4).snapshot
  expect(drill.current?.kind).toBe('reinforcement')
  const failed = rate(drill, 1).snapshot
  expect(list()).toMatchObject([{ count: 2 }])
  const restored = undo(failed)
  expect(restored.current).toMatchObject({ card_id: card.id, kind: 'reinforcement', revision: 2 })
  expect(list()).toEqual([])
  expect(store.handle({ type: 'host.learning.mistake', action: 'list', scope: 'global', state: 'mastered' })).toMatchObject({ items: [{ count: 1, revision: 4 }] })
  const done = rate(restored, 3).snapshot
  const extra = open({ intent: 'extra', expected_flow_revision: done.flow_revision })
  expect(extra.undo_event_id).toBeUndefined()
  const last = rate(extra, 3).snapshot
  const end = rate(last, 4).snapshot
  expect(end.extra_available).toBe(2)
  const retry = undo(end)
  expect(retry.current).toMatchObject({ kind: 'extra', card_id: last.current!.card_id })
  expect(rate(retry, 4).snapshot.extra_available).toBe(2)
})

it('F16: checkpoints persist across restart, never inflate across windows or advance the revision', () => {
  let now = Date.parse('2026-01-01T08:00:00Z')
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const session = fixture()
  session.create(session.store.create('计时').task.id, 'A')
  const initial = session.open(), item_id = initial.current!.item_id
  now += 3000
  const checkpoint = (end: number) => session.store.handle({ type, action: 'checkpoint', item_id, ...session.key(), elapsed_ms: end, active_ranges: [{ start: 0, end }] })
  expect(checkpoint(2500)).toMatchObject({ elapsed_ms: 2500 })
  expect(checkpoint(1000)).toMatchObject({ elapsed_ms: 2500 })
  expect(() => checkpoint(3001)).toThrow()
  session.close()
  const { open, store, key, rate, undo } = fixture(session.root)
  const resumed = open()
  expect(resumed).toMatchObject({ flow_revision: initial.flow_revision, current: { item_id, checkpoint: { elapsed_ms: 2500 } } })
  const next = rate(resumed, 3).snapshot
  expect(next.stats.active_ms).toBe(2500)
  expect(() => store.handle({ type, action: 'checkpoint', item_id, ...key(), elapsed_ms: 0, active_ranges: [] })).toThrow(/刷新/)
  expect(undo(next).stats.active_ms).toBe(0)
})

it('F17/F18: counts distinct cards, drills and task-local recall from effective ratings only', () => {
  const { store, create, open, rate, status, root, undo } = fixture()
  const first = store.create('A').task.id, second = store.create('B').task.id
  create(first, 'A')
  create(second, 'B')
  const drill = rate(rate(open(), 1).snapshot, 4).snapshot
  expect(drill).toMatchObject({ learnable: 1, current: { kind: 'reinforcement' } })
  const completed = rate(drill, 3).snapshot
  expect(completed.stats).toMatchObject({ studied: 2, answers: 3, formal: 2, reinforcement: 1, forgotten: 1, formal_recall: .5, first_recall: .5 })
  const db = database(root)
  expect(taskReviewMetrics(db, first)).toMatchObject({ formal: 1, reinforcement: 1, forgotten: 1, formal_recall: 0 })
  expect(taskReviewMetrics(db, second)).toMatchObject({ formal: 1, reinforcement: 0, forgotten: 0, formal_recall: 1 })
  expect(undo(completed).stats).toMatchObject({ studied: 2, answers: 2, reinforcement: 0, streak: 1 })
  expect(status(first).stats).toMatchObject({ studied: 1, answers: 1, reinforcement: 0 })
  expect(taskReviewMetrics(db, first).reinforcement).toBe(0)
})

it('F17: undo removes first mastery and only the non-overlapping flashcard time from the calendar', () => {
  let now = Date.parse('2026-01-01T08:00:00Z')
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { store, create, open, rate, request, root, undo, host } = fixture()
  const task = store.create('日历').task.id
  create(task, 'A')
  const first = rate(open(), 4)
  now = first.formal!.due_at
  const next = request(open(), 4)
  const db = database(root)
  db.prepare('INSERT INTO study_sessions VALUES (?,?,?,?,1,?,1)').run('reading', task, host.runtime_epoch, 'reading', now + 3000)
  db.prepare('INSERT INTO study_intervals VALUES (?,1,?,?)').run('reading', now + 1000, now + 3000)
  now += 3000
  const result = store.handle({ ...next, elapsed_ms: 2000, active_ranges: [{ start: 0, end: 2000 }] }) as FlowRateResult
  const date = new Date(now).toISOString().slice(0, 10)
  const calendar = () => store.handle({ type: 'host.learning.activity', scope: 'global', timezone: 'UTC', from_date: date, to_date: date })
  expect(result.formal?.mastered).toBe(true)
  expect(result.snapshot.stats.active_ms).toBe(3000)
  expect(calendar()).toMatchObject({ days: [{ active_ms: 3000, ratings: 1, mastered: 1 }] })
  const restored = undo(result.snapshot)
  expect(restored.current?.card.mastered).toBe(false)
  expect(restored.stats.active_ms).toBe(2000)
  expect(calendar()).toMatchObject({ days: [{ active_ms: 2000, ratings: 0, mastered: 0 }] })
})

it('F15/F19: rejects linked mistakes and rolls back an interrupted undo including all projections', () => {
  const { store, create, open, rate, root, undo } = fixture()
  const task = store.create('原子性').task.id
  create(task, 'A')
  const linked = create(task, 'B')
  const next = rate(open(), 1).snapshot
  const db = database(root)
  db.exec(`CREATE TRIGGER fail_undo BEFORE DELETE ON study_card_flow_undo BEGIN SELECT RAISE(ABORT,'injected'); END`)
  expect(() => undo(next)).toThrow(/injected/)
  db.exec('DROP TRIGGER fail_undo')
  expect(open()).toMatchObject({ flow_revision: next.flow_revision, undo_event_id: next.undo_event_id, stats: { forgotten: 1, first_seen: 1 } })
  expect(db.prepare('SELECT count(*) FROM study_card_reinforcement').pluck().get()).toBe(1)
  db.prepare('INSERT INTO study_mistake_cards SELECT ?,id,revision FROM study_mistakes').run(linked.id)
  expect(() => undo(next)).toThrow(/刷新/)
  expect(open().undo_event_id).toBeUndefined()
  expect(db.prepare('SELECT count(*) FROM study_mistake_events').pluck().get()).toBe(1)
  expect(store.handle({ type: 'task.delete', task_id: task })).toMatchObject({ deleted: true })
  expect(open()).toMatchObject({ state: 'empty', stats: { answers: 0 } })
  expect(db.prepare('SELECT current,suspended,last_card_id,undo_event_id FROM study_card_flow').get()).toEqual({ current: null, suspended: null, last_card_id: null, undo_event_id: null })
  expect(db.pragma('foreign_key_check')).toEqual([])
})

it('F19: restoration keeps the original undo and checkpoint but fences previous workspace submissions', async () => {
  const { store, create, open, rate, request, key } = fixture()
  const task = store.create('还原点').task.id
  create(task, 'A'); create(task, 'B')
  const next = rate(open(), 1).snapshot
  const stale = request(next, 4)
  const begin = () => (store.handle({ type: 'maintenance.begin' }) as { reservation: { token: string } }).reservation.token
  await new Promise(resolve => setTimeout(resolve, 5))
  store.handle({ type, action: 'checkpoint', ...key(), item_id: next.current!.item_id, elapsed_ms: 1, active_ranges: [{ start: 0, end: 1 }] })
  const { active } = await store.handle({ type: 'maintenance.create', token: begin(), inputs_saved: true, replace_id: null }) as { active: { id: string; database_sha256: string } }
  rate(next, 3)
  await store.handle({ type: 'maintenance.restore', token: begin(), point_id: active.id, database_sha256: active.database_sha256, inputs_saved: true, confirm_replace_newer_data: true })
  expect(() => store.handle(stale)).toThrow()
  const host = store.handle({ type: 'host.capabilities' }) as HostCapabilities
  expect(store.handle({ type, action: 'get' })).toMatchObject({ undo_event_id: next.undo_event_id, stats: { answers: 1 }, current: { checkpoint: { elapsed_ms: 1 } } })
  expect(store.handle({ type, action: 'undo', expected_flow_revision: next.flow_revision, event_id: next.undo_event_id,
    operation_key: crypto.randomUUID(), workspace_generation: host.workspace_generation, expected_epoch: host.runtime_epoch })).toMatchObject({ stats: { answers: 0 } })
})

it('M5: defaults to flow and survives a read-only maintenance restart without losing history', () => {
  const session = fixture()
  expect(session.host.features).toContainEqual({ id: type, available: true })
  const task_id = session.store.create('回退演练').task.id
  const card = session.create(task_id, '待恢复')
  const result = session.rate(session.open(), 1)
  session.close()
  const maintenance = fixture(session.root, true)
  expect(maintenance.host.features).toContainEqual({ id: type, available: true, reason: 'READ_ONLY' })
  expect(maintenance.open).toThrow(/只读/)
  expect(() => maintenance.create(task_id, '禁止写入')).toThrow(/只读/)
  expect(() => maintenance.undo(result.snapshot)).toThrow(/只读/)
  expect(maintenance.store.handle({ type: 'host.learning.review', action: 'history', task_id, card_id: card.id })).toMatchObject({ items: [{ rating: 1 }] })
  maintenance.close()
  const resumed = fixture(session.root)
  expect(resumed.status().stats.answers).toBe(1)
  expect(resumed.undo(result.snapshot).current?.card.state).toBe('new')
})

function legacyRound(root: string, scope: string, cards: Flashcard[], forgotten = false) {
  const db = database(root), round_id = crypto.randomUUID(), at = Date.now()
  const pending = cards.map(card => ({ id: card.id, item_id: crypto.randomUUID(), reps: 0 }))
  const item_id = pending[0]!.item_id
  db.transaction(() => {
    db.prepare('INSERT INTO study_rounds VALUES (?,?,?,1,?,?)').run(round_id, scope, JSON.stringify(forgotten ? [] : pending), Number(forgotten), at)
    if (!forgotten) return
    const card = cards[0]!
    const before = db.prepare('SELECT schedule FROM study_cards WHERE id=?').pluck().get(card.id) as string
    const result = scheduleNext(before, 1, at)
    db.prepare('UPDATE study_cards SET schedule=?,revision=2,rating=1 WHERE id=?').run(result.after, card.id)
    db.prepare('INSERT INTO study_ratings VALUES (?,?,?,?,0,1,?,?,?,1,0,1,?)').run(item_id, round_id, card.id, at, algorithm, before, result.after, result.due_at)
    recordMistake(db, card.task_id, { card_id: card.id }, { attempt_id: item_id, at, prompt: card.front, response: '忘了', correct: card.back })
  })()
  db.close()
  return { round_id, item_id }
}

it.runIf(process.env.PLIUNA_FLOW_LOAD === '1')('M5: measures fresh issue and rating with mixed scheduling history', () => {
  const session = fixture()
  session.create(session.store.create('压测').task.id, '首张')
  const db = database(session.root)
  seedFlow(db)
  const queries = vi.spyOn(Database.prototype, 'prepare')
  session.status()
  const statements = queries.mock.calls.map(([sql]) => sql).filter(sql => sql.includes('flow_card_candidates') || sql.includes('rated.elapsed_ms'))
  queries.mockRestore()
  expect(statements).toHaveLength(2)
  for (const sql of statements) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split('?').length - 1).fill(null)) as { detail: string }[]
    console.log(plan.map(row => row.detail))
  }
  const reset = db.prepare('UPDATE study_card_flow SET current=NULL WHERE id=1')
  const opens: number[] = [], rates: number[] = []
  for (let index = 0; index < 550; index++) {
    reset.run()
    const start = performance.now()
    const ticket = session.open()
    const issued = performance.now()
    const result = session.rate(ticket, ratings[index % 4]!)
    rates.push(performance.now() - issued)
    opens.push(issued - start)
    expect(result.snapshot.state).toBe('ready')
  }
  expect(reportFlow('open', opens)).toBeLessThanOrEqual(300)
  expect(reportFlow('rate', rates)).toBeLessThanOrEqual(100)
}, 180000)

function removeExtension(db: Database.Database) {
  db.exec(`DROP VIEW study_effective_ratings; DROP INDEX flow_card_candidates;
    DROP TABLE study_card_extra_seen; DROP TABLE study_card_flow_undo; DROP TABLE study_card_reinforcement;
    DROP TABLE study_card_flow_events; DROP TABLE study_card_flow`)
}

it('M0: rejects partial upgrades and keeps empty legacy workspaces capped across repeated upgrades', () => {
  const { root, close } = fixture()
  close()
  const db = database(root)
  expect(db.prepare('SELECT default_policy FROM study_card_flow').pluck().get()).toBe('unlimited')
  removeExtension(db)
  db.exec('CREATE TABLE flow_card_candidates(broken INTEGER)')
  expect(() => upgradeCandidate(db)).toThrow(/flow_card_candidates/)
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='study_card_flow'").get()).toBeUndefined()
  db.exec('DROP TABLE flow_card_candidates')
  upgradeCandidate(db); upgradeCandidate(db)
  expect(db.prepare('SELECT default_policy FROM study_card_flow').all()).toEqual([{ default_policy: 'limit' }])
  expect(db.pragma('foreign_key_check')).toEqual([])
})

it('M0/M1: preserves two task rounds, ratings, mistakes, schedules and a global allowance across migration and midnight', () => {
  let time = Date.parse('2026-01-01T15:59:30Z')
  vi.spyOn(Date, 'now').mockImplementation(() => time)
  const { store, root, close, key, create } = fixture()
  const first = store.create('任务一').task.id, second = store.create('任务二').task.id
  const problem = create(first, '第一张')
  const other = create(second, '第二张')
  legacyRound(root, 'global', [problem, other])
  legacyRound(root, second, [other])
  legacyRound(root, first, [problem], true)
  store.handle({ type: 'host.learning.preferences', action: 'save', expected_revision: 0, patch: { timezone: 'Asia/Shanghai', new_cards_limit: 1 }, ...key() })
  close()
  const db = database(root)
  removeExtension(db)
  db.exec(`UPDATE study_settings SET preferences=json_remove(preferences,'$.new_cards_policy')`)
  const tables = ['study_cards', 'study_ratings', 'study_rounds', 'study_settings', 'study_mistakes', 'study_mistake_events']
  const before = () => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
  const expected = before()
  upgradeCandidate(db); upgradeCandidate(db)
  expect(before()).toEqual(expected)
  expect(db.prepare('SELECT source,kind,rating FROM study_effective_ratings').all()).toEqual([{ source: 'legacy', kind: 'formal', rating: 1 }])
  db.close()
  const preview = fixture(root)
  expect(preview.status(second)).toMatchObject({ counts: { fresh: 0 }, deferred_new: 1, stats: { first_seen: 0 } })
  expect(preview.open()).toMatchObject({ state: 'waiting', reason: 'limit', wake_at: time + 30000 })
  const normal = preview.open({ intent: 'retry', expected_flow_revision: 0, task_id: first, card_id: problem.id })
  expect(normal.current).toMatchObject({ kind: 'extra', origin: 'retry', intervals: null })
  time += 30000
  expect(preview.status()).toMatchObject({ stats: { first_seen: 0 }, counts: { fresh: 1 } })
  expect(preview.open().current?.item_id).toBe(normal.current!.item_id)
  preview.close()
  const reopened = database(root)
  expect(reopened.prepare('SELECT count(*) FROM study_ratings').pluck().get()).toBe(1)
  expect(reopened.prepare('SELECT count(*) FROM study_card_flow_events').pluck().get()).toBe(0)
  expect(reopened.prepare('SELECT * FROM study_rounds ORDER BY rowid').all()).toEqual(expected[2])
})

it('M1: reads never reserve a ticket, repeated open and restart preserve it, removal invalidates it', () => {
  const { store, root, key, create, close, open, status } = fixture()
  const task = store.create('当前任务').task.id
  const first = create(task, '第一张')
  expect(status()).toMatchObject({ flow_revision: 0, counts: { fresh: 1 } })
  expect(store.handle({ type, action: 'get' })).toMatchObject({ state: 'stale', flow_revision: 0 })
  const request = { type, action: 'open', ...key() }
  const initial = store.handle(request) as FlowSnapshot
  expect(store.handle(request)).toEqual(initial)
  expect(initial.current).toMatchObject({ card_id: first.id, kind: 'formal', intervals: [60000,360000,600000,691200000] })
  expect(initial.current!.previews.map(entry => entry.hint)).toEqual(['soon','later','interval','interval'])
  const next = create(task, '第二张')
  expect(open().current?.item_id).toBe(initial.current!.item_id)
  expect(() => open({ intent: 'retry', task_id: task, card_id: next.id, expected_flow_revision: 0 })).toThrow(/刷新/)
  expect(() => open({ intent: 'auto', rating: 4 })).toThrow(/参数/)
  close()
  const resumed = fixture(root)
  expect(resumed.open().current).toEqual(initial.current)
  resumed.store.handle({ type: 'host.learning.card', action: 'remove', task_id: task, id: first.id, expected_revision: 1, ...resumed.key() })
  expect(resumed.store.handle({ type, action: 'get' })).toMatchObject({ state: 'stale' })
  expect(resumed.open()).toMatchObject({ state: 'ready', flow_revision: 2, current: { card_id: next.id } })
})

it('F06: retry suspends a normal ticket and returns to it with a new identity after scoring', () => {
  const { store, root, key, create, close } = fixture()
  const task_id = store.create('错题练习').task.id
  const problem = create(task_id, '旧题')
  legacyRound(root, 'global', [problem], true)
  const pending = create(task_id, '当前题')
  close()
  const { open, rate } = fixture(root)
  const ticket = open()
  expect(ticket.current?.card_id).toBe(pending.id)
  const retry = open({ intent: 'retry', task_id, card_id: problem.id, expected_flow_revision: ticket.flow_revision })
  expect(retry.current).toMatchObject({ card_id: problem.id, kind: 'extra' })
  const { snapshot: restored, formal } = rate(retry, 3)
  expect(formal).toBeNull()
  expect(restored.current?.card_id).toBe(pending.id)
  expect(restored.current?.item_id).not.toBe(ticket.current?.item_id)
})

it('F12: validates policy changes and keeps zero distinct from unlimited', () => {
  const { store, key, create, open } = fixture()
  create(store.create('额度').task.id, '新题')
  const save = (expected_revision: number, new_cards_policy: string, new_cards_limit: number) => store.handle({ type: 'host.learning.preferences', action: 'save',
    expected_revision, patch: { new_cards_policy, new_cards_limit }, ...key() })
  save(0, 'limit', 0)
  expect(open()).toMatchObject({ state: 'empty', reason: 'limit', wake_at: null })
  expect(() => save(1, 'target', 0)).toThrow(/目标/)
  save(1, 'unlimited', 0)
  expect(open().state).toBe('ready')
})

it.each(ratings)('F07: rating %i matches the FSRS preview for both first exposure and a due review', rating => {
  let now = Date.parse('2026-01-01T08:00:00Z')
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { store, create, open, rate, root, close } = fixture()
  const task = store.create('记忆调度').task.id
  const card = create(task, '回忆')
  const first = open()
  expect(first.current?.intervals).toEqual([60000,360000,600000,691200000])
  const result = rate(first, rating)
  expect(result.formal?.due_at).toBe(now + first.current!.intervals![rating - 1]!)
  expect(result.snapshot.flow_revision).toBe(first.flow_revision + 1)
  now = result.formal!.due_at
  const due = open()
  expect(due.current).toMatchObject({ card_id: card.id, kind: 'formal', revision: 2 })
  const second = rate(due, rating)
  expect(second.formal?.due_at).toBe(now + due.current!.intervals![rating - 1]!)
  const history = store.handle({ type: 'host.learning.review', action: 'history', task_id: task, card_id: card.id }) as {
    items: { before: string; after: string; first_seen: number; kind: string }[]
  }
  expect(history.items.map(item => item.first_seen)).toEqual([0, 1])
  expect(history.items[0]!.before).toBe(history.items[1]!.after)
  expect(history.items[0]!.after).toBe(scheduleNext(history.items[1]!.after, rating, now).after)
  expect(JSON.parse(history.items[0]!.after).reps).toBe(2)
  close()
  const db = database(root)
  expect(db.prepare('SELECT count(*) FROM study_ratings').pluck().get()).toBe(0)
  expect(db.prepare('SELECT event_id FROM study_card_flow_undo').all()).toEqual([{ event_id: second.event_id }])
  expect(db.prepare('SELECT count(*) FROM study_card_reinforcement').pluck().get()).toBe(rating <= 2 ? 1 : 0)
})

it.each(ratings)('F08: early practice rated %i cannot change long-term scheduling, even across the due instant', rating => {
  let now = Date.parse('2026-01-01T08:00:00Z')
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { store, create, open, rate, root, close } = fixture()
  const task_id = store.create('短期强化').task.id
  const card = create(task_id, '第一张')
  for (const front of ['第二张','第三张','第四张','第五张']) create(task_id, front)
  const first = rate(open(), 1)
  let snapshot = first.snapshot
  for (let index = 0; index < 3; index++) {
    expect(snapshot.current?.card_id).not.toBe(card.id)
    now += 1000
    snapshot = rate(snapshot, 4).snapshot
  }
  expect(snapshot.current).toMatchObject({ kind: 'reinforcement', card_id: card.id, revision: 2, intervals: null })
  expect(snapshot.current!.previews[2]).toEqual({ rating: 3, hint: 'end_reinforcement', interval_ms: null })
  const getCard = () => store.handle({ type: 'host.learning.card', action: 'get', task_id, id: card.id })
  const before = getCard()
  now = first.formal!.due_at + 1
  expect(open().current?.item_id).toBe(snapshot.current!.item_id)
  const response = rate(snapshot, rating)
  expect(response).toMatchObject({ kind: 'reinforcement', formal: null, snapshot: { stats: { studied: 4, answers: 5, first_seen: 4 } } })
  expect(getCard()).toEqual(before)
  expect(response.snapshot.current?.card.front).toBe('第五张')
  expect(store.handle({ type: 'host.learning.review', action: 'history', task_id, card_id: card.id })).toMatchObject({ items: [
    { kind: 'reinforcement', rating, due_at: null, algorithm: null, before: null, after: null },
    { kind: 'formal', rating: 1, due_at: first.formal!.due_at }
  ] })
  expect(store.handle({ type: 'host.learning.mistake', action: 'list', scope: 'global' })).toMatchObject({ items: [{ count: rating === 1 ? 2 : 1 }] })
  const due = rate(response.snapshot, 4).snapshot
  expect(due.current).toMatchObject({ card_id: card.id, kind: 'formal' })
  close()
  const db = database(root)
  expect(db.prepare('SELECT rating,lapses FROM study_card_reinforcement WHERE card_id=?').all(card.id)).toEqual(
    rating <= 2 ? [{ rating, lapses: rating === 1 ? 2 : 0 }] : [])
})

it('F09: competing submissions consume one ticket, quota and mistake; retry survives a lost response', () => {
  const { store, key, create, open, request, root, close } = fixture()
  const task_id = store.create('多窗口').task.id
  create(task_id, '第一张'); create(task_id, '第二张')
  store.handle({ type: 'host.learning.preferences', action: 'save', expected_revision: 0, patch: { new_cards_policy: 'limit', new_cards_limit: 1 }, ...key() })
  const first = request(open(), 1), second = request(open(), 3)
  expect(second.item_id).toBe(first.item_id)
  const receipt = store.handle(first) as FlowRateResult
  expect(receipt.snapshot).toMatchObject({ stats: { first_seen: 1, answers: 1 }, deferred_new: 1 })
  expect(store.handle(first)).toEqual(receipt)
  expect(() => store.handle({ ...first, rating: 2 })).toThrow(/操作键/)
  expect(() => store.handle(second)).toThrow(/学习流已变化/)
  close()
  const restored = fixture(root)
  expect(restored.store.handle(first)).toEqual(receipt)
  expect(restored.store.handle({ type, action: 'get', resolve_item_id: first.item_id })).toMatchObject({ resolved: 'accepted', stats: { answers: 1 } })
  expect(restored.store.handle({ type: 'host.learning.mistake', action: 'list', scope: 'global' })).toMatchObject({ items: [{ count: 1 }] })
})

it('F09: stale quota, card, identity and invalid ratings cannot score the current or following ticket', () => {
  const { store, key, create, open, request, status } = fixture()
  const task_id = store.create('票据失效').task.id
  const card = create(task_id, '原题')
  const snapshot = open(), attempt = request(snapshot, 4)
  for (const patch of [{ rating: 0 }, { rating: 5 }, { rating: 1.5 }, { task_id: 'other' }, { item_id: 'old' }, { expected_revision: 0 }, { kind: 'extra' }]) {
    expect(() => store.handle({ ...attempt, ...patch })).toThrow()
  }
  store.handle({ type: 'host.learning.preferences', action: 'save', expected_revision: 0, patch: { new_cards_policy: 'limit', new_cards_limit: 0 }, ...key() })
  expect(() => store.handle(attempt)).toThrow(/学习流已变化/)
  store.handle({ type: 'host.learning.preferences', action: 'save', expected_revision: 1, patch: { new_cards_limit: 1 }, ...key() })
  store.handle({ type: 'host.learning.card', action: 'update', task_id, id: card.id, expected_revision: 1, patch: { front: '新题', back: '答案' }, ...key() })
  expect(() => store.handle(attempt)).toThrow(/学习流已变化/)
  expect(status().stats.answers).toBe(0)
  expect(open().current?.card.front).toBe('新题')
})

it('validates elapsed ranges and counts only foreground activity on each side of midnight', () => {
  let now = Date.parse('2026-01-01T15:59:58Z')
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { store, create, open, request, key, status } = fixture()
  const preferences = store.handle({ type: 'host.learning.preferences', action: 'get' }) as { revision: number }
  store.handle({ type: 'host.learning.preferences', action: 'save', ...key(), expected_revision: preferences.revision, patch: { timezone: 'Asia/Shanghai' } })
  create(store.create('时间').task.id, '跨日')
  const attempt = request(open(), 3)
  now += 5000
  expect(open().current?.today_offset).toBe(2000)
  for (const active_ranges of [[{ start: 0, end: 5001 }], [{ start: 5, end: 3 }], [{ start: 0, end: 5 }, { start: 4, end: 6 }], [{ start: 0, end: 1 }]]) {
    expect(() => store.handle({ ...attempt, elapsed_ms: 7, active_ranges })).toThrow()
  }
  store.handle({ ...attempt, elapsed_ms: 1500, active_ranges: [{ start: 0, end: 500 }, { start: 500, end: 1000 }, { start: 4000, end: 4500 }] })
  expect(status().stats.active_ms).toBe(500)
  expect(store.handle({ type: 'host.learning.activity', scope: 'global', timezone: 'Asia/Shanghai', from_date: '2026-01-01', to_date: '2026-01-02' }))
    .toMatchObject({ days: [{ active_ms: 1000, ratings: 0 }, { active_ms: 500, ratings: 1 }] })
})

it.each([
  'INSERT ON study_card_flow_events', 'UPDATE ON study_cards', 'INSERT ON study_mistake_events',
  'INSERT ON study_card_reinforcement', 'UPDATE ON study_card_flow WHEN NEW.current IS NOT NULL',
  'INSERT ON study_card_flow_undo', 'INSERT ON workspace_operation_receipts'
])('F10: rolls back the entire transaction on %s failure', fault => {
  const setup = fixture()
  const task = setup.store.create('故障注入').task.id
  setup.create(task, '第一张'); setup.create(task, '第二张')
  const snapshot = setup.open()
  setup.close()
  const tables = ['study_card_flow', 'study_cards', 'study_card_flow_events', 'study_card_reinforcement', 'study_card_flow_undo',
    'study_mistakes', 'study_mistake_events', 'workspace_operation_receipts']
  const read = (connection: Database.Database) => tables.map(table => connection.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
  const db = database(setup.root), baseline = read(db)
  db.exec(`CREATE TRIGGER fail_rating AFTER ${fault} BEGIN SELECT RAISE(ABORT,'injected failure'); END`)
  db.close()
  const session = fixture(setup.root)
  expect(() => session.rate(snapshot, 1)).toThrow(/injected failure/)
  session.close()
  const inspect = database(setup.root)
  expect(read(inspect)).toEqual(baseline)
  inspect.exec('DROP TRIGGER fail_rating')
  inspect.close()
  const recovered = fixture(setup.root)
  expect(recovered.rate(snapshot, 1).snapshot.current?.card.front).toBe('第二张')
})

it.each([true, false])('M5: an eligible global ticket takes precedence over newer task tickets: %s', valid => {
  let now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const { store, create, close, root } = fixture()
  const global = create(store.create('全局').task.id, '全局题')
  const older = create(store.create('旧任务').task.id, '旧题')
  const recent = create(store.create('新任务').task.id, '新题')
  legacyRound(root, 'global', [global])
  now++
  legacyRound(root, older.task_id, [older])
  now++
  legacyRound(root, recent.task_id, [recent])
  close()
  const db = database(root)
  if (!valid) db.prepare('UPDATE study_cards SET removed=1 WHERE id=?').run(global.id)
  const rounds = () => db.prepare('SELECT * FROM study_rounds ORDER BY id').all()
  const before = rounds()
  const session = fixture(root)
  const ticket = session.open()
  expect(ticket.current?.card_id).toBe(valid ? global.id : recent.id)
  session.rate(ticket, 4)
  expect(rounds()).toEqual(before)
  expect(db.prepare('SELECT count(*) FROM study_ratings').pluck().get()).toBe(0)
})

it('F09: resumes the legacy ticket but fences all legacy writes after a default restart', () => {
  const { store, create, close, root } = fixture()
  create(store.create('较早的任务').task.id, '普通候选')
  const task = store.create('暂停的任务').task.id
  const paused = create(task, '已暂停')
  const round = legacyRound(root, task, [paused])
  close()
  const session = fixture(root)
  const snapshot = session.open()
  expect(snapshot.current?.card_id).toBe(paused.id)
  expect(session.store.handle({ type: 'host.learning.round', action: 'get', round_id: round.round_id })).toMatchObject({ state: 'finished' })
  expect(() => session.store.handle({ type: 'host.learning.round', action: 'finish', round_id: round.round_id, ...session.key() })).toThrow(/连续学习流/)
  expect(() => session.store.handle({ type: 'host.learning.review', action: 'rate', task_id: task, card_id: paused.id, item_id: round.item_id,
    round_id: round.round_id, expected_revision: 1, rating: 4, elapsed_ms: 0, ...session.key() })).toThrow(/连续学习流/)
  session.rate(snapshot, 4)
  session.close()
  const legacy = fixture(root)
  expect(() => legacy.store.handle({ type: 'host.learning.round', action: 'start', scope: task, mode: 'new', limit: 1, ...legacy.key() })).toThrow(/连续学习流/)
  expect(legacy.store.handle({ type: 'host.learning.review', action: 'queue', scope: task, mode: 'due' })).toMatchObject({ round_id: null, today: 1 })
})

it('F06: extra practice uses a bounded set, excludes reverted events and releases the exhausted set', () => {
  const { store, root, create, close, open, rate } = fixture()
  const task_id = store.create('额外练习').task.id
  const learned = create(task_id, '已学')
  const completed = rate(open(), 4).snapshot
  expect(completed).toMatchObject({ state: 'waiting', extra_available: 1 })
  const extra = open({ intent: 'extra', expected_flow_revision: completed.flow_revision })
  expect(extra.current).toMatchObject({ kind: 'extra', card_id: learned.id, intervals: null })
  expect(rate(extra, 3)).toMatchObject({ formal: null, snapshot: { state: 'waiting' } })
  close()
  const db = database(root)
  const insert = db.prepare(`INSERT INTO study_card_flow_events(event_id,item_id,card_id,kind,origin,at,elapsed_ms,active_ranges,rating,first_seen,reverted_at)
    VALUES(?,?,?,'extra','extra',?,0,'[]',3,0,?)`)
  insert.run('reverted', 'unused', learned.id, Date.now(), Date.now())
  db.close()
  const restored = fixture(root)
  expect(restored.open()).toMatchObject({ state: 'waiting', stats: { answers: 2, studied: 1, first_seen: 1 } })
  expect(restored.store.handle({ type, action: 'get', resolve_item_id: 'unused' })).toMatchObject({ resolved: 'reverted' })
  restored.close()
  expect(database(root).prepare('SELECT count(*) FROM study_card_extra_seen').pluck().get()).toBe(0)
})

it('M0: compares full new-card inventory with the legacy daily allowance on a large collection', () => {
  const { store, root, create, close } = fixture()
  const task = store.create('批量新卡').task.id
  create(task, '首张')
  close()
  const db = database(root)
  db.exec(`WITH RECURSIVE numbers(value) AS (VALUES(2) UNION ALL SELECT value+1 FROM numbers WHERE value<10000)
    INSERT INTO study_cards(id,task_id,revision,front,back,schedule)
    SELECT 'card-'||value,task_id,1,'题目'||value,back,schedule FROM numbers CROSS JOIN (SELECT * FROM study_cards LIMIT 1)`)
  db.close()
  const legacy = fixture(root)
  legacy.store.handle({ type: 'host.learning.preferences', action: 'save', expected_revision: 0, patch: { new_cards_policy: 'limit' }, ...legacy.key() })
  const queue = () => legacy.store.handle({ type: 'host.learning.review', action: 'queue', mode: 'due', scope: 'global', limit: 1 })
  expect(queue()).toMatchObject({ counts: { new: 20 }, deferred_new: 9980 })
  function measure(label: string, read: () => unknown) {
    if (process.env.PLIUNA_FLOW_BASELINE === '1') {
      const samples = Array.from({ length: 23 }, () => {
        const start = performance.now()
        read()
        return performance.now() - start
      }).slice(3).sort((left, right) => left - right)
      console.log(label, { median: samples[9], p95: samples[18] })
    }
  }
  measure('queue', queue)
  legacy.store.handle({ type: 'host.learning.preferences', action: 'save', expected_revision: 1, patch: { new_cards_policy: 'unlimited' }, ...legacy.key() })
  legacy.close()
  const preview = fixture(root)
  expect(preview.status()).toMatchObject({ counts: { fresh: 10000 }, deferred_new: 0 })
  measure('status', preview.status)
  measure('open', preview.open)
}, 30000)

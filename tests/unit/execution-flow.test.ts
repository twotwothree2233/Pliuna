import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type Database from 'better-sqlite3'
import { RuntimeStore } from '../../src/runtime/store'
import { startLocalWebServer } from '../../src/main/web-server'
import { ContractError } from '../../src/shared/validation'
import type { ExecutionFlowQuery, FlowDetail, FlowOverview, FlowTarget } from '../../src/shared/execution-flow'
import { executionFlow } from '../../src/runtime/harness/execution-flow'
import { assertHarnessRestoreReady } from '../../src/runtime/harness/recovery'
import { learningExecutionFlow } from '../../src/runtime/learning/execution-flow'

const fixtures: { root: string; store: RuntimeStore }[] = []
afterEach(() => { for (const { root, store } of fixtures.splice(0)) { store.close(); rmSync(root, { recursive: true, force: true }) } })
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-execution-flow-')), store = new RuntimeStore(root)
  fixtures.push({ root, store })
  const db = (store as unknown as { db: Database.Database }).db
  const task = store.create('Flow contract').task.id
  function run(id: string, state = 'completed', owner = task, engine = 'harness', stamp = 1) {
    const date = new Date(stamp).toISOString(), request = `request-${id}`, message = `message-${id}`
    db.prepare('INSERT INTO requests VALUES(?,?,?,?,?,?)').run(request, owner, state === 'queued' ? 'queued' : 'started', '{}', JSON.stringify({ binding_version: 1, text: `Ask ${id}`, epoch: store.epoch, user_record_id: message }), date)
    db.prepare('INSERT INTO records VALUES(?,?,?,?,?,?)').run(message, owner, (db.prepare('SELECT COALESCE(max(sequence),0)+1 FROM records WHERE task_id=?').pluck().get(owner) as number), 'message.user', JSON.stringify({ request_id: request }), date)
    db.prepare('INSERT INTO harness_runs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id, owner, request, message, id, engine, id, 1, 'learning', 2, state, null, stamp)
    return { id, request, message }
  }
  const overview = (cursors?: Extract<ExecutionFlowQuery, { mode: 'overview' }>['cursors']) => store.handle({ type: 'host.execution.flow', task_id: task, mode: 'overview', ...(cursors ? { cursors } : {}) }) as FlowOverview
  const locate = (kind: FlowTarget['kind'], id: string) => store.handle({ type: 'host.execution.flow', task_id: task, mode: 'locate', target: { kind, id } }) as FlowDetail
  const detail = (id: string, cursors?: Extract<ExecutionFlowQuery, { mode: 'detail' }>['cursors']) => store.handle({ type: 'host.execution.flow', task_id: task, mode: 'detail', target: { kind: 'run', id }, ...(cursors ? { cursors } : {}) }) as FlowDetail
  return { root, store, db, task, run, overview, locate, detail }
}

it('uses one host contract for Web JSON and desktop requests, with strict shape and task ownership', async () => {
  const { root, store, task, run } = setup(), local = run('own'), foreign = run('elsewhere', 'completed', store.create('Other').task.id)
  const handle = (input: unknown) => {
    try { return { ok: true as const, data: store.handle(input) } }
    catch (error) { if (!(error instanceof ContractError)) throw error; return { ok: false as const, error: { code: error.code, message: error.message } } }
  }
  writeFileSync(join(root, 'index.html'), '<html><head></head><body></body></html>')
  const web = await startLocalWebServer({ root, port: 0, platform: process.platform, request: handle })
  const base = { type: 'host.execution.flow', task_id: task } as const
  try {
    for (const [input, error] of [
      [{ ...base, mode: 'overview' }], [{ ...base, mode: 'detail', target: { kind: 'request', id: local.request } }],
      [{ ...base, mode: 'locate', target: { kind: 'message', id: local.message } }],
      [{ ...base, mode: 'locate', target: { kind: 'run', id: foreign.id } }, 'EXECUTION_FLOW_UNAVAILABLE'],
      [{ ...base, mode: 'locate', target: { kind: 'message', id: foreign.message } }, 'EXECUTION_FLOW_UNAVAILABLE'],
      [{ ...base, mode: 'locate', cursors: {}, target: { kind: 'run', id: local.id } }, 'INVALID_REQUEST'],
      [{ ...base, mode: 'detail', target: { kind: 'request', id: '' } }, 'INVALID_REQUEST'],
      [{ ...base, mode: 'overview', cursors: { work: 'bad' } }, 'INVALID_REQUEST'],
    ] as const) {
      const response = await fetch(web.url + '/_pliuna/request', { method: 'POST', headers: { Origin: web.url, 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
      const desktop = handle(input)
      expect(await response.json()).toEqual(JSON.parse(JSON.stringify(desktop)))
      if (error) expect(desktop).toMatchObject({ ok: false, error: { code: error } })
      else expect(desktop).toMatchObject({ ok: true, data: { mode: input.mode, task_id: task, runtime_epoch: store.epoch } })
    }
  } finally { await web.close() }
})

it('paginates with current totals and stable tie order while requests enter and work settles', () => {
  const s = setup(), large = s.run('large', 'running', s.task, 'harness', 2), moving = s.run('moving', 'running', s.task, 'harness', 1)
  for (let i = 0; i < 58; i++) s.run(`closed-${String(i).padStart(3, '0')}`)
  const work = s.db.prepare('INSERT INTO harness_work VALUES(?,?,?,?,?,?)')
  for (let i = 0; i < 128; i++) work.run(`work-${i}`, large.id, `key-${i}`, 'unregistered-kind', 'background', 'running')
  const first = s.overview(), all = new Set(first.groups.ended.items.map(row => row.request_id))
  expect(first.groups.ended).toMatchObject({ total: 58, reset: false })
  expect(first.groups.active.items[0]).toMatchObject({ request_id: large.request, running: 128 })
  expect(s.locate('run', 'closed-000').request.request_id).toBe('request-closed-000')
  const initialWork = s.detail(large.id), workSeen = new Set(initialWork.work.items.map(row => row.id))
  expect(initialWork.work).toMatchObject({ total: 128, items: Array.from({ length: 20 }, () => expect.not.objectContaining({ label: expect.anything() })) })
  s.run('new', 'completed', s.task, 'harness', 3)
  const pending = Array.from({ length: 23 }, (_, index) => `parallel-approval-${index}`)
  for (const id of pending) approvalFixture(s, large, id)
  s.db.prepare("UPDATE harness_runs SET state='completed' WHERE id=?").run(moving.id)
  work.run('last-work', large.id, 'last-key', 'unregistered-kind', 'background', 'running')
  s.db.prepare("UPDATE harness_work SET state='completed' WHERE id='work-40'").run()
  s.db.prepare("UPDATE harness_work SET state='blocked' WHERE id='work-60'").run()
  for (let cursor = first.groups.ended.next_cursor; cursor;) {
    const current = s.overview({ ended: cursor }).groups.ended
    expect(current.total).toBe(60)
    for (const row of current.items) { expect(all.has(row.request_id)).toBe(false); all.add(row.request_id) }
    cursor = current.next_cursor
  }
  for (let cursor = initialWork.work.next_cursor; cursor;) {
    const current = s.detail(large.id, { work: cursor })
    expect(current.work.total).toBe(129)
    expect(current.request.running).toBe(127)
    for (const row of current.work.items) { expect(workSeen.has(row.id)).toBe(false); workSeen.add(row.id) }
    cursor = current.work.next_cursor
  }
  expect(all.size).toBe(58)
  expect(workSeen.size).toBe(129)
  const board = s.overview()
  expect(board.groups.active.total).toBe(0)
  expect(board.groups.ended.items.map(item => item.run_id)).toContain(moving.id)
  expect(board.groups.attention.items[0]).toMatchObject({ run_id: large.id, running: 127, todo_count: 23 })
  const overflow = s.locate('approval', pending.at(-1)!)
  expect(overflow.todo).toMatchObject({ total: 23 })
  expect(overflow.todo.items.map(item => item.id)).not.toContain(overflow.located_todo?.id)
  expect(overflow.located_todo?.id).toBe(pending.at(-1))
  expect(s.detail(large.id, { todo: overflow.todo.next_cursor! }).todo.items.map(item => item.id)).toEqual(pending.slice(20))
  expect(s.overview({ ended: 'bad-cursor' }).groups.ended).toMatchObject({ reset: true, items: [expect.objectContaining({ request_id: 'request-new' }), ...s.overview().groups.ended.items.slice(1)] })
  expect(s.overview({ active: first.groups.ended.next_cursor! }).groups.active.reset).toBe(true)
  expect((executionFlow(s.db, { type: 'host.execution.flow', task_id: s.task, mode: 'overview', cursors: { ended: first.groups.ended.next_cursor! } }, 'after-restore') as FlowOverview).groups.ended)
    .toMatchObject({ reset: true, total: 60, items: board.groups.ended.items })

  const calls = vi.spyOn(s.db, 'prepare'), times: number[] = []
  for (let i = 0; i < 8; i++) {
    const start = performance.now(), before = calls.mock.calls.length, result = s.overview()
    times.push(performance.now() - start)
    expect(calls.mock.calls.length - before).toBe(6)
    expect(Object.values(result.groups).reduce((sum, group) => sum + group.items.length, 0)).toBe(13)
    expect(result.groups.attention.items[0]).not.toHaveProperty('work')
  }
  const before = calls.mock.calls.length, detail = s.detail(large.id)
  expect(calls.mock.calls.length - before).toBeLessThanOrEqual(22)
  expect(detail.work.items).toHaveLength(20)
  calls.mockRestore()
  console.info('execution-flow fixture:', JSON.stringify({ requests: 61, logical_work: 129, overview_sql: 6, overview_rows: 13, detail_work_rows: 20, overview_ms_min: Math.min(...times), overview_ms_max: Math.max(...times) }))
})

function approvalFixture(s: ReturnType<typeof setup>, owner: ReturnType<ReturnType<typeof setup>['run']>, id: string,
  options: { handling?: 'evaluating' | 'awaiting_human'; expires?: string; epoch?: string; request?: string } = {}) {
  const action = `action-${id}`, binding = { run_id: owner.id, request_id: options.request ?? owner.request, operation_key: id }
  s.db.prepare(`INSERT INTO actions(id,task_id,kind,state,wait_reason,source_json,request_json,commit_valid,created_at)
    VALUES (?,?,'mutation','waiting','approval',?,?,1,?)`).run(action, s.task, JSON.stringify({ harness: binding }), '{"type":"surface.update"}', new Date().toISOString())
  s.db.prepare("INSERT INTO approvals VALUES (?,?,'pending','valid','manual',?,?,NULL,?)").run(id, action, options.handling ?? 'awaiting_human', options.expires ?? '2200-01-01T00:00:00.000Z',
    JSON.stringify({ task_id: s.task, action_id: action, runtime_epoch: options.epoch ?? s.store.epoch, harness: binding }))
  return action
}

function replyFixture(s: ReturnType<typeof setup>, owner: ReturnType<ReturnType<typeof setup>['run']>, id: string, linked = owner, task = s.task) {
  const { db } = s, work = `${id}-work`, attempt = `${id}-attempt`, candidate = `${id}-candidate`
  db.prepare('INSERT INTO records VALUES(?,?,?,?,?,?)').run(id, task, db.prepare('SELECT coalesce(max(sequence),0)+1 FROM records WHERE task_id=?').pluck().get(task),
    'harness.answer', JSON.stringify({ request_id: linked.request, run_id: linked.id, reply_to: linked.message, text: 'UNEXPOSED_ANSWER' }), new Date().toISOString())
  db.prepare('INSERT INTO harness_work VALUES(?,?,?,?,?,?)').run(work, owner.id, work, 'unregistered', 'background', 'completed')
  db.prepare("INSERT INTO harness_attempts(id,work_id,run_id,resource,lane,state,expires_at,reserved_input,reserved_output,dispatched) VALUES (?,?,?,'model','background','unknown',0,0,0,1)").run(attempt, work, owner.id)
  db.prepare("INSERT INTO harness_slots VALUES (?,'reply',1,'[]')").run(owner.id)
  db.prepare("INSERT INTO harness_candidates VALUES (?,?,'reply',?,?,1,'{}')").run(candidate, owner.id, work, attempt)
  db.prepare("INSERT INTO harness_delivery_receipts(run_id,slot_key,candidate_id,business_ref,business_version) VALUES (?,'reply',?,?,1)").run(owner.id, candidate, id)
}

it('excludes non-Harness and wrong-owner rows from every flow query', () => {
  const s = setup(), mine = s.run('own', 'running'), old = s.run('other-engine', 'running', s.task, 'legacy')
  const oldAction = approvalFixture(s, old, 'old-approval'), badAction = approvalFixture(s, mine, 'wrong-request', { request: old.request })
  s.db.prepare("UPDATE actions SET state='ended',result='unknown' WHERE id=?").run(oldAction)
  const work = s.db.prepare('INSERT INTO harness_work VALUES(?,?,?,?,?,?)')
  work.run('old-work', old.id, 'key', 'hidden-kind', 'background', 'waiting')
  s.db.prepare('INSERT INTO harness_waits(id,work_id,kind,subject,state) VALUES(?,?,?,?,?)').run('old-wait', 'old-work', 'approval', oldAction, 'open')
  replyFixture(s, old, 'old-reply')
  replyFixture(s, mine, 'wrong-task-reply', mine, s.store.create('Other task').task.id)
  const mislinked = s.run('mislinked', 'completed')
  replyFixture(s, mislinked, 'wrong-request-reply', old)
  expect(s.overview().groups).toMatchObject({ attention: { total: 0 }, active: { total: 1, items: [expect.objectContaining({ request_id: mine.request, delivered: 0 })] }, ended: { total: 1, items: [expect.objectContaining({ request_id: mislinked.request, delivered: 0 })] } })
  expect(s.detail(mine.id)).toMatchObject({ todo: { items: [] }, operations: { items: [] }, delivery: { items: [{ id: 'reply', confirmed: false }] } })
  expect(s.detail(mislinked.id).delivery.items[0]?.result).toBeUndefined()
  for (const [kind, id] of [['request', old.request], ['run', old.id], ['message', old.message], ['message', 'old-reply'], ['message', 'wrong-task-reply'], ['message', 'wrong-request-reply'], ['work', 'old-work'], ['wait', 'old-wait'], ['approval', 'old-approval'], ['approval', 'wrong-request'], ['operation', oldAction], ['operation', badAction]] as const)
    expect(() => s.locate(kind, id)).toThrow(expect.objectContaining({ code: 'EXECUTION_FLOW_UNAVAILABLE' }))
})

it('distinguishes a human approval, automatic assessment, and an expired or foreign generation approval', () => {
  const s = setup(), mixed = s.run('mixed', 'running'), auto = s.run('auto', 'waiting'), expiry = new Date(Date.now() - 1000).toISOString()
  s.db.prepare("UPDATE harness_runs SET reason='approval' WHERE id=?").run(auto.id)
  s.db.prepare('INSERT INTO harness_work VALUES(?,?,?,?,?,?)').run('simultaneous', mixed.id, 'simultaneous', 'parallel', 'background', 'running')
  const manualAction = approvalFixture(s, mixed, 'manual')
  approvalFixture(s, mixed, 'expired', { expires: expiry })
  approvalFixture(s, mixed, 'stale', { epoch: 'old-generation' })
  approvalFixture(s, auto, 'automation', { handling: 'evaluating' })
  expect(s.overview().groups.attention).toMatchObject({ total: 1, items: [expect.objectContaining({ request_id: mixed.request, running: 1, todo_count: 1 })] })
  expect(s.overview().groups.active).toMatchObject({ total: 1, items: [expect.objectContaining({ request_id: auto.request, reason: 'approval_evaluating' })] })
  expect(s.locate('approval', 'manual').located_todo).toMatchObject({ action_id: manualAction, id: 'manual' })
  for (const id of ['expired', 'stale', 'automation']) expect(() => s.locate('approval', id)).toThrow(expect.objectContaining({ code: 'EXECUTION_FLOW_UNAVAILABLE' }))
  expect(() => s.store.handle({ type: 'approval.decide', task_id: s.task, approval_id: 'expired', decision: 'approve' })).toThrow(expect.objectContaining({ code: 'APPROVAL_EXPIRED' }))
  s.db.prepare("UPDATE approvals SET expires_at=? WHERE id='manual'").run(expiry)
  expect(s.overview().groups.attention.total).toBe(0)
  s.store.close()
  const reopened = new RuntimeStore(s.root); fixtures[fixtures.length - 1]!.store = reopened
  const expired = { type: 'host.execution.flow', task_id: s.task, mode: 'locate', target: { kind: 'approval', id: 'manual' } }
  expect(() => reopened.handle(expired)).toThrow(expect.objectContaining({ code: 'EXECUTION_FLOW_UNAVAILABLE' }))
  expect(() => reopened.handle({ type: 'approval.decide', task_id: s.task, approval_id: 'manual', decision: 'approve' }))
    .toThrow(expect.objectContaining({ code: 'APPROVAL_EXPIRED' }))
})

it('queries the unresolved original write across restart without changing operations or mistaking usage for writes', () => {
  const s = setup(), own = s.run('writer', 'blocked')
  const action = approvalFixture(s, own, 'unknown-approval')
  s.db.prepare("UPDATE actions SET state='ended',result='unknown',commit_valid=0 WHERE id=?").run(action)
  s.db.prepare('INSERT INTO harness_work VALUES(?,?,?,?,?,?)').run('unknown-work', own.id, 'work', 'unit', 'background', 'failed')
  s.db.prepare("INSERT INTO harness_attempts(id,work_id,run_id,resource,lane,state,expires_at,reserved_input,reserved_output,dispatched) VALUES ('unknown-meter','unknown-work',?,'model','background','unknown',0,0,0,1)").run(own.id)
  const before = s.locate('operation', action)
  expect(before.request).toMatchObject({ group: 'active', unknown: 1 })
  expect(before.operations.items).toEqual([{ id: action, kind: 'action', state: 'unknown', operation_key: 'unknown-approval' }])
  s.store.close()
  const recovered = new RuntimeStore(s.root); fixtures[fixtures.length - 1]!.store = recovered
  const current = () => recovered.handle({ type: 'host.execution.flow', task_id: s.task, mode: 'locate', target: { kind: 'operation', id: action } }) as FlowDetail
  const restored = current()
  expect(restored.runtime_epoch).not.toBe(before.runtime_epoch)
  expect(restored.operations).toEqual(before.operations)
  expect(current()).toEqual(restored)
  const db = (recovered as unknown as { db: Database.Database }).db
  expect(db.prepare("SELECT id,result FROM actions WHERE json_extract(source_json,'$.harness.run_id')=?").all(own.id)).toEqual([{ id: action, result: 'unknown' }])
  expect(() => recovered.handle({ type: 'host.execution.flow', task_id: s.task, mode: 'locate', target: { kind: 'approval', id: 'unknown-approval' } })).toThrow()
})

it('preserves each work outcome beside a formal receipt and an unresolved effect across queries', () => {
  const s = setup(), owner = s.run('separate-outcomes', 'running')
  const action = approvalFixture(s, owner, 'undecided-effect')
  s.db.prepare("UPDATE actions SET state='ended',result='unknown',commit_valid=0 WHERE id=?").run(action)
  replyFixture(s, owner, 'formal-answer')
  const save = s.db.prepare('INSERT INTO harness_work VALUES(?,?,?,?,?,?)')
  const bind = s.db.prepare('INSERT INTO harness_bindings VALUES (?,?,?)')
  for (const [id, state, code] of [ ['stopped', 'blocked', 'HARNESS_OUTCOME_UNDECLARED'], ['interrupted', 'failed', 'MODEL_STREAM_INTERRUPTED'], ['still-working', 'running', null] ] as const) {
    save.run(id, owner.id, id, 'parallel', 'background', state)
    if (code) bind.run(owner.id, `work-error:${id}`, JSON.stringify({ code, message: 'PRIVATE_MODEL_DRAFT' }))
  }
  const query = (kind: FlowTarget['kind'], id: string) => ({ type: 'host.execution.flow', mode: 'locate', task_id: s.task, target: { kind, id } } as const)
  const read = (kind: FlowTarget['kind'], id: string) => learningExecutionFlow(s.db, query(kind, id), s.store.epoch, {
    resolveResult: (ref, receipt) => ref.kind === 'message' && ref.id === receipt ? { kind: 'message', id: ref.id, version: Number(ref.version) } : undefined,
  }) as FlowDetail
  const before = read('run', owner.id)
  expect(before).toMatchObject({ request: { state: 'running', running: 1, delivered: 1, undeclared: 1, unknown: 1 },
    delivery: { items: [{ confirmed: true, result: { id: 'formal-answer' } }] }, operations: { items: [{ id: action, state: 'unknown' }] } })
  expect(before.work.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'stopped', state: 'blocked', reason: 'HARNESS_OUTCOME_UNDECLARED' }),
    expect.objectContaining({ id: 'interrupted', state: 'failed', reason: 'MODEL_STREAM_INTERRUPTED' }),
  ]))
  expect(JSON.stringify(before)).not.toMatch(/PRIVATE_MODEL_DRAFT|UNEXPOSED_ANSWER|"reply":"missing"/)
  expect(read('message', 'formal-answer').request.request_id).toBe(owner.request)
  s.db.prepare("UPDATE harness_work SET state='completed' WHERE id='still-working'").run()
  s.db.prepare("UPDATE harness_runs SET state='failed',reason='HARNESS_DELIVERY_MISSING' WHERE id=?").run(owner.id)
  const ended = read('run', owner.id)
  expect(ended.request).toMatchObject({ state: 'failed', running: 0, undeclared: 1, unknown: 1 })
  expect(read('run', owner.id)).toEqual(ended)
  expect(s.overview().groups.active.items).toContainEqual(ended.request)
  expect(() => learningExecutionFlow(s.db, query('message', 'formal-answer'), s.store.epoch, { resolveResult: () => undefined })).toThrow(expect.objectContaining({ code: 'EXECUTION_FLOW_UNAVAILABLE' }))
})

it('projects and fences another variant without installing learning tables or labels', () => {
  const s = setup(), run = s.run('paper-review', 'running')
  s.db.exec('DROP TABLE learning_form_practice_owners; DROP TABLE learning_answer_intents')
  s.db.prepare("UPDATE harness_runs SET variant_id='paper-review',variant_version=1 WHERE id=?").run(run.id)
  replyFixture(s, run, 'paper-result')
  s.db.prepare(`UPDATE harness_delivery_receipts SET result_ref='{"kind":"paper","id":"paper-result"}' WHERE run_id=?`).run(run.id)
  s.db.prepare("UPDATE harness_work SET kind='practice-feedback' WHERE run_id=?").run(run.id)
  const approval = approvalFixture(s, run, 'paper-approval')
  const options = { variant: { id: 'paper-review', version: 1 }, resolveResult: (ref: { kind: string; id: string }) =>
    ref.kind === 'paper' ? { kind: 'message' as const, id: ref.id, version: 1 } : undefined }
  const base = { type: 'host.execution.flow', task_id: s.task } as const
  const overview = executionFlow(s.db, { ...base, mode: 'overview' }, s.store.epoch, options) as FlowOverview
  expect(overview.groups.attention.items).toMatchObject([{ run_id: run.id, delivered: 1, todo_count: 1 }])
  const detail = executionFlow(s.db, { ...base, mode: 'locate', target: { kind: 'history', id: 'paper-result' } }, s.store.epoch, options) as FlowDetail
  expect(detail.located_result).toMatchObject({ id: 'paper-result' })
  expect(detail.work.items[0]).not.toHaveProperty('label')
  expect(detail.delivery.items[0]).not.toHaveProperty('label')
  s.db.prepare("UPDATE actions SET state='ended',result='unknown' WHERE id=?").run(approval)
  expect(() => assertHarnessRestoreReady(s.db, { action: '0', call: '0' })).not.toThrow()
  expect(() => assertHarnessRestoreReady(s.db, { action: `a.id='${approval}'`, call: '0' }))
    .toThrow(expect.objectContaining({ code: 'HARNESS_RESTORE_UNSETTLED' }))
})

it('keeps the same structured operation address after the host learns the result', () => {
  const s = setup(), own = s.run('content-writer', 'completed'), operation = 'structured-write'
  const content = s.db.prepare('INSERT INTO harness_content_operations VALUES(?,?,?,?,?,?,?,?,?)')
  content.run(operation, s.task, 'document', own.id, 'original-idempotency-key', '{}', '{}', '{}', 'unknown')
  const before = s.locate('operation', operation)
  expect(before.content_operation).toEqual({ id: operation, operation_key: 'original-idempotency-key', state: 'unknown' })
  expect(before.request).toMatchObject({ request_id: own.request, group: 'active', unknown: 1 })
  expect(before.operations.items).toEqual([{ ...before.content_operation, kind: 'content' }])
  expect(s.locate('operation', operation)).toEqual(before)
  s.db.prepare("UPDATE harness_content_operations SET state='not_applied' WHERE id=?").run(operation)
  const settled = s.locate('operation', operation)
  expect(settled.content_operation).toEqual({ ...before.content_operation, state: 'not_applied' })
  expect(settled.request).toMatchObject({ request_id: own.request, group: 'ended', unknown: 0 })
  expect(settled.operations.items).toEqual([])
  expect(s.db.prepare('SELECT count(*) FROM harness_content_operations').pluck().get()).toBe(1)
})

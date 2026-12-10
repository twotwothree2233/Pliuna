import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RequestQueue } from '../../src/runtime/request-queue'
import { ContractError } from '../../src/shared/validation'
import { HarnessKernel, type HarnessRun } from '../../src/runtime/harness/kernel'
import { installHarnessSchema } from '../../src/runtime/harness/schema'
import { authorityLearningVariant } from '../../src/runtime/learning/harness-variant'
import { LearningPresentation } from '../../src/runtime/learning/presentation'
import { effectiveRequestMaterials } from '../../src/runtime/learning/request-material-scope'

const coreSql = readFileSync(new URL('../../src/shared/contracts/001-core.sql', import.meta.url), 'utf8')
const runnerSql = readFileSync(new URL('../../src/shared/contracts/002-runner.sql', import.meta.url), 'utf8')
const chapterSql = readFileSync(new URL('../../src/shared/contracts/003-chapters.sql', import.meta.url), 'utf8')
const fixtures: { queue: RequestQueue; db: Database.Database }[] = []
beforeEach(() => vi.useFakeTimers())
afterEach(() => { for (const s of fixtures.splice(0)) { s.queue.close(); s.db.close() }; vi.useRealTimers() })

function deferred() {
  let resolve!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function setup(options: {
  preflight?: (task: string, resources: Record<string, any>[]) => Promise<void>
  canAdmit?: (task: string, request: string, db: Database.Database) => boolean
  feedback?: boolean
} = {}) {
  const db = new Database(':memory:'); db.exec(coreSql); db.exec(runnerSql); db.exec(chapterSql); installHarnessSchema(db); new LearningPresentation(db)
  db.prepare("INSERT INTO tasks(id,title,state,revision) VALUES ('task','Task','active',1)").run()
  let available = true, revision = 1
  const selection = vi.fn((id: string) => ({ id, revision }))
  const validate = vi.fn((task: string, id: string) => {
    const row = db.prepare('SELECT r.id,r.display_name,r.byte_length,r.media_type,r.sha256 FROM resources r JOIN task_resources t ON t.resource_id=r.id WHERE t.task_id=? AND r.id=?').get(task, id) as Record<string, any> | undefined
    if (!row) throw new ContractError('REQUEST_MATERIAL_UNAVAILABLE', 'Resource unavailable')
    return row
  })
  const start = vi.fn((_task: string, _text: string, _config: string, _attachments: Record<string, any>[], request: string, run: HarnessRun) => {
    db.prepare("UPDATE requests SET state='started' WHERE id=? AND state='queued'").run(request)
    db.prepare("UPDATE harness_runs SET state='running' WHERE id=?").run(run.id)
    return run.id
  })
  const active = (task: string) => (db.prepare("SELECT count(*) n FROM harness_runs WHERE task_id=? AND state IN ('running','waiting')").get(task) as { n: number }).n
  const admit = vi.fn((task: string, request: string) => options.canAdmit?.(task, request, db) ?? (options.feedback ? active(task) < 1 : true))
  const kernel = new HarnessKernel(db, [authorityLearningVariant])
  const queue = new RequestQueue(db, 'epoch', selection, validate, () => available, options.preflight ?? (async () => {}), admit, (task, request, input) => {
    const record = `message-${request}`
    db.prepare("INSERT INTO records VALUES (?,?,(SELECT count(*)+1 FROM records WHERE task_id=?),'message.user',?,'time')").run(record, task, task, JSON.stringify({ text: input.text, request_id: request }))
    db.prepare('UPDATE tasks SET next_sequence=(SELECT max(sequence)+1 FROM records WHERE task_id=?) WHERE id=?').run(task, task)
    return { user_record_id: record }
  }, { kernel, variant: authorityLearningVariant.identity, preflight: () => {}, feedback: () => ({ target: 'formal-answer' }),
    start: (run, config, attachments) => {
      const input = JSON.parse(db.prepare('SELECT input_json FROM requests WHERE id=?').pluck().get(run.requestId) as string)
      return start(run.taskId, input.text, config, attachments, run.requestId, run)
    },
  })
  fixtures.push({ db, queue })
  const submit = (extra: Record<string, unknown> = {}) => queue.handle({ type: 'request.submit', task_id: 'task', text: 'original request', model_config_id: 'model', resource_ids: [], import_ids: [], ...(options.feedback ? { learning_feedback: { answer_id: 'formal-answer' } } : {}), ...extra })
  const status = (request: string) => queue.handle({ type: 'request.status', task_id: 'task', request_id: request })
  const resource = (id = 'large', bytes = 262145) => {
    db.prepare('INSERT INTO resources VALUES (?,?,?,?,?,?,?)').run(id, id, '0'.repeat(64), bytes, 'text/plain', id, 'time')
    db.prepare("INSERT INTO task_resources VALUES ('task',?)").run(id)
    return id
  }
  const materialImport = (id = 'import', ended = false) => {
    db.prepare("INSERT INTO actions(id,task_id,kind,state,result,source_json,request_json,commit_valid,created_at) VALUES (?,'task','invocation',?,?,'{}',?,1,'time')").run(id, ended ? 'ended' : 'registered', ended ? 'failure' : null, JSON.stringify({ type: 'material.import', display_name: id }))
    return id
  }
  const finish = (run: string) => db.prepare("UPDATE harness_runs SET state='completed' WHERE id=?").run(run)
  return { db, queue, submit, status, start, selection, validate, resource, materialImport, finish, admit, kernel, available: (value: boolean) => { available = value }, changeConfiguration: () => { revision++ } }
}

it('binds keyed and unkeyed sends to the same current protocol and replays only the original request', async () => {
  const s = setup()
  s.available(false)
  const first = s.submit({ request_key: 'client-a' })
  expect(s.submit({ request_key: 'client-a' })).toEqual(first)
  expect(() => s.submit({ request_key: 'client-a', text: 'different' })).toThrow(expect.objectContaining({ code: 'HARNESS_REQUEST_CONFLICT' }))
  expect(() => s.submit({ request_key: 'client-a', model_config_id: 'different' })).toThrow(expect.objectContaining({ code: 'HARNESS_REQUEST_CONFLICT' }))
  const second = s.submit({ text: 'client without a key' })
  for (const request of [first, second]) expect(s.kernel.byRequest('task', request.request_id)).toMatchObject({
    engine: 'harness', variantVersion: 2, targetId: request.request_id, inputRecordId: `message-${request.request_id}`,
  })
  s.available(true)
  await vi.advanceTimersByTimeAsync(251)
  expect(s.start.mock.calls.map(call => call[4])).toEqual([first.request_id, second.request_id])
  expect(s.submit({ request_key: 'client-a' })).toMatchObject({ request_id: first.request_id, run_id: first.run_id })
  expect(s.db.prepare('SELECT count(*) n FROM records').get()).toEqual({ n: 2 })
})

it('accepts one input and one work for concurrent callers of the same key', async () => {
  const s = setup(), key = 'concurrent-key', resource = s.resource('selected', 4)
  const submit = (extra: Record<string, unknown> = {}) => Promise.resolve().then(() => s.submit({ request_key: key, resource_ids: [resource], ...extra }))
  const sends = await Promise.allSettled([submit(), submit(), submit({ text: 'another input' }), submit({ resource_ids: [] })])
  const [first, same, changedText, changedScope] = sends
  expect(first).toMatchObject({ status: 'fulfilled' })
  expect(same).toEqual(first)
  expect(changedText).toMatchObject({ status: 'rejected', reason: { code: 'HARNESS_REQUEST_CONFLICT' } })
  expect(changedScope).toMatchObject({ status: 'rejected', reason: { code: 'HARNESS_REQUEST_CONFLICT' } })
  expect(s.db.prepare("SELECT (SELECT count(*) FROM requests) requests,(SELECT count(*) FROM records) inputs,(SELECT count(*) FROM harness_work) work").get()).toEqual({ requests: 1, inputs: 1, work: 1 })
  expect(s.start).toHaveBeenCalledOnce()
  if (first.status !== 'fulfilled') throw first.reason
  console.info('concurrent admission', JSON.stringify({ request_id: first.value.request_id, run_id: first.value.run_id, accepted: 1, started: s.start.mock.calls.length, formal_results: 0 }))
})

it('pins workspace conversation to admission and only binds an explicit authorized message', () => {
  const s = setup({ canAdmit: () => true })
  const workspace = { learning_workspace: { delivery: 'material' } }
  const first = s.submit({ ...workspace, request_key: 'history-first' })
  const firstMessage = `message-${first.request_id}`
  const implicit = s.submit({ ...workspace, request_key: 'history-independent', text: firstMessage })
  const linked = s.submit({ ...workspace, request_key: 'history-linked', conversation_reference_id: firstMessage })
  const record = (request: string) => JSON.parse(s.db.prepare('SELECT input_json FROM requests WHERE id=?').pluck().get(request) as string)
  expect(record(implicit.request_id).conversation).toEqual({ version: 1, through_sequence: 1, reply_to_request_id: null })
  expect(record(linked.request_id).conversation).toEqual({ version: 1, through_sequence: 2, reply_to_request_id: first.request_id,
    reference: { message_id: firstMessage, request_id: first.request_id } })
  expect(() => s.submit({ ...workspace, request_key: 'history-linked', conversation_reference_id: `message-${implicit.request_id}` }))
    .toThrow(expect.objectContaining({ code: 'HARNESS_REQUEST_CONFLICT' }))
  expect(() => s.submit({ ...workspace, request_key: 'history-missing', conversation_reference_id: 'somewhere-else' }))
    .toThrow(expect.objectContaining({ code: 'CONVERSATION_REFERENCE_INVALID' }))
  expect(() => s.submit({ learning_workspace: { delivery: 'material', clarification_id: firstMessage }, request_key: 'history-fake-reply' }))
    .toThrow(expect.objectContaining({ code: 'LEARNING_CLARIFICATION_UNAVAILABLE' }))
  expect(record(first.request_id).conversation).toEqual({ version: 1, through_sequence: 0, reply_to_request_id: null })
})

it('keeps late results attached to their own persisted input and run', () => {
  const s = setup({ canAdmit: () => true })
  const a = s.submit({ request_key: 'first', text: 'first question' }), b = s.submit({ request_key: 'second', text: 'second question' })
  s.db.prepare("UPDATE harness_runs SET state='completed' WHERE id=?").run(b.run_id)
  expect(s.status(a.request_id)).toMatchObject({ text: 'first question', run_id: a.run_id, run_state: 'running' })
  expect(s.status(b.request_id)).toMatchObject({ text: 'second question', run_id: b.run_id, run_state: 'completed' })
  s.db.prepare("UPDATE harness_runs SET state='failed' WHERE id=?").run(a.run_id)
  expect(s.status(b.request_id)).toMatchObject({ run_id: b.run_id, run_state: 'completed' })
  expect(s.submit({ request_key: 'first', text: 'first question' })).toMatchObject({ run_id: a.run_id, run_state: 'failed' })
  expect(s.start).toHaveBeenCalledTimes(2)
})

it('uses the same persisted owner for every request lookup and operation', () => {
  const s = setup(); s.available(false)
  const current = s.submit({ request_key: 'owned' })
  const retired = s.submit({ request_key: 'retired' })
  s.db.prepare("UPDATE harness_runs SET engine='legacy' WHERE id=?").run(retired.run_id)
  s.db.prepare("INSERT INTO requests VALUES ('forged','task','queued','{}',?,'now')").run(JSON.stringify({ binding_version: 1, epoch: 'epoch', clarification_event_key: 'metadata-only' }))
  const read = (type: string, request_id: string, task_id = 'task') => s.queue.handle({ type, task_id, request_id })
  expect(s.queue.handle({ type: 'request.list', task_id: 'task' })).toMatchObject({ items: [{ request_id: current.request_id }], summary: { pending: 1 } })
  expect(s.queue.messageRequests('task')).toMatchObject([{ id: current.request_id }])
  expect(s.queue.statusByKey('task', 'owned')?.request_id).toBe(current.request_id)
  for (const key of ['retired', 'metadata-only']) expect(s.queue.statusByKey('task', key)).toBeNull()
  for (const [id, task] of [[current.request_id, 'other'], [retired.request_id, 'task'], ['forged', 'task']]) {
    for (const type of ['request.status', 'request.cancel', 'request.resolve']) {
      expect(() => read(type, id, task)).toThrow(expect.objectContaining({ code: 'REQUEST_NOT_FOUND' }))
    }
    expect(() => s.queue.locate(task, id)).toThrow(expect.objectContaining({ code: 'REQUEST_NOT_FOUND' }))
  }
  expect(s.db.prepare("SELECT state FROM requests WHERE id='forged'").pluck().get()).toBe('queued')
})

it('lets a ready request pass an importing request without changing its original bindings', () => {
  const s = setup({ feedback: true }), operation = s.materialImport(), a = s.submit({ text: 'wait for my material', import_ids: [operation] })
  const original = s.db.prepare('SELECT input_json,config_selection_json FROM requests WHERE id=?').get(a.request_id)
  const ready = s.resource('ready', 3), b = s.submit({ text: 'independent ready goal', resource_ids: [ready] })
  expect(a.state).toBe('queued'); expect(b.state).toBe('started')
  expect(s.db.prepare('SELECT input_json,config_selection_json FROM requests WHERE id=?').get(a.request_id)).toEqual(original)
  expect(s.start).toHaveBeenCalledWith('task', 'independent ready goal', 'model', [{ kind: 'resource', id: ready }], b.request_id, expect.objectContaining({ id: b.run_id }))
})

it('starts workspace requests without waiting for imports or freezing the library', async () => {
  const s = setup({ canAdmit: () => true })
  const workspace = { learning_workspace: { delivery: 'material' } }
  expect(() => s.submit({ ...workspace, request_key: 'empty', text: '' })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }))
  const finish = (operation: string, id: string) => s.db.prepare("UPDATE actions SET state='ended',result='success',result_json=? WHERE id=?")
    .run(JSON.stringify({ resource: { id, display_name: id } }), operation)
  const saved = s.resource('saved', 3)
  finish(s.materialImport('saved-operation'), saved)
  const pending = s.materialImport('pending-operation')
  const input = { ...workspace, request_key: 'waiting-for-sources' }
  const accepted = s.submit(input)
  expect(accepted).toMatchObject({ state: 'started', materials: [] })
  expect(s.start.mock.calls).toHaveLength(1)
  const explicit = s.submit({ ...workspace, request_key: 'explicit', resource_ids: [saved] })
  expect(explicit).toMatchObject({ state: 'started', materials: [{ id: saved, state: 'success' }] })
  const importing = s.submit({ ...workspace, request_key: 'importing', import_ids: [pending] })
  expect(importing).toMatchObject({ state: 'started', materials: [{ operation_id: pending, state: 'waiting' }] })
  const failed = s.submit({ ...workspace, request_key: 'failed', import_ids: [s.materialImport('failed-import', true)] })
  expect(failed).toMatchObject({ state: 'started', materials: [{ operation_id: 'failed-import', state: 'failed' }] })
  s.db.prepare("INSERT INTO records VALUES ('removed','task',99,'material.removed',?,'time')").run(JSON.stringify({ resource_id: saved }))
  finish(pending, s.resource('finished-pending', 3))
  await vi.advanceTimersByTimeAsync(251)
  expect(s.submit(input)).toMatchObject({ request_id: accepted.request_id, state: 'started', materials: [] })
  expect(s.status(importing.request_id)).toMatchObject({ state: 'started', materials: [{ id: 'finished-pending', state: 'success' }] })
  expect(s.status(explicit.request_id)).toMatchObject({ state: 'started', materials: [{ id: saved, state: 'removed' }] })
  expect(s.start).toHaveBeenCalledTimes(4)
})

it('holds large-material verification per request and rechecks single-Run admission after it resolves', async () => {
  const hold = deferred(), preflight = vi.fn(() => hold.promise), s = setup({ feedback: true, preflight })
  const a = s.submit({ resource_ids: [s.resource()] }), b = s.submit()
  expect(a.state).toBe('queued'); expect(b.state).toBe('started'); expect(s.queue.busy()).toBe(true)
  await vi.advanceTimersByTimeAsync(501)
  expect(preflight).toHaveBeenCalledTimes(1)
  hold.resolve(); await vi.advanceTimersByTimeAsync(0)
  expect(s.status(a.request_id).state).toBe('queued'); expect(s.queue.busy()).toBe(false)
  s.finish(b.run_id); await vi.advanceTimersByTimeAsync(251)
  expect(s.status(a.request_id).state).toBe('started')
  expect(s.start.mock.calls.filter(call => call[4] === a.request_id)).toHaveLength(1)
})

it('allows independent preflights in the same Task and keeps busy until each request finishes', async () => {
  const aHold = deferred(), bHold = deferred(), s = setup({ feedback: true, preflight: (_task, resources) => resources[0]!.id === 'a' ? aHold.promise : bHold.promise })
  const a = s.submit({ resource_ids: [s.resource('a')] }), b = s.submit({ resource_ids: [s.resource('b')] })
  expect([a.state, b.state]).toEqual(['queued', 'queued'])
  aHold.resolve(); await vi.advanceTimersByTimeAsync(0)
  expect(s.status(a.request_id).state).toBe('started'); expect(s.queue.busy()).toBe(true)
  bHold.resolve(); await vi.advanceTimersByTimeAsync(0)
  expect(s.status(b.request_id).state).toBe('queued'); expect(s.queue.busy()).toBe(false)
})

it('uses the host Run limit before preflight and immediately before each start', async () => {
  const s = setup({ canAdmit: (task, _request, db) => (db.prepare("SELECT count(*) n FROM harness_runs WHERE task_id=? AND state IN ('running','waiting')").get(task) as { n: number }).n < 2 })
  const a = s.submit(), b = s.submit(), c = s.submit()
  expect([a.state, b.state, c.state]).toEqual(['started', 'started', 'queued'])
  s.db.prepare("UPDATE harness_runs SET state='waiting',reason='unknown' WHERE id=?").run(a.run_id)
  await vi.advanceTimersByTimeAsync(251)
  expect(s.status(c.request_id).state).toBe('queued')
  s.finish(b.run_id); await vi.advanceTimersByTimeAsync(251)
  expect(s.status(c.request_id).state).toBe('started')
  expect(s.admit).toHaveBeenCalledWith('task', c.request_id)
})

it('does not start a request when host admission is lost at the final recheck', async () => {
  const s = setup({ feedback: true, canAdmit: () => true })
  s.admit!.mockReturnValueOnce(true).mockReturnValueOnce(false)
  const request = s.submit()
  expect(request.state).toBe('queued'); expect(s.start).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(251)
  expect(s.status(request.request_id).state).toBe('started')
  expect(s.start).toHaveBeenCalledTimes(1)
})

it.each(['cancel', 'configuration', 'epoch', 'task', 'resource'] as const)('does not revive a preflight request after its %s binding changes', async mode => {
  const hold = deferred(), s = setup({ feedback: true, preflight: () => hold.promise }), a = s.submit({ resource_ids: [s.resource()] })
  if (mode === 'cancel') s.queue.handle({ type: 'request.cancel', task_id: 'task', request_id: a.request_id })
  else if (mode === 'configuration') { s.changeConfiguration(); s.queue.invalidateConfiguration() }
  else if (mode === 'epoch') s.db.prepare("UPDATE requests SET input_json=json_set(input_json,'$.epoch','different') WHERE id=?").run(a.request_id)
  else if (mode === 'task') { s.db.prepare("UPDATE tasks SET state='stopped' WHERE id='task'").run(); s.queue.cancelTask('task') }
  else s.db.prepare("DELETE FROM task_resources WHERE task_id='task' AND resource_id='large'").run()
  hold.resolve(); await vi.advanceTimersByTimeAsync(0)
  expect(s.start).not.toHaveBeenCalled(); expect(s.queue.busy()).toBe(false)
  expect(s.status(a.request_id).state).not.toBe('started')
})

it('rechecks an unannounced configuration change when preflight returns', async () => {
  const hold = deferred(), s = setup({ feedback: true, preflight: () => hold.promise }), a = s.submit({ resource_ids: [s.resource()] })
  s.changeConfiguration(); hold.resolve(); await vi.advanceTimersByTimeAsync(0)
  expect(s.status(a.request_id)).toMatchObject({ state: 'confirmation_required', code: 'REQUEST_CONFIGURATION_CHANGED' })
  expect(s.start).not.toHaveBeenCalled()
})

it('confines preflight failure to its original request while the next request runs', async () => {
  const hold = deferred(), s = setup({ feedback: true, preflight: () => hold.promise }), a = s.submit({ resource_ids: [s.resource()] }), b = s.submit()
  hold.reject(new ContractError('RESOURCE_CORRUPT', 'Damaged material')); await vi.advanceTimersByTimeAsync(0)
  expect(s.status(a.request_id)).toMatchObject({ state: 'confirmation_required', code: 'RESOURCE_CORRUPT' })
  expect(s.status(b.request_id).state).toBe('started'); expect(s.start).toHaveBeenCalledTimes(1)
})

it('keeps a failed original request unconfirmed while an independent request starts', async () => {
  const s = setup({ feedback: true }), a = s.submit({ import_ids: [s.materialImport('failed', true)] }), b = s.submit()
  expect([a.state, b.state]).toEqual(['confirmation_required', 'started'])
  s.finish(b.run_id); await vi.advanceTimersByTimeAsync(251)
  expect(s.status(a.request_id).state).toBe('confirmation_required')
  const confirmed = s.queue.handle({ type: 'request.resolve', task_id: 'task', request_id: a.request_id, model_config_id: 'model', use_successful: true })
  expect(confirmed.state).toBe('started')
  expect(effectiveRequestMaterials(s.db, 'task', a.request_id)).toEqual({ mode: 'selected', resource_ids: [], import_ids: [] })
  expect(effectiveRequestMaterials(s.db, 'task', b.request_id)).toEqual({ mode: 'task-library' })
})

it('persists the replacement import without changing the original keyed payload', () => {
  const s = setup({ feedback: true }), a = s.materialImport('A', true), b = s.materialImport('B')
  s.db.prepare("UPDATE actions SET request_json=json_set(request_json,'$.retry_of',?) WHERE id=?").run(a,b)
  const submit = (id = a) => s.submit({ request_key: 'original', import_ids: [id] })
  const first = submit()
  expect(first.state).toBe('confirmation_required')
  const resolved = s.queue.handle({ type: 'request.resolve', task_id: 'task', request_id: first.request_id, model_config_id: 'model', replacements: [{ operation_id: a, new_operation_id: b }] })
  expect(resolved).toMatchObject({ request_id: first.request_id, materials: [{ operation_id: b, state: 'waiting' }] })
  expect(effectiveRequestMaterials(s.db, 'task', first.request_id)).toEqual({ mode: 'selected', resource_ids: [], import_ids: [b] })
  expect(submit()).toEqual(resolved)
  expect(() => submit(b)).toThrow(expect.objectContaining({ code: 'HARNESS_REQUEST_CONFLICT' }))
})

it('does not dispatch while storage availability is lost during preflight', async () => {
  const hold = deferred(), s = setup({ feedback: true, preflight: () => hold.promise }), a = s.submit({ resource_ids: [s.resource()] })
  s.available(false); hold.resolve(); await vi.advanceTimersByTimeAsync(0)
  expect(s.status(a.request_id).state).toBe('queued'); expect(s.start).not.toHaveBeenCalled()
  s.available(true); await vi.advanceTimersByTimeAsync(251)
  expect(s.status(a.request_id).state).toBe('started')
})

it('ignores a failed late preflight after its original request has been deleted', async () => {
  const hold = deferred(), s = setup({ feedback: true, preflight: () => hold.promise }), a = s.submit({ resource_ids: [s.resource()] })
  s.db.prepare('DELETE FROM harness_runs WHERE id=?').run(a.run_id)
  s.db.prepare('DELETE FROM requests WHERE id=?').run(a.request_id)
  hold.reject(Error('late result')); await vi.advanceTimersByTimeAsync(0)
  expect(s.queue.busy()).toBe(false); expect(s.start).not.toHaveBeenCalled()
})

it('scans the persistent queue in bounded pages across Tasks', async () => {
  const s = setup(); s.available(false)
  for (let n = 0; n < 55; n++) {
    const task = `task-${n}`
    s.db.prepare("INSERT INTO tasks(id,title,state,revision) VALUES (?,'Task','active',1)").run(task)
    s.submit({ task_id: task })
  }
  s.available(true); await vi.advanceTimersByTimeAsync(251)
  expect(s.start).toHaveBeenCalledTimes(50)
  await vi.advanceTimersByTimeAsync(250)
  expect(s.start).toHaveBeenCalledTimes(55)
})

it('revisits an earlier wait while new requests keep extending the queue', async () => {
  let blocked: string | undefined, ordinal = 0
  const s = setup({ canAdmit: (_task, request) => request !== blocked })
  const add = (count: number) => {
    s.available(false)
    for (let n = 0; n < count; n++) {
      const task = `task-${++ordinal}`
      s.db.prepare("INSERT INTO tasks(id,title,state,revision) VALUES (?,'Task','active',1)").run(task)
      const request = s.submit({ task_id: task })
      if (ordinal === 1) blocked = request.request_id
    }
    s.available(true)
  }
  add(55); await vi.advanceTimersByTimeAsync(251)
  const original = blocked!
  expect(s.start).toHaveBeenCalledTimes(49)
  add(50); blocked = undefined; await vi.advanceTimersByTimeAsync(250)
  expect(s.start).toHaveBeenCalledTimes(54)
  add(50); await vi.advanceTimersByTimeAsync(250)
  expect(s.db.prepare('SELECT state FROM requests WHERE id=?').get(original)).toEqual({ state: 'started' })
  expect(s.start).toHaveBeenCalledTimes(104)
})

for (const winner of ['submit', 'abandon'] as const) {
  it(`settles submission and abandonment at the same key: ${winner} wins`, async () => {
    const s = setup(), key = 'uncertain-key', gate = deferred()
    s.db.prepare("INSERT INTO tasks(id,title,state,revision) VALUES ('other','Other','active',1)").run()
    const send = () => s.submit({ request_key: key })
    const drop = () => s.queue.abandon('task', key)
    const second = gate.promise.then(winner === 'submit' ? drop : send)
    const independent = s.submit({ task_id: 'other', request_key: key, text: 'unrelated task' })
    expect(s.queue.statusByKey('task', key)).toBeNull()
    const first = winner === 'submit' ? send() : drop()
    gate.resolve()
    if (winner === 'submit') {
      expect(await second).toMatchObject({ request_id: first.request_id, run_id: first.run_id })
      expect(await Promise.all([Promise.resolve().then(send), Promise.resolve().then(send)])).toEqual([first, first])
      expect(() => s.submit({ request_key: key, text: 'new payload' })).toThrow(expect.objectContaining({ code: 'HARNESS_REQUEST_CONFLICT' }))
    } else {
      await expect(second).rejects.toMatchObject({ code: 'HARNESS_REQUEST_ABANDONED' })
      expect(drop()).toEqual(first)
      expect(() => s.submit({ request_key: key, text: 'new payload' })).toThrow(expect.objectContaining({ code: 'HARNESS_REQUEST_ABANDONED' }))
    }
    expect(s.queue.statusByKey('task', key)).toEqual(first)
    expect(s.queue.statusByKey('other', key)).toEqual(independent)
    const count = winner === 'submit' ? 1 : 0
    expect(s.db.prepare(`SELECT (SELECT count(*) FROM requests WHERE task_id='task') requests,
      (SELECT count(*) FROM records WHERE task_id='task' AND kind='message.user') inputs,
      (SELECT count(*) FROM harness_runs WHERE task_id='task') runs`).get()).toEqual({ requests: count, inputs: count, runs: count })
  })
}

it('returns an accepted feedback alias when abandoning its original key', () => {
  const s = setup()
  const original = s.submit({ request_key: 'feedback-original' })
  s.db.prepare('INSERT INTO harness_request_aliases VALUES (?,?,?,?)').run('task', 'feedback-alias', original.request_id, '{}')
  expect(s.queue.abandon('task', 'feedback-alias')).toEqual(original)
  expect(s.queue.statusByKey('task', 'feedback-alias')).toEqual(original)
  expect(s.db.prepare('SELECT count(*) FROM harness_abandoned_request_keys').pluck().get()).toBe(0)
})

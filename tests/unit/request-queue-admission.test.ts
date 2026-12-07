import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RequestQueue } from '../../src/runtime/request-queue'
import { RUNNER_LIMITS } from '../../src/runtime/runner/limits'
import { ContractError } from '../../src/shared/validation'
import { HarnessKernel, type HarnessRun } from '../../src/runtime/harness/kernel'
import { installHarnessSchema } from '../../src/runtime/harness/schema'
import { learningVariant } from '../../src/runtime/learning/harness-variant'
import { runtimeFeatures } from '../../src/runtime/features'

const coreSql = readFileSync(new URL('../../src/shared/contracts/001-core.sql', import.meta.url), 'utf8')
const runnerSql = readFileSync(new URL('../../src/shared/contracts/002-runner.sql', import.meta.url), 'utf8')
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
  withIngress?: boolean
} = {}) {
  const db = new Database(':memory:'); db.exec(coreSql); db.exec(runnerSql)
  db.prepare("INSERT INTO tasks(id,title,state,revision) VALUES ('task','Task','active',1)").run()
  let available = true, revision = 1, runSequence = 0
  const selection = vi.fn((id: string) => ({ id, revision }))
  const validate = vi.fn((task: string, id: string) => {
    const row = db.prepare('SELECT r.id,r.display_name,r.byte_length,r.media_type,r.sha256 FROM resources r JOIN task_resources t ON t.resource_id=r.id WHERE t.task_id=? AND r.id=?').get(task, id) as Record<string, any> | undefined
    if (!row) throw new ContractError('REQUEST_MATERIAL_UNAVAILABLE', 'Resource unavailable')
    return row
  })
  const start = vi.fn((task: string, _text: string, _config: string, _attachments: Record<string, any>[], request: string) => db.transaction(() => {
    const run = `run-${++runSequence}`
    db.prepare("INSERT INTO runs(id,task_id,request_id,state,runtime_epoch,limits_json,budget_json,created_at) VALUES (?,?,?,'running','epoch','{}','{}','time')").run(run, task, request)
    db.prepare("UPDATE requests SET state='started' WHERE id=? AND state='queued'").run(request)
    return run
  })())
  const admit = options.canAdmit ? vi.fn((task: string, request: string) => options.canAdmit!(task, request, db)) : undefined
  let pilot = false
  if (options.withIngress) installHarnessSchema(db)
  const kernel = new HarnessKernel(db, [learningVariant])
  const pilotStart = vi.fn((run: HarnessRun) => {
    db.prepare("UPDATE requests SET state='started' WHERE id=? AND state='queued'").run(run.requestId)
    db.prepare("UPDATE harness_runs SET state='running' WHERE id=?").run(run.id)
    return run.id
  })
  const queue = new RequestQueue(db, 'epoch', selection, validate, start, () => available, options.preflight, admit, options.withIngress ? (task, request, input) => {
    const record = `message-${request}`
    db.prepare("INSERT INTO records VALUES (?,?,(SELECT count(*)+1 FROM records WHERE task_id=?),'message.user',?,'time')").run(record, task, task, JSON.stringify({ text: input.text, request_id: request }))
    return { user_record_id: record }
  } : undefined, options.withIngress ? { kernel, variant: learningVariant.identity, pilot: () => pilot, start: pilotStart } : undefined)
  fixtures.push({ db, queue })
  const submit = (extra: Record<string, unknown> = {}) => queue.handle({ type: 'request.submit', task_id: 'task', text: 'original request', model_config_id: 'model', resource_ids: [], import_ids: [], ...extra })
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
  const finish = (run: string) => db.prepare("UPDATE runs SET state='completed' WHERE id=?").run(run)
  return { db, queue, submit, status, start, selection, validate, resource, materialImport, finish, admit, kernel, pilotStart, setPilot: (value: boolean) => { pilot = value }, available: (value: boolean) => { available = value }, changeConfiguration: () => { revision++ } }
}

it('binds each keyed send once, retaining its original engine after the switch changes', async () => {
  expect(runtimeFeatures({}).learningHarness).toBe(true)
  expect(runtimeFeatures({ PLIUNA_TEST_DATA: 'isolated', PLIUNA_TEST_LEARNING_BASELINE: '1', PLIUNA_ENABLE_LEARNING_HARNESS: '0' }).learningHarness).toBeUndefined()
  const s = setup({ withIngress: true, canAdmit: () => true })
  s.available(false)
  const legacy = s.submit({ request_key: 'client-a' })
  s.setPilot(true)
  expect(s.submit({ request_key: 'client-a' })).toEqual(legacy)
  expect(() => s.submit({ request_key: 'client-a', text: 'different' })).toThrow(expect.objectContaining({ code: 'HARNESS_REQUEST_CONFLICT' }))
  expect(() => s.submit({ request_key: 'client-a', model_config_id: 'different' })).toThrow(expect.objectContaining({ code: 'HARNESS_REQUEST_CONFLICT' }))
  const pilot = s.submit({ request_key: 'client-b' })
  const olderClient = s.submit({ text: 'client without a key' })
  expect(s.kernel.byRequest('task', legacy.request_id)).toMatchObject({ engine: 'legacy', targetId: legacy.request_id, generation: 1 })
  expect(s.kernel.byRequest('task', olderClient.request_id)).toBeUndefined()
  expect(s.kernel.byRequest('task', pilot.request_id)).toMatchObject({ engine: 'harness', targetId: pilot.request_id, generation: 1, inputRecordId: `message-${pilot.request_id}` })
  s.setPilot(false); s.available(true)
  await vi.advanceTimersByTimeAsync(251)
  expect(s.pilotStart).toHaveBeenCalledTimes(1)
  expect(s.start.mock.calls.map(call => call[4])).toEqual([legacy.request_id, olderClient.request_id])
  expect(s.submit({ request_key: 'client-b' })).toMatchObject({ request_id: pilot.request_id, run_id: pilot.run_id })
  expect(s.db.prepare('SELECT count(*) n FROM records').get()).toEqual({ n: 3 })
})

it('keeps late results attached to their own persisted input and run', () => {
  const s = setup({ withIngress: true, canAdmit: () => true }); s.setPilot(true)
  const a = s.submit({ request_key: 'first', text: 'first question' }), b = s.submit({ request_key: 'second', text: 'second question' })
  s.db.prepare("UPDATE harness_runs SET state='completed' WHERE id=?").run(b.run_id)
  expect(s.status(a.request_id)).toMatchObject({ text: 'first question', run_id: a.run_id, run_state: 'running' })
  expect(s.status(b.request_id)).toMatchObject({ text: 'second question', run_id: b.run_id, run_state: 'completed' })
  s.db.prepare("UPDATE harness_runs SET state='failed' WHERE id=?").run(a.run_id)
  expect(s.status(b.request_id)).toMatchObject({ run_id: b.run_id, run_state: 'completed' })
  expect(s.submit({ request_key: 'first', text: 'first question' })).toMatchObject({ run_id: a.run_id, run_state: 'failed' })
  expect(s.pilotStart).toHaveBeenCalledTimes(2)
})

it('lets a ready request pass an importing request without changing its original bindings', () => {
  const s = setup(), operation = s.materialImport(), a = s.submit({ text: 'wait for my material', import_ids: [operation] })
  const original = s.db.prepare('SELECT input_json,config_selection_json FROM requests WHERE id=?').get(a.request_id)
  const ready = s.resource('ready', 3), b = s.submit({ text: 'independent ready goal', resource_ids: [ready] })
  expect(a.state).toBe('queued'); expect(b.state).toBe('started')
  expect(s.db.prepare('SELECT input_json,config_selection_json FROM requests WHERE id=?').get(a.request_id)).toEqual(original)
  expect(s.start).toHaveBeenCalledWith('task', 'independent ready goal', 'model', [{ kind: 'resource', id: ready }], b.request_id)
})

it('starts workspace requests without waiting for imports or freezing the library', async () => {
  const s = setup({ withIngress: true, canAdmit: () => true })
  s.setPilot(true)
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
  expect(s.pilotStart.mock.calls).toHaveLength(1)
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
  expect(s.pilotStart).toHaveBeenCalledTimes(4)
})

it('holds large-material verification per request and rechecks single-Run admission after it resolves', async () => {
  const hold = deferred(), preflight = vi.fn(() => hold.promise), s = setup({ preflight })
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
  const aHold = deferred(), bHold = deferred(), s = setup({ preflight: (_task, resources) => resources[0]!.id === 'a' ? aHold.promise : bHold.promise })
  const a = s.submit({ resource_ids: [s.resource('a')] }), b = s.submit({ resource_ids: [s.resource('b')] })
  expect([a.state, b.state]).toEqual(['queued', 'queued'])
  aHold.resolve(); await vi.advanceTimersByTimeAsync(0)
  expect(s.status(a.request_id).state).toBe('started'); expect(s.queue.busy()).toBe(true)
  bHold.resolve(); await vi.advanceTimersByTimeAsync(0)
  expect(s.status(b.request_id).state).toBe('queued'); expect(s.queue.busy()).toBe(false)
})

it('uses the host Run limit before preflight and immediately before each start', async () => {
  const s = setup({ canAdmit: (task, _request, db) => (db.prepare("SELECT count(*) n FROM runs WHERE task_id=? AND state IN ('running','waiting')").get(task) as { n: number }).n < RUNNER_LIMITS.admission.producer_runs_per_task })
  const a = s.submit(), b = s.submit(), c = s.submit()
  expect([a.state, b.state, c.state]).toEqual(['started', 'started', 'queued'])
  s.db.prepare("UPDATE runs SET state='waiting',wait_reason='unknown' WHERE id=?").run(a.run_id)
  await vi.advanceTimersByTimeAsync(251)
  expect(s.status(c.request_id).state).toBe('queued')
  s.finish(b.run_id); await vi.advanceTimersByTimeAsync(251)
  expect(s.status(c.request_id).state).toBe('started')
  expect(s.admit).toHaveBeenCalledWith('task', c.request_id)
})

it('does not start a request when host admission is lost at the final recheck', async () => {
  const s = setup({ canAdmit: () => true })
  s.admit!.mockReturnValueOnce(true).mockReturnValueOnce(false)
  const request = s.submit()
  expect(request.state).toBe('queued'); expect(s.start).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(251)
  expect(s.status(request.request_id).state).toBe('started')
  expect(s.start).toHaveBeenCalledTimes(1)
})

it.each(['call', 'cleanup'] as const)('keeps the legacy %s guard and lets an explicit host own resource admission', kind => {
  for (const host of [false, true]) {
    const s = setup(host ? { canAdmit: () => true } : {})
    if (kind === 'call') s.db.prepare("INSERT INTO calls(id,task_id,capability_id,state,dispatch,delivery,input_json,limits_json,commit_valid,created_at) VALUES ('call','task','tool','executing','sent','pending','{}','{}',1,'time')").run()
    else s.db.prepare("INSERT INTO cleanup_jobs(id,task_id,owner_kind,owner_id,necessary,state,detail_json) VALUES ('cleanup','task','call','call',1,'pending','{}')").run()
    expect(s.submit().state).toBe(host ? 'started' : 'queued')
  }
})

it.each(['cancel', 'configuration', 'epoch', 'task', 'resource'] as const)('does not revive a preflight request after its %s binding changes', async mode => {
  const hold = deferred(), s = setup({ preflight: () => hold.promise }), a = s.submit({ resource_ids: [s.resource()] })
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
  const hold = deferred(), s = setup({ preflight: () => hold.promise }), a = s.submit({ resource_ids: [s.resource()] })
  s.changeConfiguration(); hold.resolve(); await vi.advanceTimersByTimeAsync(0)
  expect(s.status(a.request_id)).toMatchObject({ state: 'confirmation_required', code: 'REQUEST_CONFIGURATION_CHANGED' })
  expect(s.start).not.toHaveBeenCalled()
})

it('confines preflight failure to its original request while the next request runs', async () => {
  const hold = deferred(), s = setup({ preflight: () => hold.promise }), a = s.submit({ resource_ids: [s.resource()] }), b = s.submit()
  hold.reject(new ContractError('RESOURCE_CORRUPT', 'Damaged material')); await vi.advanceTimersByTimeAsync(0)
  expect(s.status(a.request_id)).toMatchObject({ state: 'confirmation_required', code: 'RESOURCE_CORRUPT' })
  expect(s.status(b.request_id).state).toBe('started'); expect(s.start).toHaveBeenCalledTimes(1)
})

it('keeps a failed original request unconfirmed while an independent request starts', async () => {
  const s = setup(), a = s.submit({ import_ids: [s.materialImport('failed', true)] }), b = s.submit()
  expect([a.state, b.state]).toEqual(['confirmation_required', 'started'])
  s.finish(b.run_id); await vi.advanceTimersByTimeAsync(251)
  expect(s.status(a.request_id).state).toBe('confirmation_required')
  const confirmed = s.queue.handle({ type: 'request.resolve', task_id: 'task', request_id: a.request_id, model_config_id: 'model', use_successful: true })
  expect(confirmed.state).toBe('started')
})

it('does not dispatch while storage availability is lost during preflight', async () => {
  const hold = deferred(), s = setup({ preflight: () => hold.promise }), a = s.submit({ resource_ids: [s.resource()] })
  s.available(false); hold.resolve(); await vi.advanceTimersByTimeAsync(0)
  expect(s.status(a.request_id).state).toBe('queued'); expect(s.start).not.toHaveBeenCalled()
  s.available(true); await vi.advanceTimersByTimeAsync(251)
  expect(s.status(a.request_id).state).toBe('started')
})

it('ignores a failed late preflight after its original request has been deleted', async () => {
  const hold = deferred(), s = setup({ preflight: () => hold.promise }), a = s.submit({ resource_ids: [s.resource()] })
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

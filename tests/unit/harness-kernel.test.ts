import { afterEach, expect, it, vi } from 'vitest'
import Database from 'better-sqlite3'
import coreSql from '../../src/shared/contracts/001-core.sql?raw'
import { HarnessKernel, type DelegatedWork, type HarnessVariant } from '../../src/runtime/harness/kernel'
import { SegmentLedger } from '../../src/runtime/harness/segments'
import { runModelWork, type HarnessTool, type ModelCheckpoint } from '../../src/runtime/harness/model-turn'
import type { ChatMessage, Completion } from '../../src/runtime/model/adapter'
import { purgeRunnerTask, readBusinessSchema, upgradeCandidate } from '../../src/runtime/schema-upgrade'
import { ContentService } from '../../src/runtime/harness/content-service'
import { workTools } from '../../src/runtime/harness/work-tools'
import { ContractError, structuredError } from '../../src/shared/validation'
import { diagnosticContext, issue } from '../../src/shared/input-diagnostic'
import { recordSnapshot, storedRecord } from '../helpers/structured-record'

const databases: Database.Database[] = []
afterEach(() => { for (const db of databases.splice(0)) db.close() })

it('keeps a running tool schema valid after validator eviction without sharing another run’s shape', async () => {
  const applied: string[] = []
  const tool = (slot: string): HarnessTool => ({ definition: { type: 'function', function: { name: 'publish', description: 'Publish a scoped slot',
    parameters: { type: 'object', required: ['slot'], properties: { slot: { const: slot } }, additionalProperties: false } } },
    run: input => { applied.push(String(input.slot)); return {} } })
  const reply: Completion = { text: 'done', finish: 'stop', calls: [] }
  const call = (slot: string): Completion => ({ text: '', finish: 'tool_calls', calls: [{ type: 'function', id: 'call',
    function: { name: 'publish', arguments: JSON.stringify({ slot }) } }] })
  const signal = new AbortController().signal
  const limits = { repetitions: 2 }
  let admit!: (result: Completion) => void
  const delayed = new Promise<Completion>(resolve => { admit = resolve })
  const first = runModelWork([], [tool('initial')], { guard() {}, settle() {}, complete: vi.fn().mockReturnValueOnce(delayed).mockResolvedValue(reply) }, signal, limits)
  for (let index = 0; index < 70; ++index) {
    await runModelWork([], [tool(`slot-${index}`)], { guard() {}, settle() {}, async complete() { return reply } }, signal, limits)
  }
  const receipts = vi.fn()
  await runModelWork([], [tool('slot-69')], { guard() {}, settle: receipts, complete: vi.fn().mockResolvedValueOnce(call('initial')).mockResolvedValue(reply) }, signal, limits)
  admit(call('initial'))
  await expect(first).resolves.toEqual({ state: 'completed', text: 'done' })
  expect(receipts).toHaveBeenCalledWith(expect.objectContaining({ status: 'invalid', code: 'HARNESS_TOOL_ARGUMENTS' }), 1, 0, expect.any(Object))
  expect(applied).toEqual(['initial'])
})

it.each([true, false])('gives sibling input failures one correction turn without unbounded repeats (corrected: %s)', async corrected => {
  const run = vi.fn((input: { slot?: unknown }) => input.slot)
  const publish: HarnessTool = { definition: { type: 'function', function: { name: 'publish', description: 'Publish a page',
    parameters: { type: 'object', required: ['slot'], properties: { slot: { type: 'string' } }, additionalProperties: false } } }, run }
  const group = (prefix: string, valid = false): Completion => ({ text: '', finish: 'tool_calls', calls: [1, 2].map(i => ({ type: 'function', id: `${prefix}-${i}`,
    function: { name: 'publish', arguments: JSON.stringify({ slot: valid ? `page-${i}` : i }) } })) })
  const complete = vi.fn().mockResolvedValueOnce(group('initial')).mockResolvedValueOnce(group('repair', corrected))
    .mockResolvedValueOnce({ text: 'Two pages.', finish: 'stop', calls: [] })
  let checkpoint: ModelCheckpoint | undefined
  const settle = vi.fn().mockImplementationOnce((_receipt, _round, _ordinal, state: ModelCheckpoint) => {
    checkpoint = structuredClone(state)
    throw Error('Interrupted after first receipt')
  })
  const host = { guard() {}, complete, settle }, signal = new AbortController().signal, limits = { repetitions: 2 }
  await expect(runModelWork([], [publish], host, signal, limits)).rejects.toThrow('Interrupted after first receipt')
  const result = await runModelWork([], [publish], host, signal, limits, checkpoint)
  expect(complete.mock.calls[1]![0].filter((message: { role: string }) => message.role === 'tool').map((message: { tool_call_id: string; content: string }) =>
    [message.tool_call_id, JSON.parse(message.content).status])).toEqual([['initial-1', 'invalid'], ['initial-2', 'invalid']])
  expect(result).toEqual(corrected ? { state: 'completed', text: 'Two pages.' } : { state: 'blocked', reason: 'HARNESS_TOOL_NO_PROGRESS', cause: 'HARNESS_TOOL_ARGUMENTS' })
  expect(complete).toHaveBeenCalledTimes(corrected ? 3 : 2)
  expect(run.mock.calls.map(([input]) => input.slot)).toEqual(corrected ? ['page-1', 'page-2'] : [])
  expect(settle.mock.calls.slice(2).map(([receipt]) => receipt.status)).toEqual(corrected ? ['ok', 'ok'] : ['blocked', 'blocked'])
})

it('stops the same schema fault despite changing extra field names', async () => {
  const tool: HarnessTool = { definition: { type: 'function', function: { name: 'publish', description: 'Publish a page',
    parameters: { type: 'object', additionalProperties: false } } }, run: vi.fn() }
  const complete = vi.fn(async (): Promise<Completion> => {
    const id = `attempt-${complete.mock.calls.length}`
    return { text: '', finish: 'tool_calls', calls: [{ id, type: 'function', function: { name: 'publish', arguments: JSON.stringify({ [id]: true }) } }] }
  })
  const settle = vi.fn()
  const result = await runModelWork([], [tool], { guard() {}, settle, complete }, new AbortController().signal, { repetitions: 2 })
  expect(result).toEqual({ state: 'blocked', reason: 'HARNESS_TOOL_NO_PROGRESS', cause: 'HARNESS_TOOL_ARGUMENTS' })
  expect(complete).toHaveBeenCalledTimes(2)
  expect(tool.run).not.toHaveBeenCalled()
  expect(settle.mock.calls.map(([receipt]) => [receipt.status, receipt.code])).toEqual([
    ['invalid', 'HARNESS_TOOL_ARGUMENTS'], ['blocked', 'HARNESS_TOOL_ARGUMENTS'],
  ])
})

it.each([false, true])('keeps the same execution diagnostics after restart (parallel: %s)', async parallel => {
  const run = vi.fn((input: Readonly<Record<string, unknown>>) => {
    if (input.key !== 'bad') return { title: 'Existing work' }
    throw structuredError('FIXTURE_INVALID', diagnosticContext('audit', 'operation_input', 'resubmit_tool_call'), [
      { ...issue('STALE_REFERENCE', '/key', 'A current key', 'Use the current key from the successful sibling.'), observed: 'bad' },
    ], 'The reference is stale.')
  })
  const tools: HarnessTool[] = [{ definition: { type: 'function', function: { name: 'audit', description: 'Inspect a record',
    parameters: { type: 'object', required: ['key'], properties: { key: { type: 'string' } } } } }, interruptibleRead: true, run }]
  const batch: Completion = { text: '', finish: 'tool_calls', calls: (parallel ? ['bad', 'good'] : ['bad']).map(key => ({
    type: 'function', id: key, function: { name: 'audit', arguments: JSON.stringify({ key }) },
  })) }
  const signal = new AbortController().signal
  let checkpoint: ModelCheckpoint | undefined
  const interrupt = vi.fn().mockResolvedValueOnce(batch).mockRejectedValueOnce(new Error('simulated process stop'))
  await expect(runModelWork([], tools, { guard() {}, settle() {}, complete: interrupt,
    checkpoint: value => { checkpoint = structuredClone(value) } }, signal, {})).rejects.toThrow('simulated process stop')
  const complete = vi.fn(async (messages: ChatMessage[]): Promise<Completion> => {
    const receipt = JSON.parse(messages.find(item => item.tool_call_id === 'bad')!.content!)
    expect(receipt).toMatchObject({ status: 'failed', code: 'FIXTURE_INVALID', message: 'The reference is stale.',
      diagnostic: { issues: [{ path: '/key', expected: 'A current key', observed: 'bad' }] },
      fields: [{ path: '/arguments/key', fix: 'Use the current key from the successful sibling.' }] })
    if (parallel) expect(JSON.parse(messages.find(item => item.tool_call_id === 'good')!.content!)).toMatchObject({ status: 'ok', data: { title: 'Existing work' } })
    return { text: '', finish: 'stop', calls: [] }
  })
  await expect(runModelWork([], tools, { guard() {}, settle() {}, complete }, signal, {}, checkpoint)).resolves.toEqual({ state: 'completed' })
  expect(run).toHaveBeenCalledTimes(parallel ? 2 : 1)
})

function database() {
  const db = new Database(':memory:'); databases.push(db)
  db.exec(coreSql)
  for (const name of ['a', 'b']) {
    db.prepare("INSERT INTO tasks (id,title,state,revision) VALUES (?,?,'active',1)").run(name, `Task ${name}`)
    db.prepare("INSERT INTO requests VALUES (?,?,'queued','{}',?,'today')").run(`request-${name}`, name, JSON.stringify({ body: `private input ${name}` }))
    db.prepare("INSERT INTO records VALUES (?,?,1,'input',?,'today')").run(`record-${name}`, name, JSON.stringify({ body: `private input ${name}` }))
  }
  return db
}

const dialogue: HarnessVariant = {
  identity: { id: 'dialogue', version: 1 },
  initialWork: () => [{ key: 'reply', kind: 'response', lane: 'foreground' }],
}
const batch: HarnessVariant = {
  identity: { id: 'batch', version: 2 },
  initialWork: () => ['left', 'right'].map(key => ({ key, kind: 'inspect', lane: 'background' })),
}
function admission(task: string, variant: HarnessVariant) {
  return { taskId: task, requestId: `request-${task}`, inputRecordId: `record-${task}`, requestKey: 'same-client-key',
    engine: 'harness' as const, targetId: 'new', generation: 1, variant: variant.identity }
}

it('atomically registers work with explicit dependencies and preserves children after their parent ends', () => {
  const db = database(); upgradeCandidate(db)
  const kernel = new HarnessKernel(db, [dialogue]), ledger = new SegmentLedger(db, kernel)
  const run = kernel.accept(admission('a', dialogue)), parent = kernel.activate(run)
  const attempt = ledger.claim(run, parent, { resource: 'tool', leaseMs: 10_000, estimatedInput: 0 })!
  const sameRights = new Set(['notes:read', 'draft:write']), valid = () => ledger.qualify(run, parent, attempt)
  const spec = (key: string, needs: string[] = [], grants = ['notes:read']): DelegatedWork => ({ key, kind: 'task', lane: 'background', instruction: `Handle ${key}`, grants, needs })
  expect(() => kernel.registerWork(run, parent, [spec('cycle-a', ['cycle-b']), spec('cycle-b', ['cycle-a'])], sameRights, valid))
    .toThrow(expect.objectContaining({ code: 'HARNESS_WORK_DEPENDENCY_INVALID' }))
  expect(() => kernel.registerWork(run, parent, [spec('legitimate'), spec('forbidden', [], ['elsewhere:write'])], sameRights, valid))
    .toThrow(expect.objectContaining({ code: 'HARNESS_WORK_ACCESS_DENIED' }))
  expect(kernel.work('a', run.id)).toEqual([parent])
  const batch = [spec('first'), spec('second', ['first']), spec('independent')]
  const [first, second, independent] = kernel.registerWork(run, parent, batch, sameRights, valid)
  expect(kernel.registerWork(run, parent, batch, sameRights, valid)).toEqual([first, second, independent])
  expect(kernel.readyWork(run).map(item => item.key)).toEqual(['first', 'independent'])
  expect(() => kernel.activate(run, undefined, 'second')).toThrow(expect.objectContaining({ code: 'HARNESS_WORK_INVALID' }))
  const running = kernel.activate(run, undefined, 'first')
  const firstLease = ledger.claim(run, running, { resource: 'tool', leaseMs: 10_000, estimatedInput: 0 })!
  expect(() => kernel.registerWork(run, running, [spec('escalation', [], ['draft:write'])], sameRights, () => ledger.qualify(run, running, firstLease)))
    .toThrow(expect.objectContaining({ code: 'HARNESS_WORK_ACCESS_DENIED' }))
  expect(kernel.workRegistration(run, running, new Set())?.grants).toEqual([])
  ledger.settle(attempt)
  kernel.finish(run, parent, { state: 'completed' })
  expect(() => kernel.registerWork(run, parent, [spec('late')], sameRights, valid)).toThrow(expect.objectContaining({ code: 'HARNESS_RUN_INACTIVE' }))
  expect(kernel.run('a', run.id).state).toBe('running')
  expect(kernel.work('a', run.id).map(item => [item.key, item.state])).toEqual([
    ['reply', 'completed'], ['first', 'running'], ['second', 'ready'], ['independent', 'ready'],
  ])
  ledger.settle(firstLease); kernel.finish(run, running, { state: 'completed' })
  const reopened = new HarnessKernel(db, [dialogue]); reopened.restore('work-epoch')
  expect(reopened.readyWork(run).map(item => item.key)).toEqual(['second', 'independent'])
  expect(reopened.workRegistration(run, second!, sameRights)).toEqual({ parentId: parent.id, instruction: 'Handle second', grants: ['notes:read'], needs: ['first'] })
})

it('uses the same registration, reads, writes and wait recovery for a plain record adapter', async () => {
  const db = database(); upgradeCandidate(db)
  const record = storedRecord(db), service = new ContentService(db, [record.adapter]), snapshot = { ...recordSnapshot(), taskId: 'a' }
  service.index.install(snapshot, null); record.seed(snapshot, { first: 'First record.', second: 'Second record.' })
  let kernel = new HarnessKernel(db, [dialogue]), ledger = new SegmentLedger(db, kernel)
  const run = kernel.accept(admission('a', dialogue)), original = kernel.activate(run)
  const grants = () => new Set<string>(), authority = { taskId: 'a', principal: original.id, valid() {}, allows: () => true }
  const calls = (...items: [string, string, unknown][]): Completion => ({ text: '', finish: 'tool_calls', calls: items.map(([id, name, input]) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(input) } })) })
  const result = (messages: ChatMessage[], id: string) => JSON.parse(messages.find(message => message.tool_call_id === id)!.content!).data
  const stop = { text: '', finish: 'stop', calls: [] } as const
  const options = (work: typeof original, complete: (messages: ChatMessage[]) => Promise<Completion>) => ({
    complete, guard: () => kernel.guard(run, work), park: (round: number) => kernel.parkOnWork(run, work, round),
    checkpoint: (state: ModelCheckpoint) => kernel.checkpoint(run, work, state),
    settle: (...args: Parameters<HarnessKernel['settleCall']> extends [unknown, unknown, ...infer P] ? P : never) => kernel.settleCall(run, work, ...args),
  })
  const tools = (work: typeof original) => [...workTools(kernel, run, work, grants, () => undefined), ...service.readTools(authority), ...service.writeTools(authority)]
  const signal = new AbortController().signal
  const first = options(original, async messages => messages.some(message => message.tool_call_id === 'register-record-work')
    ? calls(['wait-record', 'await_work', { key: 'verify' }], ['read-first', 'content_read', { documentId: 'notes', blockId: 'first' }], ['read-second', 'content_read', { documentId: 'notes', blockId: 'second' }])
    : calls(['register-record-work', 'register_work', { items: [{ key: 'verify', instruction: 'Verify the report', grants: [] }] }]))
  await expect(runModelWork([], tools(original), first, signal, {})).resolves.toEqual({ state: 'waiting' })
  expect(db.prepare("SELECT state FROM harness_waits WHERE work_id=?").pluck().all(original.id)).toEqual(['open'])
  expect(ledger.usage(run.id).reserved).toBe(0)
  kernel = new HarnessKernel(db, [dialogue]); kernel.restore('records-epoch'); ledger = new SegmentLedger(db, kernel)
  const child = kernel.activate(run, undefined, 'verify')
  kernel.finish(run, child, { state: 'completed' })
  const restored = kernel.activate(run, undefined, original.key)
  const next = options(restored, async messages => {
    if (messages.some(message => message.tool_call_id === 'write-first')) {
      expect(result(messages, 'write-first')).toMatchObject({ state: 'committed', document: { version: '2' } })
      return { ...stop, calls: [] }
    }
    expect(result(messages, 'read-second').body).toBe('Second record.')
    return calls(['write-first', 'content_submit', { documentId: 'notes', version: '1', readRefs: [result(messages, 'read-first').readRef], edits: [{ type: 'replace', blockId: 'first', body: 'Verified.' }] }])
  })
  await expect(runModelWork([], tools(restored), next, signal, {}, kernel.readCheckpoint(run, restored))).resolves.toEqual({ state: 'completed' })
  expect(record.readBody(service.index.get(snapshot)!)).toMatchObject({ first: 'Verified.', second: 'Second record.' })
  expect(db.prepare("SELECT state FROM harness_waits WHERE work_id=?").pluck().all(original.id)).toEqual(['resolved'])
})

it('runs different versioned admission policies with the same persisted work and event contract', () => {
  const db = database(); upgradeCandidate(db)
  const kernel = new HarnessKernel(db, [dialogue, batch], () => 250)
  const a = kernel.accept(admission('a', dialogue)), b = kernel.accept(admission('b', batch))
  expect(a).toMatchObject({ state: 'queued', variantId: 'dialogue', variantVersion: 1, inputRecordId: 'record-a' })
  expect(b).toMatchObject({ state: 'queued', variantId: 'batch', variantVersion: 2, inputRecordId: 'record-b' })
  expect(kernel.work('a', a.id)).toMatchObject([{ key: 'reply', lane: 'foreground', state: 'ready' }])
  expect(kernel.work('b', b.id)).toMatchObject([{ key: 'left', lane: 'background' }, { key: 'right', lane: 'background' }])
  expect(kernel.events('b', b.id)).toMatchObject([{ kind: 'run.accepted', refId: 'record-b', createdAt: 250 }])
  expect(() => kernel.work('a', b.id)).toThrow(expect.objectContaining({ code: 'HARNESS_RUN_NOT_FOUND' }))
  expect(() => kernel.variant({ id: 'batch', version: 3 })).toThrow(expect.objectContaining({ code: 'HARNESS_VARIANT_UNAVAILABLE' }))
})

it('installs on an existing database and leaves source records in their original tables', () => {
  const db = database()
  const previous = db.prepare('SELECT * FROM records ORDER BY id').all()
  upgradeCandidate(db); upgradeCandidate(db)
  expect(readBusinessSchema(db)).toBe(2)
  expect(db.prepare('SELECT * FROM records ORDER BY id').all()).toEqual(previous)
  const kernel = new HarnessKernel(db, [dialogue])
  expect(() => kernel.accept({ ...admission('a', dialogue), inputRecordId: 'record-b' })).toThrow(expect.objectContaining({ code: 'HARNESS_INPUT_INVALID' }))
  const run = kernel.accept(admission('a', dialogue))
  const executionTables = ['harness_runs', 'harness_work', 'harness_events']
  for (const table of executionTables) expect(JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())).not.toContain('private input')
  db.transaction(() => purgeRunnerTask(db, 'a'))()
  expect(kernel.byRequest('a', 'request-a')).toBeUndefined()
  for (const table of executionTables) expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([])
  expect(db.prepare('SELECT * FROM records ORDER BY id').all()).toEqual(previous)
  expect(() => kernel.run('a', run.id)).toThrow(expect.objectContaining({ code: 'HARNESS_RUN_NOT_FOUND' }))
})

it('keeps a model slot for the foreground and gives it back when a segment parks', () => {
  const db = database(); upgradeCandidate(db)
  const kernel = new HarnessKernel(db, [dialogue, batch]), clock = () => 100
  const ledger = new SegmentLedger(db, kernel, clock, { capacity: { model: { total: 2, foregroundReserve: 1 }, tool: { total: 2, foregroundReserve: 1 } } })
  const background = kernel.accept(admission('b', batch)), foreground = kernel.accept(admission('a', dialogue))
  const bgWork = kernel.activate(background), fgWork = kernel.activate(foreground)
  const next = kernel.work(background.taskId, background.id).find(item => item.id !== bgWork.id)!
  db.prepare("UPDATE harness_work SET state='running' WHERE id=?").run(next.id)
  const bounds = { resource: 'model' as const, leaseMs: 200, estimatedInput: 20, maxOutput: 10 }
  const first = ledger.claim(background, bgWork, bounds)!
  expect(first).not.toBeNull()
  expect(ledger.claim(background, next, bounds)).toBeNull()
  expect(ledger.claim(foreground, fgWork, bounds)).not.toBeNull()
  expect(ledger.settle(first)).toBe(true)
  expect(ledger.claim(background, next, bounds)).not.toBeNull()
})

it('expires write permission and records known or unknown token usage exactly once', () => {
  const db = database(); upgradeCandidate(db)
  let time = 100
  const kernel = new HarnessKernel(db, [dialogue]), ledger = new SegmentLedger(db, kernel, () => time)
  const run = kernel.accept(admission('a', dialogue)), work = kernel.activate(run)
  db.prepare('INSERT INTO harness_budgets(run_id,token_limit) VALUES (?,?)').run(run.id, 45)
  const bounds = { resource: 'model' as const, leaseMs: 10, estimatedInput: 10, maxOutput: 20 }
  const stale = ledger.claim(run, work, bounds)!
  ledger.dispatched(run, work, stale)
  time = 110
  expect(() => ledger.qualify(run, work, stale)).toThrow(expect.objectContaining({ code: 'HARNESS_LEASE_EXPIRED' }))
  const fresh = ledger.claim(run, work, bounds)!
  expect(fresh.outputLimit).toBe(20)
  expect(ledger.usage(run.id)).toEqual({ input: 0, output: 0, reserved: 30, unknown: 30, unknownAttempts: 1 })
  expect(ledger.settle(stale, { input: 8, output: 3 })).toBe(true)
  expect(ledger.settle(stale, { input: 8, output: 3 })).toBe(false)
  expect(() => ledger.authorizeResult(run, work, stale)).toThrow(expect.objectContaining({ code: 'HARNESS_LEASE_EXPIRED' }))
  expect(ledger.usage(run.id)).toEqual({ input: 8, output: 3, reserved: 30, unknown: 0, unknownAttempts: 0 })
  ledger.dispatched(run, work, fresh)
  ledger.settle(fresh)
  expect(ledger.usage(run.id)).toEqual({ input: 8, output: 3, reserved: 0, unknown: 30, unknownAttempts: 1 })
})

it('fences a dispatched attempt of the previous generation before and after recovery', () => {
  const db = database(); upgradeCandidate(db)
  const kernel = new HarnessKernel(db, [dialogue]), ledger = new SegmentLedger(db, kernel)
  const input = admission('a', dialogue), previous = kernel.accept(input), work = kernel.activate(previous)
  const attempt = ledger.claim(previous, work, { resource: 'tool', leaseMs: 10_000, estimatedInput: 0 })!
  ledger.dispatched(previous, work, attempt)
  kernel.declareDelivery(previous, work, [{ key: 'receipt', required: true }])
  const oldResult = kernel.candidate(previous, work, 'receipt', attempt.id, 'late', () => ledger.qualify(previous, work, attempt))
  db.prepare("INSERT INTO requests VALUES ('new-request','a','queued','{}','{}','today')").run()
  db.prepare("INSERT INTO records VALUES ('new-record','a',2,'input','{}','today')").run()
  const current = kernel.accept({ ...input, requestId: 'new-request', inputRecordId: 'new-record', requestKey: 'new-key', generation: 2 })
  const write = vi.fn(() => ({ ref: 'old-published', version: 1 }))
  const late = () => kernel.confirm(previous, work, oldResult, () => ledger.qualify(previous, work, attempt), write)
  expect(late).toThrow(expect.objectContaining({ code: 'HARNESS_CANDIDATE_STALE' }))
  kernel.restore('replacement-epoch')
  expect(kernel.run('a', previous.id)).toMatchObject({ state: 'cancelled', reason: 'HARNESS_GENERATION_SUPERSEDED' })
  expect(db.prepare("SELECT count(*) FROM harness_attempts WHERE run_id=? AND state='active'").pluck().get(previous.id)).toBe(0)
  expect(() => kernel.activate(previous)).toThrow(expect.objectContaining({ code: 'HARNESS_RUN_INACTIVE' }))
  expect(late).toThrow()
  expect(write).not.toHaveBeenCalled()
  const next = kernel.activate(current)
  kernel.finish(current, next, { state: 'completed' })
  expect(kernel.run('a', current.id).state).toBe('completed')
  expect(kernel.delivery(previous, 'receipt')).toBeUndefined()
})

it('keeps a live model lease past its initial expiry without reviving an expired lease', async () => {
  vi.useFakeTimers()
  try {
    const db = database(); upgradeCandidate(db)
    const kernel = new HarnessKernel(db, [dialogue]), ledger = new SegmentLedger(db, kernel)
    const run = kernel.accept(admission('a', dialogue)), work = kernel.activate(run)
    const attempt = ledger.claim(run, work, { resource: 'model', leaseMs: 30, estimatedInput: 10 })!
    const live = ledger.keepAlive(run, work, attempt, 30, new AbortController().signal)
    try {
      await vi.advanceTimersByTimeAsync(90)
      expect(live.signal.aborted).toBe(false)
      expect(() => ledger.qualify(run, work, attempt)).not.toThrow()
      vi.setSystemTime(Date.now() + 60)
      await vi.advanceTimersByTimeAsync(10)
      expect(live.signal.reason).toMatchObject({ code: 'HARNESS_LEASE_EXPIRED' })
      expect(() => ledger.qualify(run, work, attempt)).toThrow(expect.objectContaining({ code: 'HARNESS_LEASE_EXPIRED' }))
    } finally { live.close() }
  } finally { vi.useRealTimers() }
})

it('matches a durable inbox before or after a wait, across recovery, only once', () => {
 const db = database(); upgradeCandidate(db)
 const kernel = new HarnessKernel(db, [dialogue]), run = kernel.accept(admission('a', dialogue)), work = kernel.activate(run)
 const early = { kind: 'answer', subject: 'original-prompt' }
 kernel.checkpoint(run, work, { cursor: 2 })
 expect(kernel.receive(run, work, early, { answer: 'first' })).toBe(true)
 expect(kernel.receive(run, work, early, { answer: 'first' })).toBe(false)
 expect(() => kernel.receive(run, work, early, { answer: 'replaced' })).toThrow(expect.objectContaining({ code: 'HARNESS_EVENT_CONFLICT' }))
 const restored = new HarnessKernel(db, [dialogue]); restored.restore('new-epoch')
 const resumed = restored.activate(run)
 expect(restored.readCheckpoint(run, resumed)).toEqual({ cursor: 2 })
 restored.park(run, resumed, early)
 expect(restored.run('a', run.id).state).toBe('running')
 const late = { kind: 'answer', subject: 'next-prompt' }
 restored.park(run, resumed, late)
 const reopened = new HarnessKernel(db, [dialogue]); reopened.restore('another-epoch')
 expect(reopened.run('a', run.id)).toMatchObject({ state: 'waiting', reason: 'answer' })
 expect(reopened.receive(run, resumed, early, { answer: 'first' })).toBe(false)
 expect(reopened.receive(run, resumed, late, { answer: 'second' })).toBe(true)
 expect(reopened.readCheckpoint(run, resumed)).toEqual({ cursor: 2 })
 expect(reopened.events('a', run.id).filter(event => event.kind === 'wait.resolved')).toHaveLength(2)
 reopened.cancel('a', run.id, 'USER_CANCELLED')
 expect(reopened.receive(run, resumed, { kind: 'answer', subject: 'cancelled' }, 'late')).toBe(false)
 expect(() => reopened.checkpoint(run, resumed, 'late')).toThrow(expect.objectContaining({ code: 'HARNESS_RUN_INACTIVE' }))
})

it('publishes only versioned candidates whose prerequisites are confirmed and retains partial delivery', () => {
  const db = database(); upgradeCandidate(db)
  const kernel = new HarnessKernel(db, [dialogue]), segments = new SegmentLedger(db, kernel)
  const run = kernel.accept(admission('a', dialogue)), work = kernel.activate(run)
  const attempt = segments.claim(run, work, { resource: 'model', leaseMs: 1000, estimatedInput: 5, maxOutput: 5 })!
  segments.dispatched(run, work, attempt); segments.settle(attempt, { input: 5, output: 5 })
  kernel.declareDelivery(run, work, [
    { key: 'page-one', required: true }, { key: 'page-two', required: true },
    { key: 'summary', required: true, needs: ['page-one', 'page-two'] },
  ])
  const eligible = (id: string) => { expect(id).toBe(attempt.id); segments.authorizeResult(run, work, attempt) }
  const publish = (value: { ref: string }) => {
    db.prepare('INSERT INTO records VALUES (?,?,2,\'fixture.delivery\',\'{}\',\'today\')').run(value.ref, 'a')
    return { ref: value.ref, version: 1 }
  }
  const summary = kernel.candidate(run, work, 'summary', attempt.id, { ref: 'discarded-preview' }, eligible)
  expect(() => kernel.confirm(run, work, summary, eligible, publish)).toThrow(expect.objectContaining({ code: 'HARNESS_PREREQUISITE_MISSING' }))
  const obsolete = kernel.candidate(run, work, 'page-one', attempt.id, { ref: 'obsolete' }, eligible)
  const page = kernel.candidate(run, work, 'page-one', attempt.id, { ref: 'durable-page' }, eligible)
  expect(() => kernel.confirm(run, work, obsolete, eligible, publish)).toThrow(expect.objectContaining({ code: 'HARNESS_CANDIDATE_STALE' }))
  expect(() => kernel.confirm(run, work, page, eligible, (body: { ref: string }) => { publish(body); throw new Error('version conflict') })).toThrow('version conflict')
  expect(db.prepare("SELECT id FROM records WHERE kind='fixture.delivery'").all()).toEqual([])
  const receipt = kernel.confirm(run, work, page, eligible, publish)
  kernel.finish(run, work, { state: 'completed' })
  expect(kernel.run('a', run.id)).toMatchObject({ state: 'partial', reason: 'HARNESS_DELIVERY_MISSING' })
  expect(kernel.missing(run)).toEqual(['page-two', 'summary'])
  expect(kernel.confirm(run, work, page, eligible, publish)).toEqual(receipt)
  expect(kernel.events('a', run.id).filter(event => event.kind === 'delivery.confirmed')).toHaveLength(1)
  db.transaction(() => purgeRunnerTask(db, 'a'))()
  expect(db.prepare('SELECT count(*) total FROM harness_delivery_receipts').get()).toEqual({ total: 0 })
})

it('reconciles a write using the original operation identity and rejects changed bindings', () => {
  const db = database(); upgradeCandidate(db)
  const kernel = new HarnessKernel(db, [dialogue]), run = kernel.accept(admission('a', dialogue)), work = kernel.activate(run)
  kernel.prepareOperation(run, work, 'write-operation', 'publish', '{"value":1}')
  expect(kernel.operationState(run, work, 'write-operation')).toBe('prepared')
  kernel.dispatchOperation(run, work, 'write-operation')
  const recovered = new HarnessKernel(db, [dialogue]); recovered.restore('restart'); recovered.activate(run)
  const lookup = (key: string) => ({ key, state: 'unknown' })
  expect(recovered.reconcileOperation(run, work, 'write-operation', lookup)).toEqual({ key: 'write-operation', state: 'unknown' })
  expect(recovered.operationState(run, work, 'write-operation')).toBe('dispatched')
  expect(() => recovered.reconcileOperation(run, work, 'new-key', lookup)).toThrow(expect.objectContaining({ code: 'HARNESS_OPERATION_UNKNOWN' }))
  expect(() => recovered.prepareOperation(run, work, 'write-operation', 'another-tool')).toThrow(expect.objectContaining({ code: 'HARNESS_OPERATION_CONFLICT' }))
  expect(() => recovered.prepareOperation(run, work, 'write-operation', 'publish', '{"value":2}')).toThrow(expect.objectContaining({ code: 'HARNESS_OPERATION_CONFLICT' }))
})

it('returns an unknown write locally and still runs independent effects from the group', async () => {
  const executed: string[] = []
  let readDuringWrite = false
  const harnessTool = (name: string, body: HarnessTool['run'], target?: string, interruptibleRead = false): HarnessTool => ({
    definition: { type: 'function', function: { name, description: name, parameters: { type: 'object' } } }, run: body,
    ...(target ? { parallelTarget: () => target } : {}), interruptibleRead,
  })
  const tools = [harnessTool('uncertain', () => { executed.push('uncertain'); throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'Lost effect'); }, 'left'),
    harnessTool('independent', () => { executed.push('independent'); return { committed: true } }, 'right'),
    harnessTool('read_right', () => { readDuringWrite = true; return { exists: true } }, 'third', true)]
  const results: Record<string, unknown> = {}
  const complete = vi.fn(async (messages: ChatMessage[]): Promise<Completion> => {
    if (!messages.length) return { text: '', finish: 'tool_calls', calls: tools.map(tool => ({ id: tool.definition.function.name, type: 'function', function: { name: tool.definition.function.name, arguments: '{}' } })) }
    for (const item of messages) if (item.role === 'tool') results[item.tool_call_id!] = JSON.parse(item.content!)
    return { text: '', finish: 'stop', calls: [] }
  })
  await expect(runModelWork([], tools, { complete, guard() {}, settle() {} }, new AbortController().signal, {})).resolves.toEqual({ state: 'completed' })
  expect(results).toMatchObject({ uncertain: { status: 'blocked', code: 'HARNESS_OPERATION_UNKNOWN' }, independent: { status: 'ok', data: { committed: true } }, read_right: { status: 'ok' } })
  expect(readDuringWrite).toBe(true)
  expect(executed).toEqual(['uncertain', 'independent'])
})

it('shares the commit and wait contract across a versioned page and its formal answer', () => {
  const db = database(); upgradeCandidate(db)
  const kernel = new HarnessKernel(db, [dialogue]), segments = new SegmentLedger(db, kernel)
  const run = kernel.accept(admission('a', dialogue)), work = kernel.activate(run)
  const lease = segments.claim(run, work, { resource: 'tool', leaseMs: 1000, estimatedInput: 0, maxOutput: 0 })!
  const qualify = (id: string) => { expect(id).toBe(lease.id); segments.qualify(run, work, lease) }
  const bindings = { viewId: 'exercise', viewVersion: 2, formId: 'question', submissionKey: 'intent-1' }
  kernel.declareDelivery(run, work, [{ key: 'page', required: true }, { key: 'feedback', required: true, needs: ['page'] }])
  const candidate = kernel.candidate(run, work, 'page', lease.id, bindings, qualify)
  const publish = (body: typeof bindings) => {
    db.prepare("INSERT INTO records VALUES ('page','a',2,'surface.published',?,'today')").run(JSON.stringify(body))
    return { ref: 'page', version: body.viewVersion }
  }
  expect(() => db.transaction(() => { kernel.confirm(run, work, candidate, qualify, publish); throw new Error('layout version changed') })()).toThrow('layout version changed')
  expect(kernel.missing(run)).toEqual(['page', 'feedback'])
  expect(db.prepare("SELECT 1 FROM records WHERE id='page'").get()).toBeUndefined()
  expect(kernel.confirm(run, work, candidate, qualify, publish)).toMatchObject({ businessRef: 'page', businessVersion: 2 })
  const event = (target: typeof bindings) => ({ kind: 'answer', subject: JSON.stringify([run.generation, target.viewId, target.viewVersion, target.formId, target.submissionKey]) })
  kernel.park(run, work, event(bindings), () => { segments.settle(lease) })
  expect(() => kernel.receive({ ...run, taskId: 'b' }, work, event(bindings), 'foreign')).toThrow(expect.objectContaining({ code: 'HARNESS_RUN_NOT_FOUND' }))
  kernel.receive(run, work, event({ ...bindings, viewVersion: 3 }), 'newer-answer')
  expect(kernel.run('a', run.id).state).toBe('waiting')
  expect(() => db.transaction(() => { kernel.receive(run, work, event(bindings), 'answer'); throw new Error('answer rolled back') })()).toThrow('answer rolled back')
  expect(kernel.run('a', run.id).state).toBe('waiting')
  db.transaction(() => {
    db.prepare("INSERT INTO records VALUES ('answer','a',3,'answer.submitted','{}','today')").run()
    kernel.receive(run, work, event(bindings), 'answer')
  })()
  expect(kernel.run('a', run.id).state).toBe('running')
  expect(kernel.receive(run, work, event(bindings), 'answer')).toBe(false)
  expect(kernel.missing(run)).toEqual(['feedback'])
})

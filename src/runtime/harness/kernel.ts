import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { ContractError } from '../../shared/validation'
import type { CallReceipt } from './model-turn'

export type VariantIdentity = Readonly<{ id: string; version: number }>
export type RunState = 'queued' | 'running' | 'waiting' | 'completed' | 'partial' | 'blocked' | 'failed' | 'cancelled'
export type WorkState = 'ready' | 'running' | 'waiting' | 'completed' | 'blocked' | 'failed' | 'cancelled'
export type Lane = 'foreground' | 'background'
export type Engine = 'legacy' | 'harness'
export type WorkSpec = Readonly<{ key: string; kind: string; lane: Lane }>
export type HarnessInput = Readonly<{ taskId: string; requestId: string; inputRecordId: string }>
export type HarnessRun = Readonly<HarnessInput & {
  id: string; requestKey: string; engine: Engine; targetId: string; generation: number;
  variantId: string; variantVersion: number; state: RunState; reason: string | null; createdAt: number;
}>
export type HarnessWork = Readonly<{ id: string; runId: string; key: string; kind: string; lane: Lane; state: WorkState }>
export type HarnessEvent = Readonly<{ cursor: number; runId: string; kind: string; refId: string | null; createdAt: number }>
export type WaitKey = Readonly<{ kind: string; subject: string }>
export type DeliverySlot = Readonly<{ key: string; required: boolean; needs?: readonly string[] }>
type Candidate = Readonly<{ id: string; slot: string; version: number }>
export type ConfirmedDelivery = Readonly<{ slot: string; candidateId: string; businessRef: string; businessVersion: number }>

/** Variant policy runs in the host. Only work identities and references cross into storage. */
export interface HarnessVariant {
  readonly identity: VariantIdentity
  initialWork(input: HarnessInput): readonly WorkSpec[]
  initialDelivery?(input: HarnessInput): readonly DeliverySlot[]
}

export type Admission = HarnessInput & { requestKey: string; engine: Engine; targetId: string; generation: number; variant: VariantIdentity }
const runFields = `id,task_id AS taskId,request_id AS requestId,input_record_id AS inputRecordId,request_key AS requestKey,
  engine,target_id AS targetId,generation,variant_id AS variantId,variant_version AS variantVersion,
  state,reason,created_at AS createdAt`
const eventFields = 'cursor,run_id AS runId,kind,ref_id AS refId,created_at AS createdAt'
const fail = (code: string, message: string): never => { throw new ContractError(code, message) }
const validKey = (key: string): boolean => typeof key === 'string' && key.length > 0 && key.length <= 256 && !/[\u0000-\u001f]/u.test(key)

export class HarnessKernel<V extends HarnessVariant = HarnessVariant> {
  private readonly variants = new Map<string, Map<number, V>>()

  constructor(private readonly db: Database.Database, variants: readonly V[], private readonly clock = Date.now) {
    for (const variant of variants) {
      const { id, version } = variant.identity
      if (!validKey(id) || !Number.isSafeInteger(version) || version < 1) fail('HARNESS_VARIANT_INVALID', 'Variant requires a stable identity and version')
      const versions = this.variants.get(id) ?? new Map<number, V>()
      if (versions.has(version)) fail('HARNESS_VARIANT_INVALID', 'Variant identity is already registered')
      versions.set(version, variant)
      this.variants.set(id, versions)
    }
  }

  variant(identity: VariantIdentity): V {
    return this.variants.get(identity.id)?.get(identity.version) ?? fail('HARNESS_VARIANT_UNAVAILABLE', 'The bound variant version is not installed')
  }

  byKey(taskId: string, requestKey: string): HarnessRun | undefined {
    return this.db.prepare(`SELECT ${runFields} FROM harness_runs WHERE task_id=? AND request_key=?`).get(taskId, requestKey) as HarnessRun | undefined
  }

  byRequest(taskId: string, requestId: string): HarnessRun | undefined {
    return this.db.prepare(`SELECT ${runFields} FROM harness_runs WHERE task_id=? AND request_id=?`).get(taskId, requestId) as HarnessRun | undefined
  }

  run(taskId: string, runId: string): HarnessRun {
    return (this.db.prepare(`SELECT ${runFields} FROM harness_runs WHERE task_id=? AND id=?`).get(taskId, runId) as HarnessRun | undefined)
      ?? fail('HARNESS_RUN_NOT_FOUND', 'Run does not belong to this task')
  }

  accept(input: Admission): HarnessRun {
    return this.db.transaction(() => {
      if (![input.requestKey, input.targetId].every(validKey) || !Number.isSafeInteger(input.generation) || input.generation < 1)
        fail('HARNESS_ADMISSION_INVALID', 'Run requires a stable request key and target generation')
      const existing = this.byKey(input.taskId, input.requestKey)
      if (existing) {
        if (existing.requestId !== input.requestId || existing.inputRecordId !== input.inputRecordId || existing.targetId !== input.targetId || existing.generation !== input.generation)
          fail('HARNESS_REQUEST_CONFLICT', 'Request key is bound to another input')
        return existing
      }
      if (!this.db.prepare(`SELECT 1 FROM requests q JOIN records r ON r.task_id=q.task_id JOIN tasks t ON t.id=q.task_id
        WHERE q.id=? AND q.task_id=? AND r.id=? AND t.state='active'`).get(input.requestId, input.taskId, input.inputRecordId))
        fail('HARNESS_INPUT_INVALID', 'Run requires an accepted request and record from the active task')
      const variant = this.variant(input.variant)
      const work = input.engine === 'harness' ? variant.initialWork({ taskId: input.taskId, requestId: input.requestId, inputRecordId: input.inputRecordId }) : []
      if ((input.engine === 'harness' && work.length === 0) || new Set(work.map(item => item.key)).size !== work.length ||
        work.some(item => !validKey(item.key) || !validKey(item.kind) || !['foreground', 'background'].includes(item.lane)))
        fail('HARNESS_WORK_INVALID', 'Variant must provide valid and distinct work identities')
      const id = randomUUID(), at = this.clock()
      this.db.prepare(`INSERT INTO harness_runs (id,task_id,request_id,input_record_id,request_key,engine,target_id,generation,variant_id,variant_version,state,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,'queued',?)`).run(id, input.taskId, input.requestId, input.inputRecordId, input.requestKey, input.engine,
        input.targetId, input.generation, input.variant.id, input.variant.version, at)
      const insert = this.db.prepare("INSERT INTO harness_work (id,run_id,work_key,kind,lane,state) VALUES (?,?,?,?,?,'ready')")
      for (const item of work) insert.run(randomUUID(), id, item.key, item.kind, item.lane)
      this.db.prepare("INSERT INTO harness_events(run_id,kind,ref_id,created_at) VALUES (?,'run.accepted',?,?)").run(id, input.inputRecordId, at)
      return this.run(input.taskId, id)
    }).immediate()
  }

  work(taskId: string, runId: string): HarnessWork[] {
    this.run(taskId, runId)
    return this.db.prepare('SELECT id,run_id AS runId,work_key AS key,kind,lane,state FROM harness_work WHERE run_id=? ORDER BY rowid').all(runId) as HarnessWork[]
  }

  events(taskId: string, runId: string, after = 0): HarnessEvent[] {
    this.run(taskId, runId)
    return this.db.prepare(`SELECT ${eventFields} FROM harness_events WHERE run_id=? AND cursor>? ORDER BY cursor LIMIT 128`).all(runId, after) as HarnessEvent[]
  }

  cancelQueued(taskId: string, requestId: string, reason: string): void {
    this.db.transaction(() => {
      const run = this.byRequest(taskId, requestId)
      if (!run || run.engine !== 'harness' || run.state !== 'queued') return
      this.db.prepare("UPDATE harness_runs SET state='cancelled',reason=? WHERE id=?").run(reason, run.id)
      this.db.prepare("UPDATE harness_work SET state='cancelled' WHERE run_id=? AND state='ready'").run(run.id)
      this.db.prepare("INSERT INTO harness_events(run_id,kind,created_at) VALUES (?,'run.ended',?)").run(run.id, this.clock())
    }).immediate()
  }

  activate(run: HarnessRun, setup?: () => void, workKey?: string): HarnessWork {
    return this.db.transaction(() => {
      const accepted = this.run(run.taskId, run.id)
      const available = this.db.prepare(`SELECT 1 FROM tasks t JOIN requests q ON q.task_id=t.id
        WHERE t.id=? AND t.state='active' AND q.id=? AND q.state=? AND NOT EXISTS (SELECT 1 FROM harness_runs h WHERE h.task_id=t.id AND h.target_id=? AND h.generation>?)`).get(run.taskId, accepted.requestId, accepted.state === 'queued' ? 'queued' : 'started', accepted.targetId, accepted.generation)
      if (!available || !['queued','running','waiting'].includes(accepted.state) || accepted.reason === 'paused' || accepted.engine !== 'harness') fail('HARNESS_RUN_INACTIVE', 'Request is not ready to start')
      const work = this.work(run.taskId, run.id).find(item => item.state === 'ready' && (workKey === undefined || item.key === workKey))
        ?? fail('HARNESS_WORK_INVALID', 'Run has no ready work')
      setup?.()
      this.db.prepare("UPDATE requests SET state='started' WHERE id=?").run(accepted.requestId)
      this.db.prepare("UPDATE harness_runs SET state='running',reason=NULL WHERE id=?").run(run.id)
      this.db.prepare("UPDATE harness_work SET state='running' WHERE id=?").run(work.id)
      this.event(run.id, 'work.started', work.id)
      return { ...work, state: 'running' as const }
    }).immediate()
  }

  guard(run: HarnessRun, work: HarnessWork, waiting = false): void {
    const state = waiting ? 'waiting' : 'running'
    if (!this.db.prepare(`SELECT 1 FROM harness_runs r JOIN tasks t ON t.id=r.task_id JOIN harness_work w ON w.run_id=r.id
      WHERE r.task_id=? AND r.id=? AND w.id=? AND t.state='active' AND r.engine='harness' AND r.state IN ('running','waiting') AND r.reason IS NOT 'paused' AND w.state=?
      AND NOT EXISTS (SELECT 1 FROM harness_runs n WHERE n.task_id=r.task_id AND n.target_id=r.target_id AND n.generation>r.generation)
    `).get(run.taskId, run.id, work.id, state)) fail('HARNESS_RUN_INACTIVE', 'The original attempt has no execution permission')
  }

  park(run: HarnessRun, work: HarnessWork, key: WaitKey, release?: () => void): void {
    this.db.transaction(() => {
      this.guard(run, work)
      if (!validKey(key.kind) || !validKey(key.subject)) fail('HARNESS_WAIT_INVALID', 'Waiting requires an exact event identity')
      const id = randomUUID()
      this.db.prepare("INSERT INTO harness_waits VALUES (?,?,?,?,'open')").run(id, work.id, key.kind, key.subject)
      release?.()
      this.db.prepare("UPDATE harness_work SET state='waiting' WHERE id=?").run(work.id)
      this.refreshLive(run)
      this.event(run.id, 'wait.opened', id)
      this.match(run, work, key)
    }).immediate()
  }

  receive(run: HarnessRun, work: HarnessWork, key: WaitKey, payload: unknown, resume: 'running' | 'queued' = 'running'): boolean {
    return this.db.transaction(() => {
      const current = this.run(run.taskId, run.id)
      if (current.state !== 'running' && current.state !== 'waiting') return false
      const currentWork = this.db.prepare('SELECT state FROM harness_work WHERE id=? AND run_id=?').get(work.id, run.id) as { state: string } | undefined
      this.guard(run, work, currentWork?.state === 'waiting')
      if (!validKey(key.kind) || !validKey(key.subject)) fail('HARNESS_WAIT_INVALID', 'Input requires an exact event identity')
      const body = JSON.stringify(payload)
      const existing = this.db.prepare('SELECT body_json FROM harness_mailbox WHERE work_id=? AND kind=? AND subject=?').get(work.id, key.kind, key.subject) as { body_json: string } | undefined
      if (existing) {
        if (existing.body_json !== body) fail('HARNESS_EVENT_CONFLICT', 'The original event identity has a different payload')
        return false
      }
      this.db.prepare('INSERT INTO harness_mailbox(work_id,kind,subject,body_json) VALUES (?,?,?,?)').run(work.id, key.kind, key.subject, body)
      if (this.match(run, work, key) && resume === 'queued') this.requeue(run.id, run.requestId, 'work.requeued')
      return true
    }).immediate()
  }

  closeWait(run: HarnessRun, work: HarnessWork, key: WaitKey): void {
    this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM harness_waits WHERE work_id=? AND kind=? AND subject=? AND state='open'").get(work.id, key.kind, key.subject))
        this.receive(run, work, key, { outcome: 'ended' })
    }).immediate()
  }

  waiting(work: HarnessWork, key: WaitKey): boolean {
    return !!this.db.prepare("SELECT 1 FROM harness_waits WHERE work_id=? AND kind=? AND subject=? AND state='open'").get(work.id, key.kind, key.subject)
  }

  private match(run: HarnessRun, work: HarnessWork, key: WaitKey): boolean {
    const wait = this.db.prepare("SELECT id FROM harness_waits WHERE work_id=? AND kind=? AND subject=? AND state='open'").get(work.id, key.kind, key.subject) as { id: string } | undefined
    if (!wait || !this.db.prepare('UPDATE harness_mailbox SET consumed_by=? WHERE work_id=? AND kind=? AND subject=? AND consumed_by IS NULL').run(wait.id, work.id, key.kind, key.subject).changes) return false
    this.guard(run, work, true)
    this.db.prepare("UPDATE harness_waits SET state='resolved' WHERE id=?").run(wait.id)
    this.db.prepare("UPDATE harness_runs SET state='running',reason=NULL WHERE id=?").run(run.id)
    this.db.prepare("UPDATE harness_work SET state='running' WHERE id=?").run(work.id)
    this.event(run.id, 'wait.resolved', wait.id)
    return true
  }

  checkpoint(run: HarnessRun, work: HarnessWork, payload: unknown): void {
    this.db.transaction(() => {
      this.guard(run, work)
      this.db.prepare(`INSERT INTO harness_checkpoints VALUES (?,1,?) ON CONFLICT(work_id) DO UPDATE SET version=1,body_json=excluded.body_json`)
        .run(work.id, JSON.stringify(payload))
    }).immediate()
  }

  readCheckpoint<T>(run: HarnessRun, work: HarnessWork): T | undefined {
    this.guard(run, work)
    const row = this.db.prepare('SELECT version,body_json FROM harness_checkpoints WHERE work_id=?').get(work.id) as { version: number; body_json: string } | undefined
    if (!row) return undefined
    if (row.version !== 1) fail('HARNESS_CHECKPOINT_VERSION', 'The original continuation version is unavailable')
    return JSON.parse(row.body_json) as T
  }

  bind<T>(run: HarnessRun, key: string, value: () => T): T {
    this.run(run.taskId, run.id)
    return this.db.transaction(() => {
      const saved = this.db.prepare('SELECT body_json FROM harness_bindings WHERE run_id=? AND binding_key=?').get(run.id, key) as { body_json: string } | undefined
      if (saved) return JSON.parse(saved.body_json) as T
      const next = value()
      this.db.prepare('INSERT INTO harness_bindings VALUES (?,?,?)').run(run.id, key, JSON.stringify(next))
      return next
    }).immediate()
  }

  binding<T>(run: HarnessRun, key: string): T | undefined {
    this.run(run.taskId, run.id)
    const saved = this.db.prepare('SELECT body_json FROM harness_bindings WHERE run_id=? AND binding_key=?').get(run.id, key) as { body_json: string } | undefined
    return saved && JSON.parse(saved.body_json) as T | undefined
  }

  queueNextWork(run: HarnessRun, work: HarnessWork, next: WorkSpec): void {
    this.db.transaction(() => {
      this.guard(run, work)
      if (!validKey(next.key) || !validKey(next.kind) || !['foreground', 'background'].includes(next.lane) ||
        this.work(run.taskId, run.id).some(item => item.key === next.key || item.id !== work.id && ['ready', 'running', 'waiting'].includes(item.state)) ||
        this.db.prepare("SELECT 1 FROM harness_attempts WHERE work_id=? AND state='active'").get(work.id))
        fail('HARNESS_WORK_INVALID', 'Only settled work can queue a distinct successor')
      this.db.prepare("UPDATE harness_work SET state='completed' WHERE id=?").run(work.id)
      this.db.prepare('DELETE FROM harness_checkpoints WHERE work_id=?').run(work.id)
      this.db.prepare("INSERT INTO harness_work (id,run_id,work_key,kind,lane,state) VALUES (?,?,?,?,?,'ready')")
        .run(randomUUID(), run.id, next.key, next.kind, next.lane)
      this.requeue(run.id, run.requestId, 'work.queued')
    }).immediate()
  }

  settleCall(run: HarnessRun, work: HarnessWork, receipt: CallReceipt, round: number, ordinal: number, checkpoint?: unknown): void {
    this.db.transaction(() => {
      this.guard(run, work)
      if (this.db.prepare(`INSERT INTO harness_call_receipts(work_id,round,ordinal,call_id,tool,status,code) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(work_id,round,ordinal) DO NOTHING`).run(work.id, round, ordinal, receipt.callId, receipt.tool, receipt.status, receipt.code ?? null).changes) {
        if (checkpoint !== undefined) this.checkpoint(run, work, checkpoint)
        this.event(run.id, 'call.settled', `${work.id}:${round}:${ordinal}`)
      }
    }).immediate()
  }

  declareDelivery(run: HarnessRun, work: HarnessWork, slots: readonly DeliverySlot[]): void {
    this.db.transaction(() => {
      this.guard(run, work)
      const graph = new Map<string, string[]>((this.db.prepare('SELECT slot_key,prerequisites_json FROM harness_slots WHERE run_id=?').all(run.id) as { slot_key: string; prerequisites_json: string }[])
        .map(row => [row.slot_key, JSON.parse(row.prerequisites_json)]))
      for (const slot of slots) {
        const needs = [...new Set(slot.needs)].sort()
        if (!validKey(slot.key) || needs.some(key => !validKey(key))) fail('HARNESS_DELIVERY_INVALID', 'Delivery slots require stable keys')
        this.db.prepare(`INSERT INTO harness_slots VALUES (?,?,?,?) ON CONFLICT(run_id,slot_key) DO NOTHING`).run(run.id, slot.key, Number(slot.required), JSON.stringify(needs))
        const saved = this.db.prepare('SELECT required,prerequisites_json FROM harness_slots WHERE run_id=? AND slot_key=?').get(run.id, slot.key) as { required: number; prerequisites_json: string }
        if (saved.required !== Number(slot.required) || saved.prerequisites_json !== JSON.stringify(needs)) fail('HARNESS_DELIVERY_SLOT_CONFLICT', 'Delivery requirements changed under the same slot key')
        graph.set(slot.key, needs)
      }
      const done = new Set<string>(), active = new Set<string>()
      const visit = (key: string) => {
        if (done.has(key)) return
        if (!graph.has(key) || active.has(key)) fail('HARNESS_DELIVERY_INVALID', 'Delivery prerequisites must exist and must not depend on themselves')
        active.add(key)
        for (const dependency of graph.get(key)!) visit(dependency)
        active.delete(key); done.add(key)
      }
      for (const key of graph.keys()) visit(key)
    }).immediate()
  }

  candidate(run: HarnessRun, work: HarnessWork, slot: string, attemptId: string, body: unknown, eligible: (attemptId: string) => void): Candidate {
    return this.db.transaction(() => {
      this.guard(run, work); eligible(attemptId)
      if (!this.db.prepare('SELECT 1 FROM harness_attempts WHERE id=? AND run_id=? AND work_id=?').get(attemptId, run.id, work.id))
        fail('HARNESS_LEASE_EXPIRED', 'Candidate attempt does not belong to this work')
      if (!this.db.prepare('SELECT 1 FROM harness_slots WHERE run_id=? AND slot_key=?').get(run.id, slot) || this.receipt(run.id, slot))
        fail('HARNESS_DELIVERY_SLOT_CONFLICT', 'A candidate needs an unconfirmed delivery slot')
      const { version } = this.db.prepare('SELECT COALESCE(max(version),0)+1 version FROM harness_candidates WHERE run_id=? AND slot_key=?').get(run.id, slot) as { version: number }
      const id = randomUUID()
      this.db.prepare('INSERT INTO harness_candidates VALUES (?,?,?,?,?,?,?)').run(id, run.id, slot, work.id, attemptId, version, JSON.stringify(body))
      return { id, slot, version }
    }).immediate()
  }

  confirm<T>(run: HarnessRun, work: HarnessWork, candidate: Candidate, eligible: (attemptId: string) => void,
    publish: (body: T) => Readonly<{ ref: string; version: number }>): ConfirmedDelivery {
    return this.db.transaction(() => {
      const saved = this.receipt(run.id, candidate.slot)
      const item = this.db.prepare(`SELECT c.*,s.prerequisites_json FROM harness_candidates c JOIN harness_slots s USING(run_id,slot_key)
        WHERE c.id=? AND c.run_id=? AND c.work_id=? AND c.slot_key=? AND c.version=?`).get(candidate.id, run.id, work.id, candidate.slot, candidate.version) as { body_json: string | null; prerequisites_json: string; attempt_id: string } | undefined
      if (!item || this.run(run.taskId, run.id).generation !== run.generation) fail('HARNESS_CANDIDATE_INVALID', 'Candidate does not belong to this work and target')
      if (saved?.candidateId === candidate.id) return saved
      if (saved || !item!.body_json || this.db.prepare('SELECT 1 FROM harness_candidates WHERE run_id=? AND slot_key=? AND version>?').get(run.id, candidate.slot, candidate.version))
        fail('HARNESS_CANDIDATE_STALE', 'Only the current candidate can be confirmed')
      this.guard(run, work); eligible(item!.attempt_id)
      const missing = (JSON.parse(item!.prerequisites_json) as string[]).filter(key => !this.receipt(run.id, key))
      if (missing.length) fail('HARNESS_PREREQUISITE_MISSING', `Missing delivery receipts: ${missing.join(', ')}`)
      const published = publish(JSON.parse(item!.body_json!))
      this.db.prepare('INSERT INTO harness_delivery_receipts VALUES (?,?,?,?,?)').run(run.id, candidate.slot, candidate.id, published.ref, published.version)
      this.db.prepare('UPDATE harness_candidates SET body_json=NULL WHERE run_id=? AND slot_key=?').run(run.id, candidate.slot)
      this.event(run.id, 'delivery.confirmed', published.ref)
      return { slot: candidate.slot, candidateId: candidate.id, businessRef: published.ref, businessVersion: published.version }
    }).immediate()
  }

  delivery(run: HarnessRun, slot: string): ConfirmedDelivery | undefined {
    this.run(run.taskId, run.id)
    return this.receipt(run.id, slot)
  }

  private receipt(runId: string, slot: string): ConfirmedDelivery | undefined {
    return this.db.prepare(`SELECT slot_key AS slot,candidate_id AS candidateId,business_ref AS businessRef,business_version AS businessVersion
      FROM harness_delivery_receipts WHERE run_id=? AND slot_key=?`).get(runId, slot) as ConfirmedDelivery | undefined
  }

  missing(run: HarnessRun): string[] {
    this.run(run.taskId, run.id)
    return (this.db.prepare(`SELECT s.slot_key FROM harness_slots s LEFT JOIN harness_delivery_receipts d USING(run_id,slot_key)
      WHERE s.run_id=? AND s.required=1 AND d.candidate_id IS NULL ORDER BY s.rowid`).all(run.id) as { slot_key: string }[]).map(row => row.slot_key)
  }

  prepareOperation(run: HarnessRun, work: HarnessWork, key: string, tool: string): void {
    this.db.transaction(() => {
      this.guard(run, work)
      this.db.prepare('INSERT INTO harness_operations VALUES (?,?,?) ON CONFLICT(work_id,operation_key) DO NOTHING').run(work.id, key, tool)
      const row = this.db.prepare('SELECT tool FROM harness_operations WHERE work_id=? AND operation_key=?').get(work.id, key) as { tool: string }
      if (row.tool !== tool) fail('HARNESS_OPERATION_CONFLICT', 'Operation identity cannot move to a different tool')
    }).immediate()
  }

  reconcileOperation<T>(run: HarnessRun, work: HarnessWork, key: string, lookup: (id: string) => T): T {
    this.guard(run, work)
    if (!this.db.prepare('SELECT 1 FROM harness_operations WHERE work_id=? AND operation_key=?').get(work.id, key))
      fail('HARNESS_OPERATION_UNKNOWN', 'Operation identity is missing; execution cannot be replayed')
    return lookup(key)
  }

  finish(run: HarnessRun, work: HarnessWork, outcome: { state: 'completed' } | { state: 'failed' | 'blocked'; reason: string }): void {
    this.db.transaction(() => {
      this.guard(run, work)
      this.db.prepare('UPDATE harness_work SET state=? WHERE id=?').run(outcome.state, work.id)
      this.db.prepare('DELETE FROM harness_checkpoints WHERE work_id=?').run(work.id)
      if (this.refreshLive(run)) return
      const missing = this.missing(run), delivered = this.db.prepare('SELECT 1 FROM harness_delivery_receipts WHERE run_id=?').get(run.id)
      const failed = this.db.prepare("SELECT state FROM harness_work WHERE run_id=? AND state IN ('failed','blocked') ORDER BY state='failed' DESC LIMIT 1").get(run.id) as { state: 'failed' | 'blocked' } | undefined
      const state = missing.length ? delivered ? 'partial' : failed?.state ?? 'blocked' : failed?.state ?? 'completed'
      const reason = state === 'completed' ? null : outcome.state !== 'completed' ? outcome.reason : 'HARNESS_DELIVERY_MISSING'
      this.db.prepare('UPDATE harness_runs SET state=?,reason=? WHERE id=?').run(state, reason, run.id)
      this.db.prepare('UPDATE harness_candidates SET body_json=NULL WHERE run_id=?').run(run.id)
      this.event(run.id, 'run.ended')
    }).immediate()
  }

  private refreshLive(run: HarnessRun): boolean {
    const live = this.db.prepare("SELECT 1 FROM harness_work WHERE run_id=? AND state IN ('running','ready') LIMIT 1").get(run.id)
    const wait = this.db.prepare("SELECT h.kind FROM harness_waits h JOIN harness_work w ON w.id=h.work_id WHERE w.run_id=? AND h.state='open' ORDER BY h.rowid LIMIT 1").get(run.id) as { kind: string } | undefined
    if (!live && !wait) return false
    this.db.prepare('UPDATE harness_runs SET state=?,reason=? WHERE id=?').run(live ? 'running' : 'waiting', live ? null : wait!.kind, run.id)
    return true
  }

  cancel(taskId: string, runId: string, reason: string): boolean {
    return this.db.transaction(() => {
      const run = this.run(taskId, runId)
      if (run.engine !== 'harness' || !['queued', 'running', 'waiting'].includes(run.state)) return false
      this.fence(runId)
      this.db.prepare("UPDATE harness_runs SET state='cancelled',reason=? WHERE id=?").run(reason, runId)
      this.db.prepare("UPDATE harness_work SET state='cancelled' WHERE run_id=? AND state IN ('ready','running','waiting')").run(runId)
      this.db.prepare("UPDATE requests SET state='cancelled' WHERE id=? AND state IN ('queued','confirmation_required')").run(run.requestId)
      this.db.prepare('DELETE FROM harness_checkpoints WHERE work_id IN (SELECT id FROM harness_work WHERE run_id=?)').run(runId)
      this.db.prepare('UPDATE harness_candidates SET body_json=NULL WHERE run_id=?').run(runId)
      this.event(runId, 'run.ended')
      return true
    }).immediate()
  }

  pause(taskId: string, runId: string): void {
    this.db.transaction(() => {
      const run = this.run(taskId, runId)
      if (run.state !== 'running' || run.engine !== 'harness') fail('HARNESS_PAUSE_UNAVAILABLE', 'Only an executing run can be paused')
      if (this.db.prepare("SELECT 1 FROM harness_attempts WHERE run_id=? AND state='active' AND resource='tool' AND dispatched=1").get(runId))
        fail('HARNESS_PAUSE_UNAVAILABLE', 'Wait for the running tool to settle before pausing')
      if (this.db.prepare("SELECT 1 FROM harness_work WHERE run_id=? AND state='waiting'").get(runId)) fail('HARNESS_PAUSE_UNAVAILABLE', 'Resolve the current input wait before pausing')
      this.fence(runId)
      this.db.prepare("UPDATE harness_runs SET state='waiting',reason='paused' WHERE id=?").run(runId)
      this.db.prepare("UPDATE harness_work SET state='waiting' WHERE run_id=? AND state='running'").run(runId)
      this.event(runId, 'run.paused')
    }).immediate()
  }

  resume(taskId: string, runId: string): void {
    this.db.transaction(() => {
      const run = this.run(taskId, runId)
      if (run.state !== 'waiting' || run.reason !== 'paused') fail('HARNESS_RESUME_UNAVAILABLE', 'Only an explicitly paused run can be resumed')
      this.requeue(run.id, run.requestId, 'run.resumed')
    }).immediate()
  }

  restore(epoch: string, interruptWaitKinds: readonly string[] = []): void {
    this.db.transaction(() => {
      const live = this.db.prepare(`SELECT h.id,h.task_id,h.request_id,h.state,h.reason,t.state AS task_state FROM harness_runs h JOIN tasks t ON t.id=h.task_id
        WHERE h.engine='harness' AND h.state IN ('queued','running','waiting')`).all() as { id: string; task_id: string; request_id: string; state: string; reason: string | null; task_state: string }[]
      for (const run of live) {
        if (run.task_state !== 'active') { this.cancel(run.task_id, run.id, 'TASK_STOPPED'); continue }
        this.db.prepare("UPDATE requests SET input_json=json_set(input_json,'$.epoch',?) WHERE id=?").run(epoch, run.request_id)
        this.fenceAttempts(run.id)
        if (run.state === 'queued' || run.state === 'waiting' && !interruptWaitKinds.includes(run.reason ?? '')) continue
        this.fence(run.id)
        this.requeue(run.id, run.request_id, 'run.recovered')
      }
    }).immediate()
  }

  private fence(runId: string): void {
    this.fenceAttempts(runId)
    this.db.prepare("UPDATE harness_waits SET state='closed' WHERE work_id IN (SELECT id FROM harness_work WHERE run_id=?) AND state='open'").run(runId)
  }

  private fenceAttempts(runId: string): void {
    this.db.prepare("UPDATE harness_attempts SET state='expired',expires_at=min(expires_at,?) WHERE run_id=? AND state='active'").run(this.clock(), runId)
  }

  private requeue(runId: string, requestId: string, event: string): void {
    this.db.prepare("UPDATE harness_runs SET state='queued',reason=NULL WHERE id=?").run(runId)
    this.db.prepare("UPDATE harness_work SET state='ready' WHERE run_id=? AND state IN ('running','waiting')").run(runId)
    this.db.prepare("UPDATE requests SET state='queued' WHERE id=? AND state='started'").run(requestId)
    this.event(runId, event)
  }

  private event(runId: string, kind: string, refId: string | null = null): void {
    this.db.prepare('INSERT INTO harness_events(run_id,kind,ref_id,created_at) VALUES (?,?,?,?)').run(runId, kind, refId, this.clock())
  }
}

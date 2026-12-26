import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { ContractError } from '../../shared/validation'
import type { HarnessKernel, HarnessRun, HarnessWork, Lane } from './kernel'

export type SegmentResource = 'model' | 'tool'
export type TokenUsage = Readonly<{ input: number; output: number }>
type Capacity = Readonly<Record<SegmentResource, { total: number; foregroundReserve: number }>>
type Attempt = Readonly<{ id: string; runId: string; workId: string; outputLimit?: number; expiresAt: number; reviewing: boolean }>
type Claim = Readonly<{ resource: SegmentResource; leaseMs: number; estimatedInput: number; maxOutput?: number; reviewing?: boolean; independentRead?: boolean }>
type Usage = { input: number; output: number; reserved: number; unknown: number; unknownAttempts: number }
type Pending = { run: HarnessRun; work: HarnessWork; data: Claim; signal: AbortSignal; resolve(attempt: Attempt): void; reject(error: unknown): void; onAbort(): void }
const numberAtLeast = (value: number, min: number) => Number.isSafeInteger(value) && value >= min
const fail = (code: string, message: string): never => { throw new ContractError(code, message) }
const capacity: Capacity = { model: { total: 4, foregroundReserve: 1 }, tool: { total: 16, foregroundReserve: 2 } }
type SegmentOptions = { capacity?: Capacity }

export class SegmentLedger {
  private readonly pending: Pending[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private scheduled = false
  private lastRun: Partial<Record<SegmentResource, string>> = {}
  constructor(private readonly db: Database.Database, private readonly kernel: HarnessKernel, private readonly clock = Date.now,
    private readonly options: SegmentOptions = {}) {}

  usage(runId: string): Usage {
    return this.db.prepare(`SELECT COALESCE(sum(input_tokens),0) input,COALESCE(sum(output_tokens),0) output,
      COALESCE(sum(CASE WHEN state='active' THEN reserved_input+reserved_output ELSE 0 END),0) reserved,
      COALESCE(sum(CASE WHEN state IN ('unknown','expired') AND dispatched=1 AND input_tokens IS NULL THEN reserved_input+reserved_output ELSE 0 END),0) unknown,
      COALESCE(sum(state IN ('unknown','expired') AND dispatched=1 AND input_tokens IS NULL),0) unknownAttempts
      FROM harness_attempts WHERE run_id=?`).get(runId) as Usage
  }

  claim(run: HarnessRun, work: HarnessWork, data: Claim): Attempt | null {
    if (!numberAtLeast(data.estimatedInput, 0) || data.maxOutput !== undefined && !numberAtLeast(data.maxOutput, data.resource === 'model' ? 1 : 0) || !numberAtLeast(data.leaseMs, 1))
      fail('HARNESS_SEGMENT_INVALID', 'Invalid token reservation or lease')
    return this.db.transaction(() => {
      this.kernel.guard(run, work, data.reviewing === true)
      const now = this.clock()
      this.db.prepare("UPDATE harness_attempts SET state='expired' WHERE state='active' AND expires_at<=?").run(now)
      if (this.db.prepare("SELECT 1 FROM harness_attempts WHERE work_id=? AND state='active' AND (?=0 OR resource!='tool')").get(work.id, Number(data.resource === 'tool' && data.independentRead === true))) return null
      const lane = (this.db.prepare('SELECT lane FROM harness_work WHERE id=?').get(work.id) as { lane: Lane }).lane
      const live = this.db.prepare("SELECT count(*) total,COALESCE(sum(lane='background'),0) background FROM harness_attempts WHERE resource=? AND state='active'").get(data.resource) as { total: number; background: number }
      const slots = (this.options.capacity ?? capacity)[data.resource]
      if (live.total >= slots.total || lane === 'background' && live.background >= slots.total - slots.foregroundReserve) return null
      const outputLimit = data.maxOutput
      const id = randomUUID(), expiresAt = now + data.leaseMs
      this.db.prepare(`INSERT INTO harness_attempts (id,work_id,run_id,resource,lane,state,expires_at,reserved_input,reserved_output)
        VALUES (?,?,?,?,?,'active',?,?,?)`).run(id, work.id, run.id, data.resource, lane, expiresAt, data.estimatedInput, outputLimit ?? 0)
      return { id, runId: run.id, workId: work.id, outputLimit, expiresAt, reviewing: data.reviewing === true }
    }).immediate()
  }

  async acquire(run: HarnessRun, work: HarnessWork, data: Claim, signal: AbortSignal): Promise<Attempt> {
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const waiter: Pending = { run, work, data, signal, resolve, reject, onAbort: () => {
        this.remove(waiter); reject(signal.reason); this.schedule()
      } }
      signal.addEventListener('abort', waiter.onAbort, { once: true })
      this.pending.push(waiter); this.schedule()
    })
  }

  private remove(waiter: Pending): void {
    const index = this.pending.indexOf(waiter)
    if (index >= 0) this.pending.splice(index, 1)
    waiter.signal.removeEventListener('abort', waiter.onAbort)
  }

  private schedule(): void {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      clearTimeout(this.timer)
      if (!this.pending.length) return
      for (const resource of ['model', 'tool'] as const) {
        const turn = this.pending.filter(item => item.data.resource === resource)
        const last = this.lastRun[resource]
        // Try other runs first when one run just received a slot.
        const order = [...turn.filter(item => item.run.id !== last), ...turn.filter(item => item.run.id === last)]
        for (const item of order) {
          try {
            item.signal.throwIfAborted()
            const attempt = this.claim(item.run, item.work, item.data)
            if (attempt) { this.remove(item); this.lastRun[resource] = item.run.id; item.resolve(attempt) }
          } catch (error) { this.remove(item); item.reject(error) }
        }
      }
      if (this.pending.length && this.db.open) {
        const row = this.db.prepare("SELECT min(expires_at) expires FROM harness_attempts WHERE state='active'").get() as { expires: number | null }
        if (row.expires !== null) { this.timer = setTimeout(() => this.schedule(), Math.max(1, row.expires - this.clock())); this.timer.unref() }
      }
    })
  }

  qualify(run: HarnessRun, work: HarnessWork, attempt: Attempt): void {
    this.kernel.guard(run, work, attempt.reviewing)
    if (!this.db.prepare("SELECT 1 FROM harness_attempts WHERE id=? AND run_id=? AND work_id=? AND state='active' AND expires_at>?")
      .get(attempt.id, run.id, work.id, this.clock())) fail('HARNESS_LEASE_EXPIRED', 'Attempt no longer holds its lease')
  }

  dispatched(run: HarnessRun, work: HarnessWork, attempt: Attempt): void {
    this.db.transaction(() => {
      this.qualify(run, work, attempt)
      if (!this.db.prepare('UPDATE harness_attempts SET dispatched=1 WHERE id=? AND dispatched=0').run(attempt.id).changes)
        fail('HARNESS_ATTEMPT_DISPATCHED', 'The same attempt cannot be dispatched twice')
      this.db.prepare(`INSERT INTO harness_events(run_id,kind,ref_id,created_at)
        SELECT run_id,?,id,? FROM harness_attempts WHERE id=? AND resource='model'`)
        .run(attempt.reviewing ? 'approval.requested' : 'model.requested', this.clock(), attempt.id)
    }).immediate()
  }

  keepAlive(run: HarnessRun, work: HarnessWork, attempt: Attempt, leaseMs: number, parent: AbortSignal) {
    const lost = new AbortController(), signal = AbortSignal.any([parent, lost.signal])
    const close = () => { clearInterval(timer); signal.removeEventListener('abort', close) }
    const timer = setInterval(() => {
      if (signal.aborted) { close(); return }
      try {
        this.db.transaction(() => {
          this.qualify(run, work, attempt)
          this.db.prepare("UPDATE harness_attempts SET expires_at=? WHERE id=? AND state='active'").run(this.clock() + leaseMs, attempt.id)
        }).immediate()
      } catch (error) { lost.abort(error) }
    }, Math.max(1, Math.floor(leaseMs / 3)))
    timer.unref()
    signal.addEventListener('abort', close, { once: true })
    if (signal.aborted) close()
    return { signal, close }
  }

  authorizeResult(run: HarnessRun, work: HarnessWork, attempt: Attempt): void {
    this.kernel.guard(run, work)
    if (attempt.reviewing) fail('HARNESS_LEASE_EXPIRED', 'An approval review cannot confirm a delivery')
    if (!this.db.prepare(`SELECT 1 FROM harness_attempts a WHERE a.id=? AND a.work_id=? AND a.run_id=? AND a.resource='model'
      AND a.state IN ('settled','unknown') AND a.expires_at>? AND NOT EXISTS (SELECT 1 FROM harness_attempts n WHERE n.work_id=a.work_id AND n.rowid>a.rowid)`)
      .get(attempt.id, work.id, run.id, this.clock())) fail('HARNESS_LEASE_EXPIRED', 'Another attempt owns the current result')
  }

  settle(attempt: Attempt, usage?: TokenUsage): boolean {
    if (usage && (!numberAtLeast(usage.input, 0) || !numberAtLeast(usage.output, 0))) fail('HARNESS_USAGE_INVALID', 'Provider token usage is invalid')
    const settled = this.db.prepare(`UPDATE harness_attempts SET state=CASE
      WHEN resource='tool' OR dispatched=0 THEN 'released' WHEN @input IS NULL THEN 'unknown' ELSE 'settled' END,
      input_tokens=CASE WHEN dispatched=1 THEN @input END,output_tokens=CASE WHEN dispatched=1 THEN @output END,settled_at=@now
      WHERE id=@id AND run_id=@run AND work_id=@work AND settled_at IS NULL`).run({
      id: attempt.id, run: attempt.runId, work: attempt.workId, input: usage?.input ?? null, output: usage?.output ?? null, now: this.clock(),
    }).changes === 1
    if (settled) this.schedule()
    return settled
  }
}

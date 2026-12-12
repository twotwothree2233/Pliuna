import type { MaterialQuestion } from '../../shared/learning-presentation'
import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import Ajv from 'ajv'
import { ContractError } from '../../shared/validation'
import { helpModes, type HelpMode } from '../../shared/learning-guidance'
import type { LearningAttemptKind, LearningContinuityCommand, LearningContinuityReceipt, LearningContinuityRequest, LearningContinuityView, LearningFact, LearningHelpUse, LearningReview } from '../../shared/learning-continuity'
import type { LearningGuidance, BoundGuidance } from './guidance'
import type { AnswerIdentity } from './answer-intents'
import { confirmedHarnessAnswerSql } from '../runner/conversation'
import { acceptedLearningRequestSql } from '../request-queue'
import { currentLearningRunSql } from './harness-identity'
import { reviewPageSize } from '../../shared/learning-continuity'

type PlanRow = Omit<LearningReview, 'available' | 'status'> & { state: Exclude<LearningReview['status'], 'due'> | 'removed' }
const fail = (code: string, message: string): never => { throw new ContractError(code, message) }
const unavailable = () => fail('LEARNING_REVIEW_UNAVAILABLE', 'The original learning object or plan is unavailable.')
const conflict = () => fail('LEARNING_REVIEW_CHANGED', 'Refresh the revision and choose an action for the current plan.')
const ident = { type: 'string', minLength: 1, maxLength: 200 }
const note = { type: 'string', maxLength: 240 }, answer = { type: 'string', pattern: '\\S', maxLength: 20_000 }
const revision = { type: 'integer', minimum: 1 }, due = { type: 'integer', minimum: 0, maximum: 8_640_000_000_000_000 }
const plan = { plan_id: ident, revision }
const command = (action: LearningContinuityRequest['action'], properties: Record<string, unknown> = {}, mutate = true) => {
  const fields = { type: { const: 'host.learning.continuity' }, task_id: ident, action: { const: action },
    ...(mutate || action === 'status' ? { operation_key: ident, expected_epoch: ident } : {}), ...properties }
  return { type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields) }
}
const validRequest = new Ajv().compile<LearningContinuityRequest>({ oneOf: [
  command('view', {}, false), command('view', { review_limit: { ...revision, maximum: Number.MAX_SAFE_INTEGER - 1 } }, false),
  command('status', {}, false), command('abandon'), command('attempt-status', { request_key: ident }, false), command('review.open', { ...plan, mode: { enum: ['direct', 'recall'] } }, false),
  command('resume.source', { object_id: ident }, false), command('review.source', { ...plan, object_id: ident }, false),
  command('resume.save', { object_id: ident, note }), command('resume.remove'), command('resume.open', { object_id: ident }), command('preference.save', { mode: { enum: [...helpModes, null] } }),
  command('review.schedule', { object_id: ident, label: note, due_at: due }), command('review.reschedule', { ...plan, due_at: due }),
  ...(['review.cancel', 'review.skip', 'review.remove', 'review.complete'] as const).map(action => command(action, plan)),
  command('review.recall', { ...plan, response: answer }), command('self-assess', { object_id: ident, response: answer }),
] })

/** Durable learner facts and explicitly scheduled, local review. Never dispatches model or external notification work. */
export class LearningContinuity {
  constructor(private readonly db: Database.Database, private readonly guidance: LearningGuidance, private readonly clock = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS learning_preferences (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, mode TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS learning_resume (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, object_id TEXT NOT NULL REFERENCES learning_objects(id) ON DELETE CASCADE, note TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS learning_review_plans (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, object_id TEXT NOT NULL REFERENCES learning_objects(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL, due_at INTEGER NOT NULL, state TEXT NOT NULL, label TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS learning_review_schedule ON learning_review_plans(task_id,state,due_at);
      CREATE TABLE IF NOT EXISTS learning_review_due (
        plan_id TEXT NOT NULL REFERENCES learning_review_plans(id) ON DELETE CASCADE, revision INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(plan_id,revision));
      CREATE TABLE IF NOT EXISTS learning_review_reveal (
        plan_id TEXT NOT NULL REFERENCES learning_review_plans(id) ON DELETE CASCADE, revision INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(plan_id,revision));
      CREATE TABLE IF NOT EXISTS learning_continuity_receipts (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, operation_key TEXT NOT NULL, input TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(task_id,operation_key));
      CREATE TABLE IF NOT EXISTS learning_facts (
        id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        object_id TEXT REFERENCES learning_objects(id) ON DELETE CASCADE, at INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(task_id,id));
      CREATE INDEX IF NOT EXISTS learning_facts_recent ON learning_facts(task_id,at);`)
  }

  preference(task: string): HelpMode | undefined {
    return this.db.prepare('SELECT mode FROM learning_preferences WHERE task_id=?').pluck().get(task) as HelpMode | undefined
  }

  private get(task: string, id: string): PlanRow {
    return this.db.prepare(`SELECT id,object_id,revision,due_at,state,label FROM learning_review_plans WHERE task_id=? AND id=?`).get(task, id) as PlanRow | undefined ?? unavailable()
  }

  private status(task: string, key: string): { input: string; receipt: string } | undefined {
    return this.db.prepare('SELECT input,receipt FROM learning_continuity_receipts WHERE task_id=? AND operation_key=?').get(task, key) as { input: string; receipt: string } | undefined
  }

  handle(raw: unknown, assertWrite: () => void, assertEpoch: (expected: string) => void) {
    if (!validRequest(raw)) return fail('INVALID_REQUEST', 'Invalid learning continuity action.')
    if ('expected_epoch' in raw) assertEpoch(raw.expected_epoch)
    const { type: _type, task_id: task, action } = raw
    if (action === 'status') return JSON.parse(this.status(task, raw.operation_key)?.receipt ?? 'null') as LearningContinuityReceipt | null
    if (action === 'attempt-status') return this.db.prepare(`SELECT run.id AS run_id,run.request_id,run.state FROM harness_runs run
      JOIN requests q ON q.task_id=run.task_id AND q.id=run.request_id
      JOIN learning_facts f ON f.task_id=q.task_id AND f.id='attempt:'||q.id
      WHERE run.task_id=? AND run.request_key=? AND ${currentLearningRunSql('run')} AND ${acceptedLearningRequestSql('q')}`)
      .get(task, raw.request_key) ?? null
    if (action === 'resume.source') {
      if (!this.db.prepare('SELECT 1 FROM learning_resume WHERE task_id=? AND object_id=?').get(task, raw.object_id)) return unavailable()
      return this.guidance.resumeSource(task, raw.object_id)
    }
    if (action === 'view') {
      let writable = true
      try { assertWrite() } catch { writable = false }
      if (writable) this.pollDue(task)
      return this.view(task, raw.review_limit)
    }
    if (action === 'review.open' || action === 'review.source') {
      const row = this.get(task, raw.plan_id)
      if (row.revision !== raw.revision || ['cancelled', 'removed', 'skipped'].includes(row.state)) return conflict()
      if (action === 'review.source') {
        if (raw.object_id !== row.object_id) return conflict()
        return this.guidance.resumeSource(task, row.object_id)
      }
      const point = this.guidance.resumePoint(task, row.object_id)
      if (!point.available) return { available: false }
      const attempted = this.fact(task, `review:${row.id}:${row.revision}`)
      const explanation = raw.mode === 'direct' || attempted ? this.guidance.reviewExplanation(task, row.object_id) : undefined
      if (explanation !== undefined) {
        assertWrite()
        this.db.prepare('INSERT OR IGNORE INTO learning_review_reveal VALUES (?,?,?)').run(row.id, row.revision, this.clock())
      }
      const question = this.guidance.reviewQuestion(task, row.object_id)
      return { available: true, point, ...(question ? { question } : {}), ...(explanation !== undefined ? { explanation } : {}), ...(attempted ? { attempted: true } : {}) }
    }
    assertWrite()
    const { operation_key, expected_epoch: _epoch, ...input } = raw
    const body = JSON.stringify(Object.keys(input).sort().map(field => [field, input[field as keyof typeof input]]))
    return this.db.transaction(() => {
      const prior = this.status(task, operation_key)
      if (prior) {
        if (action !== 'abandon' && prior.input !== body) return fail('LEARNING_OPERATION_CONFLICT', 'The previous operation key belongs to a different action.')
        return JSON.parse(prior.receipt) as LearningContinuityReceipt
      }
      if (this.db.prepare('SELECT state FROM tasks WHERE id=?').pluck().get(task) !== 'active') return unavailable()
      // The first writer wins: a delayed operation cannot execute after its key is retired.
      const result: LearningContinuityReceipt = raw.action === 'abandon' ? { operation_key, state: 'abandoned' }
        : { operation_key, state: 'confirmed', ...this.apply(task, raw) }
      this.db.prepare('INSERT INTO learning_continuity_receipts VALUES (?,?,?,?)').run(task, operation_key, body, JSON.stringify(result))
      return result
    }).immediate()
  }

  private apply(task: string, input: LearningContinuityCommand & { operation_key: string }): Omit<LearningContinuityReceipt, 'operation_key' | 'state'> {
    if (input.action === 'preference.save') {
      if (input.mode === null) this.db.prepare('DELETE FROM learning_preferences WHERE task_id=?').run(task)
      else this.db.prepare('INSERT INTO learning_preferences VALUES (?,?) ON CONFLICT(task_id) DO UPDATE SET mode=excluded.mode').run(task, input.mode)
      return {}
    }
    if (input.action === 'resume.remove') { this.db.prepare('DELETE FROM learning_resume WHERE task_id=?').run(task); return {} }
    if ('object_id' in input) {
      const point = this.guidance.resumePoint(task, input.object_id)
      if (!point.available) return unavailable()
      if (input.action === 'resume.open') {
        if (!this.db.prepare('SELECT 1 FROM learning_resume WHERE task_id=? AND object_id=?').get(task, input.object_id)) return unavailable()
        this.guidance.resume(task, input.object_id)
        return { resume_object_id: input.object_id }
      }
      if (input.action === 'self-assess') {
        const id = `self:${input.operation_key}`
        this.writeFact(task, { id, object_id: input.object_id, kind: 'self-assessment', at: this.clock(), help: [], response: input.response })
        return { fact_id: id }
      }
      if (input.action === 'review.schedule') {
        const id = randomUUID()
        this.db.prepare("INSERT INTO learning_review_plans VALUES (?,?,?,1,?,'scheduled',?)").run(id, task, input.object_id, input.due_at, input.label)
        return { plan: { id, revision: 1 } }
      }
      this.db.prepare('INSERT INTO learning_resume VALUES (?,?,?) ON CONFLICT(task_id) DO UPDATE SET object_id=excluded.object_id,note=excluded.note').run(task, input.object_id, input.note)
      return {}
    }
    const row = this.get(task, input.plan_id)
    if (row.revision !== input.revision || row.state === 'removed' || input.action !== 'review.remove' && row.state !== 'scheduled') return conflict()
    if (input.action === 'review.recall') {
      const point = this.guidance.resumePoint(task, row.object_id)
      if (!point.available) return unavailable()
      const id = `review:${row.id}:${row.revision}`
      const prior = this.fact(task, id)
      if (prior && prior.response !== input.response) return fail('LEARNING_ATTEMPT_EXISTS', 'This review already has a recorded attempt.')
      const shown = this.db.prepare('SELECT at FROM learning_review_reveal WHERE plan_id=? AND revision=?').pluck().get(row.id, row.revision) as number | undefined
      this.writeFact(task, { id, object_id: row.object_id, kind: 'recall', at: this.clock(), help: shown === undefined ? [] : [{ object_id: row.object_id, purpose: 'reply', at: shown }], response: input.response, result: 'unassessed' })
      return { fact_id: id, plan: { id: row.id, revision: row.revision } }
    }
    const state: PlanRow['state'] = input.action === 'review.reschedule' ? 'scheduled' : input.action === 'review.cancel' ? 'cancelled' : input.action === 'review.skip' ? 'skipped' : input.action === 'review.complete' ? 'completed' : 'removed'
    const next = row.revision + 1
    this.db.prepare('UPDATE learning_review_plans SET revision=?,due_at=?,state=? WHERE task_id=? AND id=? AND revision=?')
      .run(next, input.action === 'review.reschedule' ? input.due_at : row.due_at, state, task, row.id, row.revision)
    return { plan: { id: row.id, revision: next } }
  }

  /** A delayed due event can only affect the exact live schedule revision. */
  due(task: string, id: string, revision: number): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO learning_review_due
      SELECT id,revision,@at FROM learning_review_plans WHERE task_id=@task AND id=@id AND revision=@revision AND state='scheduled' AND due_at<=@at`)
      .run({ task, id, revision, at: this.clock() }).changes === 1
  }

  view(task: string, limit = reviewPageSize): LearningContinuityView {
    const saved = this.db.prepare('SELECT object_id,note FROM learning_resume WHERE task_id=?').get(task) as { object_id: string; note: string } | undefined
    const now = this.clock(), availability = new Map<string, boolean>()
    const plans = this.db.prepare(`SELECT id,object_id,revision,due_at,state,label FROM learning_review_plans WHERE task_id=? AND state!='removed'
      ORDER BY state='scheduled' DESC,due_at ASC,id ASC LIMIT ?`).all(task, limit + 1) as PlanRow[]
    const reviews = plans.slice(0, limit).map(({ state, ...row }) => {
      const available = availability.get(row.object_id) ?? this.guidance.resumePoint(task, row.object_id).available
      availability.set(row.object_id, available)
      return { ...row, available, status: state === 'removed' ? 'cancelled' as const : state === 'scheduled' && row.due_at <= now ? 'due' as const : state }
    })
    const facts = this.db.prepare('SELECT body FROM learning_facts WHERE task_id=? ORDER BY rowid DESC LIMIT 25').pluck().all(task).map(body => {
      const fact = JSON.parse(body as string) as LearningFact
      return { ...fact, ...(fact.response ? { response: fact.response.slice(0, 1500) } : {}), help: fact.help.slice(0, 20) }
    }).filter(fact => !fact.material_question || this.guidance.resumePoint(task, fact.object_id).available)
    return { resume: saved ? { ...saved, ...this.guidance.resumePoint(task, saved.object_id) } : null, preference: this.preference(task) ?? null, reviews, more_reviews: plans.length > limit, facts }
  }

  pollDue(task: string) {
    const due = this.db.prepare(`SELECT p.id,p.revision FROM learning_review_plans p LEFT JOIN learning_review_due d ON d.plan_id=p.id AND d.revision=p.revision
      WHERE p.task_id=? AND p.state='scheduled' AND p.due_at<=? AND d.plan_id IS NULL`).all(task, this.clock()) as { id: string; revision: number }[]
    for (const item of due) this.due(task, item.id, item.revision)
  }

  private writeFact(task: string, fact: LearningFact) {
    this.db.prepare('INSERT OR IGNORE INTO learning_facts VALUES (?,?,?,?,?)').run(fact.id, task, fact.object_id || null, fact.at, JSON.stringify(fact))
  }

  private fact(task: string, id: string): LearningFact | undefined {
    const raw = this.db.prepare('SELECT body FROM learning_facts WHERE task_id=? AND id=?').pluck().get(task, id) as string | undefined
    return raw ? JSON.parse(raw) as LearningFact : undefined
  }

  private helpFor(task: string, objects: string[], at: number): LearningHelpUse[] {
    if (!objects.length) return []
    const ids = JSON.stringify(objects)
    const viewed = this.db.prepare(`SELECT object_id,purpose,provided_at AS at FROM learning_help
      WHERE object_id IN (SELECT value FROM json_each(?)) AND provided_at<=? AND purpose!='transfer'`).all(ids, at) as LearningHelpUse[]
    const delivered = this.db.prepare(`SELECT json_extract(q.input_json,'$.learning_guidance.object_id') AS object_id,r.created_at AS date FROM records r
      JOIN requests q ON q.task_id=r.task_id AND q.id=json_extract(r.payload_json,'$.request_id')
      WHERE r.task_id=? AND ${confirmedHarnessAnswerSql('r')} AND json_extract(r.payload_json,'$.delivery') IN ('learning-text','learning-sidebar')
        AND json_extract(q.input_json,'$.learning_guidance.object_id') IN (SELECT value FROM json_each(?))`).all(task, ids) as { object_id: string; date: string }[]
    for (const { object_id, date } of delivered) {
      const time = Date.parse(date)
      if (time <= at) viewed.push({ object_id, purpose: 'reply', at: time })
    }
    return viewed.sort((a, b) => a.at - b.at)
  }

  attempt(task: string, request: string, binding: BoundGuidance, response: string, method?: string) {
    const kind: LearningAttemptKind = binding.attempt === 'transfer' ? 'transfer' : 'chat', at = this.clock()
    this.writeFact(task, { id: `attempt:${request}`, object_id: binding.object_id, kind, at, request_id: request, response, ...(method ? { method } : {}),
      help: kind === 'transfer' ? [] : this.helpFor(task, [binding.object_id], at), result: 'unassessed' })
  }

  formal(selection: AnswerIdentity, answer: string) {
    const at = this.clock(), objects = this.db.prepare(`SELECT id FROM learning_objects WHERE task_id=? AND json_extract(question,'$.view_id')=?
      AND json_extract(question,'$.revision')=? AND json_extract(question,'$.form_id')=? ORDER BY generation DESC`)
      .pluck().all(selection.task_id, selection.view_id, selection.view_revision, selection.form_id) as string[]
    this.writeFact(selection.task_id, { id: `formal:${answer}`, object_id: objects[0] ?? '', kind: 'formal', at, answer_id: answer, help: this.helpFor(selection.task_id, objects, at), result: 'unassessed' })
  }

  materialAttempt(task: string, question: MaterialQuestion, object: string, id: string, formal: boolean) {
    const at = this.clock()
    this.writeFact(task, { id: `${formal ? 'formal' : 'attempt'}:${id}`, object_id: object, material_question: question, kind: formal ? 'formal' : 'chat', at,
      ...(formal ? { answer_id: id } : { request_id: id }), help: this.helpFor(task, [object], at), result: 'unassessed' })
  }

  attemptByRequest(task: string, request: string) { return this.fact(task, `attempt:${request}`) }

  formalById(task: string, answer: string) { return this.fact(task, `formal:${answer}`) }

  feedback(task: string, factId: string, message: string, result?: LearningFact['result']) {
    const fact = this.fact(task, factId)
    if (fact && !fact.feedback_id) this.db.prepare('UPDATE learning_facts SET body=? WHERE task_id=? AND id=?')
      .run(JSON.stringify({ ...fact, feedback_id: message, ...(result ? { result } : {}) }), task, factId)
  }
}

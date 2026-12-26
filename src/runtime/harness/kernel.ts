import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { ContractError, structuredError } from '../../shared/validation'
import { diagnosticContext, issue } from '../../shared/input-diagnostic'
import type { CallReceipt, ModelCheckpoint } from './model-turn'
import { delegatedEffect, type ToolEffect, type ToolEvidence, type ToolResultRef } from './tool-contract'
import { isDeepStrictEqual } from 'node:util'

export type VariantIdentity = Readonly<{ id: string; version: number }>
export type RunState = 'queued' | 'running' | 'waiting' | 'completed' | 'partial' | 'blocked' | 'failed' | 'cancelled'
export type WorkState = 'ready' | 'running' | 'waiting' | 'completed' | 'blocked' | 'failed' | 'cancelled'
export type Lane = 'foreground' | 'background'
export type Engine = 'legacy' | 'harness'
export type WorkSpec = Readonly<{ key: string; kind: string; lane: Lane }>
export type DelegatedWork = WorkSpec & Readonly<{ instruction: string; grants: readonly string[]; needs?: readonly string[] }>
export type WorkRegistration = Readonly<{ parentId: string; instruction: string; grants: readonly string[]; needs: readonly string[] }>
export type HarnessInput = Readonly<{ taskId: string; requestId: string; inputRecordId: string }>
export type HarnessRun = Readonly<HarnessInput & {
  id: string; requestKey: string; engine: Engine; targetId: string; generation: number;
  variantId: string; variantVersion: number; state: RunState; reason: string | null; createdAt: number;
}>
export type HarnessWork = Readonly<{ id: string; runId: string; key: string; kind: string; lane: Lane; state: WorkState }>
export type HarnessEvent = Readonly<{ cursor: number; runId: string; kind: string; refId: string | null; createdAt: number }>
export type WaitKey = Readonly<{ kind: string; subject: string }>
export type InputOwner = HarnessInput & Readonly<{ runId: string; workId: string; generation: number }>
export type InputMatch = boolean | Readonly<{ inputId: string }>
export type InputReference = WaitKey & Readonly<{ inputId: string }>
export type InputReply = Readonly<{ source: 'user' | 'parent'; state: 'answered' | 'closed'; question?: string; answer?: string; reason?: string; closure_note?: string }>
export type InputHandoff = InputReference & Readonly<{ id: string; waitId: string; acceptedRound: number | null }>
export const parentQuestionWait = 'harness.parent-question'
export const hostToolWait = 'harness.host-tool'
export type HostToolWait = { id: string; runId: string; taskId: string; workId: string; operationKey: string }
export type HostToolResult = { value: unknown } | { error: { code: string; message: string } }
type WorkQuestion = { id: string; child_id: string; parent_id: string; question: string; state: 'pending' | 'answered' | 'closed';
  answer: string | null; reason: string | null; reply_operation: string | null; grants_json: string }
export type ChildQuestionResponse = { action: 'progress'; body: string } | { action: 'answer'; body: string } | { action: 'close'; body: string | null }
type WorkQuestionResponse = { id: string; question_id: string; action: ChildQuestionResponse['action']; body: string | null }
export type DeliverySlot = Readonly<{ key: string; required: boolean; needs?: readonly string[] }>
type Candidate = Readonly<{ id: string; slot: string; version: number }>
export type ConfirmedDelivery = Readonly<{ slot: string; candidateId: string; businessRef: string; businessVersion: number; result?: ToolResultRef }>
export const terminalReplyFallbackPrefix = 'terminal-reply-fallback:'

/** Variant policy runs in the host. Only work identities and references cross into storage. */
export interface HarnessVariant {
  readonly identity: VariantIdentity
  initialWork(input: HarnessInput, entry?: string): readonly WorkSpec[]
  initialDelivery?(input: HarnessInput): readonly DeliverySlot[]
}

export type Admission = HarnessInput & { requestKey: string; engine: Engine; targetId: string; generation: number; variant: VariantIdentity; entry?: string; turnProtocol?: 'declared-v1' }
const turnProtocolBinding = 'turn-outcome-protocol'
const delegationProtocolBinding = 'delegation-protocol'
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
      const work = input.engine === 'harness' ? variant.initialWork({ taskId: input.taskId, requestId: input.requestId, inputRecordId: input.inputRecordId }, input.entry) : []
      if ((input.engine === 'harness' && work.length === 0) || new Set(work.map(item => item.key)).size !== work.length ||
        work.some(item => !validKey(item.key) || !validKey(item.kind) || !['foreground', 'background'].includes(item.lane)))
        fail('HARNESS_WORK_INVALID', 'Variant must provide valid and distinct work identities')
      const id = randomUUID(), at = this.clock()
      this.db.prepare(`INSERT INTO harness_runs (id,task_id,request_id,input_record_id,request_key,engine,target_id,generation,variant_id,variant_version,state,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,'queued',?)`).run(id, input.taskId, input.requestId, input.inputRecordId, input.requestKey, input.engine,
        input.targetId, input.generation, input.variant.id, input.variant.version, at)
      if (input.engine === 'harness') {
        const superseded = this.db.prepare(`SELECT id FROM harness_runs WHERE task_id=? AND target_id=? AND generation<?
          AND engine='harness' AND state IN ('queued','running','waiting')`).pluck().all(input.taskId, input.targetId, input.generation) as string[]
        for (const previous of superseded) this.cancel(input.taskId, previous, 'HARNESS_GENERATION_SUPERSEDED')
      }
      const insert = this.db.prepare("INSERT INTO harness_work (id,run_id,work_key,kind,lane,state) VALUES (?,?,?,?,?,'ready')")
      for (const item of work) insert.run(randomUUID(), id, item.key, item.kind, item.lane)
      if (input.engine === 'harness' && input.turnProtocol)
        this.db.prepare('INSERT INTO harness_bindings VALUES (?,?,?)').run(id, turnProtocolBinding, JSON.stringify(input.turnProtocol))
      this.db.prepare("INSERT INTO harness_events(run_id,kind,ref_id,created_at) VALUES (?,'run.accepted',?,?)").run(id, input.inputRecordId, at)
      return this.run(input.taskId, id)
    }).immediate()
  }

  declaredTurnOutcome(run: HarnessRun): boolean {
    return this.binding(run, turnProtocolBinding) === 'declared-v1'
  }

  /** Accept a complete model batch or a naked stop under its original attempt fence. */
  acceptModelTurn(run: HarnessRun, work: HarnessWork, attemptId: string, state: ModelCheckpoint, source: 'tool_calls' | 'stop', eligible: () => void,
    notices: readonly string[] = [], handoffs: readonly string[] = [], results: readonly string[] = []): void {
    this.db.transaction(() => {
      this.guard(run, work); eligible()
      if ((source !== 'stop' && !this.declaredTurnOutcome(run) && !this.workParent(run, work) && !handoffs.length && !notices.length && !results.length) || !this.db.prepare(`SELECT 1 FROM harness_attempts WHERE id=? AND run_id=? AND work_id=? AND resource='model' AND dispatched=1`)
        .get(attemptId, run.id, work.id)) fail('HARNESS_LEASE_EXPIRED', 'The response does not belong to the accepted model attempt')
      const identity = `model-turn:${work.id}:${state.nextRound}`
      const accepted = this.binding<{ attemptId: string; source: string; handoffs?: readonly string[] }>(run, identity)
      if (accepted) {
        if (accepted.attemptId !== attemptId || accepted.source !== source || !isDeepStrictEqual(accepted.handoffs ?? [], handoffs)
          || !isDeepStrictEqual(this.readCheckpoint(run, work), state))
          fail('HARNESS_OPERATION_CONFLICT', 'The original model turn is already registered for this round')
        return
      }
      this.bind(run, identity, () => ({ attemptId, source, ...(handoffs.length ? { handoffs } : {}) }))
      this.checkpoint(run, work, state)
      this.acceptInputHandoffs(work, state.nextRound, handoffs)
      this.acceptDelegationInput(run, work, notices, results)
    }).immediate()
  }

  work(taskId: string, runId: string): HarnessWork[] {
    this.run(taskId, runId)
    return this.db.prepare('SELECT id,run_id AS runId,work_key AS key,kind,lane,state FROM harness_work WHERE run_id=? ORDER BY rowid').all(runId) as HarnessWork[]
  }

  workParent(run: HarnessRun, work: HarnessWork): string | undefined {
    this.run(run.taskId, run.id)
    const row = this.db.prepare(`SELECT w.kind,p.id AS parent FROM harness_work w
      LEFT JOIN harness_work_inputs i ON i.work_id=w.id LEFT JOIN harness_work p ON p.id=i.parent_id AND p.run_id=w.run_id
      WHERE w.id=? AND w.run_id=?`).get(work.id, run.id) as { kind: string; parent: string | null } | undefined
    if (!row || row.kind === 'agent' && !row.parent) fail('HARNESS_WORK_UNAVAILABLE', 'This delegated work has no authorized parent binding.')
    return row!.parent ?? undefined
  }

  assertParentWork(run: HarnessRun, work: HarnessWork): void {
    if (this.workParent(run, work)) fail('HARNESS_WORK_ROLE_DENIED', 'Use your internal tools to report to your parent work.')
  }

  hasDirectChildren(work: HarnessWork) {
    return !!this.db.prepare('SELECT 1 FROM harness_work_inputs WHERE parent_id=? LIMIT 1').get(work.id)
  }

  saveWorkCandidate(run: HarnessRun, work: HarnessWork, operation: string, body: unknown, live: ReadonlySet<string>, valid: () => void) {
    return this.db.transaction(() => {
      valid(); this.guard(run, work)
      if (!this.workParent(run, work)) fail('HARNESS_WORK_ROLE_DENIED', 'Only delegated work can prepare an internal candidate.')
      const grants = this.authorizeWorkResult(run, work, live)
      const previous = this.db.prepare('SELECT id,body_json FROM harness_work_candidates WHERE work_id=? AND operation_key=?')
        .get(work.id, operation) as { id: string; body_json: string } | undefined
      if (previous) {
        if (!isDeepStrictEqual(JSON.parse(previous.body_json), body)) fail('HARNESS_OPERATION_CONFLICT', 'The original candidate has different content.')
        return { candidate_id: previous.id }
      }
      const id = randomUUID()
      this.db.prepare('INSERT INTO harness_work_candidates VALUES (?,?,?,?,?)').run(id, work.id, operation, JSON.stringify(body), JSON.stringify(grants))
      return { candidate_id: id }
    }).immediate()
  }

  workCandidateReceipt(run: HarnessRun, work: HarnessWork, operation: string, live: ReadonlySet<string>) {
    this.guard(run, work)
    const id = this.db.prepare('SELECT id FROM harness_work_candidates WHERE work_id=? AND operation_key=?').pluck().get(work.id, operation) as string | undefined
    if (!id) return undefined
    this.readWorkCandidate(run, work, id, live)
    return { candidate_id: id }
  }

  readWorkCandidate(run: HarnessRun, reader: HarnessWork, id: string, live: ReadonlySet<string>) {
    this.guard(run, reader)
    const row = this.db.prepare(`SELECT c.work_id AS owner,i.parent_id AS parent,c.body_json AS body,c.grants_json AS grants
      FROM harness_work_candidates c JOIN harness_work w ON w.id=c.work_id JOIN harness_work_inputs i ON i.work_id=w.id
      WHERE c.id=? AND w.run_id=? AND (w.id=? OR i.parent_id=?)`).get(id, run.id, reader.id, reader.id) as
      { owner: string; parent: string; body: string; grants: string } | undefined
    if (!row || (row.parent === reader.id && this.workParent(run, reader)) || !(JSON.parse(row.grants) as string[]).every(grant => live.has(grant)))
      fail('HARNESS_WORK_UNAVAILABLE', 'Use a currently authorized internal candidate reference.')
    return { candidate_id: id, proposal: JSON.parse(row!.body) as unknown }
  }

  childWorkCandidates(run: HarnessRun, parent: HarnessWork, child: HarnessWork, live: ReadonlySet<string>) {
    if (this.workParent(run, child) !== parent.id) return []
    return (this.db.prepare('SELECT id,grants_json FROM harness_work_candidates WHERE work_id=? ORDER BY rowid').all(child.id) as { id: string; grants_json: string }[])
      .filter(row => (JSON.parse(row.grants_json) as string[]).every(grant => live.has(grant))).map(row => row.id)
  }

  private questionView(row: WorkQuestion, live: ReadonlySet<string>, includeProgress = false) {
    if (!(JSON.parse(row.grants_json) as string[]).every(grant => live.has(grant)))
      return { question_id: row.id, state: 'closed' as const, reason: 'HARNESS_WORK_ACCESS_REVOKED' }
    const latest = (action: 'progress' | 'close') => this.db.prepare(`SELECT id,body FROM harness_question_responses
      WHERE question_id=? AND action=? ORDER BY rowid DESC LIMIT 1`).get(row.id, action) as { id: string; body: string | null } | undefined
    const progress = includeProgress ? latest('progress') : undefined
    const closure = row.reason === 'HARNESS_PARENT_CLOSED_QUESTION' ? latest('close')?.body : undefined
    return { question_id: row.id, question: row.question, state: row.state, ...(row.answer !== null ? { answer: row.answer } : {}),
      ...(row.reason ? { reason: row.reason } : {}), ...(closure != null ? { closure_note: closure } : {}),
      ...(progress ? { latest_progress: { response_id: progress.id, text: progress.body } } : {}) }
  }

  private question(run: HarnessRun, work: HarnessWork, id: string): WorkQuestion {
    this.guard(run, work)
    const column = this.workParent(run, work) ? 'child_id' : 'parent_id'
    const row = this.db.prepare(`SELECT * FROM harness_work_questions WHERE run_id=? AND ${column}=? AND id=?`).get(run.id, work.id, id) as WorkQuestion | undefined
    return row ?? fail('HARNESS_WORK_QUESTION_UNAVAILABLE', 'Use a question identifier from your own parent or direct child work.')
  }

  readWorkQuestion(run: HarnessRun, work: HarnessWork, id: string, live: ReadonlySet<string>) {
    return this.questionView(this.question(run, work, id), live, true)
  }

  askParent(run: HarnessRun, child: HarnessWork, operation: string, text: string, live: ReadonlySet<string>, valid: () => void, waitForAnswer = false) {
    return this.db.transaction(() => {
      valid(); this.guard(run, child)
      const parent = this.workParent(run, child) ?? fail('HARNESS_WORK_ROLE_DENIED', 'Only delegated work can ask its parent.')
      const previous = this.db.prepare('SELECT * FROM harness_work_questions WHERE run_id=? AND child_id=? AND ask_operation=?')
        .get(run.id, child.id, operation) as WorkQuestion | undefined
      if (previous) {
        if (previous.question !== text || !!this.inputWait(run, child, operation) !== waitForAnswer)
          fail('HARNESS_OPERATION_CONFLICT', 'The original question has different text or a different wait action. Use the original arguments to replay it.')
        return this.questionReceipt(previous, live)
      }
      if (!this.db.prepare("SELECT 1 FROM harness_work WHERE id=? AND state IN ('ready','running','waiting')").get(parent))
        fail('HARNESS_PARENT_WORK_ENDED', 'Your parent work has ended. Continue independently if possible or return your outcome.')
      const id = randomUUID(), grants = this.authorizeWorkResult(run, child, live)
      this.db.prepare(`INSERT INTO harness_work_questions(id,run_id,child_id,parent_id,ask_operation,question,grants_json)
        VALUES (?,?,?,?,?,?,?)`).run(id, run.id, child.id, parent, operation, text, JSON.stringify(grants))
      if (waitForAnswer) this.declareInputWait(run, child, operation, { kind: parentQuestionWait, subject: id })
      this.wakeWorkWaits(run)
      return { question_id: id }
    }).immediate()
  }

  private questionReceipt(row: WorkQuestion, live: ReadonlySet<string>) {
    if (this.questionView(row, live).reason === 'HARNESS_WORK_ACCESS_REVOKED')
      fail('HARNESS_WORK_ACCESS_REVOKED', 'This question is no longer authorized.')
    return { question_id: row.id }
  }

  workQuestionReceipt(run: HarnessRun, work: HarnessWork, operation: string, live: ReadonlySet<string>) {
    this.guard(run, work)
    const binding = this.workParent(run, work) ? 'child_id=? AND ask_operation=?' : 'parent_id=? AND reply_operation=?'
    const row = this.db.prepare(`SELECT * FROM harness_work_questions WHERE run_id=? AND ${binding}`).get(run.id, work.id, operation) as WorkQuestion | undefined
    return row && this.questionReceipt(row, live)
  }

  answerChild(run: HarnessRun, parent: HarnessWork, operation: string, id: string, answer: string | null, live: ReadonlySet<string>, valid: () => void) {
    return this.db.transaction(() => {
      valid(); this.assertParentWork(run, parent)
      const question = this.question(run, parent, id), receipt = this.questionReceipt(question, live)
      if (this.questionResponse(parent, operation)) fail('HARNESS_OPERATION_CONFLICT', 'This operation belongs to the explicit response tool.')
      const prior = this.workQuestionReceipt(run, parent, operation, live)
      if (prior) {
        if (prior.question_id !== id || question.answer !== answer) fail('HARNESS_OPERATION_CONFLICT', 'The original reply has a different question or answer.')
        return prior
      }
      if (question.state !== 'pending') fail('HARNESS_WORK_QUESTION_SETTLED', 'This question already has an answer or is closed.')
      this.db.prepare('UPDATE harness_work_questions SET state=?,answer=?,reason=?,reply_operation=? WHERE id=?')
        .run(answer === null ? 'closed' : 'answered', answer, answer === null ? 'HARNESS_PARENT_CLOSED_QUESTION' : null, operation, id)
      this.wakeInputWaits(() => false, run.taskId)
      return receipt
    }).immediate()
  }

  private questionResponse(parent: HarnessWork, operation: string): WorkQuestionResponse | undefined {
    return this.db.prepare('SELECT id,question_id,action,body FROM harness_question_responses WHERE parent_id=? AND operation_key=?')
      .get(parent.id, operation) as WorkQuestionResponse | undefined
  }

  private responseReceipt(row: WorkQuestionResponse) {
    return { question_id: row.question_id, response_id: row.id, action: row.action,
      committed_state: row.action === 'progress' ? 'pending' : row.action === 'answer' ? 'answered' : 'closed',
      wait_effect: row.action === 'progress' ? 'unchanged' : 'eligible_for_match' }
  }

  childQuestionResponseReceipt(run: HarnessRun, parent: HarnessWork, operation: string, live: ReadonlySet<string>) {
    this.guard(run, parent); this.assertParentWork(run, parent)
    const row = this.questionResponse(parent, operation)
    if (!row) return undefined
    this.questionReceipt(this.question(run, parent, row.question_id), live)
    return this.responseReceipt(row)
  }

  respondToChildQuestion(run: HarnessRun, parent: HarnessWork, operation: string, id: string, response: ChildQuestionResponse,
    live: ReadonlySet<string>, valid: () => void) {
    return this.db.transaction(() => {
      valid(); this.assertParentWork(run, parent)
      const question = this.question(run, parent, id)
      this.questionReceipt(question, live)
      const previous = this.questionResponse(parent, operation)
      if (previous) {
        if (previous.question_id !== id || previous.action !== response.action || previous.body !== response.body)
          fail('HARNESS_OPERATION_CONFLICT', 'Use the original question, action and payload to replay this response.')
        return this.responseReceipt(previous)
      }
      if (this.workQuestionReceipt(run, parent, operation, live)) fail('HARNESS_OPERATION_CONFLICT', 'This operation belongs to an earlier reply.')
      if (question.state !== 'pending') fail('HARNESS_WORK_QUESTION_SETTLED', 'Read the current question state. It is already answered or closed.')
      const row = { id: randomUUID(), question_id: id, action: response.action, body: response.body }
      this.db.prepare('INSERT INTO harness_question_responses(id,question_id,parent_id,operation_key,action,body) VALUES (?,?,?,?,?,?)')
        .run(row.id, id, parent.id, operation, response.action, response.body)
      if (response.action !== 'progress') {
        this.db.prepare('UPDATE harness_work_questions SET state=?,answer=?,reason=?,reply_operation=? WHERE id=?')
          .run(response.action === 'answer' ? 'answered' : 'closed', response.action === 'answer' ? response.body : null,
            response.action === 'close' ? 'HARNESS_PARENT_CLOSED_QUESTION' : null, operation, id)
        this.wakeInputWaits(() => false, run.taskId)
      }
      return this.responseReceipt(row)
    }).immediate()
  }

  listChildQuestions(run: HarnessRun, parent: HarnessWork, after: string | undefined, live: ReadonlySet<string>) {
    this.guard(run, parent); this.assertParentWork(run, parent)
    const start = after ? this.db.prepare('SELECT rowid FROM harness_work_questions WHERE parent_id=? AND id=?').pluck().get(parent.id, after) as number | undefined : 0
    if (start === undefined) fail('HARNESS_WORK_QUESTION_UNAVAILABLE', 'Use next_cursor from this parent work’s question list.')
    const rows = this.db.prepare(`SELECT q.*,w.work_key FROM harness_work_questions q JOIN harness_work w ON w.id=q.child_id
      WHERE q.run_id=? AND q.parent_id=? AND q.state='pending' AND q.rowid>? ORDER BY q.rowid LIMIT 21`).all(run.id, parent.id, start) as (WorkQuestion & { work_key: string })[]
    return { items: rows.slice(0, 20).map(row => ({ child_key: row.work_key, ...this.questionView(row, live, true) })), next_cursor: rows.length > 20 ? rows[19]!.id : null }
  }

  delegationProtocol(run: HarnessRun): 'legacy' | 'direct' {
    return this.binding<'legacy' | 'direct'>(run, delegationProtocolBinding) ?? (this.db.prepare(`SELECT 1 FROM harness_work_inputs i JOIN harness_work w ON w.id=i.work_id
      WHERE w.run_id=? LIMIT 1`).get(run.id) ? 'legacy' : 'direct')
  }

  parentNotices(run: HarnessRun, parent: HarnessWork, includeSeen = false): string[] {
    const limit = this.delegationProtocol(run) === 'legacy' ? ' LIMIT 20' : ''
    return this.db.prepare(`SELECT id FROM harness_work_questions WHERE run_id=? AND parent_id=? AND state='pending' AND (? OR notified=0) ORDER BY rowid${limit}`)
      .pluck().all(run.id, parent.id, Number(includeSeen)) as string[]
  }

  parentQuestionContext(run: HarnessRun, parent: HarnessWork, ids: readonly string[], live: ReadonlySet<string>) {
    return ids.map(id => {
      const row = this.question(run, parent, id)
      const child_key = this.db.prepare('SELECT work_key FROM harness_work WHERE id=?').pluck().get(row.child_id) as string
      return { child_key, ...this.questionView(row, live) }
    })
  }

  acceptDelegationInput(run: HarnessRun, parent: HarnessWork, questions: readonly string[], results: readonly string[]) {
    if (questions.length) this.noteParentQuestions(run, parent, questions)
    for (const operation of results) this.bind(run, `work-await-seen:${parent.id}:${operation}`, () => true)
  }

  noteParentQuestions(run: HarnessRun, parent: HarnessWork, ids: readonly string[]) {
    this.guard(run, parent)
    this.db.prepare('UPDATE harness_work_questions SET notified=1 WHERE run_id=? AND parent_id=? AND id IN (SELECT value FROM json_each(?))')
      .run(run.id, parent.id, JSON.stringify(ids))
  }

  parentWorkWaitContext(run: HarnessRun, parent: HarnessWork, lastRound: number) {
    const targets = this.db.prepare(`SELECT w.id,w.run_id AS runId,w.work_key AS key,w.kind,w.lane,w.state
      FROM harness_work_awaits a JOIN harness_work w ON w.id=a.dependency_id
      WHERE a.work_id=? AND w.run_id=? AND a.operation_key GLOB ? ORDER BY a.operation_key`).all(parent.id, run.id, `${lastRound}:*`) as HarnessWork[]
    return targets.map(work => ({ key: work.key, state: work.state, questions: this.blockingChildQuestions(run, parent, work) }))
  }

  pendingWorkResults(run: HarnessRun, parent: HarnessWork) {
    return this.db.prepare(`SELECT w.work_key AS key,a.operation_key AS operation
      FROM harness_work_awaits a JOIN harness_work w ON w.id=a.dependency_id
      WHERE a.work_id=? AND w.run_id=? AND w.state NOT IN ('ready','running','waiting') AND NOT EXISTS (
        SELECT 1 FROM harness_bindings b WHERE b.run_id=w.run_id AND b.binding_key='work-await-seen:'||a.work_id||':'||a.operation_key)
      ORDER BY a.rowid`).all(parent.id, run.id) as { key: string; operation: string }[]
  }

  blockingChildQuestions(run: HarnessRun, parent: HarnessWork, dependency: HarnessWork): string[] {
    const legacy = this.delegationProtocol(run) === 'legacy'
    return this.db.prepare(`WITH RECURSIVE needed(id) AS (SELECT ? UNION SELECT d.dependency_id
      FROM harness_work_dependencies d JOIN needed n ON d.work_id=n.id)
      SELECT q.id FROM harness_work_questions q JOIN needed n ON n.id=q.child_id
      ${legacy ? "JOIN harness_waits w ON w.work_id=q.child_id AND w.kind='harness.input' AND w.state='open'" : ''}
      JOIN harness_input_awaits a ON a.work_id=q.child_id AND a.kind=? AND a.subject=q.id
      WHERE q.run_id=? AND q.parent_id=? AND q.state='pending' ORDER BY q.rowid${legacy ? ' LIMIT 20' : ''}`)
      .pluck().all(dependency.id, parentQuestionWait, run.id, parent.id) as string[]
  }

  private inputMatch(workId: string, key: WaitKey, ready: () => InputMatch): InputMatch {
    if (key.kind !== parentQuestionWait) return ready()
    const row = this.db.prepare(`SELECT q.id,q.reply_operation FROM harness_work_questions q
      JOIN harness_work_inputs i ON i.work_id=q.child_id AND i.parent_id=q.parent_id
      JOIN harness_work w ON w.id=i.work_id AND w.run_id=q.run_id
      WHERE q.child_id=? AND q.id=? AND q.state IN ('answered','closed')`)
      .get(workId, key.subject) as Pick<WorkQuestion, 'id' | 'reply_operation'> | undefined
    return row ? { inputId: row.reply_operation ?? row.id } : false
  }

  private inputKeys(workId: string): WaitKey[] {
    return this.db.prepare('SELECT DISTINCT kind,subject FROM harness_input_awaits WHERE work_id=? ORDER BY rowid').all(workId) as WaitKey[]
  }

  private matchInputs(workId: string, round: string, ready: (key: WaitKey) => InputMatch): InputReference[] | undefined {
    // Earlier declarations remain available for readiness and receipts. They
    // cannot prove an old checkpoint still needs its answer delivered.
    const declaredHere = this.db.prepare('SELECT 1 FROM harness_input_awaits WHERE work_id=? AND kind=? AND subject=? AND operation_key GLOB ?')
    const matched: InputReference[] = []
    for (const key of this.inputKeys(workId)) {
      const result = this.inputMatch(workId, key, () => ready(key))
      if (!result) return undefined
      if (typeof result === 'object' && /^\d+$/.test(round) && declaredHere.get(workId, key.kind, key.subject, `${round}:*`))
        matched.push({ ...key, inputId: result.inputId })
    }
    return matched
  }

  private registerInputHandoffs(workId: string, waitId: string, matches: readonly InputReference[]): void {
    const insert = this.db.prepare(`INSERT INTO harness_input_handoffs(id,work_id,wait_id,kind,subject,input_id)
      VALUES (?,?,?,?,?,?) ON CONFLICT(work_id,kind,subject) DO NOTHING`)
    for (const match of matches) insert.run(randomUUID(), workId, waitId, match.kind, match.subject, match.inputId)
  }

  /** Deliver an exact input to the next eligible turn without starting or interrupting a work. */
  recordInputHandoff(run: HarnessRun, work: HarnessWork, reference: InputReference): void {
    const kind = 'harness.input.receipt', id = randomUUID()
    this.db.transaction(() => {
      const target = this.db.prepare(`SELECT 1 FROM harness_work w JOIN harness_runs r ON r.id=w.run_id JOIN tasks t ON t.id=r.task_id
        WHERE w.id=? AND r.id=? AND r.task_id=? AND r.generation=? AND w.state IN ('ready','running','waiting')
        AND r.state IN ('queued','running','waiting') AND t.state='active' AND NOT EXISTS (
          SELECT 1 FROM harness_runs n WHERE n.task_id=r.task_id AND n.target_id=r.target_id AND n.generation>r.generation)`).get(work.id, run.id, run.taskId, run.generation)
      if (!target) fail('HARNESS_RUN_FENCED', 'The input owner cannot receive this answer.')
      this.db.prepare(`INSERT INTO harness_waits(id,work_id,kind,subject,state) VALUES (?,?,?,?,'resolved') ON CONFLICT(work_id,kind,subject) DO NOTHING`)
        .run(id, work.id, kind, reference.subject)
      const receipt = this.db.prepare('SELECT id FROM harness_waits WHERE work_id=? AND kind=? AND subject=?').pluck().get(work.id, kind, reference.subject) as string
      this.registerInputHandoffs(work.id, receipt, [reference])
    }).immediate()
  }

  inputHandoffs(run: HarnessRun, work: HarnessWork): InputHandoff[] {
    this.guard(run, work)
    return this.db.prepare(`SELECT id,wait_id AS waitId,kind,subject,input_id AS inputId,accepted_round AS acceptedRound
      FROM harness_input_handoffs WHERE work_id=? ORDER BY rowid`).all(work.id) as InputHandoff[]
  }

  private acceptInputHandoffs(work: HarnessWork, round: number, ids: readonly string[]): void {
    if (!ids.length) return
    const accept = this.db.prepare(`UPDATE harness_input_handoffs SET accepted_round=?
      WHERE work_id=? AND id=? AND accepted_round IS NULL`)
    for (const id of ids) if (!accept.run(round, work.id, id).changes)
      fail('HARNESS_INPUT_HANDOFF_CONFLICT', 'The model result does not match a pending input handoff for this work.')
  }

  inputReplies(run: HarnessRun, work: HarnessWork, live: ReadonlySet<string>, read: (reference: InputReference) => InputReply | undefined) {
    const child = this.workParent(run, work)
    return this.inputHandoffs(run, work).flatMap(({ id, waitId, kind, subject, inputId, acceptedRound }) => {
      let reply: InputReply | undefined
      if (kind === parentQuestionWait && child) {
        const row = this.question(run, work, subject)
        if (row.parent_id === child && (row.reply_operation ?? row.id) === inputId) {
          const value = this.questionView(row, live)
          if (value.state !== 'pending') {
            const { question_id: _, ...data } = value
            reply = { source: 'parent', ...data, state: value.state }
          }
        }
      } else if (kind !== parentQuestionWait && !child) reply = read({ kind, subject, inputId })
      return reply ? [{ id, wait_id: waitId, kind, question_id: subject, input_id: inputId, acceptedRound, ...reply }] : []
    })
  }

  closeRevokedQuestions(allowed: (taskId: string, grant: string) => boolean, taskId?: string): void {
    this.db.transaction(() => {
      const questions = this.db.prepare(`SELECT q.id,q.grants_json,r.task_id FROM harness_work_questions q JOIN harness_runs r ON r.id=q.run_id
        WHERE q.state='pending' AND r.state IN ('queued','running','waiting') AND (? IS NULL OR r.task_id=?)`)
        .all(taskId ?? null, taskId ?? null) as { id: string; grants_json: string; task_id: string }[]
      for (const row of questions) if (!(JSON.parse(row.grants_json) as string[]).every(grant => allowed(row.task_id, grant)))
        this.db.prepare("UPDATE harness_work_questions SET state='closed',reason='HARNESS_WORK_ACCESS_REVOKED' WHERE id=? AND state='pending'").run(row.id)
    }).immediate()
  }

  workRegistration(run: HarnessRun, work: HarnessWork, liveGrants?: ReadonlySet<string>): WorkRegistration | undefined {
    this.run(run.taskId, run.id)
    const row = this.db.prepare(`SELECT i.parent_id AS parentId,i.instruction,i.grants_json FROM harness_work_inputs i
      JOIN harness_work w ON w.id=i.work_id WHERE w.run_id=? AND w.id=?`).get(run.id, work.id) as { parentId: string; instruction: string; grants_json: string } | undefined
    if (!row) return undefined
    const needs = this.db.prepare(`SELECT w.work_key FROM harness_work_dependencies d JOIN harness_work w ON w.id=d.dependency_id
      WHERE d.work_id=? ORDER BY w.work_key`).pluck().all(work.id) as string[]
    return { parentId: row.parentId, instruction: row.instruction, grants: (JSON.parse(row.grants_json) as string[]).filter(grant => !liveGrants || liveGrants.has(grant)), needs }
  }

  authorizeWorkResult(run: HarnessRun, work: HarnessWork, live: ReadonlySet<string>): readonly string[] {
    this.guard(run, work)
    const grants = this.workRegistration(run, work)?.grants ?? []
    if (grants.some(grant => !live.has(grant))) fail('HARNESS_WORK_ACCESS_REVOKED', 'The original work grants changed. Report only that the work can no longer use its sources.')
    return grants
  }

  registerWork(run: HarnessRun, parent: HarnessWork, submissions: readonly DelegatedWork[], liveGrants: ReadonlySet<string>, valid: () => void): HarnessWork[] {
    return this.db.transaction(() => {
      valid(); this.guard(run, parent)
      this.assertParentWork(run, parent)
      const parentGrants = liveGrants
      if (!submissions.length || new Set(submissions.map(item => item.key)).size !== submissions.length || submissions.some(item =>
        !validKey(item.key) || !validKey(item.kind) || !['foreground', 'background'].includes(item.lane) || !item.instruction.trim() ||
        item.needs?.some(key => !validKey(key)) || item.grants.some(grant => !validKey(grant))))
        fail('HARNESS_WORK_INVALID', 'Provide distinct stable work keys, permissions, and explicit instructions')
      const rejectRegistration = (code: string, path: string, expected: string, fix: string): never => {
        throw structuredError(code, diagnosticContext('register_work', 'operation_input', 'resubmit_tool_call'), [issue(code, path, expected, fix)])
      }
      for (const [index, item] of submissions.entries()) for (const [slot, grant] of item.grants.entries()) if (!parentGrants.has(grant))
        rejectRegistration('HARNESS_WORK_ACCESS_DENIED', `/items/${index}/grants/${slot}`, 'A grant currently delegable by this work', 'Use a grant from delegable_grants or remove this entry.')
      const existing = new Map(this.work(run.taskId, run.id).map(item => [item.key, item]))
      const pending = new Map(submissions.map((item, index) => [item.key, { item, index }]))
      const done = new Set<string>(), active = new Set<string>()
      const visit = (key: string, path: string) => {
        if (done.has(key)) return
        if (active.has(key)) rejectRegistration('HARNESS_WORK_DEPENDENCY_INVALID', path, 'An acyclic dependency', 'Remove or change this dependency to break the cycle.')
        const child = pending.get(key)
        if (!child) {
          if (!existing.has(key)) rejectRegistration('HARNESS_WORK_DEPENDENCY_INVALID', path, 'A work key in this request or registration batch', 'Use an existing or newly registered key, or remove this dependency.')
          return
        }
        active.add(key)
        for (const [slot, dependency] of (child.item.needs ?? []).entries()) visit(dependency, `/items/${child.index}/needs/${slot}`)
        active.delete(key); done.add(key)
      }
      for (const [index, submission] of submissions.entries()) visit(submission.key, `/items/${index}/key`)
      // Admission capacity is independent of the number of live model slots.
      const count = [...existing.values()].filter(item => ['ready', 'running', 'waiting'].includes(item.state)).length
      const additions = submissions.filter(item => !existing.has(item.key)).length
      if (count + additions > 128) rejectRegistration('HARNESS_WORK_QUEUE_FULL', '/items', `${128 - count} additional work items currently fit`, 'Submit fewer new items or wait for current work to finish.')
      const registered: HarnessWork[] = []
      this.bind(run, delegationProtocolBinding, () => this.delegationProtocol(run))
      for (const [index, item] of submissions.entries()) {
        const grants = [...new Set(item.grants)].sort(), needs = [...new Set(item.needs)].sort(), current = existing.get(item.key)
        if (current) {
          const before = this.workRegistration(run, current, liveGrants)
          if (before?.parentId !== parent.id || current.kind !== item.kind || current.lane !== item.lane || before.instruction !== item.instruction ||
            JSON.stringify(before.grants) !== JSON.stringify(grants) || JSON.stringify(before.needs) !== JSON.stringify(needs))
            rejectRegistration('HARNESS_WORK_CONFLICT', `/items/${index}/key`, 'An unused key or the exact existing work definition', 'Use a new key for different work, or query the existing work with work_status.')
          registered.push(current); continue
        }
        const id = randomUUID()
        this.db.prepare("INSERT INTO harness_work (id,run_id,work_key,kind,lane,state) VALUES (?,?,?,?,?,'ready')").run(id, run.id, item.key, item.kind, item.lane)
        this.db.prepare('INSERT INTO harness_work_inputs VALUES (?,?,?,?)').run(id, parent.id, item.instruction, JSON.stringify(grants))
        this.bind(run, `delegated-role:${id}`, () => 1)
        const created: HarnessWork = { id, runId: run.id, key: item.key, kind: item.kind, lane: item.lane, state: 'ready' }
        existing.set(item.key, created); registered.push(created)
        this.event(run.id, 'work.queued', id)
      }
      for (const item of submissions) for (const dependency of new Set(item.needs))
        this.db.prepare('INSERT OR IGNORE INTO harness_work_dependencies VALUES (?,?)').run(existing.get(item.key)!.id, existing.get(dependency)!.id)
      this.blockFailedDependencies(run)
      const fresh = new Map(this.work(run.taskId, run.id).map(item => [item.id, item]))
      return registered.map(item => fresh.get(item.id)!)
    }).immediate()
  }

  readyWork(run: HarnessRun): HarnessWork[] {
    this.run(run.taskId, run.id)
    return this.db.prepare(`SELECT w.id,w.run_id AS runId,w.work_key AS key,w.kind,w.lane,w.state FROM harness_work w
      WHERE w.run_id=? AND w.state='ready' AND NOT EXISTS (SELECT 1 FROM harness_work_dependencies d
        JOIN harness_work p ON p.id=d.dependency_id WHERE d.work_id=w.id AND p.state!='completed') ORDER BY w.rowid`).all(run.id) as HarnessWork[]
  }

  dependsOn(run: HarnessRun, selected: HarnessWork, dependency: HarnessWork): boolean {
    this.run(run.taskId, run.id)
    if (selected.runId !== run.id || dependency.runId !== run.id) return false
    return !!this.db.prepare(`WITH RECURSIVE ancestors(id) AS (
        SELECT dependency_id FROM harness_work_dependencies WHERE work_id=?
        UNION SELECT d.dependency_id FROM harness_work_dependencies d JOIN ancestors a ON a.id=d.work_id
      ) SELECT 1 FROM ancestors WHERE id=?`).get(selected.id, dependency.id)
  }

  declareWorkWait(run: HarnessRun, work: HarnessWork, dependency: HarnessWork, operationKey: string, deliveredInReceipt = false): void {
    this.db.transaction(() => {
      this.guard(run, work)
      this.assertParentWork(run, work)
      if (this.workParent(run, dependency) !== work.id)
        fail('HARNESS_WORK_UNAVAILABLE', 'Use an available child work key from this request.')
      if (dependency.runId !== run.id || dependency.id === work.id || !validKey(operationKey)) fail('HARNESS_WORK_DEPENDENCY_INVALID', 'A wait requires an independent work item in this request')
      const cyclic = this.db.prepare(`WITH RECURSIVE reachable(id) AS (
        SELECT ? UNION SELECT d.dependency_id FROM harness_work_dependencies d JOIN reachable p ON p.id=d.work_id
        UNION SELECT a.dependency_id FROM harness_work_awaits a JOIN reachable p ON p.id=a.work_id
          JOIN harness_work dep ON dep.id=a.dependency_id WHERE dep.state IN ('ready','running','waiting')
      ) SELECT 1 FROM reachable WHERE id=?`).get(dependency.id, work.id)
      if (cyclic) fail('HARNESS_WORK_DEPENDENCY_INVALID', 'Waiting for that item would form a cycle')
      this.db.prepare('INSERT OR IGNORE INTO harness_work_awaits VALUES (?,?,?)').run(work.id, dependency.id, operationKey)
      if (!this.db.prepare('SELECT 1 FROM harness_work_awaits WHERE work_id=? AND operation_key=? AND dependency_id=?').get(work.id, operationKey, dependency.id))
        fail('HARNESS_OPERATION_CONFLICT', 'The operation already waits for another item')
      if (deliveredInReceipt) this.acceptDelegationInput(run, work, [], [operationKey])
    }).immediate()
  }

  workWaitKey(run: HarnessRun, work: HarnessWork, operationKey: string): string | undefined {
    this.run(run.taskId, run.id)
    return this.db.prepare(`SELECT d.work_key FROM harness_work_awaits a JOIN harness_work d ON d.id=a.dependency_id
      WHERE a.work_id=? AND a.operation_key=? AND d.run_id=?`).pluck().get(work.id, operationKey, run.id) as string | undefined
  }

  parkOnWork(run: HarnessRun, work: HarnessWork, round: number): boolean {
    return this.db.transaction(() => {
      this.guard(run, work)
      const subject = `${work.id}:${round}`
      if (this.db.prepare("SELECT 1 FROM harness_waits WHERE work_id=? AND kind='harness.work' AND subject=? AND state='resolved'").get(work.id, subject)
        || !this.workStillWaiting(run, work, round)) return false
      this.park(run, work, { kind: 'harness.work', subject })
      return true
    }).immediate()
  }

  private workStillWaiting(run: HarnessRun, work: HarnessWork, round: number): boolean {
    const targets = this.db.prepare(`SELECT w.id,w.run_id AS runId,w.work_key AS key,w.kind,w.lane,w.state
      FROM harness_work_awaits a JOIN harness_work w ON w.id=a.dependency_id
      WHERE a.work_id=? AND a.operation_key GLOB ? AND w.state IN ('ready','running','waiting')`)
      .all(work.id, `${round}:*`) as HarnessWork[]
    return targets.length > 0 && !this.parentNotices(run, work).length && !targets.some(target => this.blockingChildQuestions(run, work, target).length)
  }

  declareInputWait(run: HarnessRun, work: HarnessWork, operation: string, key: WaitKey): void {
    this.db.transaction(() => {
      this.guard(run, work)
      if (key.kind === parentQuestionWait) {
        if (!this.workParent(run, work)) fail('HARNESS_WORK_ROLE_DENIED', 'Only the child work can wait for its parent’s answer.')
        this.question(run, work, key.subject)
      }
      if (!validKey(key.kind) || !validKey(key.subject)) fail('HARNESS_WAIT_INVALID', 'Waiting requires an exact input identity')
      this.db.prepare('INSERT OR IGNORE INTO harness_input_awaits VALUES (?,?,?,?)').run(work.id, operation, key.kind, key.subject)
      const saved = this.inputWait(run, work, operation)
      if (saved?.kind !== key.kind || saved.subject !== key.subject) fail('HARNESS_EVENT_CONFLICT', 'The original wait names a different input')
    }).immediate()
  }

  /** Save the declared wait and the point to resume together. */
  acceptOutcomeWait(run: HarnessRun, work: HarnessWork, operation: string, key: WaitKey, state: ModelCheckpoint): void {
    this.db.transaction(() => {
      this.declareInputWait(run, work, operation, key)
      this.checkpoint(run, work, state)
    }).immediate()
  }

  inputWait(run: HarnessRun, work: HarnessWork, operation: string): WaitKey | undefined {
    this.guard(run, work)
    return this.db.prepare('SELECT kind,subject FROM harness_input_awaits WHERE work_id=? AND operation_key=?').get(work.id, operation) as WaitKey | undefined
  }

  parkOnInputs(run: HarnessRun, work: HarnessWork, round: number, ready: (key: WaitKey) => InputMatch): boolean {
    return this.db.transaction(() => {
      this.guard(run, work)
      const subject = `${work.id}:${round}`, kind = 'harness.input'
      const matches = this.matchInputs(work.id, String(round), ready)
      if (matches) {
        const unrecorded = matches.filter(key => !this.db.prepare('SELECT 1 FROM harness_input_handoffs WHERE work_id=? AND kind=? AND subject=?')
          .get(work.id, key.kind, key.subject))
        if (unrecorded.length) {
          this.db.prepare("INSERT INTO harness_waits(id,work_id,kind,subject,state) VALUES (?,?,?,?,'resolved') ON CONFLICT(work_id,kind,subject) DO NOTHING")
            .run(randomUUID(), work.id, kind, subject)
          const wait = this.db.prepare("SELECT id FROM harness_waits WHERE work_id=? AND kind=? AND subject=? AND state='resolved'").pluck()
            .get(work.id, kind, subject) as string | undefined
          if (wait) this.registerInputHandoffs(work.id, wait, unrecorded)
        }
        return false
      }
      this.park(run, work, { kind, subject })
      if (this.inputKeys(work.id).some(key => key.kind === parentQuestionWait)) this.wakeWorkWaits(run)
      return true
    }).immediate()
  }

  wakeInputWaits(ready: (owner: InputOwner, key: WaitKey) => InputMatch, task?: string, workId?: string): void {
    this.db.transaction(() => {
      const waits = this.db.prepare(`SELECT h.id,h.subject,w.id AS workId,r.id AS runId,r.generation,r.task_id AS taskId,r.request_id AS requestId,r.input_record_id AS inputRecordId
        FROM harness_waits h JOIN harness_work w ON w.id=h.work_id JOIN harness_runs r ON r.id=w.run_id JOIN tasks t ON t.id=r.task_id
        WHERE h.kind='harness.input' AND h.state='open' AND w.state='waiting' AND r.state IN ('queued','running','waiting')
        AND r.reason IS NOT 'paused' AND t.state='active' AND (? IS NULL OR r.task_id=?) AND (? IS NULL OR w.id=?)
        AND NOT EXISTS (SELECT 1 FROM harness_runs n WHERE n.task_id=r.task_id AND n.target_id=r.target_id AND n.generation>r.generation)`)
        .all(task ?? null, task ?? null, workId ?? null, workId ?? null) as (InputOwner & { id: string; subject: string })[]
      for (const wait of waits) {
        const round = wait.subject.startsWith(`${wait.workId}:`) ? wait.subject.slice(wait.workId.length + 1) : ''
        const matches = this.matchInputs(wait.workId, round, key => ready(wait, key))
        if (!matches) continue
        if (!this.db.prepare("UPDATE harness_waits SET state='resolved' WHERE id=? AND state='open'").run(wait.id).changes) continue
        this.registerInputHandoffs(wait.workId, wait.id, matches)
        this.db.prepare("UPDATE harness_work SET state='ready' WHERE id=? AND state='waiting'").run(wait.workId)
        const run = this.run(wait.taskId, wait.runId)
        if (!this.db.prepare("SELECT 1 FROM harness_work WHERE run_id=? AND state='running'").get(run.id)) {
          this.db.prepare("UPDATE harness_runs SET state='queued',reason=NULL WHERE id=?").run(run.id)
          this.db.prepare("UPDATE requests SET state='queued' WHERE id=? AND state='started'").run(run.requestId)
        } else this.refreshLive(run)
        this.event(run.id, 'wait.resolved', wait.id)
      }
    }).immediate()
  }

  private wakeWorkWaits(run: HarnessRun): void {
    const rows = this.db.prepare(`SELECT h.id AS waitId,h.subject,w.id,w.run_id AS runId,w.work_key AS key,w.kind,w.lane,w.state
      FROM harness_waits h JOIN harness_work w ON w.id=h.work_id
      WHERE w.run_id=? AND w.state='waiting' AND h.kind='harness.work' AND h.state='open'`).all(run.id) as (HarnessWork & { waitId: string; subject: string })[]
    for (const row of rows) {
      if (this.workStillWaiting(run, row, Number(row.subject.split(':').at(-1)))) continue
      this.db.prepare("UPDATE harness_waits SET state='resolved' WHERE id=?").run(row.waitId)
      this.db.prepare("UPDATE harness_work SET state='ready' WHERE id=?").run(row.id)
      this.event(run.id, 'wait.resolved', row.waitId)
    }
  }

  private blockFailedDependencies(run: HarnessRun): void {
    const changes = this.db.prepare(`WITH RECURSIVE blocked(id) AS (
        SELECT id FROM harness_work WHERE run_id=? AND state IN ('failed','blocked','cancelled')
        UNION SELECT d.work_id FROM harness_work_dependencies d JOIN blocked b ON b.id=d.dependency_id
      ) UPDATE harness_work SET state='blocked' WHERE state='ready' AND id IN (SELECT id FROM blocked) RETURNING id`).pluck().all(run.id) as string[]
    for (const id of changes) {
      this.bind(run, `work-error:${id}`, () => ({ code: 'HARNESS_WORK_DEPENDENCY_FAILED', message: 'A prerequisite failed, was blocked, or was cancelled. This work did not start.' }))
      this.event(run.id, 'work.dependency_failed', id)
    }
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
      const work = this.readyWork(run).find(item => workKey === undefined || item.key === workKey)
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

  park(run: HarnessRun, work: HarnessWork, key: WaitKey, release?: () => void, operationKey?: string): string {
    return this.db.transaction(() => {
      this.guard(run, work)
      if (!validKey(key.kind) || !validKey(key.subject)) fail('HARNESS_WAIT_INVALID', 'Waiting requires an exact event identity')
      if (operationKey && this.operationState(run, work, operationKey) !== 'dispatched')
        fail('HARNESS_OPERATION_UNKNOWN', 'Only the original dispatched operation can open a tool wait')
      const previous = this.db.prepare('SELECT id,state,operation_key FROM harness_waits WHERE work_id=? AND kind=? AND subject=?').get(work.id, key.kind, key.subject) as { id: string; state: string; operation_key: string | null } | undefined
      if (previous?.operation_key && previous.operation_key !== operationKey) fail('HARNESS_OPERATION_CONFLICT', 'The wait belongs to a different operation')
      if (previous && previous.state !== 'closed') fail('HARNESS_WAIT_INVALID', 'This exact wait has already been used')
      const id = previous?.id ?? randomUUID()
      if (previous) this.db.prepare("UPDATE harness_waits SET state='open',operation_key=? WHERE id=? AND state='closed'").run(operationKey ?? null, id)
      else this.db.prepare("INSERT INTO harness_waits(id,work_id,kind,subject,state,operation_key) VALUES (?,?,?,?,'open',?)").run(id, work.id, key.kind, key.subject, operationKey ?? null)
      release?.()
      this.db.prepare("UPDATE harness_work SET state='waiting' WHERE id=?").run(work.id)
      this.refreshLive(run)
      this.event(run.id, 'wait.opened', id)
      this.match(run, work, key)
      return id
    }).immediate()
  }

  guardToolWait(run: HarnessRun, work: HarnessWork, id: string, operationKey: string, resolved = false): void {
    const state = this.db.prepare('SELECT state FROM harness_waits WHERE id=? AND work_id=? AND operation_key=?').pluck().get(id, work.id, operationKey)
    if (state !== 'resolved' && (resolved || state !== 'open')) fail('HARNESS_WAIT_INVALID', 'The original tool wait cannot resume')
    this.guard(run, work, state === 'open')
    if (!this.db.prepare("SELECT 1 FROM harness_operation_state WHERE work_id=? AND operation_key=? AND state='dispatched'").get(work.id, operationKey))
      fail('HARNESS_OPERATION_UNKNOWN', 'The original tool operation no longer holds execution authority')
  }

  openHostToolWaits(): HostToolWait[] {
    return this.db.prepare(`SELECT v.id,h.id runId,h.task_id taskId,w.id workId,v.operation_key operationKey
      FROM harness_waits v JOIN harness_work w ON w.id=v.work_id JOIN harness_runs h ON h.id=w.run_id
      WHERE v.kind=? AND v.state='open' AND w.state='waiting' AND h.state IN ('queued','running','waiting') ORDER BY v.rowid`).all(hostToolWait) as HostToolWait[]
  }

  guardHostToolWait(wait: HostToolWait): void {
    if (!this.db.prepare(`SELECT 1 FROM harness_waits v JOIN harness_work w ON w.id=v.work_id
      JOIN harness_runs h ON h.id=w.run_id JOIN tasks t ON t.id=h.task_id
      JOIN harness_operation_state o ON o.work_id=w.id AND o.operation_key=v.operation_key
      WHERE v.id=@id AND v.kind=@kind AND v.state='open' AND v.subject=@operationKey AND v.operation_key=@operationKey
      AND w.id=@workId AND w.state='waiting' AND h.id=@runId AND h.task_id=@taskId AND h.engine='harness'
      AND t.state='active' AND h.state IN ('queued','running','waiting') AND h.reason IS NOT 'paused' AND o.state='dispatched'
      AND NOT EXISTS (SELECT 1 FROM harness_runs n WHERE n.task_id=h.task_id AND n.target_id=h.target_id AND n.generation>h.generation)`)
      .get({ ...wait, kind: hostToolWait })) fail('HARNESS_WAIT_INVALID', 'The original host operation is no longer waiting.')
  }

  resolveHostToolWait(wait: HostToolWait, result: HostToolResult, admit: boolean): void {
    this.db.transaction(() => {
      this.guardHostToolWait(wait)
      const run = this.run(wait.taskId, wait.runId)
      this.db.prepare('INSERT INTO harness_mailbox(work_id,kind,subject,body_json,consumed_by) VALUES (?,?,?,?,?)')
        .run(wait.workId, hostToolWait, wait.operationKey, JSON.stringify(result), wait.id)
      this.db.prepare("UPDATE harness_waits SET state='resolved' WHERE id=?").run(wait.id)
      // A host lookup wakes only its own work; sibling attempts keep their leases.
      this.db.prepare("UPDATE harness_work SET state='ready' WHERE id=?").run(wait.workId)
      this.event(run.id, 'wait.resolved', wait.id)
      if (admit) {
        this.db.prepare("UPDATE harness_runs SET state='queued',reason=NULL WHERE id=?").run(run.id)
        this.db.prepare("UPDATE requests SET state='queued' WHERE id=? AND state='started'").run(run.requestId)
      } else this.refreshLive(run)
    }).immediate()
  }

  hostToolResult(work: HarnessWork, operationKey: string): HostToolResult | undefined {
    const body = this.db.prepare(`SELECT m.body_json FROM harness_mailbox m JOIN harness_waits v ON v.id=m.consumed_by AND v.work_id=m.work_id
      WHERE m.work_id=? AND m.kind=? AND m.subject=? AND v.state='resolved' AND v.operation_key=m.subject`).pluck().get(work.id, hostToolWait, operationKey) as string | undefined
    return body === undefined ? undefined : JSON.parse(body) as HostToolResult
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

  queueNextWork(run: HarnessRun, work: HarnessWork, next: WorkSpec, checkpoint?: unknown): void {
    this.db.transaction(() => {
      this.guard(run, work)
      if (!validKey(next.key) || !validKey(next.kind) || !['foreground', 'background'].includes(next.lane) ||
        this.work(run.taskId, run.id).some(item => item.key === next.key || item.id !== work.id && ['ready', 'running', 'waiting'].includes(item.state)) ||
        this.db.prepare("SELECT 1 FROM harness_attempts WHERE work_id=? AND state='active'").get(work.id))
        fail('HARNESS_WORK_INVALID', 'Only settled work can queue a distinct successor')
      this.db.prepare("UPDATE harness_work SET state='completed' WHERE id=?").run(work.id)
      this.db.prepare('DELETE FROM harness_checkpoints WHERE work_id=?').run(work.id)
      const id = randomUUID()
      this.db.prepare("INSERT INTO harness_work (id,run_id,work_key,kind,lane,state) VALUES (?,?,?,?,?,'ready')")
        .run(id, run.id, next.key, next.kind, next.lane)
      if (checkpoint !== undefined) this.db.prepare('INSERT INTO harness_checkpoints VALUES (?,1,?)').run(id, JSON.stringify(checkpoint))
      this.requeue(run.id, run.requestId, 'work.queued')
    }).immediate()
  }

  settleCall(run: HarnessRun, work: HarnessWork, receipt: CallReceipt, round: number, ordinal: number, checkpoint?: unknown): void {
    this.db.transaction(() => {
      this.guard(run, work)
      if (this.db.prepare(`INSERT INTO harness_call_receipts(work_id,round,ordinal,call_id,tool,status,code) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(work_id,round,ordinal) DO NOTHING`).run(work.id, round, ordinal, receipt.callId, receipt.tool, receipt.status, receipt.code ?? null).changes) {
        const succeeded = receipt.status === 'ok' || receipt.status === 'reused'
        this.db.prepare(`UPDATE harness_operation_state SET state=?,evidence_json=coalesce(?,evidence_json),result_json=coalesce(?,result_json)
          WHERE work_id=? AND operation_key=?`).run(receipt.evidence?.state === 'unknown' ? 'unknown' : succeeded ? 'confirmed' : 'failed',
          receipt.evidence ? JSON.stringify(receipt.evidence) : null, receipt.resultJson ?? null, work.id, `${round}:${ordinal}`)
        if (checkpoint !== undefined) this.checkpoint(run, work, checkpoint)
        this.event(run.id, 'call.settled', `${work.id}:${round}:${ordinal}`)
      }
    }).immediate()
  }

  declareDelivery(run: HarnessRun, work: HarnessWork, slots: readonly DeliverySlot[], revise = false): void {
    this.db.transaction(() => {
      this.guard(run, work)
      const graph = new Map<string, string[]>((this.db.prepare('SELECT slot_key,prerequisites_json FROM harness_slots WHERE run_id=?').all(run.id) as { slot_key: string; prerequisites_json: string }[])
        .map(row => [row.slot_key, JSON.parse(row.prerequisites_json)]))
      for (const slot of slots) {
        const needs = [...new Set(slot.needs)].sort()
        if (!validKey(slot.key) || needs.some(key => !validKey(key))) fail('HARNESS_DELIVERY_INVALID', 'Delivery slots require stable keys')
        if (revise && !this.receipt(run.id, slot.key)) {
          this.db.prepare(`UPDATE harness_slots SET required=?,prerequisites_json=? WHERE run_id=? AND slot_key=?`)
            .run(Number(slot.required), JSON.stringify(needs), run.id, slot.key)
        }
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

  hasDeliverySlot(run: HarnessRun, slot: string): boolean {
    this.run(run.taskId, run.id)
    return !!this.db.prepare('SELECT 1 FROM harness_slots WHERE run_id=? AND slot_key=?').get(run.id, slot)
  }

  bindTerminalDelivery(run: HarnessRun, work: HarnessWork, slot: string): void {
    this.db.transaction(() => {
      this.guard(run, work)
      if (!validKey(slot)) fail('HARNESS_DELIVERY_INVALID', 'A terminal delivery needs a stable slot')
      const existing = this.terminalDelivery(run, work)
      if (existing?.slot !== slot && (existing || this.db.prepare('SELECT 1 FROM harness_terminal_deliveries WHERE run_id=? AND slot_key=?').get(run.id, slot)))
        fail('HARNESS_DELIVERY_SLOT_CONFLICT', 'The terminal delivery is already bound to a different work or slot')
      if (!existing) this.db.prepare('INSERT INTO harness_terminal_deliveries(work_id,run_id,slot_key) VALUES (?,?,?)').run(work.id, run.id, slot)
    }).immediate()
  }

  terminalDelivery(run: HarnessRun, work: HarnessWork): { slot: string; pending: number } | undefined {
    this.run(run.taskId, run.id)
    return this.db.prepare('SELECT slot_key slot,pending_candidate_id IS NOT NULL pending FROM harness_terminal_deliveries WHERE run_id=? AND work_id=?')
      .get(run.id, work.id) as { slot: string; pending: number } | undefined
  }

  noteTerminalReplyFallback(run: HarnessRun, work: HarnessWork, slot: string): void {
    this.guard(run, work)
    if (!this.terminalDelivery(run, work) || !this.db.prepare(`SELECT 1 FROM harness_delivery_receipts d
      JOIN harness_candidates c ON c.id=d.candidate_id WHERE d.run_id=? AND d.slot_key=? AND c.work_id=?`).get(run.id, slot, work.id))
      fail('HARNESS_DELIVERY_INVALID', 'A fallback reply must already be confirmed by the bound work')
    // Status may use this receipt after an empty finish; it never claims the terminal slot.
    this.bind(run, terminalReplyFallbackPrefix + work.id, () => slot)
  }

  stageTerminalDelivery(run: HarnessRun, work: HarnessWork, attemptId: string, body: unknown, eligible: (attemptId: string) => void,
    received?: { round: number; handoffs: readonly string[]; questions?: readonly string[]; workResults?: readonly string[] }): boolean {
    return this.db.transaction(() => {
      this.guard(run, work)
      const bound = this.terminalDelivery(run, work)
      if (!bound || this.receipt(run.id, bound.slot)) return false
      if (bound.pending) { eligible(attemptId); return true }
      const attempt = this.db.prepare("SELECT 1 FROM harness_attempts WHERE id=? AND work_id=? AND run_id=? AND resource='model' AND state IN ('settled','unknown')").get(attemptId, work.id, run.id)
      if (!attempt) fail('HARNESS_LEASE_EXPIRED', 'A completed model attempt is required for terminal delivery')
      this.declareDelivery(run, work, [{ key: bound.slot, required: false }])
      const candidate = this.candidate(run, work, bound.slot, attemptId, body, eligible)
      this.db.prepare('UPDATE harness_terminal_deliveries SET pending_candidate_id=? WHERE work_id=?').run(candidate.id, work.id)
      if (received) {
        this.acceptInputHandoffs(work, received.round, received.handoffs)
        this.acceptDelegationInput(run, work, received.questions ?? [], received.workResults ?? [])
      }
      this.event(run.id, 'delivery.staged', work.id)
      return true
    }).immediate()
  }

  confirmTerminalDelivery<T>(run: HarnessRun, work: HarnessWork, authorize: () => void,
    publish: (body: T) => Readonly<{ ref: string; version: number; result?: ToolResultRef }>): ConfirmedDelivery | undefined {
    return this.db.transaction(() => {
      const bound = this.terminalDelivery(run, work)
      if (!bound) return undefined
      authorize()
      const saved = this.receipt(run.id, bound.slot)
      if (saved) return saved
      if (!bound.pending) return undefined
      this.guard(run, work)
      const candidate = this.db.prepare(`SELECT c.id,c.slot_key slot,c.version FROM harness_terminal_deliveries d
        JOIN harness_candidates c ON c.id=d.pending_candidate_id JOIN harness_attempts a ON a.id=c.attempt_id
        WHERE d.work_id=? AND c.run_id=? AND c.work_id=d.work_id AND NOT EXISTS
          (SELECT 1 FROM harness_attempts n WHERE n.work_id=a.work_id AND n.rowid>a.rowid)`).get(work.id, run.id) as Candidate | undefined
      if (!candidate) return fail('HARNESS_LEASE_EXPIRED', 'Another attempt owns the terminal delivery')
      // The model lease was checked before staging. Recovery resumes the stored intent,
      // under current authorization, even when that original model lease has elapsed.
      const result = this.confirm(run, work, candidate, authorize, publish)
      this.db.prepare('UPDATE harness_terminal_deliveries SET pending_candidate_id=NULL WHERE work_id=?').run(work.id)
      return result
    }).immediate()
  }

  private discardTerminalDelivery(workId: string): void {
    this.db.prepare('UPDATE harness_candidates SET body_json=NULL WHERE id=(SELECT pending_candidate_id FROM harness_terminal_deliveries WHERE work_id=?)').run(workId)
    this.db.prepare('UPDATE harness_terminal_deliveries SET pending_candidate_id=NULL WHERE work_id=? AND pending_candidate_id IS NOT NULL').run(workId)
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
    publish: (body: T) => Readonly<{ ref: string; version: number; result?: ToolResultRef }>): ConfirmedDelivery {
    this.assertParentWork(run, work)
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
      this.db.prepare(`INSERT INTO harness_delivery_receipts(run_id,slot_key,candidate_id,business_ref,business_version,result_ref) VALUES (?,?,?,?,?,?)`)
        .run(run.id, candidate.slot, candidate.id, published.ref, published.version, published.result ? JSON.stringify(published.result) : null)
      this.db.prepare('UPDATE harness_candidates SET body_json=NULL WHERE run_id=? AND slot_key=?').run(run.id, candidate.slot)
      this.event(run.id, 'delivery.confirmed', published.ref)
      return { slot: candidate.slot, candidateId: candidate.id, businessRef: published.ref, businessVersion: published.version, ...(published.result ? { result: published.result } : {}) }
    }).immediate()
  }

  hasConfirmedDelivery(run: HarnessRun, work: HarnessWork): boolean {
    this.guard(run, work)
    return !!this.db.prepare(`SELECT 1 FROM harness_delivery_receipts d JOIN harness_candidates c ON c.id=d.candidate_id
      WHERE d.run_id=? AND c.work_id=? LIMIT 1`).get(run.id, work.id)
  }

  delivery(run: HarnessRun, slot: string): ConfirmedDelivery | undefined {
    this.run(run.taskId, run.id)
    return this.receipt(run.id, slot)
  }

  private receipt(runId: string, slot: string): ConfirmedDelivery | undefined {
    const row = this.db.prepare(`SELECT slot_key AS slot,candidate_id AS candidateId,business_ref AS businessRef,business_version AS businessVersion,result_ref
      FROM harness_delivery_receipts WHERE run_id=? AND slot_key=?`).get(runId, slot) as (ConfirmedDelivery & { result_ref: string | null }) | undefined
    if (!row) return
    const { result_ref, ...receipt } = row
    return result_ref ? { ...receipt, result: JSON.parse(result_ref) } : receipt
  }

  missing(run: HarnessRun): string[] {
    this.run(run.taskId, run.id)
    return (this.db.prepare(`SELECT s.slot_key FROM harness_slots s LEFT JOIN harness_delivery_receipts d USING(run_id,slot_key)
      WHERE s.run_id=? AND s.required=1 AND d.candidate_id IS NULL ORDER BY s.rowid`).all(run.id) as { slot_key: string }[]).map(row => row.slot_key)
  }

  prepareOperation(run: HarnessRun, work: HarnessWork, key: string, tool: string, input?: string, version?: number, effect?: ToolEffect): void {
    this.db.transaction(() => {
      this.guard(run, work)
      if (this.workParent(run, work) && !delegatedEffect(effect))
        fail('HARNESS_WORK_ROLE_DENIED', 'Return an internal result to your parent; only the main work can deliver it.')
      const fresh = this.db.prepare('INSERT INTO harness_operations VALUES (?,?,?) ON CONFLICT(work_id,operation_key) DO NOTHING').run(work.id, key, tool).changes > 0
      const row = this.db.prepare('SELECT tool FROM harness_operations WHERE work_id=? AND operation_key=?').get(work.id, key) as { tool: string }
      if (row.tool !== tool) fail('HARNESS_OPERATION_CONFLICT', 'Operation identity cannot move to a different tool')
      if (input !== undefined) {
        this.db.prepare(`INSERT INTO harness_operation_state(work_id,operation_key,input,state,contract_version,effect) VALUES (?,?,?,?,?,?)
          ON CONFLICT(work_id,operation_key) DO NOTHING`).run(work.id, key, input, fresh ? 'prepared' : 'dispatched', version ?? null, effect ?? null)
        const original = this.operation(run, work, key)!
        if (original.input !== input && !isDeepStrictEqual(JSON.parse(original.input), JSON.parse(input)))
          fail('HARNESS_OPERATION_CONFLICT', 'The original operation has different parameters')
        if (original.version !== null && version !== undefined && (original.version !== version || original.effect !== effect))
          fail('HARNESS_TOOL_VERSION_UNAVAILABLE', 'The original operation is bound to a different tool contract')
      }
    }).immediate()
  }

  operation(run: HarnessRun, work: HarnessWork, key: string) {
    this.run(run.taskId, run.id)
    const row = this.db.prepare(`SELECT o.tool,s.input,s.state,s.contract_version version,s.effect,s.evidence_json evidence,s.result_json result,c.status callStatus,c.code
      FROM harness_operations o JOIN harness_operation_state s USING(work_id,operation_key) JOIN harness_work w ON w.id=o.work_id
      LEFT JOIN harness_call_receipts c ON c.work_id=w.id AND c.round=CAST(substr(s.operation_key,1,instr(s.operation_key,':')-1) AS INTEGER)
        AND c.ordinal=CAST(substr(s.operation_key,instr(s.operation_key,':')+1) AS INTEGER) AND instr(s.operation_key,':')>0
      WHERE w.run_id=? AND w.id=? AND o.operation_key=?`).get(run.id, work.id, key) as { tool: string; input: string;
        state: 'prepared' | 'dispatched' | 'confirmed' | 'failed' | 'unknown'; version: number | null; effect: ToolEffect | null; evidence: string | null;
        result: string | null; callStatus: CallReceipt['status'] | null; code: string | null } | undefined
    return row && { ...row, evidence: row.evidence ? JSON.parse(row.evidence) as ToolEvidence : undefined,
      result: row.result ? JSON.parse(row.result) as { data?: unknown } : undefined }
  }

  operationState(run: HarnessRun, work: HarnessWork, key: string) {
    this.guard(run, work)
    return this.db.prepare('SELECT state FROM harness_operation_state WHERE work_id=? AND operation_key=?').pluck().get(work.id, key) as
      'prepared' | 'dispatched' | 'confirmed' | 'failed' | 'unknown' | undefined
  }

  dispatchOperation(run: HarnessRun, work: HarnessWork, key: string, attemptId?: string): void {
    this.guard(run, work)
    if (this.workParent(run, work) && !delegatedEffect(this.operation(run, work, key)?.effect ?? undefined))
      fail('HARNESS_WORK_ROLE_DENIED', 'This original operation cannot be dispatched by delegated work.')
    if (!attemptId) {
      this.db.prepare("UPDATE harness_operation_state SET state='dispatched' WHERE work_id=? AND operation_key=? AND state='prepared'").run(work.id, key)
      return
    }
    if (!this.db.prepare(`UPDATE harness_operation_state SET state='dispatched',attempt_id=@attemptId
      WHERE work_id=@work AND operation_key=@key AND state IN ('prepared','dispatched') AND EXISTS (
        SELECT 1 FROM harness_attempts WHERE id=@attemptId AND work_id=@work AND run_id=@run AND resource='tool'
        AND state='active' AND dispatched=1 AND expires_at>@now
      )`).run({ attemptId, work: work.id, key, run: run.id, now: this.clock() }).changes)
      fail('HARNESS_OPERATION_UNKNOWN', 'No active tool attempt can own this original operation')
  }

  guardOperationAttempt(work: HarnessWork, key: string, attemptId: string): void {
    if (!this.db.prepare("SELECT 1 FROM harness_operation_state WHERE work_id=? AND operation_key=? AND state='dispatched' AND attempt_id=?").get(work.id, key, attemptId))
      fail('HARNESS_LEASE_EXPIRED', 'This attempt no longer owns the original tool operation')
  }

  reconcileOperation<T>(run: HarnessRun, work: HarnessWork, key: string, lookup: (id: string) => T): T {
    this.guard(run, work)
    if (!this.db.prepare('SELECT 1 FROM harness_operations WHERE work_id=? AND operation_key=?').get(work.id, key))
      fail('HARNESS_OPERATION_UNKNOWN', 'Operation identity is missing; execution cannot be replayed')
    return lookup(key)
  }

  finish(run: HarnessRun, work: HarnessWork, outcome: { state: 'completed' } | { state: 'failed' | 'blocked'; reason: string; message?: string }, preserveCheckpoint = false): void {
    this.db.transaction(() => {
      this.guard(run, work)
      this.db.prepare('UPDATE harness_work SET state=? WHERE id=?').run(outcome.state, work.id)
      this.db.prepare(`UPDATE harness_work_questions SET state='closed',reason=CASE WHEN parent_id=? THEN 'HARNESS_PARENT_WORK_ENDED' ELSE 'HARNESS_CHILD_WORK_ENDED' END
        WHERE run_id=? AND state='pending' AND (parent_id=? OR child_id=?)`).run(work.id, run.id, work.id, work.id)
      this.wakeInputWaits(() => false, run.taskId)
      if (outcome.state !== 'completed') this.bind(run, `work-error:${work.id}`, () => ({ code: outcome.reason, ...(outcome.message ? { message: outcome.message } : {}) }))
      this.discardTerminalDelivery(work.id)
      if (!preserveCheckpoint) this.db.prepare('DELETE FROM harness_checkpoints WHERE work_id=?').run(work.id)
      this.event(run.id, 'work.ended', work.id)
      this.blockFailedDependencies(run)
      this.wakeWorkWaits(run)
      this.settleRun(run)
    }).immediate()
  }

  private settleRun(run: HarnessRun): void {
    if (this.refreshLive(run)) return
    const missing = this.missing(run), delivered = this.db.prepare('SELECT 1 FROM harness_delivery_receipts WHERE run_id=?').get(run.id)
    const failed = this.db.prepare(`SELECT w.state,json_extract(e.body_json,'$.code') AS reason FROM harness_work w
        LEFT JOIN harness_bindings e ON e.run_id=w.run_id AND e.binding_key='work-error:'||w.id
        WHERE w.run_id=? AND w.state IN ('failed','blocked') AND NOT EXISTS(SELECT 1 FROM harness_work_inputs i WHERE i.work_id=w.id)
        ORDER BY w.state='failed' DESC LIMIT 1`).get(run.id) as { state: 'failed' | 'blocked'; reason: string | null } | undefined
    const state = missing.length ? delivered ? 'partial' : failed?.state ?? 'blocked' : failed?.state ?? 'completed'
    const reason = state === 'completed' ? null : failed?.reason ?? 'HARNESS_DELIVERY_MISSING'
    this.db.prepare('UPDATE harness_runs SET state=?,reason=? WHERE id=?').run(state, reason, run.id)
    this.db.prepare('UPDATE harness_candidates SET body_json=NULL WHERE run_id=?').run(run.id)
    this.event(run.id, 'run.ended')
  }

  private refreshLive(run: HarnessRun): boolean {
    const live = this.db.prepare("SELECT 1 FROM harness_work WHERE run_id=? AND state IN ('running','ready') LIMIT 1").get(run.id)
    const wait = this.db.prepare("SELECT h.kind FROM harness_waits h JOIN harness_work w ON w.id=h.work_id WHERE w.run_id=? AND h.state='open' ORDER BY h.rowid LIMIT 1").get(run.id) as { kind: string } | undefined
    if (!live && !wait) return false
    if (!live || this.run(run.taskId, run.id).state !== 'queued')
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
      this.db.prepare("UPDATE harness_work_questions SET state='closed',reason=? WHERE run_id=? AND state='pending'").run(reason, runId)
      this.db.prepare("UPDATE requests SET state='cancelled' WHERE id=? AND state IN ('queued','confirmation_required')").run(run.requestId)
      this.db.prepare('DELETE FROM harness_checkpoints WHERE work_id IN (SELECT id FROM harness_work WHERE run_id=?)').run(runId)
      this.db.prepare('UPDATE harness_candidates SET body_json=NULL WHERE run_id=?').run(runId)
      this.db.prepare('UPDATE harness_terminal_deliveries SET pending_candidate_id=NULL WHERE run_id=? AND pending_candidate_id IS NOT NULL').run(runId)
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

  private migrateDelegatedWork(run: HarnessRun, observe?: (run: HarnessRun, workId: string, key: string, tool: string) => 'confirmed' | 'not_applied' | undefined): boolean {
    const rows = this.db.prepare(`SELECT w.id,CASE WHEN p.id IS NULL OR p.kind='agent' OR ancestor.work_id IS NOT NULL THEN 1 ELSE 0 END AS detached,
      c.body_json AS checkpoint FROM harness_work w LEFT JOIN harness_work_inputs i ON i.work_id=w.id
      LEFT JOIN harness_work p ON p.id=i.parent_id AND p.run_id=w.run_id LEFT JOIN harness_work_inputs ancestor ON ancestor.work_id=p.id
      LEFT JOIN harness_checkpoints c ON c.work_id=w.id LEFT JOIN harness_bindings b ON b.run_id=w.run_id AND b.binding_key='delegated-role:'||w.id
      WHERE w.run_id=? AND (w.kind='agent' OR i.work_id IS NOT NULL) AND b.binding_key IS NULL AND w.state IN ('ready','running','waiting')`)
      .all(run.id) as { id: string; detached: number; checkpoint: string | null }[]
    for (const row of rows) {
      // Keep the original business identifiers. Observe old operations without dispatching them again.
      const operations = this.db.prepare(`SELECT s.operation_key AS key,o.tool,s.state,s.effect FROM harness_operation_state s JOIN harness_operations o USING(work_id,operation_key)
        WHERE s.work_id=? AND s.state IN ('prepared','dispatched','unknown')`).all(row.id) as { key: string; tool: string; state: string; effect: string | null }[]
      for (const op of operations) {
        const seen = op.state === 'prepared' || op.effect === 'read' ? 'not_applied' : observe?.(run, row.id, op.key, op.tool) ?? 'unknown'
        this.db.prepare('UPDATE harness_operation_state SET state=?,evidence_json=? WHERE work_id=? AND operation_key=?')
          .run(seen === 'not_applied' ? 'failed' : seen, JSON.stringify({ state: seen }), row.id, op.key)
      }
      this.discardTerminalDelivery(row.id)
      this.db.prepare("UPDATE harness_waits SET state='closed' WHERE work_id=? AND state='open'").run(row.id)
      this.db.prepare('DELETE FROM harness_input_awaits WHERE work_id=?').run(row.id)
      if (row.detached) {
        this.db.prepare("UPDATE harness_work SET state='blocked' WHERE id=?").run(row.id)
        this.db.prepare('DELETE FROM harness_checkpoints WHERE work_id=?').run(row.id)
        this.bind(run, `work-error:${row.id}`, () => ({ code: 'HARNESS_DELEGATION_RETIRED', message: 'This older nested or unbound work cannot continue. The main work can delegate a new item.' }))
        this.event(run.id, 'work.ended', row.id)
      } else {
        if (row.checkpoint) {
          const previous = JSON.parse(row.checkpoint) as ModelCheckpoint
          const reads = this.db.prepare(`SELECT c.call_id,c.tool,s.input FROM harness_call_receipts c JOIN harness_operation_state s ON s.work_id=c.work_id
            AND s.operation_key=c.round||':'||c.ordinal WHERE c.work_id=? AND s.state='confirmed' AND s.effect='read' AND c.status IN ('ok','reused')`)
            .all(row.id) as { call_id: string; tool: string; input: string }[]
          // A legacy provider could reuse a call ID in another model batch.
          // Preserve only unambiguous reads with the same tool and arguments.
          const calls = previous.history.flatMap(message => message.role === 'assistant' ? message.tool_calls ?? [] : [])
          const settled = new Set(reads.flatMap(read => {
            const matches = calls.filter(call => call.id === read.call_id)
            const call = matches[0]
            if (matches.length !== 1 || call?.function.name !== read.tool || !previous.history.some(message => message.role === 'tool' && message.tool_call_id === read.call_id)) return []
            try { return isDeepStrictEqual(JSON.parse(call.function.arguments), JSON.parse(read.input)) ? [read.call_id] : [] }
            catch { return [] }
          }))
          const history = previous.history.flatMap(message => {
            if (message.role === 'tool') return message.tool_call_id && settled.has(message.tool_call_id) ? [message] : []
            const tool_calls = message.role === 'assistant' ? message.tool_calls?.filter(call => settled.has(call.id)) : undefined
            return tool_calls?.length ? [{ ...message, content: null, tool_calls }] : []
          })
          const maxRound = this.db.prepare(`SELECT COALESCE(max(CAST(operation_key AS INTEGER)),0) FROM harness_operations WHERE work_id=?`).pluck().get(row.id) as number
          const prefix = `model-turn:${row.id}:`
          const acceptedRound = this.db.prepare(`SELECT COALESCE(max(CAST(substr(binding_key,?) AS INTEGER)),0) FROM harness_bindings
            WHERE run_id=? AND binding_key GLOB ?`).pluck().get(prefix.length + 1, run.id, `${prefix}*`) as number
          const resumable: ModelCheckpoint = { nextRound: Math.max(previous.nextRound, maxRound, acceptedRound) + 1, history, unsuccessful: [], results: [] }
          this.db.prepare('UPDATE harness_checkpoints SET body_json=? WHERE work_id=?').run(JSON.stringify(resumable), row.id)
        }
        this.db.prepare("UPDATE harness_work SET state='ready' WHERE id=?").run(row.id)
      }
      this.bind(run, `delegated-role:${row.id}`, () => 1)
    }
    if (!rows.length) return false
    this.blockFailedDependencies(run)
    this.wakeWorkWaits(run)
    return true
  }

  restore(epoch: string, interruptWaitKinds: readonly string[] = [], installed?: VariantIdentity,
    observeRetired?: (run: HarnessRun, workId: string, key: string, tool: string) => 'confirmed' | 'not_applied' | undefined): void {
    this.db.transaction(() => {
      const live = this.db.prepare(`SELECT h.id,h.task_id,h.request_id,h.engine,h.state,h.reason,h.variant_id,h.variant_version,t.state AS task_state,
        EXISTS(SELECT 1 FROM harness_runs n WHERE n.task_id=h.task_id AND n.target_id=h.target_id AND n.generation>h.generation) AS superseded
        FROM harness_runs h JOIN tasks t ON t.id=h.task_id
        WHERE (h.engine='harness' OR ?=1) AND h.state IN ('queued','running','waiting')`).all(Number(!!installed)) as { id: string; task_id: string; request_id: string; engine: Engine; state: string; reason: string | null; task_state: string; superseded: number; variant_id: string; variant_version: number }[]
      for (const run of live) {
        if (installed && (run.engine !== 'harness' || run.variant_id !== installed.id || run.variant_version !== installed.version)) {
          // Revoke authority without deleting the original checkpoints or effect records.
          this.fence(run.id)
          this.db.prepare("UPDATE harness_runs SET state='cancelled',reason='HARNESS_PROTOCOL_RETIRED' WHERE id=?").run(run.id)
          this.db.prepare("UPDATE harness_work SET state='cancelled' WHERE run_id=? AND state IN ('ready','running','waiting')").run(run.id)
          this.db.prepare("UPDATE harness_work_questions SET state='closed',reason='HARNESS_PROTOCOL_RETIRED' WHERE run_id=? AND state='pending'").run(run.id)
          for (const item of this.db.prepare('SELECT work_id id FROM harness_terminal_deliveries WHERE run_id=? AND pending_candidate_id IS NOT NULL').all(run.id) as { id: string }[])
            this.discardTerminalDelivery(item.id)
          this.db.prepare("UPDATE requests SET state='cancelled' WHERE id=? AND state IN ('queued','confirmation_required')").run(run.request_id)
          this.event(run.id, 'run.ended')
          continue
        }
        if (run.task_state !== 'active') { this.cancel(run.task_id, run.id, 'TASK_STOPPED'); continue }
        if (run.superseded) { this.cancel(run.task_id, run.id, 'HARNESS_GENERATION_SUPERSEDED'); continue }
        this.db.prepare("UPDATE requests SET input_json=json_set(input_json,'$.epoch',?) WHERE id=?").run(epoch, run.request_id)
        this.fenceAttempts(run.id)
        const current = this.run(run.task_id, run.id)
        const migrated = this.migrateDelegatedWork(current, observeRetired)
        if (migrated && !this.db.prepare("SELECT 1 FROM harness_work WHERE run_id=? AND state IN ('ready','running')").get(run.id)) {
          this.settleRun(current)
          continue
        }
        if (run.state === 'queued' || !migrated && run.state === 'waiting' && !interruptWaitKinds.includes(run.reason ?? '')) continue
        this.fence(run.id, true)
        this.requeue(run.id, run.request_id, 'run.recovered', true)
      }
    }).immediate()
  }

  private fence(runId: string, preserveWorkWaits = false): void {
    this.fenceAttempts(runId)
    this.db.prepare("UPDATE harness_waits SET state='closed' WHERE work_id IN (SELECT id FROM harness_work WHERE run_id=?) AND state='open' AND (?=0 OR kind NOT IN ('harness.work','harness.input',?))").run(runId, Number(preserveWorkWaits), hostToolWait)
  }

  private fenceAttempts(runId: string): void {
    this.db.prepare("UPDATE harness_attempts SET state='expired',expires_at=min(expires_at,?) WHERE run_id=? AND state='active'").run(this.clock(), runId)
  }

  private requeue(runId: string, requestId: string, event: string, preserveWorkWaits = false): void {
    this.db.prepare("UPDATE harness_runs SET state='queued',reason=NULL WHERE id=?").run(runId)
    this.db.prepare(`UPDATE harness_work SET state='ready' WHERE run_id=? AND state IN ('running','waiting')
      AND (?=0 OR NOT EXISTS(SELECT 1 FROM harness_waits WHERE work_id=harness_work.id AND state='open' AND kind IN ('harness.work','harness.input',?)))`).run(runId, Number(preserveWorkWaits), hostToolWait)
    this.db.prepare("UPDATE requests SET state='queued' WHERE id=? AND state='started'").run(requestId)
    this.event(runId, event)
  }

  private event(runId: string, kind: string, refId: string | null = null): void {
    this.db.prepare('INSERT INTO harness_events(run_id,kind,ref_id,created_at) VALUES (?,?,?,?)').run(runId, kind, refId, this.clock())
  }
}

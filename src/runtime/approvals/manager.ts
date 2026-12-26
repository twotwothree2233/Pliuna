import { isDeepStrictEqual } from 'node:util'
import defaults from '../../shared/contracts/development-defaults.json'
import type { InputDiagnostic } from '../../shared/input-diagnostic'
import type { Snapshot } from '../../shared/types'
import { ContractError } from '../../shared/validation'
import type { BundleSource } from '../views/bundle-source'
import type { ReviewRequest } from '../harness/model-turn'
import { workspaceActionSql } from '../learning/harness-identity'
import { ModelError, type ChatMessage } from '../model/adapter'
import { correctionMessage } from '../model/approval-correction'
import { approvalFormatFailure, approvalInput, approvalToolsDiagnostic, type ApprovalEvaluation } from '../model/approval-input'
import type { RequestLink } from '../model/request-evidence'
import { rejectedTools } from '../model/result-input'
import type { ModelLease } from '../model/service'
import type { PluginActions, PluginActionContext } from '../plugins/actions'
import type { CallSource } from '../plugins/calls'
import type { PluginControl } from '../plugins/control'
import type { PluginDirectory } from '../plugins/directory'
import type { PluginProcesses } from '../plugins/process'
import { boundedRecent, snapshotValue } from '../workspace/snapshot-summary'
import { canonical } from '../views/surface-transition'
import { id, now, json, fail, type RuntimeSession, type Row, type ExecutionActionContext, type SurfaceWrite } from '../session'
import type { HostModelRequest } from '../../shared/contracts.generated'

type PluginHarnessSource = NonNullable<CallSource['harness']>
function approvalOperation(policy: string, input: unknown, effective?: unknown): unknown {
  if (policy === 'plugin-invoke-v1') {
    const { call_id: _callId, ...operation } = input as Row
    return operation
  }
  if (policy !== 'surface-replace-v1') return input
  const { operations, snapshot_sources = [], ...surface } = (effective ?? input) as SurfaceWrite['input']
  const created = operations.filter(op => op.type === 'view.create')
  const aliases = new Map(created.map((op, index) => [op.client_ref, String(index)]))
  const changes = operations.filter(op => op.type === 'view.replace' || op.type === 'view.remove')
  const layouts = operations.filter(op => op.type === 'layout.set').map(op => ({ ...op, layout: { slots: op.layout.slots.map(slot => ({ ...slot, groups: slot.groups.map(group => ({
    ...group, views: group.views.map(locator => locator.type === 'created' ? { ...locator, client_ref: aliases.get(locator.client_ref) } : locator)
  })) })) } }))
  return { ...surface, operations: [...created.map(op => ({ ...op, client_ref: aliases.get(op.client_ref) })), ...changes.sort((left, right) => left.view_id < right.view_id ? -1 : 1), ...layouts],
    snapshot_sources: snapshot_sources.slice().sort((left, right) => left.id < right.id ? -1 : 1) }
}

interface ApprovalHost {
  sourceValid(task: string, run: string | null, context?: ExecutionActionContext): void
  actionState(run: string | null, state: 'running' | 'waiting', reason?: string, context?: ExecutionActionContext): void
  restoreActionState(run: string | null, context?: ExecutionActionContext): void
  publicationSource(action: string): { valid(): void } | undefined
  readonly pluginDirectory: Pick<PluginDirectory, 'discovery'>
  readonly pluginProcesses: Pick<PluginProcesses, 'waiting'>
  readonly pluginActions: Pick<PluginActions, 'owner'>
  readonly plugins: Pick<PluginControl, 'available'>
}

export class ApprovalManager {
  private pluginInvocationSources = new Map<string, Pick<PluginActionContext, 'valid'>>()
  private stagedPluginAssessments = new Map<string, AbortController>()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private approvalWaiters = new Map<string, { resolve: () => void; timer: ReturnType<typeof setTimeout> }>()

  constructor(
    private readonly session: Omit<RuntimeSession, 'root' | 'journal'>,
    private readonly host: ApprovalHost
  ) {}

  settings(): { mode: 'manual' | 'assisted'; model_id: string } {
    const model_id = this.session.models.approvalModel
    return { mode: model_id ? 'assisted' : 'manual', model_id }
  }

  configure(raw: Extract<HostModelRequest, { type: 'approval.configure' }>) {
    if (raw.mode === 'assisted') {
      if (!raw.confirm_external_processing) fail('CONFIRMATION_REQUIRED', 'Explicitly confirm sending necessary approval data to this service')
      if (!raw.model_id) fail('MODEL_NOT_CONFIGURED', 'Select a configured approval model')
    }
    return this.session.models.setApprovalModel(raw.mode === 'assisted' ? raw.model_id : '')
  }

  busy(): boolean { return this.approvalWaiters.size > 0 }

  abortAssessments(): void {
    for (const controller of this.stagedPluginAssessments.values()) controller.abort()
    this.stagedPluginAssessments.clear()
  }

  close(): void {
    for (const approval of this.approvalWaiters.keys()) this.wakeApproval(approval)
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  async awaitPluginInvocation(task: string, run: string | null, action: string, input: unknown, signal: AbortSignal, context: PluginActionContext): Promise<void> {
    this.pluginInvocationSources.set(action, context)
    try { await this.awaitApproval(task, run, action, input, signal, 'plugin-invoke-v1', context) }
    finally { this.pluginInvocationSources.delete(action) }
  }

  boardApprovalFilter(): string {
    return `AND ${workspaceActionSql('a')}`
  }
  approvals(taskId: string): Snapshot['approvals'] {
    return boundedRecent((this.session.db.prepare(`SELECT p.id,p.action_id,p.decision,p.validity,p.handling,p.mode,p.expires_at,CASE WHEN length(CAST(p.evaluation_json AS BLOB))<=4096 THEN p.evaluation_json ELSE NULL END evaluation_json,CASE WHEN length(CAST(CASE WHEN json_extract(p.binding_json,'$.version')=2 THEN json_extract(p.binding_json,'$.resolved') ELSE a.request_json END AS BLOB))<=4096 THEN CASE WHEN json_extract(p.binding_json,'$.version')=2 THEN json_extract(p.binding_json,'$.resolved') ELSE a.request_json END END request_json,json_extract(a.request_json,'$.type') request_type,substr(json_extract(a.request_json,'$.capability'),1,160) capability,substr(COALESCE(json_extract(a.source_json,'$.edit_target_label'),json_extract(a.request_json,'$.id')),1,160) target_id,COALESCE(json_extract(a.source_json,'$.approval_operations'),CASE WHEN json_extract(a.request_json,'$.type')='surface.update' THEN (SELECT json_group_array(DISTINCT json_extract(value,'$.type')) FROM json_each(a.request_json,'$.operations')) END) operation_types,a.run_id,json_extract(a.source_json,'$.harness.run_id') harness_run,h.input_record_id harness_message,a.result FROM approvals p JOIN actions a ON a.id=p.action_id LEFT JOIN harness_runs h ON h.task_id=a.task_id AND h.id=json_extract(a.source_json,'$.harness.run_id') WHERE a.task_id=? ${this.boardApprovalFilter()} ORDER BY CASE WHEN p.decision='pending' AND p.validity='valid' THEN 0 ELSE 1 END,a.rowid DESC LIMIT 100`).all(taskId) as Row[]).map(p => ({ id: p.id, action_id: p.action_id, run_id: p.run_id ?? p.harness_run, ...(p.decision === 'pending' && p.validity === 'valid' && p.harness_message ? { message_ids: [p.harness_message] } : {}), decision: p.decision, validity: p.validity, handling: p.handling, mode: p.mode, expires_at: p.expires_at, summary: { type: p.request_type, ...(p.capability || p.target_id ? { target: p.capability || p.target_id } : {}), ...(p.operation_types ? { operations: JSON.parse(p.operation_types) } : {}) }, request: p.request_json ? JSON.parse(p.request_json) : { type: 'long_request', source: { kind: 'action', id: p.action_id } }, ...(p.request_json ? {} : { request_truncated: true }), evaluation: p.evaluation_json ? snapshotValue(p.evaluation_json, { kind: 'approval', id: p.id }) : null, result: p.result })), 96 * 1024)
  }

  assertStagedPluginOwner(task: string, action: string, harness: PluginHarnessSource, restoring = false) {
    this.session.recovery.assertWrite()
    const owner = this.session.learningHarness.kernel.run(task, harness.run_id)
    const work = this.session.learningHarness.kernel.work(task, owner.id).find(item => item.id === harness.work_id)
    const call = this.session.db.prepare(`SELECT c.capability_id FROM actions a JOIN calls c ON c.id=a.call_id AND c.task_id=a.task_id
      WHERE a.id=? AND a.task_id=? AND a.commit_valid=1 AND c.commit_valid=1 AND c.state='waiting' AND c.wait_reason='approval'
      AND c.dispatch='not_sent' AND json_extract(c.limits_json,'$.staged_approval') IS 1 AND json_extract(c.limits_json,'$.harness.run_id')=?
      AND json_extract(c.limits_json,'$.harness.work_id')=? AND json_extract(c.limits_json,'$.harness.operation_key')=?`)
      .get(action, task, owner.id, harness.work_id ?? null, harness.operation_key) as { capability_id: string } | undefined
    if (!work || owner.requestId !== harness.request_id || !call || !this.host.pluginDirectory.discovery(task).some(item => item.id === call.capability_id))
      return fail('PLUGIN_SOURCE_INVALID', 'Original plugin approval is no longer available')
    if ((work.state === 'ready' || restoring && owner.reason === 'paused' && work.state === 'waiting')
      && ['queued', 'running', 'waiting'].includes(owner.state) && this.session.task(task).state === 'active'
      && !this.session.db.prepare('SELECT 1 FROM harness_runs WHERE task_id=? AND target_id=? AND generation>?').get(task, owner.targetId, owner.generation)) return
    this.session.learningHarness.kernel.guard(owner, work, work.state === 'waiting')
  }

  prepareStagedPluginApproval(task: string, action: string, payload: unknown, harness: PluginHarnessSource,
    assess?: (approval: string, signal: AbortSignal) => Promise<void>): void {
    const approval = id(), expiry = new Date(Date.now() + defaults.approval.ttl_ms).toISOString()
    this.session.db.transaction(() => {
      this.assertStagedPluginOwner(task, action, harness)
      this.session.db.prepare("UPDATE actions SET state='waiting',wait_reason='approval' WHERE id=? AND state='registered'").run(action)
      this.session.db.prepare("INSERT INTO approvals VALUES (?,?,'pending','valid',?,?,?,NULL,?)").run(approval, action, assess ? 'assisted' : 'manual',
        assess ? 'evaluating' : 'awaiting_human', expiry, json({ action_id: action, task_id: task, run_id: null, runtime_epoch: this.session.epoch, request: json(payload),
          policy: 'plugin-invoke-v1', created_at: now(), harness }))
      this.session.record(task, 'harness.approval.bound', { run_id: harness.run_id, action_id: action, request_id: harness.request_id })
    }).immediate()
    this.scheduleStagedPluginExpiry(approval, expiry)
    if (assess) {
      const controller = new AbortController()
      this.stagedPluginAssessments.set(approval, controller)
      setImmediate(() => { void assess(approval, controller.signal).finally(() => {
        this.stagedPluginAssessments.delete(approval)
        if (this.session.closed || controller.signal.aborted) return
        const validity = this.session.db.prepare('SELECT validity FROM approvals WHERE id=?').pluck().get(approval)
        if (validity === 'revoked' || validity === 'expired') this.finishStagedPluginApproval(approval, validity)
      }) })
    }
  }

  private scheduleStagedPluginExpiry(approval: string, expiry: string): void {
    const key = `staged-plugin:${approval}`
    clearTimeout(this.timers.get(key))
    const timer = setTimeout(() => { this.timers.delete(key); this.expireApproval(approval) }, Math.max(1, Date.parse(expiry) - Date.now() + 1))
    timer.unref()
    this.timers.set(key, timer)
  }

  restoreStagedPluginApprovals(): void {
    const pending = this.session.db.prepare(`SELECT a.id action_id,a.task_id,a.source_json,a.request_json,p.id,p.binding_json,p.expires_at FROM calls c
      JOIN actions a ON a.call_id=c.id AND a.task_id=c.task_id JOIN approvals p ON p.action_id=a.id
      WHERE c.state='waiting' AND json_extract(c.limits_json,'$.staged_approval') IS 1`).all() as Row[]
    for (const row of pending) {
      const { harness } = JSON.parse(row.source_json), binding = JSON.parse(row.binding_json)
      try {
        this.assertStagedPluginOwner(row.task_id, row.action_id, harness, true)
        if (binding.action_id !== row.action_id || binding.task_id !== row.task_id || binding.policy !== 'plugin-invoke-v1'
          || binding.request !== row.request_json || !isDeepStrictEqual(binding.harness, harness)) fail('APPROVAL_BINDING_CHANGED', 'Original plugin approval binding changed')
        this.session.db.prepare(`UPDATE approvals SET binding_json=json_set(binding_json,'$.runtime_epoch',?),
          handling=CASE WHEN handling='evaluating' THEN 'awaiting_human' ELSE handling END WHERE id=?`).run(this.session.epoch, row.id)
        this.scheduleStagedPluginExpiry(row.id, row.expires_at)
      } catch { this.finishStagedPluginApproval(row.id, 'revoked') }
    }
  }

  revokeStagedPluginApprovals(task: string, runId: string, workId?: string): void {
    const affected = this.session.db.prepare(`SELECT p.id FROM calls c JOIN actions a ON a.call_id=c.id JOIN approvals p ON p.action_id=a.id
      WHERE c.task_id=? AND c.state='waiting' AND json_extract(c.limits_json,'$.staged_approval') IS 1
      AND json_extract(c.limits_json,'$.harness.run_id')=? AND (? IS NULL OR json_extract(c.limits_json,'$.harness.work_id')=?)`)
      .pluck().all(task, runId, workId ?? null, workId ?? null) as string[]
    for (const approval of affected) this.finishStagedPluginApproval(approval, 'revoked')
  }

  settleUnavailableStagedPluginApprovals(): void {
    const staged = this.session.db.prepare(`SELECT p.id,c.task_id,json_extract(c.limits_json,'$.package_digest') digest
      FROM calls c JOIN actions a ON a.call_id=c.id AND a.task_id=c.task_id JOIN approvals p ON p.action_id=a.id
      WHERE c.state='waiting' AND c.dispatch='not_sent' AND json_extract(c.limits_json,'$.staged_approval') IS 1`)
      .all() as { id: string; task_id: string; digest: string }[]
    for (const approval of staged) {
      if (!this.host.plugins.available(approval.task_id, approval.digest)) this.finishStagedPluginApproval(approval.id, 'revoked')
    }
  }

  private finishStagedPluginApproval(approval: string, validity: 'revoked' | 'expired' | 'valid'): void {
    const row = this.session.db.prepare(`SELECT c.id,c.task_id,a.id action FROM approvals p JOIN actions a ON a.id=p.action_id
        JOIN calls c ON c.id=a.call_id AND c.task_id=a.task_id WHERE p.id=? AND c.state='waiting' AND c.wait_reason='approval'
        AND c.dispatch='not_sent' AND json_extract(c.limits_json,'$.staged_approval') IS 1`).get(approval) as Row | undefined
    if (!row) return
    this.session.db.transaction(() => {
      this.session.db.prepare("UPDATE approvals SET validity=?,handling='resolved' WHERE id=? AND (validity='valid' OR validity=?)").run(validity, approval, validity)
      this.session.db.prepare("UPDATE actions SET state='ended',result='not_executed',wait_reason=NULL,commit_valid=0,ended_at=? WHERE id=?").run(now(), row.action)
      this.session.db.prepare("UPDATE calls SET state='ended',execution='not_executed',wait_reason=NULL,commit_valid=0,ended_at=? WHERE id=?").run(now(), row.id)
      this.session.learningHarness.wakeInputWaits(row.task_id)
    }).immediate()
    const key = `staged-plugin:${approval}`
    clearTimeout(this.timers.get(key)); this.timers.delete(key)
    this.stagedPluginAssessments.get(approval)?.abort()
  }

  checkApproval(actionId: string, input: unknown, taskId: string, runId: string | null, policy = 'task-data-v1', resolved?: unknown): void {
    const approval = this.session.one('SELECT * FROM approvals WHERE action_id=?', actionId)
    const terminal = JSON.parse(approval.evaluation_json ?? 'null')?.code
    if (terminal === approvalFormatFailure) fail(approvalFormatFailure, 'The approval model could not produce a valid assessment; the operation was not executed.')
    if (terminal === 'APPROVAL_BINDING_CHANGED') fail(terminal, 'Original approval binding changed; the operation was not executed.')
    const binding = JSON.parse(approval.binding_json)
    if (resolved !== undefined ? binding.version !== 2 || json(binding.resolved) !== json(resolved) : binding.version !== undefined || binding.resolved !== undefined) fail('APPROVAL_BINDING_CHANGED', 'Resolved bundle approval changed')
    if (approval.decision !== 'approve' || approval.validity !== 'valid' || Date.parse(approval.expires_at) <= Date.now()) fail('APPROVAL_INVALID', 'Approval denied, expired or revoked')
    if (this.session.one('SELECT request_json FROM actions WHERE id=?', actionId).request_json !== json(input)) fail('APPROVAL_BINDING_CHANGED', 'Action payload changed')
    if (binding.action_id !== actionId || binding.policy !== policy || binding.task_id !== taskId || binding.run_id !== runId || binding.runtime_epoch !== this.session.epoch || binding.request !== json(input)) fail('APPROVAL_BINDING_CHANGED', 'Single action binding changed')
    const source = JSON.parse(this.session.one('SELECT source_json FROM actions WHERE id=? AND task_id=?', actionId, taskId).source_json)
    if (json(binding.owner) !== json(source.owner) || json(binding.harness) !== json(source.harness)) fail('APPROVAL_BINDING_CHANGED', 'Approval execution ownership changed')
  }
  async awaitApproval(taskId: string, runId: string | null, actionId: string, input: unknown, signal: AbortSignal, policy = 'task-data-v1', context?: ExecutionActionContext, resolved?: { version: number; effective_request: unknown; sources: BundleSource[] }, customAssessment?: (approval: string, signal: AbortSignal) => Promise<void>, resume = false): Promise<void> {
    const original = resume ? this.session.one('SELECT * FROM approvals WHERE action_id=?', actionId) : undefined
    if (original?.decision === 'approve') { this.checkApproval(actionId, input, taskId, runId, policy, resolved); return }
    const mode = original?.mode ?? (policy !== 'task-data-remove-v1' && customAssessment ? 'assisted' : 'manual'), approvalId = original?.id ?? id(), expiry = original?.expires_at ?? new Date(Date.now() + defaults.approval.ttl_ms).toISOString()
    this.session.db.transaction(() => {
      this.host.sourceValid(taskId, runId, context)
      const harness = JSON.parse(this.session.one('SELECT source_json FROM actions WHERE id=? AND task_id=?', actionId, taskId).source_json).harness
      if (!original && mode === 'assisted') {
        const signature = canonical({ operation: approvalOperation(policy, input, resolved?.effective_request), owner: context?.owner })
        const previous = this.session.db.prepare(`SELECT p.binding_json FROM approvals p JOIN actions a ON a.id=p.action_id
          WHERE a.task_id=? AND a.run_id IS ? AND json_extract(p.evaluation_json,'$.code')=?
          AND json_extract(p.binding_json,'$.policy')=? AND json_extract(p.binding_json,'$.runtime_epoch')=?`).all(taskId, runId, approvalFormatFailure, policy, this.session.epoch) as Row[]
        if (previous.some(row => {
          const binding = JSON.parse(row.binding_json)
          return json(binding.harness) === json(harness) && canonical({ operation: approvalOperation(policy, JSON.parse(binding.request), binding.resolved?.effective_request), owner: binding.owner }) === signature
        })) fail(approvalFormatFailure, 'An equivalent approval already ended with invalid format. This operation was not executed.')
      }
      this.session.db.prepare("UPDATE actions SET state='waiting',wait_reason='approval' WHERE id=?").run(actionId)
      if (!original) this.session.db.prepare('INSERT INTO approvals VALUES (?,?,\'pending\',\'valid\',?,?,?,NULL,?)').run(approvalId, actionId, mode, mode === 'assisted' ? 'evaluating' : 'awaiting_human', expiry, json({ action_id: actionId, task_id: taskId, run_id: runId, runtime_epoch: this.session.epoch, request: json(input), policy, created_at: now(), ...(context?.owner ? { owner: context.owner } : {}), ...(harness ? { harness } : {}), ...(resolved ? { version: 2, resolved } : {}) }))
      this.host.actionState(runId, 'waiting', 'approval', context)
    })()
    const waiting = new Promise<void>(resolve => {
      const timer = setTimeout(() => { this.expireApproval(approvalId); resolve() }, Math.max(0, Date.parse(expiry) - Date.now()))
      this.approvalWaiters.set(approvalId, { resolve, timer })
    })
    const abort = () => this.wakeApproval(approvalId)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    const assessmentController = new AbortController()
    const stopAssessment = () => assessmentController.abort()
    signal.addEventListener('abort', stopAssessment, { once: true })
    const assessmentSignal = AbortSignal.any([signal, assessmentController.signal])
    const assessment = original && original.handling !== 'evaluating' ? Promise.resolve() : customAssessment ? customAssessment(approvalId, assessmentSignal) : Promise.resolve()
    try {
      await waiting
      assessmentController.abort(); await assessment
      this.host.sourceValid(taskId, runId, context)
      if (signal.aborted) fail('SOURCE_INVALID', 'Cancelled while awaiting approval')
      this.checkApproval(actionId, input, taskId, runId, policy, resolved)
    } finally {
      assessmentController.abort(); await assessment
      signal.removeEventListener('abort', stopAssessment)
      signal.removeEventListener('abort', abort); this.wakeApproval(approvalId)
      if (context?.identity?.call_id) { this.host.pluginProcesses.waiting(context.identity.call_id, false); if (!this.session.closed) this.session.db.prepare("UPDATE calls SET wait_reason=NULL WHERE id=? AND wait_reason='plugin_approval'").run(context.identity.call_id) }
      this.host.restoreActionState(runId, context)
    }
  }
  private wakeApproval(approvalId: string): void { const waiter = this.approvalWaiters.get(approvalId); if (waiter) { clearTimeout(waiter.timer); this.approvalWaiters.delete(approvalId); waiter.resolve() } }
  private expireApproval(approvalId: string): void {
    if (this.session.closed) return
    const updated = this.session.db.prepare("UPDATE approvals SET validity='expired' WHERE id=? AND validity='valid' AND expires_at<=?").run(approvalId, now())
    if (updated.changes) this.finishStagedPluginApproval(approvalId, 'expired')
    this.wakeApproval(approvalId)
  }
  decide(taskId: string, approvalId: string, decision: 'approve' | 'deny', actor: 'human' | 'model', reason?: string): unknown {
    const expiring = this.session.one('SELECT p.expires_at FROM approvals p JOIN actions a ON a.id=p.action_id WHERE p.id=? AND a.task_id=?', approvalId, taskId)
    if (Date.parse(expiring.expires_at) <= Date.now()) { this.expireApproval(approvalId); fail('APPROVAL_EXPIRED', 'Approval expired') }
    return this.session.db.transaction(() => {
      const p = this.session.one('SELECT p.*,a.task_id,a.run_id,a.commit_valid,a.source_json,a.state AS action_state FROM approvals p JOIN actions a ON a.id=p.action_id WHERE p.id=? AND a.task_id=?', approvalId, taskId)
      if (p.validity !== 'valid' || p.decision !== 'pending' || !p.commit_valid || p.action_state !== 'waiting') fail('APPROVAL_INVALID', 'Approval is no longer pending/executable')
      if (Date.parse(p.expires_at) <= Date.now()) { this.expireApproval(approvalId); fail('APPROVAL_EXPIRED', 'Approval expired') }
      const source = JSON.parse(p.source_json)
      if (p.run_id) fail('HARNESS_PROTOCOL_RETIRED', 'The original approval belongs to a retired execution')
      else if (source.harness?.work_id) this.assertStagedPluginOwner(taskId, p.action_id, source.harness)
      else { const context = this.pluginInvocationSources.get(p.action_id) ?? this.host.publicationSource(p.action_id); if (context) context.valid(); else if (!this.host.pluginActions.owner(p.action_id, taskId)) fail('PLUGIN_SOURCE_INVALID', 'Independent action source ended') }
      if (actor === 'human' && p.handling !== 'awaiting_human') fail('APPROVAL_EVALUATING', 'Assisted evaluation is still in progress')
      this.session.db.prepare("UPDATE approvals SET decision=?,handling='resolved',evaluation_json=? WHERE id=?").run(decision, json({ ...(p.evaluation_json ? JSON.parse(p.evaluation_json) : {}), decided_by: actor, decided_at: now(), reason: reason ?? 'Explicit host UI choice' }), approvalId)
      this.session.record(taskId, 'approval.decided', { approval_id: approvalId, action_id: p.action_id, decision, actor })
      if (source.harness?.work_id) {
        if (decision === 'deny') this.finishStagedPluginApproval(approvalId, 'valid')
        else this.session.learningHarness.wakeInputWaits(taskId)
      } else if (source.harness) this.session.learningHarness.approvalEvent(taskId, source.harness.run_id, p.action_id, decision)
      this.wakeApproval(approvalId)
      return { decision, validity: 'valid', action_id: p.action_id }
    })()
  }
  async evaluateApproval(task: string, approvalId: string, lease: ModelLease, original: ChatMessage[], signal: AbortSignal, qualify: () => void, request?: ReviewRequest): Promise<void> {
    const read = () => this.session.one(`SELECT p.*,a.task_id,a.run_id,a.request_json,a.source_json,a.state AS action_state,a.commit_valid
      FROM approvals p JOIN actions a ON a.id=p.action_id WHERE p.id=? AND a.task_id=?`, approvalId, task)
    const binding = read()
    const live = () => {
      if (this.session.closed || signal.aborted) fail('SOURCE_INVALID', 'Approval evaluation was cancelled')
      qualify()
      const current = read()
      if (Date.parse(current.expires_at) <= Date.now()) { this.expireApproval(approvalId); fail('APPROVAL_EXPIRED', 'Approval expired') }
      if (current.validity !== 'valid' || current.decision !== 'pending' || current.handling !== 'evaluating' || current.action_state !== 'waiting' || !current.commit_valid) fail('APPROVAL_INVALID', 'Approval is not pending')
      if (['binding_json', 'expires_at', 'request_json', 'source_json', 'action_id', 'run_id'].some(key => current[key] !== binding[key])) {
        this.session.db.transaction(() => {
          this.session.db.prepare("UPDATE approvals SET validity='revoked',handling='resolved',evaluation_json=? WHERE id=?").run(json({ code: 'APPROVAL_BINDING_CHANGED' }), approvalId)
          this.session.db.prepare("UPDATE actions SET state='ended',wait_reason=NULL,result='not_executed',result_json=?,commit_valid=0,ended_at=? WHERE id=?").run(json({ code: 'APPROVAL_BINDING_CHANGED' }), now(), binding.action_id)
        })()
        this.wakeApproval(approvalId)
        fail('APPROVAL_BINDING_CHANGED', 'Original approval binding changed')
      }
      return current
    }
    const endFormatFailure = (diagnostic: InputDiagnostic, cause?: string) => {
      try { live() } catch { return }
      const ended = this.session.db.transaction(() => {
        const current = read()
        if (current.validity !== 'valid' || current.decision !== 'pending' || current.handling !== 'evaluating') return false
        this.session.db.prepare("UPDATE approvals SET validity='revoked',handling='resolved',evaluation_json=? WHERE id=?").run(json({ code: approvalFormatFailure, model_id: lease.id, model_revision: lease.revision, template: 'approval-v0.1', ...(cause ? { correction_error: cause } : {}) }), approvalId)
        this.session.db.prepare("UPDATE actions SET state='ended',wait_reason=NULL,result='not_executed',result_json=?,commit_valid=0,ended_at=? WHERE id=?").run(json({ code: approvalFormatFailure }), now(), current.action_id)
        this.session.record(task, 'approval.evaluation.format_failed', { approval_id: approvalId, action_id: current.action_id, run_id: current.run_id, code: approvalFormatFailure, diagnostic })
        return true
      })()
      if (ended) this.wakeApproval(approvalId)
    }
    let correction: InputDiagnostic | undefined
    for (let phase = 0; phase < 2; phase++) {
      let evaluation: ApprovalEvaluation | InputDiagnostic
      let link: RequestLink | undefined
      try {
        live()
        const messages = correction ? [...original, correctionMessage(correction)] : original
        let assessmentText = ''
        const preview = (text: string) => { assessmentText = text }, linked = (value: RequestLink) => { link = value }
        try {
          const response = await (request ? request(messages, signal, preview, live, linked) : this.session.models.request(lease, task, messages, undefined, signal, preview, live, 'approval', linked))
          evaluation = approvalInput(response, correction?.next_action.locked_decision)
        } catch (error) {
          if (!rejectedTools(error)) throw error
          evaluation = approvalToolsDiagnostic(assessmentText, correction?.next_action.locked_decision)
        }
        live()
      } catch (error) {
        if (correction) { endFormatFailure(correction, error instanceof ModelError || error instanceof ContractError ? error.code : 'APPROVAL_REQUEST_FAILED'); return }
        if (error instanceof ContractError && ['APPROVAL_BINDING_CHANGED', 'APPROVAL_EXPIRED', 'APPROVAL_INVALID', 'SOURCE_INVALID'].includes(error.code)) return
        throw error
      }
      if ('issues' in evaluation) {
        this.session.record(task, 'model.format.rejected', { code: 'INVALID_APPROVAL_RESPONSE', approval_id: approvalId, diagnostic: evaluation, phase: phase ? 'correction' : 'initial', ...(link ? { request_link: link } : {}) })
        if (correction || evaluation.next_action.kind === 'stop') { endFormatFailure(evaluation); return }
        correction = evaluation
        continue
      }
      this.session.db.prepare('UPDATE approvals SET evaluation_json=? WHERE id=?').run(json({ ...evaluation, model_id: lease.id, model_revision: lease.revision, template: 'approval-v0.1' }), approvalId)
      if (evaluation.decision === 'escalate') this.session.db.prepare("UPDATE approvals SET handling='awaiting_human' WHERE id=?").run(approvalId)
      else this.decide(task, approvalId, evaluation.decision, 'model', evaluation.reason)
      return
    }
  }
}

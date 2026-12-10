import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import defaults from '../../shared/contracts/development-defaults.json'
import { ContractError, validateModel } from '../../shared/validation'
import type { ExecutionScope, ModelRequest } from '../../shared/contracts.generated'
import { captureExecutionScope } from '../model/request-evidence'
import { ToolOutcomeError } from '../harness/tool-feedback'
import { currentLearningRunSql } from '../learning/harness-identity'
import { readOnlyToolResult } from '../model/tool-input'
import type { ToolAccountingPhase } from '../runner/budget-accounting'
import type { PluginControl } from './control'
import type { PluginDirectory } from './directory'
import { PluginProcesses } from './process'
import { RpcError } from './rpc'
import type { PluginDerivations } from './derivations'

type Row = Record<string, any>
export type CallSource = { run_id: string | null; action_id?: string; parent_call_id?: string; instance_id?: string; chain: string[]; signal: AbortSignal; owner?: ExecutionScope; harness?: Readonly<{ run_id: string; request_id: string; operation_key: string; work_id?: string }>; valid(): void; authorize?(request: ModelRequest): void; canInspect?(operationId: string): boolean; accountTool?(operationId: string, phase: ToolAccountingPhase): void; approve(action: string, input: unknown, signal: AbortSignal): Promise<void | (() => void)>; checkApproval(action: string, input: unknown): void }
type PreparedCall = { approval: (action: string, input: unknown) => void } | { callId: string; actionId: string; operationKey: string }
export type PluginCallResourceScope = { call_id: string; task_id: string; run_id: string | null; parent_call_id: string | null; instance_key: string; instance_id: string | null; owner?: ExecutionScope }
export type VerifiedPluginReceipt = Readonly<{ operationId: string; task: string; packageDigest: string; capability: string } &
  ({ execution: 'success'; data: unknown } | { execution: 'not_executed' })>
type OriginalPluginCall = { id: string; task_id: string; capability_id: string; package_digest: string; state: string; execution: string | null; effect: string | null; may_have_dispatched: number }
type Active = { task: string; digest: string; source: CallSource; controller: AbortController; settled: Promise<void>; instance?: string; ended_reason?: string }
const now = () => new Date().toISOString()
export class PluginCalls {
  private active = new Map<string, Active>()
  private closed = false
  constructor(private db: Database.Database, private epoch: string, private control: PluginControl, private directory: PluginDirectory, private processes: PluginProcesses, private references: (task: string, refs: unknown[]) => void, private record: (task: string, kind: string, payload: Row) => void, private commitUploads: (call: string) => Row[] = () => [], private settleUploads: (call: string, success: boolean) => void = () => {}, private saveOutput?: (task: string, call: string, instance: string, digest: string, global: boolean, bytes: Buffer) => Promise<void>, private derivations?: PluginDerivations) {}
  async call(task: string, capabilityId: string, args: unknown, references: unknown[], source: CallSource, registered?: (id: string) => void, prepared?: PreparedCall): Promise<unknown> {
    const owner = captureExecutionScope(source.owner, task)
    if (owner && owner.run_id !== source.run_id) throw new ContractError('RUNNER_OWNERSHIP_INVALID', 'Plugin call belongs to another Run')
    source = { ...source, ...(owner ? { owner } : {}) }
    const request = source.authorize ? structuredClone(validateModel({ type: 'call', input: { capability: capabilityId, arguments: args, references } })) : undefined
    if (request?.type === 'call') { args = request.input.arguments; references = request.input.references }
    const checkSource = () => { source.valid(); if (request) source.authorize?.(request) }
    checkSource(); this.references(task, references)
    const resolved = await this.directory.capability(task, capabilityId)
    checkSource()
    if (source.harness && resolved.capability.effect === 'external-write')
      throw new ContractError('HARNESS_EXTERNAL_WRITE_UNAVAILABLE', 'This external write has no supported way to verify its original outcome.')
    const copy = this.control.get(resolved.digest)
    await this.directory.validateArguments(task,capabilityId,args)
    checkSource()
    const instanceKey = resolved.digest + ':' + (copy.manifest.access_level === 'global' ? 'global' : task)
    if (source.chain.includes(instanceKey) || source.chain.length >= defaults.tool.nested_max_depth) throw new ContractError('PLUGIN_CALL_CYCLE', 'Nested calls cannot reenter an instance or exceed the source depth limit')
    // The process key is derived from the trusted package and its access level.
    // Lost plugin effects must not stall unrelated model or document work.
    const effect = resolved.capability.effect
    const checkScope = (excluding = '') => {
      if (!source.harness) return
      if (this.db.prepare(`SELECT 1 FROM cleanup_jobs WHERE owner_kind='plugin_instance' AND state!='done'
        AND json_extract(detail_json,'$.instance_key')=? LIMIT 1`).get(instanceKey))
        throw new ContractError('PLUGIN_CLEANUP_PENDING', 'Wait for cleanup of this plugin instance.')
      if (effect === 'read') return
      const conflict = this.db.prepare(`SELECT c.id FROM calls c
        JOIN harness_runs h ON h.id=json_extract(c.limits_json,'$.harness.run_id') AND h.task_id=c.task_id
          AND h.request_id=json_extract(c.limits_json,'$.harness.request_id') AND ${currentLearningRunSql('h')}
        WHERE c.id<>? AND json_extract(c.limits_json,'$.instance_key')=?
        AND json_extract(c.limits_json,'$.effect') IN ('task-write','external-write')
        AND (c.execution='unknown' OR c.state<>'ended' AND (c.dispatch<>'not_sent' OR json_extract(c.limits_json,'$.dispatch_claim')=1))
        ORDER BY c.rowid LIMIT 1`).pluck().get(excluding, instanceKey) as string | undefined
      if (!conflict) return
      const shared = copy.manifest.access_level === 'global'
      const disclose = source.canInspect?.(conflict)
      throw new ToolOutcomeError('PLUGIN_OPERATION_PENDING', 'A write in this plugin scope still has no final outcome.',
        disclose ? 'Use plugin_status to inspect the original operation before starting an overlapping write.' : 'Use an independent authorized operation or wait for the original write to settle.',
        disclose ? { operation_id: conflict, scope: shared ? 'shared plugin instance' : 'task plugin instance', query_tool: 'plugin_status' } : {}, undefined, { state: 'not_applied' })
    }
    checkScope()
    const resume = prepared && 'callId' in prepared ? prepared : undefined
    const id = resume?.callId ?? randomUUID(), controller = new AbortController(), abort = () => controller.abort()
    let settled!: () => void
    const entry: Active = { task, digest: resolved.digest, source: { ...source, chain: [...source.chain, instanceKey] }, controller, settled: new Promise(resolve => { settled = resolve }) }
    this.db.transaction(() => {
      source.accountTool?.(id, 'reserved')
      const input = JSON.stringify({ arguments: args, references })
      if (!resume) this.db.prepare("INSERT INTO calls (id,task_id,run_id,parent_call_id,instance_id,capability_id,state,dispatch,delivery,input_json,limits_json,commit_valid,created_at) VALUES (?,?,?,?,?,?,'registered','not_sent','pending',?,?,1,?)").run(id, task, source.run_id, source.parent_call_id ?? null, source.instance_id ?? null, capabilityId, input, JSON.stringify({ ...defaults, package_digest: resolved.digest, plugin_version: copy.manifest.version, runtime_epoch: this.epoch, chain: entry.source.chain, instance_key: instanceKey, ...(owner ? { owner } : {}), ...(source.harness ? { harness: source.harness, effect, dispatch_guard: 1 } : {}), ...(prepared && 'approval' in prepared && effect !== 'read' ? { staged_approval: true } : {}) }), now())
      else {
        const original = this.db.prepare(`SELECT a.id,a.request_json FROM calls c JOIN actions a ON a.call_id=c.id AND a.task_id=c.task_id
          WHERE c.id=? AND c.task_id=? AND c.capability_id=? AND c.input_json=? AND c.state='waiting' AND c.dispatch='not_sent' AND c.commit_valid=1
          AND a.id=? AND a.commit_valid=1 AND json_extract(c.limits_json,'$.harness.run_id')=?`).get(id, task, capabilityId, input, resume.actionId, source.harness?.run_id) as Row | undefined
        if (!original || this.active.has(id)) throw new ContractError('PLUGIN_OPERATION_PENDING', 'The original prepared call is not available for dispatch')
        source.checkApproval(original.id, JSON.parse(original.request_json))
        this.db.prepare("UPDATE calls SET state='registered',wait_reason=NULL,limits_json=json_set(limits_json,'$.harness.resume_key',?) WHERE id=?").run(resume.operationKey, id)
      }
    })()
    source.signal.addEventListener('abort', abort, { once: true }); if (source.signal.aborted) abort()
    this.active.set(id, entry)
    let action: string | null = resume?.actionId ?? source.action_id ?? null, committed = false, returned = false
    const input = { type: 'plugin.invoke', call_id: id, capability: capabilityId, arguments: args, references, effect: resolved.capability.effect, package_digest: resolved.digest }
    if (action) this.db.prepare("UPDATE actions SET call_id=?,kind='invocation',request_json=? WHERE id=? AND state='registered' AND commit_valid=1").run(id, JSON.stringify(input), action)
    const valid = () => {
      if (this.closed || controller.signal.aborted || !this.control.available(task, resolved.digest)) throw new ContractError('PLUGIN_SOURCE_INVALID', 'Plugin call no longer has commit eligibility')
      checkSource()
      const row = this.db.prepare('SELECT state,commit_valid,dispatch FROM calls WHERE id=?').get(id) as Row | undefined
      if (!row?.commit_valid || row.state === 'ended') throw new ContractError('PLUGIN_SOURCE_INVALID', 'Original call has ended')
      if (action && resolved.capability.effect !== 'read' && row.dispatch === 'not_sent' && row.state === 'executing') source.checkApproval(action, input)
    }
    const wall = setTimeout(() => { entry.ended_reason ??= 'PLUGIN_OPERATION_TIMEOUT'; this.invalidate(id); controller.abort() }, defaults.tool.operation_timeout_ms); wall.unref?.()
    let settlement: Promise<unknown> | undefined
    try {
      registered?.(id)
      if (resolved.capability.effect !== 'read') {
        if (!action) {
          action = randomUUID()
          this.db.prepare("INSERT INTO actions (id,task_id,run_id,call_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,?,?,'invocation','registered',?,?,1,?)").run(action, task, source.run_id, id, JSON.stringify({ type: source.run_id ? 'run' : 'plugin', id: source.run_id ?? source.instance_id, epoch: this.epoch, ...(owner ? { owner } : {}), ...(source.harness ? { harness: source.harness } : {}) }), JSON.stringify(input), now())
        }
        this.db.prepare("UPDATE calls SET state='waiting',wait_reason='approval' WHERE id=?").run(id)
        if (prepared && 'approval' in prepared) {
          prepared.approval(action, input)
          return { state: 'awaiting_approval', operation_id: id, action_id: action }
        }
        if (!resume) {
          const resumed = await source.approve(action, input, controller.signal)
          if (resumed) { source.valid = resumed; entry.source.valid = resumed }
        }
        valid()
        source.checkApproval(action, input)
      }
      valid(); this.references(task, references)
      this.db.prepare("UPDATE calls SET state='executing',wait_reason=NULL WHERE id=?").run(id)
      const beforeDispatch = this.db.transaction(() => {
        valid(); checkScope(id); this.references(task, references)
        if (source.harness && effect !== 'read') {
          const claim = this.db.prepare(`UPDATE calls SET limits_json=json_set(limits_json,'$.dispatch_claim',1,'$.dispatch_guard',1) WHERE id=? AND state='executing' AND dispatch='not_sent' AND commit_valid=1 AND json_type(limits_json,'$.dispatch_claim') IS NULL`).run(id)
          if (!claim.changes) throw new ContractError('PLUGIN_SOURCE_INVALID', 'The original operation cannot dispatch again.')
        }
        source.accountTool?.(id, 'dispatched')
      }).immediate
      return await this.processes.execute(copy, task, { call_id: id, capability: resolved.capability.id, arguments: args, references, signal: controller.signal, nested: !!source.parent_call_id, valid, beforeDispatch, started: instance => { entry.instance = instance; this.db.prepare('UPDATE calls SET instance_id=? WHERE id=?').run(instance, id) }, ended: reason => { entry.ended_reason = reason; this.invalidate(id); controller.abort() }, dispatch: state => {
        if (this.closed) return
        this.db.transaction(() => {
          this.db.prepare("UPDATE calls SET dispatch=? WHERE id=? AND dispatch='not_sent'").run(state, id)
          if (action) this.db.prepare("UPDATE actions SET state='ended',result=?,commit_valid=0,authorization_json=?,result_json=?,ended_at=? WHERE id=? AND state!='ended'").run(state === 'sent' ? 'success' : 'unknown', JSON.stringify({ basis: resolved.capability.effect === 'read' ? 'default' : 'single_approval' }), JSON.stringify({ call_id: id, dispatched: state, tool_execution: 'not_proven' }), now(), action)
        })()
      }, settle: output => settlement ??= (async () => {
      valid()
      const pending = this.db.prepare("SELECT id FROM actions WHERE call_id=? AND state!='ended' AND json_extract(request_json,'$.type')!='plugin.result.upload' UNION ALL SELECT id FROM calls WHERE parent_call_id=? AND state!='ended' LIMIT 1").get(id, id)
      if (pending) throw new ContractError('PLUGIN_DEPENDENT_WORK_PENDING', 'Tool returned before its related actions or child calls ended')
      returned = true
      // Business mutation proposals are data only; they must be submitted as independent actions.
      const encoded = JSON.stringify(output)
      const truncated = Buffer.byteLength(encoded) > defaults.tool.preview_bytes
      this.db.prepare("UPDATE calls SET state='finalizing',wait_reason='result_storage' WHERE id=?").run(id)
      if (truncated) {
        if (!this.saveOutput || !entry.instance) throw new ContractError('PLUGIN_RESULT_REQUIRES_RESOURCE', 'Large result storage is unavailable')
        await this.saveOutput(task, id, entry.instance, resolved.digest, copy.manifest.access_level === 'global', Buffer.from(encoded))
      }
      await this.derivations?.prepare(id, valid)
      const result = this.db.transaction(() => {
        valid()
        const resources = this.commitUploads(id)
        this.derivations?.commit(id, resources, this.record, copy.manifest.version)
        const dependentWork = resolved.capability.effect === 'read' && !resources.length && this.db.prepare('SELECT id FROM actions WHERE call_id=? UNION ALL SELECT id FROM calls WHERE parent_call_id=? LIMIT 1').get(id, id)
        const result = { request_type: 'call', operation_id: id, execution: 'success', delivery: 'delivered', truncated, data: truncated ? { preview: encoded.slice(0, 1000), notice: 'Preview only. Read the immutable result resource for complete JSON; no path is read automatically.' } : output,
          ...(resources.length ? { resources } : {}), [readOnlyToolResult]: resolved.capability.effect === 'read' && !resources.length && !dependentWork }
        this.db.prepare("UPDATE calls SET state='ended',execution='success',delivery='delivered',result_json=?,commit_valid=0,ended_at=? WHERE id=?").run(JSON.stringify(result), now(), id)
        this.record(task, 'plugin.call.ended', { call_id: id, package_digest: resolved.digest, execution: 'success', ...(owner ? { owner: { ...owner } } : {}) })
        return result
      })()
      committed = true
      return result
      })() })
    } catch (error) {
      await this.cancelChildren(id)
      if (this.closed) throw error
      const row = this.db.prepare("SELECT dispatch,state,result_json,json_extract(limits_json,'$.dispatch_claim') AS claimed FROM calls WHERE id=?").get(id) as Row
      if (row.state === 'ended' && row.result_json) return JSON.parse(row.result_json)
      const execution = returned ? 'success' : row.claimed ? 'unknown' : row.dispatch === 'not_sent' ? 'not_executed' : controller.signal.aborted && (!entry.ended_reason || ['PLUGIN_PROCESS_REVOKED', 'PLUGIN_TASK_STOPPED', 'PLUGIN_HOST_CLOSED'].includes(entry.ended_reason)) ? 'cancelled' : error instanceof RpcError ? 'failure' : 'unknown'
      const delivery = returned || (error instanceof ContractError && error.code === 'PLUGIN_OUTPUT_INVALID') ? 'failed' : 'delivered'
      const declaredCode = error instanceof RpcError && /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/.test(error.message) && resolved.capability.errors.includes(error.message) ? error.message : undefined
      const contract = error instanceof ContractError ? error : undefined
      const termination = entry.ended_reason && !['PLUGIN_CALL_FAILED', 'PLUGIN_CALL_CANCELLED'].includes(entry.ended_reason) ? entry.ended_reason : undefined
      const code = termination ?? contract?.code ?? declaredCode ?? 'PLUGIN_CALL_FAILED'
      const description = code === 'PLUGIN_REQUEST_TIMEOUT' ? `The plugin exceeded its ${resolved.capability.timeout_ms} ms execution deadline.`
        : code === 'PLUGIN_OPERATION_TIMEOUT' ? `The original plugin operation exceeded its ${defaults.tool.operation_timeout_ms} ms host deadline.`
        : contract?.message ?? (declaredCode ? `The plugin reported the declared error ${declaredCode}.`
          : error instanceof RpcError ? 'The plugin rejected the original call without a recognized error code.' : 'The plugin host could not deliver the result of the original call.')
      const result = { request_type: 'call', operation_id: id, execution, dispatch: row.dispatch, delivery, truncated: false,
        error: { code, message: description, ...(error instanceof RpcError ? { rpc_code: error.code } : {}), ...(contract?.diagnostic ? { diagnostic: contract.diagnostic } : {}),
          ...(error instanceof ToolOutcomeError ? { details: error.details, suggestion: error.suggestion } : {}) } }
      this.db.transaction(() => {
        this.db.prepare("UPDATE calls SET state='ended',execution=?,delivery=?,result_json=?,commit_valid=0,ended_at=? WHERE id=?").run(execution, delivery, JSON.stringify(result), now(), id)
        if (action) this.db.prepare("UPDATE actions SET state='ended',result=?,commit_valid=0,result_json=?,ended_at=? WHERE id=? AND state!='ended'").run(execution === 'not_executed' ? 'not_executed' : 'unknown', JSON.stringify(result), now(), action)
        if (action && source.harness) this.db.prepare("UPDATE approvals SET validity='revoked',handling='resolved' WHERE action_id=? AND validity='valid' AND decision='pending'").run(action)
        this.record(task, 'plugin.call.ended', { call_id: id, package_digest: resolved.digest, execution, ...(owner ? { owner: { ...owner } } : {}) })
      })()
      return result
    } finally {
      clearTimeout(wall); source.signal.removeEventListener('abort', abort)
      try {
        await this.cancelChildren(id)
        this.derivations?.settled(id)
        if (!this.closed) {
          this.settleUploads(id, committed)
          if (source.accountTool) {
            const row = this.db.prepare('SELECT execution FROM calls WHERE id=?').get(id) as Row
            source.accountTool(id, row.execution === 'unknown' ? 'unknown' : row.execution === 'not_executed' ? 'failed' : 'completed')
          }
        }
      } finally { this.active.delete(id); settled() }
    }
  }
  private async cancelChildren(parent: string): Promise<void> {
    const children = [...this.active].filter(([, active]) => active.source.parent_call_id === parent)
    for (const [id, active] of children) { this.invalidate(id); active.controller.abort() }
    await Promise.all(children.map(([, active]) => active.settled))
  }
  private invalidate(id: string): void { if (!this.closed) this.db.prepare('UPDATE calls SET commit_valid=0 WHERE id=?').run(id) }
  cancelRun(run: string): void { for (const [id, active] of this.active) if (active.source.run_id === run) { this.invalidate(id); active.controller.abort() } }
  cancelAttempt(attempt: string): void { for (const [id, active] of this.active) if (active.source.owner?.attempt_id === attempt) { this.invalidate(id); active.controller.abort() } }
  cancelAll(): void { for (const [id, active] of this.active) { this.invalidate(id); active.controller.abort() } }
  cancelTask(task: string): void { for (const [id, active] of this.active) if (active.task === task) { this.invalidate(id); active.controller.abort() } }
  revoke(): void { for (const [id, active] of this.active) if (!this.control.available(active.task, active.digest)) { this.invalidate(id); active.controller.abort() } }
  source(id: string): Active | undefined { return this.active.get(id) }
  resourceScope(id: string): PluginCallResourceScope {
    const row = this.db.prepare('SELECT id,task_id,run_id,parent_call_id,instance_id,dispatch,limits_json FROM calls WHERE id=?').get(id) as Row | undefined
    if (!row) throw new ContractError('PLUGIN_CALL_UNAVAILABLE', 'Original call does not exist')
    const limits = JSON.parse(row.limits_json)
    const instanceKey = limits.instance_key ?? (Array.isArray(limits.chain) ? limits.chain.at(-1) : undefined)
    if (typeof instanceKey !== 'string' || !instanceKey) throw new ContractError('PLUGIN_CALL_SCOPE_UNAVAILABLE', 'Original plugin instance scope requires inspection')
    const owner = captureExecutionScope(limits.owner, row.task_id)
    if (owner && owner.run_id !== row.run_id) throw new ContractError('RUNNER_OWNERSHIP_INVALID', 'Plugin call belongs to another Run')
    // Before dispatch a nested row can still contain its caller's instance.
    const instance = this.active.get(id)?.instance ?? (row.dispatch !== 'not_sent' ? row.instance_id : null)
    return { call_id: row.id, task_id: row.task_id, run_id: row.run_id, parent_call_id: row.parent_call_id, instance_key: instanceKey, instance_id: instance ?? null, ...(owner ? { owner } : {}) }
  }
  activeScopes(instanceKey?: string): PluginCallResourceScope[] {
    const scopes = [...this.active.keys()].map(id => this.resourceScope(id))
    return instanceKey === undefined ? scopes : scopes.filter(scope => scope.instance_key === instanceKey)
  }
  busyRun(run: string): boolean { return [...this.active.values()].some(active => active.source.run_id === run) }
  async drain(): Promise<void> { while (this.active.size) await Promise.all([...this.active.values()].map(active => active.settled)) }
  busy(task: string): boolean { return [...this.active.values()].some(active => active.task === task) }
  cancel(id: string): void { const active = this.active.get(id); if (active) { this.invalidate(id); active.controller.abort() } }
  original(task: string, operationId: string): OriginalPluginCall | undefined {
    return this.db.prepare(`SELECT c.id,c.task_id,c.capability_id,c.state,c.execution,
      json_extract(c.limits_json,'$.package_digest') AS package_digest,json_extract(c.limits_json,'$.effect') AS effect,
      (c.dispatch<>'not_sent' OR COALESCE(json_extract(c.limits_json,'$.dispatch_claim'),0)=1) AS may_have_dispatched
      FROM calls c JOIN harness_runs h ON h.id=json_extract(c.limits_json,'$.harness.run_id') AND h.task_id=c.task_id
      AND h.request_id=json_extract(c.limits_json,'$.harness.request_id') AND ${currentLearningRunSql('h')}
      JOIN requests q ON q.id=h.request_id AND q.task_id=h.task_id
      WHERE c.id=? AND c.task_id=?`).get(operationId, task) as OriginalPluginCall | undefined
  }
  /** Called only by a host adapter that has independently verified the original effect. This never sends a plugin request. */
  confirmOriginal(receipt: VerifiedPluginReceipt, authorize: () => void = () => {}): unknown {
    const unavailable = () => { throw new ContractError('PLUGIN_CALL_UNAVAILABLE', 'No plugin receipt is available for this operation identity.') }
    return this.db.transaction(() => {
      authorize()
      const row = this.db.prepare(`SELECT c.execution,c.dispatch,c.result_json FROM calls c
        JOIN harness_runs h ON h.id=json_extract(c.limits_json,'$.harness.run_id') AND h.task_id=c.task_id
          AND h.request_id=json_extract(c.limits_json,'$.harness.request_id') AND ${currentLearningRunSql('h')}
        WHERE c.id=? AND c.task_id=? AND c.capability_id=? AND json_extract(c.limits_json,'$.package_digest')=?
        AND c.state='ended' AND (c.dispatch<>'not_sent' OR json_extract(c.limits_json,'$.dispatch_claim')=1)
        AND json_extract(c.limits_json,'$.effect') IN ('task-write','external-write')`).get(receipt.operationId, receipt.task, receipt.capability, receipt.packageDigest) as Row | undefined
      if (!row) return unavailable()
      if (row.execution !== 'unknown') { if (row.result_json) return JSON.parse(row.result_json); return unavailable() }
      const result = { request_type: 'call', operation_id: receipt.operationId, execution: receipt.execution, delivery: 'delivered',
        dispatch: row.dispatch, truncated: false, ...(receipt.execution === 'success' ? { data: receipt.data } : {}) }
      const encoded = JSON.stringify(result)
      if (Buffer.byteLength(encoded) > defaults.transport.rpc_message_bytes) throw new ContractError('PLUGIN_RESULT_REQUIRES_RESOURCE', 'The verified receipt is too large to store inline.')
      this.db.prepare("UPDATE calls SET execution=?,delivery='delivered',result_json=? WHERE id=?").run(receipt.execution, encoded, receipt.operationId)
      this.db.prepare("UPDATE actions SET result=?,result_json=? WHERE task_id=? AND kind='invocation' AND call_id=? AND state='ended' AND result='unknown'")
        .run(receipt.execution, encoded, receipt.task, receipt.operationId)
      this.record(receipt.task, 'plugin.call.reconciled', { call_id: receipt.operationId, execution: receipt.execution })
      return result
    }).immediate()
  }
  status(id: string): unknown {
    const row = this.db.prepare('SELECT id,task_id,parent_call_id,state,dispatch,execution,delivery,result_json,limits_json FROM calls WHERE id=?').get(id) as Row | undefined
    if (!row) throw new ContractError('PLUGIN_CALL_UNAVAILABLE', 'Original call does not exist')
    const owner = captureExecutionScope(JSON.parse(row.limits_json).owner, row.task_id)
    return { call_id: row.id, task_id: row.task_id, parent_call_id: row.parent_call_id, state: row.state, dispatch: row.dispatch, execution: row.execution, delivery: row.delivery, result: row.result_json ? JSON.parse(row.result_json) : null, ...(owner ? { owner } : {}) }
  }
  close(): void { for (const [id, active] of this.active) { this.invalidate(id); active.controller.abort() }; this.closed = true }
}

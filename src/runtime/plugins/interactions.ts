import { isDeepStrictEqual } from 'node:util'
import type { ExecutionScope, ModelRequest } from '../../shared/contracts.generated'
import defaults from '../../shared/contracts/development-defaults.json'
import { ContractError, assertContract, validateModel } from '../../shared/validation'
import type { RuntimeFeatures } from '../features'
import { ToolOutcomeError } from '../harness/tool-feedback'
import type { HarnessRun } from '../harness/kernel'
import type { HarnessTool, ToolScope } from '../harness/model-turn'
import { workspaceResourceRowSql } from '../learning/harness-identity'
import { LearningToolGrant } from '../learning/harness-permissions'
import { ModelError, type ChatMessage } from '../model/adapter'
import approvalTemplate from '../model/prompts/approval-v0.1.txt?raw'
import { captureExecutionScope } from '../model/request-evidence'
import type { ModelLease } from '../model/service'
import type { PluginActions, PluginActionContext } from './actions'
import type { PluginCalls } from './calls'
import type { PluginControl } from './control'
import type { PluginDerivations } from './derivations'
import { type PluginDirectory, pluginCapabilityId } from './directory'
import type { PluginDrafts } from './drafts'
import { pluginEvidence, usablePluginResult } from './harness-result'
import type { PluginProcesses, PluginIdentity } from './process'
import type { PluginReceiptLookup, PluginReceiptProviders } from './receipt-provider'
import { readPluginBytes } from './resource-reader'
import { RpcError } from './rpc'
import type { PluginUploads } from './uploads'
import type { RequestQueue } from '../request-queue'
import { id, now, json, fail, type RuntimeSession, type Row, type SurfaceWrite } from '../session'
import type { ApprovalManager } from '../approvals/manager'

interface PluginHost {
  acceptWork(): void
  executionBusy(): boolean
  query(task: string, request: Extract<ModelRequest, { type: 'list' | 'read' }>, source: string): unknown
  stageSurface(task: string, input: SurfaceWrite['input'], context: PluginActionContext): () => void
  readonly features: Pick<RuntimeFeatures, 'viewReplacement'>
  readonly pluginProcesses: PluginProcesses
  readonly pluginCalls: PluginCalls
  readonly pluginActions: PluginActions
  readonly plugins: PluginControl
  readonly pluginDirectory: PluginDirectory
  readonly pluginDrafts: PluginDrafts
  readonly pluginUploads: PluginUploads
  readonly derivations: PluginDerivations
  readonly pluginReceipts: PluginReceiptLookup
  readonly pluginReceiptProviders: PluginReceiptProviders
  readonly requests: Pick<RequestQueue, 'invalidateConfiguration'>
  readonly approvals: Pick<ApprovalManager, 'awaitPluginInvocation' | 'checkApproval' | 'evaluateApproval' | 'assertStagedPluginOwner' | 'prepareStagedPluginApproval' | 'settleUnavailableStagedPluginApprovals'>
}

export class PluginInteractions {
  private pluginIndependentCalls = new Map<string, { task: string; context: PluginActionContext; controller: AbortController }>()
  private pluginChildOwners = new Map<string, string>()

  constructor(private readonly session: RuntimeSession, private readonly host: PluginHost) {}

  checkPending(): void {
    for (const pending of this.pluginIndependentCalls.values()) {
      try { pending.context.valid() } catch { pending.controller.abort() }
    }
  }

  abortPending(task?: string): void {
    for (const pending of this.pluginIndependentCalls.values()) {
      if (task === undefined || pending.task === task) pending.controller.abort()
    }
  }

  reset(): void {
    this.abortPending()
    this.pluginIndependentCalls.clear()
    this.pluginChildOwners.clear()
  }

  private rememberChild(call: string, instance: string): void {
    if (this.pluginChildOwners.size >= 1000) this.pluginChildOwners.delete(this.pluginChildOwners.keys().next().value!)
    this.pluginChildOwners.set(call, instance)
  }

  qualifyPlugin(identity: PluginIdentity, task: string): void {
    this.host.acceptWork()
    this.session.recovery.assertWrite()
    if (this.session.closed || !this.host.pluginProcesses.live(identity) || (identity.task_id !== null && identity.task_id !== task) || !this.host.plugins.available(task, identity.digest) || this.session.task(task).state !== 'active') fail('PLUGIN_SOURCE_INVALID', 'Plugin connection, scope or task is no longer valid')
    if (identity.call_id) {
      const source = this.host.pluginCalls.source(identity.call_id)
      if (!source || source.instance !== identity.instance_id || source.task !== task || source.controller.signal.aborted) fail('PLUGIN_SOURCE_INVALID', 'Parent call ended; late actions are rejected')
      source.source.valid()
    }
  }
  pluginCallback(identity: PluginIdentity, method: string, params: Record<string, unknown>): unknown {
    if (!this.host.pluginProcesses.live(identity)) fail('PLUGIN_SOURCE_INVALID', 'Connection is no longer valid')
    const schemas: Record<string, string> = { 'host.describe': 'plugin_host_describe', 'objects.list': 'plugin_objects_list', 'objects.read': 'plugin_objects_read', 'resources.read_bytes': 'plugin_resource_bytes', 'materials.derive': 'plugin_derivation', 'tools.call': 'plugin_tools_call', 'tools.get': 'plugin_call_selector', 'tools.cancel': 'plugin_call_selector', 'actions.submit': 'plugin_actions_submit', 'actions.get': 'plugin_action_selector', 'surface.stage': 'plugin_surface_stage', 'execution.wait': 'plugin_execution_wait', 'upload.begin': 'upload_begin', 'upload.chunk': 'upload_chunk', 'upload.finish': 'plugin_upload_selector', 'upload.abort': 'plugin_upload_selector' }
    if (!schemas[method]) throw new RpcError(-32601, 'Plugin method is not enabled')
    try { assertContract(schemas[method]!, params) } catch { throw new RpcError(-32602, 'Parameters do not match the declared method schema') }
    const task = params.task_id
    const allowed = (target: unknown): string => {
      if (typeof target !== 'string' || (identity.task_id !== null && identity.task_id !== target) || !this.host.plugins.available(target, identity.digest)) fail('PLUGIN_SCOPE_DENIED', 'Connection cannot access this task')
      if (identity.call_id) { const source = this.host.pluginCalls.source(identity.call_id); if (!source || source.task !== target || source.instance !== identity.instance_id || source.controller.signal.aborted) fail('PLUGIN_SCOPE_DENIED', 'A tool service connection is bound to its current call task'); source.source.valid() }
      this.session.task(target as string); return target as string
    }
    if (method === 'host.describe') {
      if (Object.keys(params).join(',') !== 'protocol_version' || params.protocol_version !== '0.1') throw new RpcError(-32602, 'Unsupported protocol or params')
      return { protocol_version: '0.1', access_level: identity.task_id === null ? 'global' : 'task', profiles: ['managed-v1'], limits_version: defaults.version, quotas: defaults.transport }
    }
    if (method === 'objects.list' || method === 'objects.read') {
      if (Object.keys(params).sort().join(',') !== 'input,task_id') throw new RpcError(-32602, 'Invalid query params')
      const target = allowed(task), query = validateModel({ type: method === 'objects.list' ? 'list' : 'read', input: params.input })
      if (query.type !== 'list' && query.type !== 'read') throw new RpcError(-32602, 'Invalid query')
      const source = identity.call_id ? this.host.pluginCalls.source(identity.call_id)?.source : undefined
      source?.authorize?.(query)
      return Promise.resolve(this.host.query(target, query, source?.owner?.attempt_id ?? 'plugin:' + identity.instance_id)).then(result => { if (!this.host.pluginProcesses.live(identity)) fail('PLUGIN_SOURCE_INVALID', 'Connection ended during query'); allowed(target); source?.authorize?.(query); return result })
    }
    if (method === 'resources.read_bytes' || method === 'materials.derive') {
      const target = allowed(task)
      if (!identity.call_id) fail('PLUGIN_SOURCE_INVALID', 'Binary reads and derivation require a live Call')
      const call = identity.call_id!
      const source = this.host.pluginCalls.source(call)?.source
      if (source?.authorize) {
        if (method === 'materials.derive') {
          const row = this.session.one('SELECT capability_id FROM calls WHERE task_id=? AND id=?', target, call)
          if (!source.harness || this.host.plugins.get(identity.digest).manifest.id !== 'pliuna.pdf-text' || row.capability_id !== pluginCapabilityId(identity.digest, 'extract'))
            fail('WORKER_CAPABILITY_DENIED', 'The call does not grant PDF material derivation')
        }
        source.authorize(validateModel({ type: 'read', input: { target: { kind: 'resource', id: method === 'materials.derive' ? params.input_resource_id : params.resource_id } } }))
      }
      const valid = () => {
        allowed(target); this.qualifyPlugin(identity, target)
        const row = this.session.db.prepare('SELECT state,commit_valid FROM calls WHERE id=?').get(call) as Row | undefined
        if (!row?.commit_valid || row.state !== 'executing') fail('PLUGIN_SOURCE_INVALID', 'Call is no longer accepting material work')
      }
      valid()
      if (method === 'materials.derive') return this.host.derivations.propose(call, params)
      const database = this.session.db, epoch = this.session.epoch
      const readResource = database.prepare(workspaceResourceRowSql)
      const resource = readResource.get(target, params.resource_id) as Row | undefined
      if (!resource) return fail('NOT_FOUND', 'Resource is not available in this task')
      const check = () => {
        if (this.session.db !== database || this.session.epoch !== epoch) fail('PLUGIN_SOURCE_INVALID', 'Runtime changed during binary read')
        valid(); this.session.journal.assertResource(resource)
        const current = readResource.get(target, resource.id)
        if (!current || json(current) !== json(resource)) fail('PLUGIN_SOURCE_INVALID', 'Resource association changed during read')
      }
      return readPluginBytes(this.session.root, resource as any, params.offset as number, params.length as number, check).then(result => { check(); this.host.derivations.read(call, resource); return result })
    }
    if (method === 'execution.wait') {
      if (Object.keys(params).join(',') !== 'waiting' || typeof params.waiting !== 'boolean' || !identity.call_id) throw new RpcError(-32602, 'A live call and waiting flag are required')
      const call = this.host.pluginCalls.source(identity.call_id)
      if (!call || call.instance !== identity.instance_id) fail('PLUGIN_SOURCE_INVALID', 'Call connection changed')
      const pending = this.session.db.prepare("SELECT p.id FROM approvals p JOIN actions a ON a.id=p.action_id LEFT JOIN calls c ON c.id=a.call_id WHERE p.decision='pending' AND p.validity='valid' AND p.expires_at>? AND a.state='waiting' AND (a.call_id=? OR c.parent_call_id=?) LIMIT 1").get(now(), identity.call_id, identity.call_id)
      if (params.waiting && !pending) fail('PLUGIN_WAIT_INVALID', 'No current related approval is pending')
      this.host.pluginProcesses.waiting(identity.call_id, params.waiting)
      this.session.db.prepare('UPDATE calls SET wait_reason=? WHERE id=?').run(params.waiting ? 'plugin_approval' : null, identity.call_id)
      return { waiting: params.waiting, wall_clock_continues: true }
    }
    if (identity.call_id && (method === 'actions.submit' || method === 'surface.stage' || method === 'tools.call' || method.startsWith('upload.'))) {
      const call = this.session.db.prepare('SELECT wait_reason FROM calls WHERE id=?').get(identity.call_id) as Row | undefined
      if (call?.wait_reason === 'plugin_approval' || call?.wait_reason === 'result_storage') fail('PLUGIN_SOURCE_WAITING', 'Exit validated waiting or finalization before submitting business work')
    }
    if (identity.call_id && this.host.pluginCalls.source(identity.call_id)?.source.harness && (method.startsWith('tools.') || method === 'actions.get'))
      fail('HARNESS_SCOPE_DENIED', 'This invocation cannot inherit other calls or actions')
    if (method.startsWith('tools.')) return this.pluginToolCallback(identity, method, params)
    if (method.startsWith('upload.')) return this.host.pluginUploads.handle(identity, method, params)
    if (method === 'surface.stage') {
      if (Object.keys(params).sort().join(',') !== 'mutation,task_id') throw new RpcError(-32602, 'Invalid Surface draft params')
      const target = allowed(task), request = validateModel({ type: 'write', input: params.mutation })
      if (request.type !== 'write' || request.input.type !== 'surface.update') throw new RpcError(-32602, 'Surface mutation required')
      const source = identity.call_id ? this.host.pluginCalls.source(identity.call_id)?.source : undefined
      source?.authorize?.(request)
      if (request.input.operations.some(op => op.type !== 'view.create') && !this.host.features.viewReplacement) fail('CAPABILITY_DISABLED', 'View replacement remains disabled')
      const context: PluginActionContext = { id: '', identity, signal: new AbortController().signal, ...(source?.owner ? { owner: source.owner } : {}), ...(source?.authorize ? { authorize: source.authorize } : {}), valid: () => { this.qualifyPlugin(identity, target); source?.authorize?.(request) } }
      const input = request.input
      return this.host.pluginDrafts.stage(identity, target, input, () => this.host.stageSurface(target, input, context))
    }
    if (method === 'actions.submit') {
      if (Object.keys(params).sort().join(',') === 'invocation,task_id') {
        if (identity.call_id) throw new RpcError(-32602, 'Use tools.call for a live parent call')
        const target = allowed(task), request = validateModel({ type: 'call', input: params.invocation })
        if (request.type !== 'call') throw new RpcError(-32602, 'Invocation required')
        return this.submitPluginInvocation(identity, target, request.input)
      }
      if (Object.keys(params).sort().join(',') === 'action,task_id') {
        const action = params.action as Row | null
        if (action?.type === 'resource.upload') {
          const source = identity.call_id ? this.host.pluginCalls.source(identity.call_id)?.source : undefined
          if (source?.authorize) fail('WORKER_CAPABILITY_DENIED', 'Worker profile does not grant this host operation')
          const { type: _, ...declaration } = action; return this.host.pluginUploads.register(identity, allowed(task), declaration)
        }
        if (!action || Object.keys(action).sort().join(',') !== 'draft_id,type' || action.type !== 'surface.commit' || typeof action.draft_id !== 'string') throw new RpcError(-32602, 'Immutable Surface draft selector required')
        const target = allowed(task)
        const draft = action.draft_id
        return this.host.pluginDrafts.submit(identity, target, draft, (value, check) => this.host.pluginActions.submit(identity, target, value, check))
      }
      if (Object.keys(params).sort().join(',') !== 'mutation,task_id') throw new RpcError(-32602, 'Invalid action params')
      const target = allowed(task), request = validateModel({ type: 'write', input: params.mutation })
      if (request.type !== 'write') throw new RpcError(-32602, 'Mutation required')
      if (request.input.type === 'surface.update') throw new RpcError(-32602, 'Surface changes require surface.stage followed by a surface.commit action')
      this.qualifyPlugin(identity, target)
      return this.host.pluginActions.submit(identity, target, request.input)
    }
    if (method === 'actions.get') {
      if (Object.keys(params).join(',') !== 'action_id' || typeof params.action_id !== 'string') throw new RpcError(-32602, 'Invalid action selector')
      return this.host.pluginActions.get(identity, params.action_id)
    }
    throw new RpcError(-32601, 'Plugin method is not enabled')
  }
  private submitPluginInvocation(identity: PluginIdentity, task: string, input: Extract<ModelRequest, { type: 'call' }>['input']): unknown {
    this.qualifyPlugin(identity, task)
    if (this.pluginIndependentCalls.size >= 100 || [...this.pluginIndependentCalls.values()].filter(p => p.context.identity.instance_id === identity.instance_id).length >= 20) fail('PLUGIN_ACTION_LIMIT', 'Too many independent invocations')
    const action = id(), controller = new AbortController()
    const valid = () => { if (controller.signal.aborted || this.session.closed) fail('PLUGIN_SOURCE_INVALID', 'Independent invocation ended'); this.qualifyPlugin(identity, task) }
    const context: PluginActionContext = { id: action, identity, signal: controller.signal, valid }
    this.session.db.prepare("INSERT INTO actions (id,task_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,'invocation','registered',?,?,1,?)").run(action, task, json({ type: 'plugin', instance_id: identity.instance_id, package_digest: identity.digest, epoch: this.session.epoch }), json(input), now())
    this.pluginIndependentCalls.set(action, { task, context, controller })
    setImmediate(() => {
      if (this.session.closed) return
      void this.host.pluginCalls.call(task, input.capability, input.arguments, input.references, {
        run_id: null, action_id: action, instance_id: identity.instance_id, chain: [], signal: controller.signal, valid,
        approve: async (owner, request, signal) => {
          await this.host.approvals.awaitPluginInvocation(task, null, owner, request, signal, context)
        },
        checkApproval: (owner, request) => this.host.approvals.checkApproval(owner, request, task, null, 'plugin-invoke-v1')
      }, call => { this.rememberChild(call, identity.instance_id) }).catch(error => {
        if (!this.session.closed) this.session.db.prepare("UPDATE actions SET state='ended',result='not_executed',commit_valid=0,result_json=?,ended_at=? WHERE id=? AND state!='ended'").run(json({ code: error instanceof ContractError ? error.code : 'PLUGIN_CALL_FAILED',
          ...(error instanceof ToolOutcomeError ? { message: error.message, suggestion: error.suggestion, details: error.details } : {}) }), now(), action)
      }).finally(() => {
        controller.abort(); this.pluginIndependentCalls.delete(action)
        if (!this.session.closed) { const row = this.session.one('SELECT result FROM actions WHERE id=?', action); this.host.pluginProcesses.changed(identity, action, row.result ?? 'unknown') }
      })
    })
    return { action_id: action, status: 'registered' }
  }
  private pluginToolCallback(identity: PluginIdentity, method: string, params: Record<string, unknown>): unknown {
    if (method === 'tools.get' || method === 'tools.cancel') {
      if (Object.keys(params).join(',') !== 'call_id' || typeof params.call_id !== 'string' || this.pluginChildOwners.get(params.call_id) !== identity.instance_id || !this.host.pluginProcesses.live(identity)) throw new RpcError(-32602, 'Call does not belong to this connection')
      const unavailable = (): never => { throw new RpcError(-32602, 'Call does not belong to this connection') }
      const row = this.session.db.prepare('SELECT task_id,parent_call_id,limits_json FROM calls WHERE id=?').get(params.call_id) as Row | undefined
      if (!row || identity.task_id !== null && identity.task_id !== row.task_id) return unavailable()
      const source = identity.call_id ? this.host.pluginCalls.source(identity.call_id) : undefined
      if (source && (source.task !== row.task_id || source.instance !== identity.instance_id)) return unavailable()
      let current: ExecutionScope | undefined, stored: ExecutionScope | undefined
      try {
        current = captureExecutionScope(source?.source.owner, row.task_id)
        stored = captureExecutionScope(JSON.parse(row.limits_json).owner, row.task_id)
      } catch { return unavailable() }
      if (current) {
        if (!stored || Object.keys(current).length !== Object.keys(stored).length || Object.entries(current).some(([key, value]) => Reflect.get(stored!, key) !== value)) return unavailable()
      } else if (stored && row.parent_call_id !== identity.call_id) return unavailable()
      this.qualifyPlugin(identity, row.task_id)
      source?.source.valid()
      if (method === 'tools.cancel') this.host.pluginCalls.cancel(params.call_id)
      return this.host.pluginCalls.status(params.call_id)
    }
    if (method !== 'tools.call') throw new RpcError(-32601, 'Unknown tool method')
    if (Object.keys(params).sort().join(',') !== 'arguments,capability,references,task_id' || typeof params.task_id !== 'string') throw new RpcError(-32602, 'Invalid call parameters')
    const request = validateModel({ type: 'call', input: { capability: params.capability, arguments: params.arguments, references: params.references } })
    if (request.type !== 'call') throw new RpcError(-32602, 'Call required')
    const task = params.task_id
    this.qualifyPlugin(identity, task)
    if (!identity.call_id) throw new RpcError(-32602, 'Nested tool call requires a live parent; independent invocation must be an action')
    const parent = this.host.pluginCalls.source(identity.call_id)
    if (!parent || parent.instance !== identity.instance_id || parent.task !== task) fail('PLUGIN_SOURCE_INVALID', 'Parent call unavailable')
    const active = parent!
    const valid = () => {
      this.qualifyPlugin(identity, task)
      const row = this.session.db.prepare('SELECT state,commit_valid FROM calls WHERE id=?').get(identity.call_id!) as Row | undefined
      if (!row?.commit_valid || row.state === 'ended' || active.controller.signal.aborted) fail('PLUGIN_SOURCE_INVALID', 'Parent call ended or was cancelled')
    }
    return new Promise((resolve, reject) => {
      void this.host.pluginCalls.call(task, request.input.capability, request.input.arguments, request.input.references, {
        run_id: active.source.run_id, parent_call_id: identity.call_id!, instance_id: identity.instance_id, chain: active.source.chain, signal: active.controller.signal, valid, ...(active.source.owner ? { owner: active.source.owner } : {}), ...(active.source.authorize ? { authorize: active.source.authorize } : {}),
        approve: async (action, input, signal) => {
          const context: PluginActionContext = { id: action, identity, signal, valid, ...(active.source.owner ? { owner: active.source.owner } : {}), ...(active.source.authorize ? { authorize: active.source.authorize } : {}) }
          await this.host.approvals.awaitPluginInvocation(task, active.source.run_id, action, input, signal, context)
        },
        checkApproval: (action, input) => this.host.approvals.checkApproval(action, input, task, active.source.run_id, 'plugin-invoke-v1')
      }, call => { this.rememberChild(call, identity.instance_id); resolve({ call_id: call, status: 'registered' }) }).then(result => {
        // Results stay on the durable Call and are retrieved by ID; no tool is re-executed for delivery.
        if (!this.session.closed) this.host.pluginProcesses.changed(identity, String((result as Row).operation_id), 'call_ended')
      }, reject)
    })
  }
  async pluginConfiguration(raw: unknown, signal?: AbortSignal): Promise<unknown> {
    this.host.acceptWork()
    assertContract<import('../../shared/contracts.generated').HostPluginRequest>('host_plugin_request', raw)
    const request = raw
    const idle = (task: string | null): void => {
      this.session.recovery.assertWrite()
      if (task === null ? this.host.executionBusy() : this.host.pluginProcesses.cleaning(task) || this.session.db.prepare("SELECT id FROM runs WHERE task_id=? AND state IN ('running','waiting') UNION ALL SELECT id FROM actions WHERE task_id=? AND state!='ended' UNION ALL SELECT id FROM calls WHERE task_id=? AND state!='ended' LIMIT 1").get(task, task, task)) fail('PLUGIN_CONFIGURATION_BUSY', 'Wait for related executions and approvals before changing plugins')
    }
    if (request.type === 'plugin.list') { this.session.task(request.task_id); const page = this.host.pluginDirectory.list(request.task_id, request.before) as Row; return { ...page, items: page.items.map((p: Row) => ({ ...p, instances: this.host.pluginProcesses.status(request.task_id, p.digest), unsupported: this.host.plugins.unsupported(p.digest) })) } }
    if (request.type === 'plugin.content') { this.session.task(request.task_id); return this.host.pluginDirectory.content(request.task_id, request.digest, request.contribution_id, request.offset) }
    if (request.type === 'plugin.plan') { this.session.task(request.task_id); return this.host.plugins.plan(request.task_id, request.digest, request.choices) }
    if (request.type === 'plugin.operation.status') return this.lookupPluginReceipt(request.task_id, request.operation_id, () => {}, () => {
      const status = this.host.pluginCalls.status(request.operation_id) as Row
      return status.result ?? { operation_id: request.operation_id, state: status.state, execution: status.execution, dispatch: status.dispatch, delivery: status.delivery }
    }, signal)
    if (request.type !== 'plugin.disable' && request.type !== 'plugin.revoke') this.session.recovery.assertWrite()
    switch (request.type) {
      case 'plugin.internal.install': idle(null); { const copy = await this.host.plugins.install(request.source); this.host.requests.invalidateConfiguration(); return { digest: copy.digest, manifest: copy.manifest } }
      case 'plugin.trust': await this.host.plugins.grant(request.digest, { local_code: request.confirm_local_code, cross_task: request.confirm_cross_task }); break
      case 'plugin.enable': this.session.task(request.task_id); await this.host.plugins.enable(request.task_id, request.digest, request.choices ?? [], request.fingerprint, request.confirm_cross_task, idle); break
      case 'plugin.workflow': this.session.task(request.task_id); this.host.plugins.selectWorkflow(request.task_id, request.selection, idle); break
      case 'plugin.disable':
      case 'plugin.revoke': {
        if (request.type === 'plugin.disable') this.host.plugins.disable(request.digest, request.task_id)
        else this.host.plugins.revoke(request.digest)
        this.host.approvals.settleUnavailableStagedPluginApprovals()
        this.host.pluginDrafts.revoke(request.digest)
        this.checkPending()
        this.host.pluginCalls.revoke()
        this.host.pluginActions.check()
        this.host.pluginUploads.check()
        this.host.pluginProcesses.revoke(request.digest, request.type === 'plugin.disable' ? request.task_id : undefined)
        this.host.pluginProcesses.reconcile((task, digest) => this.host.plugins.available(task, digest))
        break
      }
      default: fail('PLUGIN_HOST_ONLY', 'Select a plugin directory through the native host picker')
    }
    this.host.requests.invalidateConfiguration(); return { updated: true }
  }
  authorizedPluginOriginal(task: string, operationId: string) {
    const row = this.host.pluginCalls.original(task, operationId)
    if (!row || this.session.task(task).state !== 'active' || !row.package_digest
      || !this.host.pluginDirectory.discovery(task).some(item => item.id === row.capability_id && item.package_digest === row.package_digest))
      return fail('PLUGIN_CALL_UNAVAILABLE', 'The original operation is not available with the current task and plugin authorization.')
    return row
  }

  private pluginReceiptTarget(original: NonNullable<ReturnType<PluginCalls['original']>>) {
    if (original.state !== 'ended' || original.execution !== 'unknown' || !original.may_have_dispatched
      || !['task-write', 'external-write'].includes(original.effect ?? '')) return
    const copy = this.host.plugins.get(original.package_digest)
    const capability = copy.manifest.contributes.find(c => c.kind === 'tool' && pluginCapabilityId(copy.digest, c.id) === original.capability_id)
    if (!capability) return fail('PLUGIN_CALL_UNAVAILABLE', 'The original plugin capability is unavailable.')
    return { copy, capability }
  }

  private async lookupPluginReceipt(task: string, operationId: string, authorizeOrigin: () => void, readStatus: () => unknown, signal?: AbortSignal): Promise<unknown> {
    const epoch = this.session.epoch, db = this.session.db, authority = this.host.plugins.authorizationRevision()
    const guard = () => {
      signal?.throwIfAborted()
      this.host.acceptWork()
      if (this.session.epoch !== epoch || this.session.db !== db || this.host.plugins.authorizationRevision() !== authority)
        return fail('PLUGIN_CALL_UNAVAILABLE', 'Workspace or plugin authorization changed during the original operation check.')
      authorizeOrigin()
      return this.authorizedPluginOriginal(task, operationId)
    }
    const original = guard()
    const withCleanup = (result: unknown) => {
      const cleanup = this.host.pluginProcesses.receiptCleanup(task, operationId)
      return cleanup === 'unconfirmed' ? { ...(result as Row), receipt_cleanup: cleanup } : result
    }
    const target = this.pluginReceiptTarget(original)
    if (!target) return withCleanup(readStatus())
    if ((this.session.recovery.status() as Row).phase !== 'idle') return { ...(readStatus() as Row), state: 'unknown', receipt_lookup: 'maintenance' }
    const { copy, capability } = target
    const outcome = await this.host.pluginReceipts.lookup(copy, {
      operation_id: operationId, task_id: task, package_digest: copy.digest, capability: capability.id,
    }, original.capability_id, signal)
    const current = guard()
    if (current.execution !== 'unknown') return withCleanup(readStatus())
    const unknown = (reason: typeof outcome.kind | 'maintenance' | 'receipt_too_large') => ({ ...(readStatus() as Row), state: 'unknown', receipt_lookup: reason })
    if (outcome.kind !== 'confirmed') return withCleanup(unknown(outcome.kind))
    try {
      return withCleanup(this.host.pluginCalls.confirmOriginal(outcome.receipt, () => { guard(); this.session.recovery.assertWrite() }))
    } catch (error) {
      if (error instanceof ContractError && error.code === 'PLUGIN_RESULT_REQUIRES_RESOURCE') return unknown('receipt_too_large')
      if (error instanceof ContractError && ['MAINTENANCE_BUSY', 'MAINTENANCE_BLOCKED'].includes(error.code)) return unknown('maintenance')
      throw error
    }
  }

  learningPluginTools(run: HarnessRun, materials: () => readonly string[]): HarnessTool[] {
    const task = run.taskId
    const available = () => this.host.pluginDirectory.discovery(task).filter(item => typeof item.id === 'string' && item.id.startsWith('plugin:'))
    const grants = this.session.learningHarness.kernel.bind(run, 'plugins', () => available().map(item => item.id as string))
    if (!grants.length) return []
    const grant = new LearningToolGrant(this.session.db, task, materials, grants)
    const contract = (name: string, description: string, parameters: object): HarnessTool['definition'] => ({ type: 'function', function: { name, description, parameters } })
    const capability = { type: 'string', pattern: '^plugin:[a-f0-9]{64}:[a-f0-9]{32}$' }
    const checkCapability = (id: string) => {
      if (!grants.includes(id) || !available().some(item => item.id === id)) fail('HARNESS_SCOPE_DENIED', 'Plugin capability is no longer enabled in this task')
    }
    const checkInvocation = (input: Readonly<Record<string, unknown>>, requireWritable = true) => {
      const request = validateModel({ type: 'call', input: { ...input, references: input.references ?? [] } })
      if (request.type !== 'call') return fail('HARNESS_SCOPE_DENIED', 'The input must be a plugin call')
      if (requireWritable) this.session.recovery.assertWrite()
      checkCapability(request.input.capability); grant.authorize(task, request)
      return request
    }
    const selection = this.session.one('SELECT config_selection_json FROM requests WHERE id=? AND task_id=?', run.requestId, task)
    const saved = JSON.parse(selection.config_selection_json)
    const lookup = (id: string, work?: string, key?: string, resumed = false) => this.session.db.prepare(`SELECT c.*,a.id AS action_id,a.source_json,p.id AS approval_id,
      p.decision,p.validity,p.expires_at FROM calls c LEFT JOIN actions a ON a.call_id=c.id AND a.task_id=c.task_id
      LEFT JOIN approvals p ON p.action_id=a.id WHERE c.capability_id LIKE 'plugin:%' AND c.task_id=? AND json_extract(c.limits_json,'$.harness.run_id')=? AND json_extract(c.limits_json,'$.harness.request_id')=?
      AND (? IS NULL OR json_extract(c.limits_json,'$.harness.work_id')=?)
      AND (? IS NULL OR c.id=?) AND (? IS NULL OR json_extract(c.limits_json,?)=?)`).get(task, run.id, run.requestId, work ?? null, work ?? null,
      id || null, id || null, key ?? null, resumed ? '$.harness.resume_key' : '$.harness.operation_key', key ?? null) as Row | undefined
    const checkOriginal = (row: Row) => checkInvocation({ capability: row.capability_id, ...JSON.parse(row.input_json) }, false)
    const stoppedBeforeDispatch = (row: Row) => row.state === 'ended' && row.dispatch === 'not_sent' && row.execution === 'not_executed'
    const checkOutcome = (row: Row) => { if (!stoppedBeforeDispatch(row)) checkOriginal(row) }
    const approvalFailure = (row: Row) => row.decision === 'deny' ? { code: 'APPROVAL_DENIED', message: 'Approval was denied; the plugin call was not sent.' }
      : row.validity === 'expired' || row.validity === 'valid' && Date.parse(row.expires_at) <= Date.now()
      ? { code: 'APPROVAL_EXPIRED', message: 'Approval expired before dispatch.' }
      : row.validity === 'revoked' ? { code: 'APPROVAL_REVOKED', message: 'The original approval was revoked before dispatch.' }
      : { code: 'PLUGIN_NOT_DISPATCHED', message: 'The host recorded that the operation was not sent.' }
    const status = (row: Row) => {
      if (stoppedBeforeDispatch(row)) {
        const result = row.result_json && JSON.parse(row.result_json)
        const error = result?.error ?? approvalFailure(row)
        return { state: 'not_executed', operation_id: row.id, dispatch: row.dispatch, delivery: row.delivery, error }
      }
      checkOutcome(row)
      if (row.result_json) {
        const result = JSON.parse(row.result_json)
        return result.execution === 'unknown' ? { ...result, state: 'unknown', operation_id: row.id, dispatch: row.dispatch, delivery: row.delivery } : result
      }
      if (row.state === 'ended') {
        const unknown = row.execution === 'unknown' || row.dispatch !== 'not_sent'
        return { state: unknown ? 'unknown' : 'not_executed', operation_id: row.id, dispatch: row.dispatch, delivery: row.delivery,
          error: unknown ? { code: 'HARNESS_OPERATION_UNKNOWN', message: 'No final result was recorded. Query the original operation later; do not repeat the write to determine its outcome.',
            details: { operation_id: row.id, query_tool: 'plugin_status' } }
            : { code: 'PLUGIN_NOT_DISPATCHED', message: 'The host recorded that the operation was not sent.' } }
      }
      if (row.state !== 'waiting' || !row.approval_id) return { state: 'executing', operation_id: row.id }
      const decision = row.validity !== 'valid' || Date.parse(row.expires_at) <= Date.now() ? 'unavailable' : row.decision
      if (decision === 'pending' || decision === 'approve') return { state: decision === 'pending' ? 'awaiting_approval' : 'approved',
        operation_id: row.id, action_id: row.action_id }
      return { state: 'not_executed', operation_id: row.id, action_id: row.action_id, dispatch: row.dispatch, delivery: row.delivery, error: approvalFailure(row) }
    }
    const readOwned = (input: Readonly<Record<string, unknown>>, work?: string) => lookup(String(input.operation_id), work)
      ?? fail('HARNESS_SCOPE_DENIED', 'No such plugin operation is available to this work')
    const checkPluginStatus = (input: Readonly<Record<string, unknown>>, work: string | undefined, signal: AbortSignal, valid: () => void) => {
      const row = readOwned(input, work)
      return this.lookupPluginReceipt(task, row.id, () => { valid(); checkOutcome(readOwned(input, work)) }, () => status(readOwned(input, work)), signal)
    }
    const reconcile = (key: string, work?: string, resumed = false) => {
      const row = lookup('', work, key, resumed)
      if (!row) return { confirmed: false as const, notDispatched: true as const }
      return { confirmed: true as const, result: status(row) }
    }
    const inspect = (key: string, work: string, resumed = false, operation?: string) => {
      const row = lookup(operation ?? '', work, key, resumed)
      if (row) { checkOriginal(row); return status(row) }
      // A continuation can be recorded before the approved operation is dispatched.
      if (resumed && operation) { const original = readOwned({ operation_id: operation }, work); checkOriginal(original); return status(original) }
    }
    const sameOperation = { type: 'object', additionalProperties: false, required: ['operation_id'], properties: { operation_id: { type: 'string', minLength: 1, maxLength: 100 } } }
    const assessment = (payload: unknown, valid: () => void) => async (approval: string, signal: AbortSignal) => {
      let model: ModelLease | undefined
      try {
        model = this.session.models.acquire(saved.approval_id, 'approval')
        if (model.revision !== saved.approval_revision) fail('REQUEST_CONFIGURATION_CHANGED', 'The original approval model changed')
        const messages: ChatMessage[] = [{ role: 'system', content: approvalTemplate }, { role: 'user', content: json({
          source: { type: 'run', id: run.id, task_id: task, level: 'task' }, action: payload,
          permission: 'Only this exact enabled plugin invocation, with the listed material references. No trust, deletion, new capability or cross-task permission.',
          user_request: this.session.one('SELECT input_json FROM requests WHERE id=? AND task_id=?', run.requestId, task).input_json,
        }) }]
        model.accounting = event => { if (!this.session.closed) this.session.record(task, 'model.request.accounting', { ...event, run_id: run.id }) }
        await this.host.approvals.evaluateApproval(task, approval, model, messages, signal, valid)
      } catch (error) {
        if (!this.session.closed && !signal.aborted) this.session.db.prepare("UPDATE approvals SET handling='awaiting_human',evaluation_json=? WHERE id=? AND decision='pending' AND validity='valid' AND handling='evaluating'").run(json({ code: error instanceof ModelError || error instanceof ContractError ? error.code : 'INVALID_APPROVAL_RESPONSE' }), approval)
      } finally { model?.release() }
    }
    const invoke = async (input: Readonly<Record<string, unknown>>, signal: AbortSignal, scope: ToolScope, resume?: Row) => {
      const request = checkInvocation(input)
      const references = new Set(request.input.references.map(reference => reference.target.id))
      const valid = () => { scope.valid(); checkInvocation(input) }
      const identity = { run_id: run.id, request_id: run.requestId, operation_key: resume ? JSON.parse(resume.limits_json).harness.operation_key : scope.operationKey,
        ...(scope.workId ? { work_id: scope.workId } : {}) }
      const result = await this.host.pluginCalls.call(task, request.input.capability, request.input.arguments, request.input.references, {
        run_id: null, chain: [], signal, valid, harness: identity,
        canInspect: id => {
          const original = lookup(id, scope.workId)
          if (!original) return false
          try { checkOriginal(original); return true } catch { return false }
        },
        authorize: action => {
          if (action.type === 'call' && !isDeepStrictEqual(action, request)) fail('HARNESS_SCOPE_DENIED', 'Plugin cannot expand the original call')
          if (action.type === 'read' && !references.has(action.input.target.id)) fail('HARNESS_SCOPE_DENIED', 'Plugin can only read declared material references')
          grant.authorize(task, action)
        },
        approve: async () => { fail('PLUGIN_APPROVAL_REQUIRED', 'Use the original staged approval before dispatch.') },
        checkApproval: (action, payload) => this.host.approvals.checkApproval(action, payload, task, null, 'plugin-invoke-v1'),
      }, undefined, resume ? { callId: resume.id, actionId: resume.action_id, operationKey: scope.operationKey } : {
        approval: (action, payload) => {
          const current = () => { checkInvocation(input); this.host.approvals.assertStagedPluginOwner(task, action, identity) }
          this.host.approvals.prepareStagedPluginApproval(task, action, payload, identity,
            saved.approval_mode === 'assisted' ? assessment(payload, current) : undefined)
        },
      })
      return (result as { state?: string }).state === 'awaiting_approval' ? result : usablePluginResult(result as Parameters<typeof usablePluginResult>[0])
    }
    return [
      { definition: contract('list_plugins', 'List enabled plugin capability names for this request.', { type: 'object', additionalProperties: false }), interruptibleRead: true,
        validateReplay: () => grants.forEach(checkCapability), run: () => available().filter(item => grants.includes(item.id as string)).slice(0, 40) },
      { definition: contract('read_plugin_contract', 'Read the input contract for one enabled plugin capability.', { type: 'object', required: ['capability'], properties: { capability }, additionalProperties: false }), interruptibleRead: true,
        validateReplay: input => checkCapability(String(input.capability)),
        run: async (input, _signal, scope) => { const id = String(input.capability); checkCapability(id); const result = await this.host.pluginDirectory.capability(task, id); scope.valid(); checkCapability(id); return result } },
      { definition: contract('invoke_plugin', 'Call an enabled plugin. A task write returns an operation_id and requires approval before continue_plugin. Reference only authorized materials.', {
        type: 'object', required: ['capability', 'arguments'], additionalProperties: false, properties: { capability, arguments: true,
          references: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['name', 'target'], properties: {
            name: { type: 'string', minLength: 1, maxLength: 80 }, target: { type: 'object', additionalProperties: false, required: ['kind', 'id'], properties: { kind: { const: 'resource' }, id: { type: 'string' } } },
          } } },
        },
      }), leaseMs: 30_000 + defaults.tool.declared_max_execution_ms, validateReplay: input => { checkInvocation(input, false) },
        contract: { version: 1, effect: 'external', available: () => available().some(item => grants.includes(String(item.id))),
          authorize: (input, phase) => { checkInvocation(input, phase !== 'replay') }, evidence: pluginEvidence }, reconcile,
        inspectOperation: (key, work) => inspect(key, work),
        permitsIndependentReads: true, run: (input, signal, scope) => invoke(input, signal, scope) },
      { definition: contract('plugin_status', 'Check the original plugin operation and approval state. If the write outcome is unknown, the host may query its original receipt.', sameOperation), interruptibleRead: true, refreshResult: true,
        hostWait: checkPluginStatus,
        validateReplay: input => { checkOutcome(readOwned(input)) }, run: (input, signal, scope) => {
          const row = readOwned(input, scope.workId)
          if (stoppedBeforeDispatch(row)) return status(row)
          scope.valid(); checkOutcome(row)
          const target = this.pluginReceiptTarget(this.authorizedPluginOriginal(task, row.id))
          if (!target) {
            const cleanup = this.host.pluginProcesses.receiptCleanup(task, row.id)
            return cleanup === 'unconfirmed' ? { ...status(row), receipt_cleanup: cleanup } : status(row)
          }
          if ((this.session.recovery.status() as Row).phase !== 'idle') return { ...status(row), state: 'unknown', receipt_lookup: 'maintenance' }
          if (!this.host.pluginReceiptProviders.allows(target.copy.digest, target.capability.id)) return { ...status(row), state: 'unknown', receipt_lookup: 'not_registered' }
          return scope.suspend ? scope.suspend() : checkPluginStatus(input, scope.workId, signal, scope.valid)
        } },
      { definition: contract('await_plugin_approval', 'Wait for the decision on an exact pending plugin operation. Other work can continue.', sameOperation),
        permitsIndependentReads: true, refreshResult: true, run: (input, _signal, scope) => {
          const row = readOwned(input, scope.workId), state = status(row)
          const work = this.session.learningHarness.kernel.work(task, run.id).find(item => item.id === scope.workId) ?? fail('HARNESS_SCOPE_DENIED', 'Work is unavailable')
          this.session.learningHarness.kernel.declareInputWait(run, work, scope.operationKey, { kind: 'plugin.approval', subject: row.id })
          return state
        }, reconcile: (key, workId) => {
          const work = this.session.learningHarness.kernel.work(task, run.id).find(item => item.id === workId)
          const wait = work && this.session.learningHarness.kernel.inputWait(run, work, key)
          return wait ? { confirmed: true as const, result: status(readOwned({ operation_id: wait.subject }, work!.id)) } : { confirmed: false as const }
        } },
      { definition: contract('continue_plugin', 'Dispatch the original approved plugin operation once. Returns the original outcome if it already ran.', sameOperation),
        contract: { version: 1, effect: 'external', evidence: pluginEvidence },
        inspectOperation: (key, work, input) => inspect(key, work, true, String(input.operation_id)),
        leaseMs: 30_000 + defaults.tool.declared_max_execution_ms, refreshResult: true, validateReplay: input => { checkOutcome(readOwned(input)) },
        reconcile: (key, workId) => reconcile(key, workId, true), run: (input, signal, scope) => {
          const row = readOwned(input, scope.workId), current = status(row)
          return 'state' in current && current.state === 'approved' ? invoke({ capability: row.capability_id, ...JSON.parse(row.input_json) }, signal, scope, row) : current
        } },
    ]
  }
}

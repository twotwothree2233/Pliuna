import type { Bundle, IpcRequest } from '../../shared/contracts.generated'
import type { Snapshot } from '../../shared/types'
import defaults from '../../shared/contracts/development-defaults.json'
import { ContractError, structuredError } from '../../shared/validation'
import { diagnosticContext, issue } from '../../shared/input-diagnostic'
import { captureEvidence, checkEvidence, saveHistory } from './evidence'
import { checkPersonalBindings, loadBundleSource, type BundleSource } from './bundle-source'
import { replacementDraft } from './surface-transition'
import { bundleResources } from './resources'
import { filterWorkspaceLayout, workspaceViewIds } from '../workspace/layout'
import type { RuntimeFeatures } from '../features'
import type { PageCandidate, PublishedLearningPages } from '../learning/publication'
import type { ApprovalManager } from '../approvals/manager'
import { id, now, json, fail, type RuntimeSession, type Row, type ExecutionActionContext, type SurfaceWrite } from '../session'
import type { StorageLifecycle } from '../storage/lifecycle'
import { digest } from '../storage/resources'
import type { ToolWaitScope } from '../harness/model-turn'

type SurfaceOperation = SurfaceWrite['input']['operations'][number]
type PreparedOperation = Extract<SurfaceOperation, { type: 'view.create' | 'view.replace' | 'view.remove' }>

interface SurfacePublicationHooks {
  approvalOperations?: readonly ('content.delete' | 'content.move')[]
  contentScoped?: boolean
  resumeApproval?: boolean
  wait?<T>(phase: 'approval' | 'surface_host', pending: (waiting?: ToolWaitScope) => Promise<T>): Promise<T>
  assess?: (approval: string, signal: AbortSignal, waiting?: ToolWaitScope) => Promise<void>
  check(): void
  committing?(): void
  committed(recordId: string, revision: number): unknown
}

type BundleFile = {
  resourceId: string
  stageId: string
  hash: string
  body: Buffer
}

type PreparedView = BundleFile & {
  op: PreparedOperation
  viewId: string
  bundle: Bundle
  draft: Record<string, unknown>
  hasLocalInput: boolean
  answers: number
  direct: ReturnType<typeof bundleResources>
  source?: BundleSource
}

interface SurfacePublicationHost {
  readonly session: Pick<RuntimeSession, 'db' | 'root' | 'closed' | 'journal' | 'one' | 'record'>
  readonly features: Pick<RuntimeFeatures, 'viewReplacement'>
  readonly storage: Pick<StorageLifecycle, 'publish' | 'commit' | 'failed'>
  readonly approvals: Pick<ApprovalManager, 'awaitApproval' | 'checkApproval' | 'boardApprovalFilter'>
  assertWholeDocumentAvailable(task: string, view: string): void
  sourceValid(task: string, run: string | null, context?: ExecutionActionContext): void
  actionState(run: string | null, state: 'running' | 'waiting', reason?: string, context?: ExecutionActionContext): void
  restoreActionState(run: string | null, context?: ExecutionActionContext): void
  bundle(resourceId: string): Bundle
  view(taskId: string, viewId: string, revision: number, stateRevision: number): Row
  checkedBundle(taskId: string, bundle: Bundle, scope: string): { bundle: Bundle }
}

function discardsLocalInput(operations: readonly SurfaceOperation[]): boolean {
  return operations.some(operation => operation.type === 'view.remove' || operation.type === 'view.replace' && operation.state_transition.type === 'reset')
}

function checkSurfaceDuplicates(operations: readonly SurfaceOperation[]): void {
  const targets = new Set<string>(), clients = new Set<string>()
  const format = diagnosticContext('write.surface.update', 'operation_input', 'resubmit_tool_call')
  for (const [index, operation] of operations.entries()) {
    if (operation.type === 'layout.set') continue
    if (operation.type === 'view.create') {
      if (clients.has(operation.client_ref)) throw structuredError('INVALID_REQUEST', format, [issue('DUPLICATE_ENTRY', `/operations/${index}/client_ref`, 'A client_ref unique within the change set', 'Give this creation an unused client_ref and update any layout reference to it, or remove the duplicate operation.')], 'Duplicate client_ref')
      clients.add(operation.client_ref)
    } else {
      if (targets.has(operation.view_id)) throw structuredError('INVALID_REQUEST', format, [issue('DUPLICATE_ENTRY', `/operations/${index}/view_id`, 'One operation per existing View', 'Keep only one replace or remove operation for this View.')], 'A View may appear only once in a change set')
      targets.add(operation.view_id)
    }
  }
}

export class SurfacePublisher {
  private surfaceWaiters = new Map<string, { taskId: string; runId: string | null; context?: ExecutionActionContext; request: SurfaceWrite; reset: boolean; expires: string; check(): void; resolve: (proceed: boolean | ContractError) => void; timer: ReturnType<typeof setTimeout> }>()
  private surfaceCompletions = new Map<string, { promise: Promise<void>; resolve(): void }>()

  constructor(private readonly host: SurfacePublicationHost) {}

  busy(): boolean { return this.surfaceWaiters.size > 0 || this.surfaceCompletions.size > 0 }

  pendingIds(taskId: string): string[] {
    return [...this.surfaceWaiters].filter(([, waiter]) => waiter.taskId === taskId).map(([action]) => action)
  }

  pendingUpdates(taskId: string): Snapshot['surface_updates'] {
    const updates: Snapshot['surface_updates'] = []
    for (const [action, waiter] of this.surfaceWaiters) {
      if (waiter.taskId !== taskId) continue
      const visible = this.host.session.db.prepare(`SELECT 1 FROM actions a WHERE a.id=? AND a.task_id=? ${this.host.approvals.boardApprovalFilter()}`).get(action, taskId)
      if (!visible) continue
      const operations = waiter.request.input.operations.map(operation => ({
        type: operation.type, ...('view_id' in operation && operation.view_id ? { view_id: operation.view_id } : {})
      }))
      updates.push({ action_id: action, run_id: waiter.runId, request: { input: { operations } }, request_truncated: true,
        reset_requires_confirmation: waiter.reset, expires_at: waiter.expires })
    }
    return updates
  }

  activeDiscardActions(taskId?: string): string[] {
    const timestamp = Date.now()
    return [...this.surfaceWaiters].filter(([, waiter]) => (taskId === undefined || waiter.taskId === taskId) && waiter.reset && Date.parse(waiter.expires) > timestamp).map(([action]) => action)
  }

  close(): void {
    for (const waiter of this.surfaceWaiters.values()) { clearTimeout(waiter.timer); waiter.resolve(false) }
    this.surfaceWaiters.clear()
    for (const completion of this.surfaceCompletions.values()) completion.resolve()
    this.surfaceCompletions.clear()
  }

  stage(task: string, input: SurfaceWrite['input'], context: ExecutionActionContext): () => void {
    const { session } = this.host
    const prepared = this.inspect(task, null, input, context)
    captureEvidence(session.db, session.root, task, input.snapshot_sources)
    return () => {
      for (const view of prepared) {
        if (!view.source || view.op.type === 'view.remove') continue
        const current = loadBundleSource(session.db, session.root, task, view.op.bundle, resource => session.journal.assertResource(resource))
        if (json(current.source) !== json(view.source) || json(current.bundle) !== json(view.bundle)) fail('RESOURCE_CHANGED', 'Bundle source changed since staging; stage a new draft')
      }
    }
  }

  private stageBundle(taskId: string, actionId: string, file: BundleFile): void {
    this.host.session.journal.assertResource({ id: file.resourceId, storage_key: file.resourceId })
    this.host.storage.publish({ id: file.stageId, taskId, actionId, key: file.resourceId, bytes: file.body.length, sha256: file.hash }, file.body)
  }

  private registerBundle(taskId: string, file: BundleFile): void {
    const { db } = this.host.session
    db.prepare('INSERT INTO resources VALUES (?,?,?,?,?,?,?)').run(file.resourceId, file.resourceId, file.hash, file.body.length, 'application/vnd.pliuna.bundle+json', 'managed-v1 bundle', now())
    db.prepare('INSERT INTO task_resources VALUES (?,?)').run(taskId, file.resourceId)
  }

  create(taskId: string, runId: string | null, request: SurfaceWrite, context?: ExecutionActionContext,
    learning?: { pages: PageCandidate[]; direct: boolean; committed(result: PublishedLearningPages): void }) {
    const { session } = this.host
    const input = request.input
    if (input.type !== 'surface.update') fail('UNSUPPORTED_OPERATION', 'Unsupported write')
    if (!context) checkSurfaceDuplicates(input.operations)
    const evidence = captureEvidence(session.db, session.root, taskId, input.snapshot_sources)
    const actionId = context?.id ?? id()
    if (!context) session.db.prepare("INSERT INTO actions (id,task_id,run_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,?,'mutation','registered',?,?,1,?)").run(actionId, taskId, runId, json({ type: 'run', id: runId }), json(request), now())
    try {
      if (context) checkSurfaceDuplicates(input.operations)
      const prepared = input.operations.map(op => {
        if (op.type !== 'view.create' || op.slot_id !== 'main') fail('UNSUPPORTED_OPERATION', 'Only create in main is enabled')
        const viewId = id(), resourceId = id(), stageId = id()
        const loaded = loadBundleSource(session.db, session.root, taskId, op.bundle, resource => session.journal.assertResource(resource))
        checkPersonalBindings(session.db, taskId, loaded.bundle, true)
        const checked = this.host.checkedBundle(taskId, loaded.bundle, 'v-' + viewId)
        const body = Buffer.from(json(checked.bundle)), file = { resourceId, stageId, hash: digest(body), body }
        this.stageBundle(taskId, actionId, file)
        return { op, viewId, ...file, historyId: id(), bundle: checked.bundle, source: loaded.source, direct: bundleResources(session.db, taskId, checked.bundle) }
      })
      checkEvidence(session.db, session.root, taskId, evidence)
      return session.db.transaction(() => {
        this.host.sourceValid(taskId, runId, context)
        const surface = session.one('SELECT * FROM surfaces WHERE id=? AND task_id=?', input.surface_id, taskId)
        if (surface.revision !== input.expected_revision) fail('VERSION_CONFLICT', 'Surface version changed')
        checkEvidence(session.db, session.root, taskId, evidence, false)
        const layout = JSON.parse(surface.layout_json)
        for (const item of prepared) {
          if (item.source) { const loaded = loadBundleSource(session.db, session.root, taskId, item.op.bundle, resource => session.journal.assertResource(resource)); if (json(loaded.source) !== json(item.source) || json(loaded.bundle) !== json(item.bundle)) fail('RESOURCE_CHANGED', 'Bundle source changed') }
          checkPersonalBindings(session.db, taskId, item.bundle, true)
          const direct = bundleResources(session.db, taskId, item.bundle); direct.forEach(resource => session.journal.assertResource(resource))
          if (json(direct) !== json(item.direct)) fail('RESOURCE_CHANGED', 'View resource identity changed before publication')
          this.registerBundle(taskId, item)
          session.db.prepare('INSERT INTO views VALUES (?,?,1,?,1,?,?,?,1)').run(item.viewId, surface.id, item.resourceId, json(item.bundle.state.initial), item.bundle.state.compatibility_version, runId)
          saveHistory(session.db, item.historyId, taskId, item.viewId, 1, item.resourceId, item.bundle.state.initial, evidence, item.direct,
            learning?.pages.find(page => page.slot === item.op.client_ref)?.sources)
          this.host.storage.commit(item.stageId, item.resourceId)
          layout.slots[0].groups.push({ id: id(), type: 'column', views: [item.viewId] })
        }
        session.db.prepare('UPDATE surfaces SET revision=revision+1,layout_json=? WHERE id=?').run(json(layout), surface.id)
        const publication = learning && { surface_revision: surface.revision + 1, pages: prepared.map(item => ({ slot: item.op.client_ref, view_id: item.viewId, view_revision: 1, history_id: item.historyId })) }
        const data = { action_id: actionId, revision: surface.revision + 1, views: prepared.map(item => ({ client_ref: item.op.client_ref, view_id: item.viewId })), ...(publication ? { learning: publication } : {}) }
        session.record(taskId, 'surface.published', data)
        session.db.prepare("UPDATE actions SET state='ended',result='success',commit_valid=0,result_json=?,ended_at=? WHERE id=?").run(json(data), now(), actionId)
        if (publication && learning?.direct) learning.committed(publication)
        return data
      })()
    } catch (error) {
      const failure = error instanceof ContractError ? { code: error.code, ...(learning?.direct ? { message: error.message, suggestion: error.suggestion, diagnostic: error.diagnostic } : {}) }
        : { code: 'SAVE_FAILED' }
      session.db.prepare("UPDATE actions SET state='ended',result='not_executed',commit_valid=0,result_json=?,ended_at=? WHERE id=?").run(json(failure), now(), actionId)
      this.host.storage.failed(actionId)
      throw error
    }
  }

  private inspect(taskId: string, runId: string | null, input: SurfaceWrite['input'], context?: ExecutionActionContext): PreparedView[] {
    const { session } = this.host
    this.host.sourceValid(taskId, runId, context)
    const surface = session.one('SELECT * FROM surfaces WHERE id=? AND task_id=?', input.surface_id, taskId)
    if (surface.revision !== input.expected_revision) fail('VERSION_CONFLICT', 'Surface version changed; read again and submit a new action')
    checkSurfaceDuplicates(input.operations)
    const prepared = input.operations.filter(op => op.type !== 'layout.set').map(op => {
      if (op.type === 'view.create' && op.slot_id !== 'main') fail('UNSUPPORTED_OPERATION', 'Only main slot is enabled')
      const viewId = op.type === 'view.create' ? id() : op.view_id
      const loaded = op.type === 'view.remove' ? { bundle: this.host.bundle(this.host.view(taskId, viewId, op.expected_view_revision, op.expected_state_revision).bundle_resource_id) } : loadBundleSource(session.db, session.root, taskId, op.bundle, resource => session.journal.assertResource(resource))
      if (op.type !== 'view.remove') checkPersonalBindings(session.db, taskId, loaded.bundle, true)
      const checked = this.host.checkedBundle(taskId, loaded.bundle, 'v-' + viewId), bundle = checked.bundle
      let draft = bundle.state.initial as Record<string, unknown>, hasLocalInput = false, answers = 0
      if (op.type === 'view.replace' || op.type === 'view.remove') {
        const current = this.host.view(taskId, viewId, op.expected_view_revision, op.type === 'view.remove' ? op.expected_state_revision : op.state_transition.expected_state_revision)
        if (current.surface_id !== surface.id) fail('INVALID_TARGET', 'View is not in the requested Surface')
        const previous = op.type === 'view.remove' ? bundle : this.host.bundle(current.bundle_resource_id)
        draft = op.type === 'view.remove' ? JSON.parse(current.draft_json) : replacementDraft(previous, bundle, JSON.parse(current.draft_json), op.state_transition)
        hasLocalInput = previous.behaviors.length > 0
        answers = session.one('SELECT count(*) AS count FROM answers a JOIN view_history h ON h.id=a.view_history_id WHERE h.view_id=? AND a.task_id=?', viewId, taskId).count
        if (op.type === 'view.remove') {
          const denied = session.db.prepare("SELECT a.request_json FROM approvals p JOIN actions a ON a.id=p.action_id WHERE a.run_id=? AND p.decision='deny'").all(runId) as Row[]
          if (denied.some(row => { const request = JSON.parse(row.request_json); return request.type === 'surface.update' && request.operations.some((item: Row) => item.type === 'view.remove' && item.view_id === viewId) })) fail('APPROVAL_DENIED', 'View removal was denied in this Run; a new explicit request is required')
        }
      }
      const body = Buffer.from(json(bundle))
      return { op, viewId, resourceId: id(), stageId: id(), hash: digest(body), body, bundle, draft, hasLocalInput, answers, source: loaded.source, direct: bundleResources(session.db, taskId, bundle) }
    })
    this.layout(taskId, input, prepared)
    return prepared
  }

  private layout(taskId: string, input: SurfaceWrite['input'], prepared: PreparedView[]): NonNullable<Snapshot['surface']['layout']> {
    const { db } = this.host.session
    const surface = this.host.session.one('SELECT layout_json FROM surfaces WHERE id=?', input.surface_id)
    const layout = JSON.parse(surface.layout_json) as NonNullable<Snapshot['surface']['layout']>
    const stored = new Set(db.prepare('SELECT id FROM views WHERE surface_id=?').pluck().all(input.surface_id) as string[])
    const changes = input.operations.filter(op => op.type === 'layout.set')
    if (changes.length > 1) fail('INVALID_LAYOUT', 'At most one layout.set is permitted')
    const current = changes.length ? workspaceViewIds(db, taskId, input.surface_id) : stored
    for (const item of prepared) {
      if (item.op.type === 'view.remove') { stored.delete(item.viewId); current.delete(item.viewId) }
      if (item.op.type === 'view.create') {
        current.add(item.viewId)
        if (!changes.length) layout.slots[0]!.groups.push({ id: id(), type: 'column', views: [item.viewId] })
      }
    }
    if (!changes.length) return filterWorkspaceLayout(layout, stored)
    const requested = changes[0]!.layout, seen = new Set<string>(), groups = new Set<string>()
    if (requested.slots.length !== 1 || requested.slots[0]!.slot_id !== 'main') fail('INVALID_LAYOUT', 'Only main slot is enabled')
    const resolved = requested.slots[0]!.groups.map(group => {
      if (groups.has(group.id) || group.views.length > 50 || group.column_weights && (group.mode !== 'responsive_columns' || group.column_weights.length !== group.views.length)) fail('INVALID_LAYOUT', 'Duplicate group or invalid column weights')
      groups.add(group.id)
      const views = group.views.map(locator => {
        const target = locator.type === 'existing' ? locator.view_id : prepared.find(item => item.op.type === 'view.create' && item.op.client_ref === locator.client_ref)?.viewId
        if (!target || !current.has(target) || seen.has(target)) fail('INVALID_LAYOUT', 'Layout must reference each remaining View exactly once')
        seen.add(target); return target
      })
      return { id: group.id, type: group.mode, views, gap: group.gap, align: group.align, ...(group.column_weights ? { column_weights: group.column_weights } : {}) }
    })
    if (seen.size !== current.size) fail('INVALID_LAYOUT', 'Layout may not silently hide a current View; use view.remove')
    const hidden = filterWorkspaceLayout(layout, new Set([...stored].filter(view => !current.has(view))))
    const retained = hidden.slots.flatMap(slot => slot.groups).map(group => {
      let groupId = group.id
      while (groups.has(groupId)) groupId = id()
      groups.add(groupId)
      return { ...group, id: groupId }
    })
    return { slots: [{ id: 'main', groups: [...resolved, ...retained] }] }
  }

  private canAutoReplace(task: string, run: string | null, op: Extract<SurfaceOperation, { type: 'view.replace' }>): boolean {
    const current = this.host.view(task, op.view_id, op.expected_view_revision, op.state_transition.expected_state_revision)
    return run !== null && current.creator_run_id === run && current.auto_edit_valid === 1
  }

  async replace(taskId: string, runId: string | null, request: SurfaceWrite, signal: AbortSignal, context?: ExecutionActionContext, publication?: SurfacePublicationHooks): Promise<unknown> {
    const { session } = this.host
    const input = request.input, actionId = context?.id ?? id()
    try {
      if (!this.host.features.viewReplacement) fail('CAPABILITY_DISABLED', 'View replacement is not yet verified and remains disabled')
      const prepared = this.inspect(taskId, runId, input, context)
      const replacements = input.operations.filter(op => op.type === 'view.replace')
      const autoReplace = () => replacements.every(op => this.canAutoReplace(taskId, runId, op))
      const needsApproval = !!publication?.approvalOperations?.length || input.operations.some(op => op.type === 'view.remove' || op.type === 'layout.set') || !autoReplace()
      const discardsInput = discardsLocalInput(input.operations)
      const needsHostCheck = !!publication || discardsInput || input.operations.some(op => op.type === 'layout.set') || prepared.some(item => item.op.type === 'view.replace' && item.hasLocalInput)
      const resolved = needsApproval && prepared.some(item => item.source) ? { version: 1, effective_request: { ...input, operations: input.operations.map(op => { const item = prepared.find(item => item.op === op); return item?.source && op.type !== 'view.remove' && op.type !== 'layout.set' ? { ...op, bundle: { type: 'inline', bundle: item.bundle } } : op }) }, sources: prepared.filter(item => item.source).map(item => item.source!) } : undefined
      const evidence = captureEvidence(session.db, session.root, taskId, input.snapshot_sources)
      const preservesLayout = !!publication?.contentScoped && input.operations.every(op => op.type === 'view.replace')
      const check = (verifyFiles = true, waiting?: ToolWaitScope) => {
        if (waiting) waiting.valid()
        else publication?.check()
        this.checkVersions(taskId, runId, input, prepared, waiting && context ? { ...context, valid: waiting.valid } : context, preservesLayout)
        checkEvidence(session.db, session.root, taskId, evidence, verifyFiles)
        if (!publication?.contentScoped) for (const item of prepared) if (item.op.type !== 'view.create') this.host.assertWholeDocumentAvailable(taskId, item.viewId)
      }
      const wait = <T>(phase: 'approval' | 'surface_host', pending: (waiting?: ToolWaitScope) => Promise<T>) => publication?.wait ? publication.wait(phase, pending) : pending()
      const waitingContext = (waiting?: ToolWaitScope) => waiting && context ? { ...context, valid: waiting.valid } : context
      if (!context) session.db.prepare("INSERT INTO actions (id,task_id,run_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,?,'mutation','registered',?,?,1,?)").run(actionId, taskId, runId, json({ type: 'run', id: runId, level: 'task' }), json(input), now())
      check()
      if (needsApproval) await wait('approval', waiting => this.host.approvals.awaitApproval(taskId, runId, actionId, input, signal, 'surface-replace-v1', waitingContext(waiting), resolved,
        publication?.assess ? (approval, assessmentSignal) => publication.assess!(approval, assessmentSignal, waiting) : undefined, publication?.resumeApproval))
      check()
      const confirmation = needsHostCheck ? await wait('surface_host', waiting => this.awaitHostCheck(taskId, runId, actionId, request, signal, () => check(true, waiting), waitingContext(waiting))) : undefined
      this.host.sourceValid(taskId, runId, context)
      if (signal.aborted) fail('SOURCE_INVALID', 'Execution cancelled')
      if (needsApproval) this.host.approvals.checkApproval(actionId, input, taskId, runId, 'surface-replace-v1', resolved)
      for (const item of prepared) {
        if (item.op.type === 'view.remove') continue
        this.stageBundle(taskId, actionId, item)
      }
      check()
      return session.db.transaction(() => {
        if (confirmation && Date.parse(confirmation.expires_at) <= Date.now()) fail('CONFIRMATION_EXPIRED', 'Host confirmation expired before commit')
        check(false)
        const action = session.one('SELECT * FROM actions WHERE id=? AND task_id=?', actionId, taskId)
        if (!action.commit_valid || action.state === 'ended' || signal.aborted) fail('SOURCE_INVALID', 'Action is no longer executable')
        if (needsApproval) this.host.approvals.checkApproval(actionId, input, taskId, runId, 'surface-replace-v1', resolved)
        else if (!autoReplace()) fail('AUTHORIZATION_CHANGED', 'Automatic View modification eligibility changed')
        publication?.committing?.()
        const surface = session.one('SELECT * FROM surfaces WHERE id=? AND task_id=?', input.surface_id, taskId), layout = this.layout(taskId, input, prepared)
        const views: Row[] = []
        for (const item of prepared) {
          if (item.op.type === 'view.remove') { session.db.prepare('DELETE FROM views WHERE id=? AND surface_id=?').run(item.viewId, surface.id); views.push({ view_id: item.viewId, removed: true }); continue }
          bundleResources(session.db, taskId, item.bundle).forEach(resource => session.journal.assertResource(resource))
          const revision = item.op.type === 'view.create' ? 1 : item.op.expected_view_revision + 1
          this.registerBundle(taskId, item)
          if (item.op.type === 'view.create') session.db.prepare('INSERT INTO views VALUES (?,?,1,?,1,?,?,?,1)').run(item.viewId, surface.id, item.resourceId, json(item.draft), item.bundle.state.compatibility_version, runId)
          else session.db.prepare('UPDATE views SET revision=revision+1,bundle_resource_id=?,state_revision=state_revision+1,draft_json=?,compatibility_version=? WHERE id=? AND surface_id=?').run(item.resourceId, json(item.draft), item.bundle.state.compatibility_version, item.viewId, surface.id)
          const prior = publication?.contentScoped && item.op.type === 'view.replace' ? session.one('SELECT evidence_snapshot_json FROM view_history WHERE task_id=? AND view_id=? AND view_revision=?', taskId, item.viewId, item.op.expected_view_revision) : undefined
          saveHistory(session.db, id(), taskId, item.viewId, revision, item.resourceId, item.draft, evidence, bundleResources(session.db, taskId, item.bundle), prior ? JSON.parse(prior.evidence_snapshot_json).learning_sources : undefined)
          this.host.storage.commit(item.stageId, item.resourceId)
          views.push({ ...(item.op.type === 'view.create' ? { client_ref: item.op.client_ref } : {}), view_id: item.viewId, revision })
        }
        session.db.prepare('UPDATE surfaces SET revision=revision+1,layout_json=? WHERE id=?').run(json(layout), surface.id)
        const result = { action_id: actionId, revision: surface.revision + 1, views }
        const recordId = session.record(taskId, 'surface.published', result)
        session.db.prepare("UPDATE actions SET state='ended',wait_reason=NULL,result='success',commit_valid=0,authorization_json=?,result_json=?,ended_at=? WHERE id=?").run(json({ basis: needsApproval ? 'single_approval' : 'default', host_checked: !!confirmation, reset_confirmed: discardsInput, ...(confirmation ? { confirmed_by: discardsInput ? 'human' : 'host', ...confirmation } : {}) }), json(result), now(), actionId)
        publication?.committed(recordId, result.revision)
        return result
      })()
    } catch (error) {
      if (!session.closed) {
        session.db.prepare("UPDATE actions SET state='ended',wait_reason=NULL,result='not_executed',commit_valid=0,result_json=?,ended_at=? WHERE id=? AND state!='ended'").run(json({ code: error instanceof ContractError ? error.code : 'SAVE_FAILED' }), now(), actionId)
        this.host.storage.failed(actionId)
      }
      throw error
    } finally {
      this.surfaceCompletions.get(actionId)?.resolve(); this.surfaceCompletions.delete(actionId)
      if (!session.closed) {
        session.db.prepare("UPDATE approvals SET validity='revoked' WHERE action_id=? AND validity='valid'").run(actionId)
        this.host.restoreActionState(runId, context)
      }
    }
  }

  private checkVersions(taskId: string, runId: string | null, input: SurfaceWrite['input'], prepared: PreparedView[], context?: ExecutionActionContext, preservesLayout = false): void {
    const { session } = this.host
    this.host.sourceValid(taskId, runId, context)
    if (!preservesLayout && session.one('SELECT revision FROM surfaces WHERE id=? AND task_id=?', input.surface_id, taskId).revision !== input.expected_revision) fail('VERSION_CONFLICT', 'Surface version changed; submit a new action')
    for (const item of prepared) {
      if (item.source && item.op.type !== 'view.remove') { const current = loadBundleSource(session.db, session.root, taskId, item.op.bundle, resource => session.journal.assertResource(resource)); if (json(current.source) !== json(item.source) || json(current.bundle) !== json(item.bundle)) fail('RESOURCE_CHANGED', 'Bundle source changed after inspection') }
      checkPersonalBindings(session.db, taskId, item.bundle, item.op.type !== 'view.remove')
      const direct = bundleResources(session.db, taskId, item.bundle); direct.forEach(resource => session.journal.assertResource(resource))
      if (json(direct) !== json(item.direct)) fail('RESOURCE_CHANGED', 'View resource identity changed since inspection')
      if (item.op.type !== 'view.replace' && item.op.type !== 'view.remove') continue
      const current = this.host.view(taskId, item.viewId, item.op.expected_view_revision, item.op.type === 'view.remove' ? item.op.expected_state_revision : item.op.state_transition.expected_state_revision)
      if (current.surface_id !== input.surface_id) fail('INVALID_TARGET', 'View moved outside the target Surface')
      const answers = session.one('SELECT count(*) AS count FROM answers a JOIN view_history h ON h.id=a.view_history_id WHERE h.view_id=? AND a.task_id=?', item.viewId, taskId).count
      if (answers !== item.answers) fail('VERSION_CONFLICT', 'User submitted an answer after replacement inspection; submit a new action')
    }
  }

  private async awaitHostCheck(taskId: string, runId: string | null, actionId: string, request: SurfaceWrite, signal: AbortSignal, check: () => void, context?: ExecutionActionContext): Promise<{ confirmed_at: string; expires_at: string }> {
    const { session } = this.host
    this.host.sourceValid(taskId, runId, context)
    const expires = new Date(Date.now() + defaults.approval.ttl_ms).toISOString()
    const reset = discardsLocalInput(request.input.operations)
    session.db.prepare("UPDATE actions SET state='waiting',wait_reason='surface_host' WHERE id=? AND commit_valid=1").run(actionId)
    this.host.actionState(runId, 'waiting', 'surface_host', context)
    let resolve!: (proceed: boolean | ContractError) => void
    const waiting = new Promise<boolean | ContractError>(done => { resolve = done })
    let completed!: () => void
    const promise = new Promise<void>(done => { completed = done })
    this.surfaceCompletions.set(actionId, { promise, resolve: completed })
    const timer = setTimeout(() => resolve(false), defaults.approval.ttl_ms)
    this.surfaceWaiters.set(actionId, { taskId, runId, context, request, reset, expires, check, resolve, timer })
    const abort = () => resolve(false)
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort()
    try {
      const confirmed = await waiting
      if (confirmed instanceof ContractError) throw confirmed
      if (!confirmed) fail('SURFACE_NOT_CONFIRMED', 'Replacement cancelled, expired or host could not preserve local input')
      if (Date.parse(expires) <= Date.now()) fail('CONFIRMATION_EXPIRED', 'Host confirmation expired')
      return { confirmed_at: now(), expires_at: expires }
    } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); this.surfaceWaiters.delete(actionId) }
  }

  async respond(r: Extract<IpcRequest, { type: 'surface.respond' }>): Promise<unknown> {
    const { session } = this.host
    const waiter = this.surfaceWaiters.get(r.action_id)
    if (!waiter || waiter.taskId !== r.task_id) fail('SOURCE_INVALID', 'No pending host check for this action')
    this.host.sourceValid(r.task_id, waiter.runId, waiter.context)
    const action = session.one('SELECT * FROM actions WHERE id=? AND task_id=?', r.action_id, r.task_id)
    if (!action.commit_valid || action.state !== 'waiting' || Date.parse(waiter.expires) <= Date.now()) {
      this.surfaceWaiters.delete(r.action_id); clearTimeout(waiter.timer); waiter.resolve(false)
      await this.surfaceCompletions.get(r.action_id)?.promise
      fail('SOURCE_INVALID', 'Host check expired or action invalidated')
    }
    if (r.proceed && waiter.reset && !r.confirm_discard) fail('CONFIRMATION_REQUIRED', 'Reset requires a separate explicit human input-discard confirmation')
    if (r.proceed) {
      try { waiter.check() }
      catch (error) {
        const completion = this.surfaceCompletions.get(r.action_id)!
        this.surfaceWaiters.delete(r.action_id); clearTimeout(waiter.timer); waiter.resolve(error instanceof ContractError ? error : new ContractError('SAVE_FAILED', 'Host check failed'))
        await completion.promise
        throw error
      }
    }
    const completion = this.surfaceCompletions.get(r.action_id)!
    this.surfaceWaiters.delete(r.action_id); clearTimeout(waiter.timer); waiter.resolve(r.proceed)
    await completion.promise
    const result = session.one('SELECT state,result,result_json FROM actions WHERE id=? AND task_id=?', r.action_id, r.task_id)
    if (r.proceed && result.result !== 'success') fail('SURFACE_NOT_COMMITTED', 'Replacement did not commit; query the action result, never automatically replay')
    return { accepted: true, ...result }
  }
}

import Ajv2020 from 'ajv/dist/2020.js'
import { latestTaskContext } from './model/accounting-query'
import { library } from './library'
import { LibraryJobs } from './library-jobs'
import Database from 'better-sqlite3'
import { createHash,randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { assertDirectorySync, fileLstatSync, managedFile } from '../platform/files'
import type { Bundle,ChapterManifest,ExecutionScope,IpcRequest,ModelRequest } from '../shared/contracts.generated'
import type { ManagedAnswerReceipt, ManagedAnswerRetry, ManagedAnswerSubmission } from '../shared/types'
import coreSchema from '../shared/contracts/core.schema.json'
import defaults from '../shared/contracts/development-defaults.json'
import { diagnosticContext,issue,schemaIssues,type DiagnosticContext,type InputDiagnostic } from '../shared/input-diagnostic'
import { helpPurposes,materialHelpPurposes,type HelpPurpose } from '../shared/learning-guidance'
import type { Snapshot,Task } from '../shared/types'
import { ContractError,assertContract,structuredError,validateIpc,validateModel } from '../shared/validation'
import { checkPersonalBindings,loadBundleSource,type BundleSource } from './bundle-source'
import { captureEvidence,checkEvidence,historyValue,saveHistory } from './evidence'
import { ExportChecks,captureCheck,type CheckRunner } from './export-check'
import { backgroundCheck } from './export-check-runner'
import { ExportControl,type ExportAnswerBinding,type ExportJob,type ExportSelectionBindings } from './export-control'
import { generateExport,type ExportGeneration,type ExportInput,type ExportRunner } from './export-generation'
import { runtimeFeatures,type RuntimeFeatures } from './features'
import { newTestIdentityEncoding } from './file-format'
import { RestrictedGc } from './gc'
import { contentBlocks } from './harness/content-index'
import { parseExecutionFlow } from './harness/execution-flow'
import { assertHarnessRestoreReady } from './harness/recovery'
import { ToolOutcomeError } from './harness/tool-feedback'
import type { HarnessRun } from './harness/kernel'
import type { HarnessTool,ReviewRequest,ToolScope,ToolWaitScope } from './harness/model-turn'
import { activeAttempts,harnessCursor,harnessEvents,harnessTaskProjection } from './harness/projection'
import type { ContentAdapter,ContentAuthority } from './harness/structured-content'
import { answerReceipt,saveAnswerReceipt } from './learning/answer-intents'
import { currentLearningPageSql,currentLearningRunSql,currentWorkspacePageSql,isCurrentLearningRun,learningPageReceiptBindingSql,learningRestoreScope,workspaceActionSql,workspaceAnswerEventSql,workspaceCallSql,workspaceResourceRowSql } from './learning/harness-identity'
import { learningExecutionFlow } from './learning/execution-flow'
import { filterWorkspaceLayout,workspaceViewIds } from './workspace-layout'
import { LearningToolGrant } from './learning/harness-permissions'
import { LearningHarnessRuntime } from './learning/harness-runtime'
import type { StudyProgress } from './learning/study-progress'
import { StudyHome } from './learning/study-home'
import { Annotations, standaloneNotes } from './learning/annotations'
import { NoteAssist } from './learning/note-assist'
import { MistakeAssist } from './learning/mistake-assist'
import { Cards } from './learning/cards'
import { CardFlow } from './learning/card-flow'
import { ReviewSkills } from './learning/review-skills'
import { mistakes } from './learning/mistakes'
import { CardDrafts } from './learning/card-drafts'
import type { StudyWrite } from '../shared/study-home'
import type { SectionChange } from '../shared/learning-practice'
import { authorityLearningVariant } from './learning/harness-variant'
import { validPractice } from './learning/material-practice'
import { LearningMaterials } from './learning/materials'
import type { ExportMaterialBinding } from './learning/material-export'
import { assertOpenFormIntent,exportLearningFeedback, listFormFeedback,learningFormFeedback,retireOldFormFeedback,verifyLearningFeedback } from './learning/practice'
import { feedbackProgress } from './learning/feedback-progress'
import { encodeLearningEditBody,learningBlockInput,learningMaterialEdits } from './learning/presentation'
import type { LearningPublicationHost,PageCandidate,PublishedLearningPages } from './learning/publication'
import { StructuredHandouts,handoutOperation } from './learning/structured-handout'
import { answerValues,checkBundle,checkDraft,fieldSchema,getField,schemaCheck,setField } from './managed'
import { MaterialImports } from './material-imports'
import { ModelError,type ChatMessage } from './model/adapter'
import { correctionMessage } from './model/approval-correction'
import { approvalFormatFailure,approvalInput,approvalToolsDiagnostic,type ApprovalEvaluation } from './model/approval-input'
import approvalTemplate from './model/prompts/approval-v0.1.txt?raw'
import { ReadCursors } from './model/read-cursor'
import type { RequestLink } from './model/request-evidence'
import { captureExecutionScope } from './model/request-evidence'
import { rejectedTools } from './model/result-input'
import { ModelService,type ModelLease } from './model/service'
import { modelReadOptions } from './model/tool-input'
import { MontyCalls } from './monty/calls'
import { MONTY_ID,montyContract } from './monty/contract'
import { SkillPackages } from './skill-package'
import { manageSkills } from './skills/catalog'
import { PluginActions,type PluginActionContext } from './plugins/actions'
import { PluginCalls, type CallSource } from './plugins/calls'
import { PluginControl } from './plugins/control'
import { PluginDerivations } from './plugins/derivations'
import { PluginDirectory,pluginCapabilityId } from './plugins/directory'
import { PluginDrafts } from './plugins/drafts'
import { pluginEvidence,usablePluginResult } from './plugins/harness-result'
import { PluginProcesses,type PluginIdentity,type PluginInstanceEvent } from './plugins/process'
import { PluginQueries } from './plugins/queries'
import { PluginReceiptLookup, PluginReceiptProviders } from './plugins/receipt-provider'
import { readPluginBytes,readPluginResource } from './plugins/resource-reader'
import { RpcError } from './plugins/rpc'
import { PluginUploads } from './plugins/uploads'
import { ObjectQueries } from './queries'
import { RecoveryManager,ownDirectory } from './recovery'
import { ReplicaRetirement } from './replicas'
import { RequestQueue } from './request-queue'
import { ResourceCleanupManager } from './resource-cleanup'
import { digest,publishResourceFile,resourceBody,resourceValue } from './resources'
import type { ExportIssue } from './static-export'
import { RestoreJournal } from './restore-journal'
import { runActivity, runTimeline } from './run-activity'
import { ChapterState } from './runner/chapter-state'
import { applyContentOperations } from './runner/content-tree'
import { treeChapters } from './runner/tree-chapters'
import { captureConversation } from './runner/conversation'
import { activeThread,agentThreads,clearableHistory,currentConversationMessage,latestConversationMessages,learningSourceReference,replyVersions,threadMessageIds } from './runner/conversation-query'
import { historyError, ThreadContext } from './runner/thread-context'
import { validateManagedBundleInput } from './managed-bundle-input'
import { assertLearningPreflight,openBusinessDatabase,prepareBusinessDatabase,purgeRunnerTask } from './schema-upgrade'
import { boundedRecent,snapshotValue } from './snapshot-summary'
import { StorageLifecycle } from './storage-lifecycle'
import { canonical,replacementDraft } from './surface-transition'
import { TaskSync } from './sync'
import { bundleResources,imageUrl } from './view-resources'

const id = () => randomUUID()
const now = () => new Date().toISOString()
const json = JSON.stringify
function fail(code: string, message: string): never { throw new ContractError(code, message) }
type Row = Record<string, any>
type PluginHarnessSource = NonNullable<CallSource['harness']>
type SelectedExportAnswer = { binding: ExportAnswerBinding; input: ExportInput['answers'][number]; originalView?: { id: string; revision: number; history_id: string } }
type ExecutionActionContext = PluginActionContext | { id: string; signal: AbortSignal; valid(): void; identity?: never; owner?: never; authorize?(request: unknown): void }
type SurfaceWrite = Extract<ModelRequest, { type: 'write' }> & { input: Extract<Extract<ModelRequest, { type: 'write' }>['input'], { type: 'surface.update' }> }
type SurfaceOperation = SurfaceWrite['input']['operations'][number]
interface SurfacePublicationHooks {
  approvalOperations?: readonly ('content.delete' | 'content.move')[]
  contentScoped?: boolean
  resumeApproval?: boolean
  wait?<T>(phase: 'approval' | 'surface_host', pending: (waiting?: ToolWaitScope) => Promise<T>): Promise<T>
  assess?: (approval: string, signal: AbortSignal, waiting?: ToolWaitScope) => Promise<void>
  check(): void
  committing?(): void
  prepared(prepared: PreparedView[]): void
  committed(recordId: string, revision: number): unknown
}
type PreparedView = { op: Extract<SurfaceOperation, { type: 'view.create' | 'view.replace' | 'view.remove' }>; viewId: string; resourceId: string; stageId: string; hash: string; body: Buffer; bundle: Bundle; draft: Record<string, unknown>; hasLocalInput: boolean; answers: number; direct: import('./export-control').ExportResource[]; source?: BundleSource }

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

export class RuntimeStore {
  private clearPreview?: { preview_id:string; expires:number; epoch:string; digest:string }
  private threadContext?: ThreadContext
  private readCursors = new ReadCursors()
  private db!: Database.Database
  private owner: Database.Database
  private recovery!: RecoveryManager
  private journal!: RestoreJournal
  private exports!: ExportControl
  private exportReaders = new Map<string, { generation: ExportGeneration; cancelling: boolean }>()
  private exportChecks: ExportChecks
  private gc!: RestrictedGc
  private replicas!: ReplicaRetirement
  private resourceCleanup!: ResourceCleanupManager
  private materials!: MaterialImports
  private requests!: RequestQueue
  private plugins!: PluginControl
  private pluginDirectory!: PluginDirectory
  private pluginQueries!: PluginQueries
  private pluginProcesses!: PluginProcesses
  private readonly pluginReceiptProviders: PluginReceiptProviders
  private pluginReceipts!: PluginReceiptLookup
  private pluginCalls!: PluginCalls
  private monty!: MontyCalls
  private pluginActions!: PluginActions
  private pluginUploads!: PluginUploads
  private pluginDrafts!: PluginDrafts
  private derivations!: PluginDerivations
  private pluginInvocationSources = new Map<string, Pick<PluginActionContext, 'valid'>>()
  private stagedPluginAssessments = new Map<string, AbortController>()
  private learningPublicationSources = new Map<string, { task: string; valid(): void }>()
  private pluginIndependentCalls = new Map<string, { task: string; context: PluginActionContext; controller: AbortController }>()
  private pluginChildOwners = new Map<string, string>()
  epoch = id()
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private storage!: StorageLifecycle
  private queries: ObjectQueries
  private root: string
  private sync = new TaskSync()
  private syncFacts = new Map<string, { key: string; snapshot: Snapshot }>()
  private closed = false
  private closing = false
  private acceptWork(): void { if (this.closing || this.closed) fail('SHUTTING_DOWN', 'Host is shutting down; no new work is accepted') }
  private assertSubmissionEpoch(expected: string): void {
    if (expected !== this.epoch) fail('WORKSPACE_CHANGED', 'The workspace changed. Refresh it before sending or checking a submission.')
  }
  private learningHarness!: LearningHarnessRuntime
  private studyProgress!: StudyProgress
  private studyHome!: StudyHome
  private annotations!: Annotations
  private noteAssist = new NoteAssist()
  private mistakeAssist = new MistakeAssist()
  private cards!: Cards
  private cardFlow!: CardFlow
  private cardDrafts!: CardDrafts
  private handouts!: StructuredHandouts
  private learningPreflight = false
  private learningStorageReady = false
  private libraryJobs?: LibraryJobs
  private openLibraryJobs() {
    if (!this.learningStorageReady) return
    this.libraryJobs = new LibraryJobs(this.db, this.root, this.queries, () => this.recovery.assertWrite(), asset => {
      this.journal.assertResource(asset)
      try {
        const file = fileLstatSync(managedFile(this.root, 'resources', asset.storage_key))
        if (file.isFile() && file.nlink === 1 && file.size === asset.byte_length) return
      } catch {}
      fail('SOURCE_STALE','资料原件已不可用')
    }, this.models)
    this.libraryJobs.resume()
  }
  private get approvalMode(): 'manual' | 'assisted' { return this.approvalModel ? 'assisted' : 'manual' }
  private get approvalModel() { return this.models.approvalModel }
  private approvalWaiters = new Map<string, { resolve: () => void; timer: ReturnType<typeof setTimeout> }>()
  private surfaceWaiters = new Map<string, { taskId: string; runId: string | null; context?: ExecutionActionContext; request: SurfaceWrite; reset: boolean; expires: string; check(): void; resolve: (proceed: boolean | ContractError) => void; timer: ReturnType<typeof setTimeout> }>()
  private surfaceCompletions = new Map<string, { promise: Promise<void>; resolve(): void }>()
  constructor(directory: string, readonly models = new ModelService(), private features: RuntimeFeatures = runtimeFeatures({}), private exportRunner?: ExportRunner, private appRuntime?: string, checkRunner: CheckRunner = backgroundCheck) {
    this.pluginReceiptProviders = new PluginReceiptProviders(features.pluginReceiptProviders)
    this.exportChecks = new ExportChecks(checkRunner)
    this.root = directory
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const createEncoding = newTestIdentityEncoding(directory)
    this.owner = ownDirectory(directory)
    try {
    mkdirSync(join(directory, 'resources'), { recursive: true, mode: 0o700 }); assertDirectorySync(join(directory, 'resources'))
    this.plugins = new PluginControl(directory)
    if (this.plugins.error) fail('PLUGIN_CONTROL_INVALID', 'Plugin authority requires inspection; startup is closed')
    this.journal = new RestoreJournal(directory, createEncoding)
    this.journal.selected()
    this.exports = new ExportControl(directory, true, true, this.journal.identityEncoding)
    this.db = prepareBusinessDatabase(directory, this.journal, () => [], true)
    this.storage = new StorageLifecycle(this.db, this.root, this.epoch, (action, task) => this.storageOwner(action, task))
    const { pluginReceiptProviders: _hostOnly, ...businessFeatures } = this.features
    this.recovery = new RecoveryManager(this.db, this.root, () => this.executionBusy(), held => this.storage.pause(held), () => ({ models: this.models.recoverySettings(), approval: { mode: this.approvalMode, model_id: this.approvalModel }, features: businessFeatures }), this.journal, file => this.rebindDatabase(file), () => this.plugins.list(), () => this.pluginProcesses.stopForRebind(), db => assertHarnessRestoreReady(db, learningRestoreScope))
    this.gc = new RestrictedGc(this.root, () => this.db, () => this.journal.selected(), () => this.journal.retainedDatabases(), key => this.exports.protects(key) || this.journal.resourceRetired(key) || this.recovery.protects(key), () => this.recovery.retainedPointIds(), file => this.journal.retired(file), file => this.journal.released(file), this.journal.identityEncoding)
    this.resourceCleanup = new ResourceCleanupManager(this.root, () => this.db, this.journal, this.recovery, this.gc)
    this.replicas = new ReplicaRetirement(this.root, this.journal, this.recovery, (exclude?: string) => this.gc.assertDependencies(exclude))
    this.materials = new MaterialImports(this.db, this.root, this.epoch, this.storage, this.journal, (task, kind, data) => { this.record(task, kind, data) })
    if ((this.recovery.status() as Row).phase !== 'blocked') this.retirePreviousExecution()
    if ((this.recovery.status() as Row).phase !== 'blocked') this.storage.recover()
    if ((this.recovery.status() as Row).phase !== 'blocked') for (const taskId of this.journal.deleted()) this.db.prepare("UPDATE tasks SET state='deleting' WHERE id=?").run(taskId)
    if ((this.recovery.status() as Row).phase !== 'blocked') for (const task of this.db.prepare("SELECT id FROM tasks WHERE state='deleting'").all() as Row[]) { this.recovery.invalidateForDelete(task.id); this.purge(task.id) }
    this.initializeRequests()
    this.initializePlugins()
    this.recoverLearningRuns()
    if ((this.recovery.status() as Row).phase !== 'blocked' && !(this.storage.status() as Row).maintenance_error) this.journal.markStartupVerified(this.db)
    this.queries = new ObjectQueries(this.db, row => ({ id: row.id, revision: row.revision, state_revision: row.state_revision, bundle: this.bundle(row.bundle_resource_id), draft: JSON.parse(row.draft_json) }), objectId => {
      const definitions: Record<string, unknown> = { task_data: { create: coreSchema.$defs.data_value, replace: coreSchema.$defs.write.oneOf[2], remove: coreSchema.$defs.write.oneOf[3], references: 'Same-task resource IDs without revision or task_data IDs with exact expected_revision. No automatic following or recursive expansion. All incoming business references, including stale/self references, block removal; explicitly unlink first. Removal always needs an independent approval.' }, surface: { create: coreSchema.$defs.bundle, update: coreSchema.$defs.write.oneOf[0], state_transition: coreSchema.$defs.state_transition, bundle_input: 'Inline bundle or same-task immutable application/json/application/vnd.pliuna.bundle+json resource; original capacity and full managed validation apply. Resource source is rechecked at commit; approvals bind original request plus resolved content and exact source fingerprint.', personal_export: 'New answer/feedback/mixed_personal export fragments require personal_binding version:1 with an existing same-task answer_id and its exact original view_history_id. Do not bind draft input as an answer.' }, view: coreSchema.$defs.bundle, view_history: { readonly: true, evidence: 'Immutable declared task_data revisions, direct immutable resources only; no recursive following. Saved evidence is not verified truth.', max_sources: defaults.evidence.max_sources, snapshot_bytes: defaults.evidence.snapshot_bytes }, resource: { create: coreSchema.$defs.write.oneOf[4], immutable: true, inline_bytes: defaults.resource.inline_bytes, references: 'task_data may reference same-task immutable resource IDs; no expected_revision on resource targets' } }
      if (!['task', 'surface', 'view', 'view_history', 'task_data', 'answer', 'message', 'event', 'run', 'action', 'approval', 'call', 'resource'].includes(objectId)) return undefined
      return { id: objectId, contract: definitions[objectId] ?? { readonly: true }, enabled: ['surface.update:view.create', ...(this.features.viewReplacement ? ['surface.update:view.replace', 'surface.update:view.remove', 'surface.update:layout.set'] : []), 'task_data.create', 'task_data.replace', 'task_data.remove', 'resource.create', 'surface.update:snapshot_sources'], disabled: [...(!this.monty.available ? ['Monty'] : []), 'scripts', ...(!this.features.viewReplacement ? ['surface.update:view.replace', 'surface.update:view.remove', 'surface.update:layout.set'] : [])] }
    }, row => { this.journal.assertResource(row); return resourceValue(this.root, row as Parameters<typeof resourceValue>[1]) }, row => historyValue(this.db, this.root, row), (row, offset) => this.materials.readText(row, offset), this.root, row => this.journal.assertResource(row), (task, resource) => this.derivations.navigation(task, resource), (task, resource) => this.derivations.fromInput(task, resource), (task, row) => this.checkViewExport(task, row))
    if ((this.recovery.status() as Row).phase !== 'blocked') this.openLibraryJobs()
    } catch (error) { this.exports?.close(); this.gc?.close(); this.storage?.close(); this.recovery?.close(); this.journal?.close(); this.pluginUploads?.close(); this.pluginActions?.close(); this.pluginCalls?.close(); this.pluginProcesses?.close(); this.plugins?.close(); if (this.db?.open) this.db.close(); this.owner.close(); throw error }
  }
  private retirePreviousExecution(): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE runs SET state=COALESCE(intended_terminal,'interrupted'), primary_reason=COALESCE(primary_reason,'runtime_restart'), commit_valid=0,ended_at=? WHERE state IN ('running','waiting')").run(now())
      this.db.prepare(`UPDATE calls SET state='ended',commit_valid=0,execution=COALESCE(execution,CASE WHEN dispatch='not_sent'
        AND json_extract(limits_json,'$.dispatch_claim') IS NOT 1
        AND NOT (json_extract(limits_json,'$.dispatch_guard') IS NOT 1 AND json_extract(limits_json,'$.staged_approval') IS 1 AND state='executing') THEN 'not_executed' ELSE 'unknown' END),ended_at=?
        WHERE state!='ended' AND NOT (json_extract(limits_json,'$.staged_approval') IS 1 AND state='waiting' AND wait_reason='approval' AND dispatch='not_sent'
        AND EXISTS(SELECT 1 FROM actions a JOIN approvals p ON p.action_id=a.id WHERE a.call_id=calls.id AND a.state='waiting'
          AND a.commit_valid=1 AND p.validity='valid' AND p.decision IN ('pending','approve') AND p.expires_at>?
          AND EXISTS(SELECT 1 FROM harness_runs h WHERE ${currentLearningRunSql('h')} AND h.task_id=a.task_id AND h.id=json_extract(a.source_json,'$.harness.run_id'))))`).run(now(), now())
      this.db.prepare("UPDATE actions SET state='ended',result=COALESCE(result,CASE WHEN state IN ('registered','waiting') AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.id=actions.call_id AND (c.dispatch!='not_sent' OR c.execution='unknown')) THEN 'not_executed' ELSE 'unknown' END),commit_valid=0,ended_at=? WHERE state!='ended' AND NOT EXISTS(SELECT 1 FROM calls c WHERE c.id=actions.call_id AND c.state='waiting' AND json_extract(c.limits_json,'$.staged_approval') IS 1)").run(now())
      this.db.prepare("UPDATE approvals SET validity='revoked' WHERE validity='valid' AND NOT EXISTS(SELECT 1 FROM actions a JOIN calls c ON c.id=a.call_id WHERE a.id=approvals.action_id AND c.state='waiting' AND json_extract(c.limits_json,'$.staged_approval') IS 1)").run()
      this.db.prepare(`UPDATE requests SET state='cancelled',input_json=json_set(input_json,'$.code','HARNESS_PROTOCOL_RETIRED') WHERE state IN ('queued','confirmation_required') AND NOT EXISTS (SELECT 1 FROM harness_runs h WHERE h.request_id=requests.id AND h.task_id=requests.task_id AND ${currentLearningRunSql('h')})`).run()
      this.db.prepare("UPDATE tasks SET state='stopped' WHERE state='stopping'").run()
    })()
  }
  private recoverLearningRuns(): void {
    if (this.learningStorageReady) {
      retireOldFormFeedback(this.db, this.learningHarness.kernel)
      this.learningHarness.kernel.restore(this.epoch, ['approval'], authorityLearningVariant.identity,
        (run, workId, operation, tool) => this.learningHarness.observeRetiredDelegatedEffect(run, workId, operation, tool))
      this.requests.reconcileClarifications()
      this.restoreStagedPluginApprovals()
      this.learningHarness.wakeInputWaits()
      this.learningHarness.resumeHostToolWaits()
    }
  }
  private initializePlugins(): void {
    this.derivations = new PluginDerivations(this.db, this.root)
    this.derivations.validateStored()
    this.pluginDrafts = new PluginDrafts(defaults.approval.ttl_ms, (identity, task) => this.qualifyPlugin(identity, task))
    this.monty = new MontyCalls(this.db,this.storage,(task,run)=>{this.qualify(task,run)},(task,refs)=>this.validateDataReferences(task,refs),(task,kind,value)=>this.record(task,kind,value),this.appRuntime ?? process.execPath,!!this.features.monty)
    this.pluginDirectory = new PluginDirectory(this.root, this.plugins, this.monty.available ? {id:MONTY_ID,description:montyContract.description,contract:montyContract} : undefined)
    this.pluginQueries = new PluginQueries(this.pluginDirectory)
    this.pluginProcesses = new PluginProcesses(this.root, async (copy, task) => {
      this.acceptWork()
      this.task(task)
      if (!this.plugins.available(task, copy.digest)) fail('PLUGIN_DISABLED', 'Plugin is not currently enabled for this task')
      await this.plugins.executable(copy.digest)
    }, (identity, method, params) => this.pluginCallback(identity, method, params), () => { if (!this.closed) { this.pluginActions?.check(); this.pluginUploads?.check(); for (const pending of this.pluginIndependentCalls.values()) { try { pending.context.valid() } catch { pending.controller.abort() } }; this.settlePluginCleanup() } }, this.appRuntime, event => this.pluginInstanceEvent(event))
    this.pluginReceipts = new PluginReceiptLookup(this.pluginReceiptProviders, this.pluginProcesses)
    this.pluginActions = new PluginActions(this.db, this.epoch, (identity, task) => this.qualifyPlugin(identity, task), (task, raw, context) => this.executePluginAction(task, raw, context), (identity, action, status) => this.pluginProcesses.changed(identity, action, status), identity => identity.call_id ? this.pluginCalls.source(identity.call_id)?.source : undefined)
    this.pluginUploads = new PluginUploads(this.db, this.root, this.epoch, this.storage, (identity, task, call) => {
      this.qualifyPlugin({ ...identity, call_id: call }, task)
      if (identity.call_id !== call) fail('PLUGIN_UPLOAD_SOURCE_INVALID', 'Upload must belong to the active call on this connection')
      const source = this.pluginCalls.source(call), row = this.db.prepare('SELECT commit_valid,state FROM calls WHERE id=?').get(call) as Row | undefined
      if (!source || source.digest !== identity.digest || !row?.commit_valid || !['executing', 'finalizing'].includes(row.state)) fail('PLUGIN_UPLOAD_SOURCE_INVALID', 'Call is no longer executable')
    }, resource => this.journal.assertResource({ id: resource, storage_key: resource }), (identity, task) => this.qualifyPlugin(identity, task))
    this.pluginCalls = new PluginCalls(this.db, this.epoch, this.plugins, this.pluginDirectory, this.pluginProcesses, (task, references) => this.validateDataReferences(task, references as any), (task, kind, data) => { this.record(task, kind, data) }, call => this.pluginUploads.commit(call), (call, success) => { this.pluginUploads.settled(call, success); this.pluginActions.check() }, (task, call, instance, digest, global, bytes) => this.pluginUploads.receiveResult({ instance_id: instance, digest, task_id: global ? null : task, call_id: call }, task, call, bytes), this.derivations)
  }
  private qualifyPlugin(identity: PluginIdentity, task: string): void {
    this.acceptWork()
    this.recovery.assertWrite()
    if (this.closed || !this.pluginProcesses.live(identity) || (identity.task_id !== null && identity.task_id !== task) || !this.plugins.available(task, identity.digest) || this.task(task).state !== 'active') fail('PLUGIN_SOURCE_INVALID', 'Plugin connection, scope or task is no longer valid')
    if (identity.call_id) {
      const source = this.pluginCalls.source(identity.call_id)
      if (!source || source.instance !== identity.instance_id || source.task !== task || source.controller.signal.aborted) fail('PLUGIN_SOURCE_INVALID', 'Parent call ended; late actions are rejected')
      source.source.valid()
    }
  }
  private executePluginAction(task: string, raw: unknown, context: PluginActionContext): Promise<unknown> {
    context.valid()
    const request = validateModel({ type: 'write', input: raw })
    context.authorize?.(request)
    if (request.type !== 'write') fail('INVALID_REQUEST', 'Mutation required')
    if (request.input.type === 'task_data.create' || request.input.type === 'task_data.replace' || request.input.type === 'task_data.remove') return this.dataWrite(task, null, request.input, context.signal, context)
    if (request.input.type === 'resource.create') return Promise.resolve(this.resourceCreate(task, null, request.input, context))
    if (request.input.type === 'surface.update') {
      const surface = request as SurfaceWrite
      if (surface.input.operations.some(op => op.type !== 'view.create')) return this.replaceSurface(task, null, surface, context.signal, context)
      return Promise.resolve(this.publish(task, null, request, context))
    }
    return Promise.reject(new ContractError('PLUGIN_ACTION_UNSUPPORTED', 'Mutation unsupported'))
  }
  private sourceValid(task: string, run: string | null, context?: ExecutionActionContext): void {
    if (context) context.valid()
    else if (run) this.qualify(task, run)
    else fail('SOURCE_INVALID', 'No live execution source')
  }
  private actionState(runId: string | null, state: 'running' | 'waiting', reason?: string, context?: ExecutionActionContext): void {
    context?.valid()
    if (runId) this.db.prepare('UPDATE runs SET state=?,wait_reason=? WHERE id=? AND commit_valid=1').run(state, reason ?? null, runId)
  }
  private restoreActionState(runId: string | null, context?: ExecutionActionContext): void {
    if (this.closed || runId === null) return
    try { this.actionState(runId, 'running', undefined, context) } catch (error) {
      if (!context?.owner || !(error instanceof ContractError)) throw error
    }
  }
  private pluginCallback(identity: { instance_id: string; digest: string; task_id: string | null; call_id: string | null }, method: string, params: Record<string, unknown>): unknown {
    if (!this.pluginProcesses.live(identity)) fail('PLUGIN_SOURCE_INVALID', 'Connection is no longer valid')
    const schemas: Record<string, string> = { 'host.describe': 'plugin_host_describe', 'objects.list': 'plugin_objects_list', 'objects.read': 'plugin_objects_read', 'resources.read_bytes': 'plugin_resource_bytes', 'materials.derive': 'plugin_derivation', 'tools.call': 'plugin_tools_call', 'tools.get': 'plugin_call_selector', 'tools.cancel': 'plugin_call_selector', 'actions.submit': 'plugin_actions_submit', 'actions.get': 'plugin_action_selector', 'surface.stage': 'plugin_surface_stage', 'execution.wait': 'plugin_execution_wait', 'upload.begin': 'upload_begin', 'upload.chunk': 'upload_chunk', 'upload.finish': 'plugin_upload_selector', 'upload.abort': 'plugin_upload_selector' }
    if (!schemas[method]) throw new RpcError(-32601, 'Plugin method is not enabled')
    try { assertContract(schemas[method]!, params) } catch { throw new RpcError(-32602, 'Parameters do not match the declared method schema') }
    const task = params.task_id
    const allowed = (target: unknown): string => {
      if (typeof target !== 'string' || (identity.task_id !== null && identity.task_id !== target) || !this.plugins.available(target, identity.digest)) fail('PLUGIN_SCOPE_DENIED', 'Connection cannot access this task')
      if (identity.call_id) { const source = this.pluginCalls.source(identity.call_id); if (!source || source.task !== target || source.instance !== identity.instance_id || source.controller.signal.aborted) fail('PLUGIN_SCOPE_DENIED', 'A tool service connection is bound to its current call task'); source.source.valid() }
      this.task(target as string); return target as string
    }
    if (method === 'host.describe') {
      if (Object.keys(params).join(',') !== 'protocol_version' || params.protocol_version !== '0.1') throw new RpcError(-32602, 'Unsupported protocol or params')
      return { protocol_version: '0.1', access_level: identity.task_id === null ? 'global' : 'task', profiles: ['managed-v1'], limits_version: defaults.version, quotas: defaults.transport }
    }
    if (method === 'objects.list' || method === 'objects.read') {
      if (Object.keys(params).sort().join(',') !== 'input,task_id') throw new RpcError(-32602, 'Invalid query params')
      const target = allowed(task), query = validateModel({ type: method === 'objects.list' ? 'list' : 'read', input: params.input })
      if (query.type !== 'list' && query.type !== 'read') throw new RpcError(-32602, 'Invalid query')
      const source = identity.call_id ? this.pluginCalls.source(identity.call_id)?.source : undefined
      source?.authorize?.(query)
      return Promise.resolve(this.query(target, query, source?.owner?.attempt_id ?? 'plugin:' + identity.instance_id)).then(result => { if (!this.pluginProcesses.live(identity)) fail('PLUGIN_SOURCE_INVALID', 'Connection ended during query'); allowed(target); source?.authorize?.(query); return result })
    }
    if (method === 'resources.read_bytes' || method === 'materials.derive') {
      const target = allowed(task)
      if (!identity.call_id) fail('PLUGIN_SOURCE_INVALID', 'Binary reads and derivation require a live Call')
      const call = identity.call_id!
      const source = this.pluginCalls.source(call)?.source
      if (source?.authorize) {
        if (method === 'materials.derive') {
          const row = this.one('SELECT capability_id FROM calls WHERE task_id=? AND id=?', target, call)
          if (!source.harness || this.plugins.get(identity.digest).manifest.id !== 'pliuna.pdf-text' || row.capability_id !== pluginCapabilityId(identity.digest, 'extract'))
            fail('WORKER_CAPABILITY_DENIED', 'The call does not grant PDF material derivation')
        }
        source.authorize(validateModel({ type: 'read', input: { target: { kind: 'resource', id: method === 'materials.derive' ? params.input_resource_id : params.resource_id } } }))
      }
      const valid = () => {
        allowed(target); this.qualifyPlugin(identity, target)
        const row = this.db.prepare('SELECT state,commit_valid FROM calls WHERE id=?').get(call) as Row | undefined
        if (!row?.commit_valid || row.state !== 'executing') fail('PLUGIN_SOURCE_INVALID', 'Call is no longer accepting material work')
      }
      valid()
      if (method === 'materials.derive') return this.derivations.propose(call, params)
      const database = this.db, epoch = this.epoch
      const readResource = database.prepare(workspaceResourceRowSql)
      const resource = readResource.get(target, params.resource_id) as Row | undefined
      if (!resource) return fail('NOT_FOUND', 'Resource is not available in this task')
      const check = () => {
        if (this.db !== database || this.epoch !== epoch) fail('PLUGIN_SOURCE_INVALID', 'Runtime changed during binary read')
        valid(); this.journal.assertResource(resource)
        const current = readResource.get(target, resource.id)
        if (!current || json(current) !== json(resource)) fail('PLUGIN_SOURCE_INVALID', 'Resource association changed during read')
      }
      return readPluginBytes(this.root, resource as any, params.offset as number, params.length as number, check).then(result => { check(); this.derivations.read(call, resource); return result })
    }
    if (method === 'execution.wait') {
      if (Object.keys(params).join(',') !== 'waiting' || typeof params.waiting !== 'boolean' || !identity.call_id) throw new RpcError(-32602, 'A live call and waiting flag are required')
      const call = this.pluginCalls.source(identity.call_id)
      if (!call || call.instance !== identity.instance_id) fail('PLUGIN_SOURCE_INVALID', 'Call connection changed')
      const pending = this.db.prepare("SELECT p.id FROM approvals p JOIN actions a ON a.id=p.action_id LEFT JOIN calls c ON c.id=a.call_id WHERE p.decision='pending' AND p.validity='valid' AND p.expires_at>? AND a.state='waiting' AND (a.call_id=? OR c.parent_call_id=?) LIMIT 1").get(now(), identity.call_id, identity.call_id)
      if (params.waiting && !pending) fail('PLUGIN_WAIT_INVALID', 'No current related approval is pending')
      this.pluginProcesses.waiting(identity.call_id, params.waiting)
      this.db.prepare('UPDATE calls SET wait_reason=? WHERE id=?').run(params.waiting ? 'plugin_approval' : null, identity.call_id)
      return { waiting: params.waiting, wall_clock_continues: true }
    }
    if (identity.call_id && (method === 'actions.submit' || method === 'surface.stage' || method === 'tools.call' || method.startsWith('upload.'))) {
      const call = this.db.prepare('SELECT wait_reason FROM calls WHERE id=?').get(identity.call_id) as Row | undefined
      if (call?.wait_reason === 'plugin_approval' || call?.wait_reason === 'result_storage') fail('PLUGIN_SOURCE_WAITING', 'Exit validated waiting or finalization before submitting business work')
    }
    if (identity.call_id && this.pluginCalls.source(identity.call_id)?.source.harness && (method.startsWith('tools.') || method === 'actions.get'))
      fail('HARNESS_SCOPE_DENIED', 'This invocation cannot inherit other calls or actions')
    if (method.startsWith('tools.')) return this.pluginToolCallback(identity, method, params)
    if (method.startsWith('upload.')) return this.pluginUploads.handle(identity, method, params)
    if (method === 'surface.stage') {
      if (Object.keys(params).sort().join(',') !== 'mutation,task_id') throw new RpcError(-32602, 'Invalid Surface draft params')
      const target = allowed(task), request = validateModel({ type: 'write', input: params.mutation })
      if (request.type !== 'write' || request.input.type !== 'surface.update') throw new RpcError(-32602, 'Surface mutation required')
      const source = identity.call_id ? this.pluginCalls.source(identity.call_id)?.source : undefined
      source?.authorize?.(request)
      if (request.input.operations.some(op => op.type !== 'view.create') && !this.features.viewReplacement) fail('CAPABILITY_DISABLED', 'View replacement remains disabled')
      const context: PluginActionContext = { id: '', identity, signal: new AbortController().signal, ...(source?.owner ? { owner: source.owner } : {}), ...(source?.authorize ? { authorize: source.authorize } : {}), valid: () => { this.qualifyPlugin(identity, target); source?.authorize?.(request) } }
      return this.pluginDrafts.stage(identity, target, request.input, () => {
        const prepared = this.inspectReplacement(target, null, request.input as SurfaceWrite['input'], context)
        captureEvidence(this.db, this.root, target, request.input.type === 'surface.update' ? request.input.snapshot_sources : undefined)
        return () => { for (const p of prepared) if (p.source && p.op.type !== 'view.remove') { const current = loadBundleSource(this.db, this.root, target, p.op.bundle, resource => this.journal.assertResource(resource)); if (json(current.source) !== json(p.source) || json(current.bundle) !== json(p.bundle)) fail('RESOURCE_CHANGED', 'Bundle source changed since staging; stage a new draft') } }
      })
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
          const source = identity.call_id ? this.pluginCalls.source(identity.call_id)?.source : undefined
          if (source?.authorize) fail('WORKER_CAPABILITY_DENIED', 'Worker profile does not grant this host operation')
          const { type: _, ...declaration } = action; return this.pluginUploads.register(identity, allowed(task), declaration)
        }
        if (!action || Object.keys(action).sort().join(',') !== 'draft_id,type' || action.type !== 'surface.commit' || typeof action.draft_id !== 'string') throw new RpcError(-32602, 'Immutable Surface draft selector required')
        const target = allowed(task)
        const draft = action.draft_id
        return this.pluginDrafts.submit(identity, target, draft, (value, check) => this.pluginActions.submit(identity, target, value, check))
      }
      if (Object.keys(params).sort().join(',') !== 'mutation,task_id') throw new RpcError(-32602, 'Invalid action params')
      const target = allowed(task), request = validateModel({ type: 'write', input: params.mutation })
      if (request.type !== 'write') throw new RpcError(-32602, 'Mutation required')
      if (request.input.type === 'surface.update') throw new RpcError(-32602, 'Surface changes require surface.stage followed by a surface.commit action')
      this.qualifyPlugin(identity, target)
      return this.pluginActions.submit(identity, target, request.input)
    }
    if (method === 'actions.get') {
      if (Object.keys(params).join(',') !== 'action_id' || typeof params.action_id !== 'string') throw new RpcError(-32602, 'Invalid action selector')
      return this.pluginActions.get(identity, params.action_id)
    }
    throw new RpcError(-32601, 'Plugin method is not enabled')
  }
  private submitPluginInvocation(identity: PluginIdentity, task: string, input: Extract<ModelRequest, { type: 'call' }>['input']): unknown {
    this.qualifyPlugin(identity, task)
    if (this.pluginIndependentCalls.size >= 100 || [...this.pluginIndependentCalls.values()].filter(p => p.context.identity.instance_id === identity.instance_id).length >= 20) fail('PLUGIN_ACTION_LIMIT', 'Too many independent invocations')
    const action = id(), controller = new AbortController()
    const valid = () => { if (controller.signal.aborted || this.closed) fail('PLUGIN_SOURCE_INVALID', 'Independent invocation ended'); this.qualifyPlugin(identity, task) }
    const context: PluginActionContext = { id: action, identity, signal: controller.signal, valid }
    this.db.prepare("INSERT INTO actions (id,task_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,'invocation','registered',?,?,1,?)").run(action, task, json({ type: 'plugin', instance_id: identity.instance_id, package_digest: identity.digest, epoch: this.epoch }), json(input), now())
    this.pluginIndependentCalls.set(action, { task, context, controller })
    setImmediate(() => {
      if (this.closed) return
      void this.pluginCalls.call(task, input.capability, input.arguments, input.references, {
        run_id: null, action_id: action, instance_id: identity.instance_id, chain: [], signal: controller.signal, valid,
        approve: async (owner, request, signal) => {
          this.pluginInvocationSources.set(owner, context)
          try { await this.awaitApproval(task, null, owner, request, signal, 'plugin-invoke-v1', context) }
          finally { this.pluginInvocationSources.delete(owner) }
        },
        checkApproval: (owner, request) => this.checkApproval(owner, request, task, null, 'plugin-invoke-v1')
      }, call => { if (this.pluginChildOwners.size >= 1000) this.pluginChildOwners.delete(this.pluginChildOwners.keys().next().value!); this.pluginChildOwners.set(call, identity.instance_id) }).catch(error => {
        if (!this.closed) this.db.prepare("UPDATE actions SET state='ended',result='not_executed',commit_valid=0,result_json=?,ended_at=? WHERE id=? AND state!='ended'").run(json({ code: error instanceof ContractError ? error.code : 'PLUGIN_CALL_FAILED',
          ...(error instanceof ToolOutcomeError ? { message: error.message, suggestion: error.suggestion, details: error.details } : {}) }), now(), action)
      }).finally(() => {
        controller.abort(); this.pluginIndependentCalls.delete(action)
        if (!this.closed) { const row = this.one('SELECT result FROM actions WHERE id=?', action); this.pluginProcesses.changed(identity, action, row.result ?? 'unknown') }
      })
    })
    return { action_id: action, status: 'registered' }
  }
  private pluginToolCallback(identity: PluginIdentity, method: string, params: Record<string, unknown>): unknown {
    if (method === 'tools.get' || method === 'tools.cancel') {
      if (Object.keys(params).join(',') !== 'call_id' || typeof params.call_id !== 'string' || this.pluginChildOwners.get(params.call_id) !== identity.instance_id || !this.pluginProcesses.live(identity)) throw new RpcError(-32602, 'Call does not belong to this connection')
      const unavailable = (): never => { throw new RpcError(-32602, 'Call does not belong to this connection') }
      const row = this.db.prepare('SELECT task_id,parent_call_id,limits_json FROM calls WHERE id=?').get(params.call_id) as Row | undefined
      if (!row || identity.task_id !== null && identity.task_id !== row.task_id) return unavailable()
      const source = identity.call_id ? this.pluginCalls.source(identity.call_id) : undefined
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
      if (method === 'tools.cancel') this.pluginCalls.cancel(params.call_id)
      return this.pluginCalls.status(params.call_id)
    }
    if (method !== 'tools.call') throw new RpcError(-32601, 'Unknown tool method')
    if (Object.keys(params).sort().join(',') !== 'arguments,capability,references,task_id' || typeof params.task_id !== 'string') throw new RpcError(-32602, 'Invalid call parameters')
    const request = validateModel({ type: 'call', input: { capability: params.capability, arguments: params.arguments, references: params.references } })
    if (request.type !== 'call') throw new RpcError(-32602, 'Call required')
    const task = params.task_id
    this.qualifyPlugin(identity, task)
    if (!identity.call_id) throw new RpcError(-32602, 'Nested tool call requires a live parent; independent invocation must be an action')
    const parent = this.pluginCalls.source(identity.call_id)
    if (!parent || parent.instance !== identity.instance_id || parent.task !== task) fail('PLUGIN_SOURCE_INVALID', 'Parent call unavailable')
    const active = parent!
    const valid = () => {
      this.qualifyPlugin(identity, task)
      const row = this.db.prepare('SELECT state,commit_valid FROM calls WHERE id=?').get(identity.call_id!) as Row | undefined
      if (!row?.commit_valid || row.state === 'ended' || active.controller.signal.aborted) fail('PLUGIN_SOURCE_INVALID', 'Parent call ended or was cancelled')
    }
    return new Promise((resolve, reject) => {
      void this.pluginCalls.call(task, request.input.capability, request.input.arguments, request.input.references, {
        run_id: active.source.run_id, parent_call_id: identity.call_id!, instance_id: identity.instance_id, chain: active.source.chain, signal: active.controller.signal, valid, ...(active.source.owner ? { owner: active.source.owner } : {}), ...(active.source.authorize ? { authorize: active.source.authorize } : {}),
        approve: async (action, input, signal) => {
          const context: PluginActionContext = { id: action, identity, signal, valid, ...(active.source.owner ? { owner: active.source.owner } : {}), ...(active.source.authorize ? { authorize: active.source.authorize } : {}) }
          this.pluginInvocationSources.set(action, context)
          try { await this.awaitApproval(task, active.source.run_id, action, input, signal, 'plugin-invoke-v1', context) }
          finally { this.pluginInvocationSources.delete(action) }
        },
        checkApproval: (action, input) => this.checkApproval(action, input, task, active.source.run_id, 'plugin-invoke-v1')
      }, call => { if (this.pluginChildOwners.size >= 1000) this.pluginChildOwners.delete(this.pluginChildOwners.keys().next().value!); this.pluginChildOwners.set(call, identity.instance_id); resolve({ call_id: call, status: 'registered' }) }).then(result => {
        // Results stay on the durable Call and are retrieved by ID; no tool is re-executed for delivery.
        if (!this.closed) this.pluginProcesses.changed(identity, String((result as Row).operation_id), 'call_ended')
      }, reject)
    })
  }
  private async pluginConfiguration(raw: unknown, signal?: AbortSignal): Promise<unknown> {
    this.acceptWork()
    assertContract<import('../shared/contracts.generated').HostPluginRequest>('host_plugin_request', raw)
    const request = raw
    const idle = (task: string | null): void => {
      this.recovery.assertWrite()
      if (task === null ? this.executionBusy() : this.pluginProcesses.cleaning(task) || this.db.prepare("SELECT id FROM runs WHERE task_id=? AND state IN ('running','waiting') UNION ALL SELECT id FROM actions WHERE task_id=? AND state!='ended' UNION ALL SELECT id FROM calls WHERE task_id=? AND state!='ended' LIMIT 1").get(task, task, task)) fail('PLUGIN_CONFIGURATION_BUSY', 'Wait for related executions and approvals before changing plugins')
    }
    if (request.type === 'plugin.list') { this.task(request.task_id); const page = this.pluginDirectory.list(request.task_id, request.before) as Row; return { ...page, items: page.items.map((p: Row) => ({ ...p, instances: this.pluginProcesses.status(request.task_id, p.digest), unsupported: this.plugins.unsupported(p.digest) })) } }
    if (request.type === 'plugin.content') { this.task(request.task_id); return this.pluginDirectory.content(request.task_id, request.digest, request.contribution_id, request.offset) }
    if (request.type === 'plugin.plan') { this.task(request.task_id); return this.plugins.plan(request.task_id, request.digest, request.choices) }
    if (request.type === 'plugin.operation.status') return this.lookupPluginReceipt(request.task_id, request.operation_id, () => {}, () => {
      const status = this.pluginCalls.status(request.operation_id) as Row
      return status.result ?? { operation_id: request.operation_id, state: status.state, execution: status.execution, dispatch: status.dispatch, delivery: status.delivery }
    }, signal)
    if (request.type !== 'plugin.disable' && request.type !== 'plugin.revoke') this.recovery.assertWrite()
    switch (request.type) {
      case 'plugin.internal.install': idle(null); { const copy = await this.plugins.install(request.source); this.requests.invalidateConfiguration(); return { digest: copy.digest, manifest: copy.manifest } }
      case 'plugin.trust': await this.plugins.grant(request.digest, { local_code: request.confirm_local_code, cross_task: request.confirm_cross_task }); break
      case 'plugin.enable': this.task(request.task_id); await this.plugins.enable(request.task_id, request.digest, request.choices ?? [], request.fingerprint, request.confirm_cross_task, idle); break
      case 'plugin.workflow': this.task(request.task_id); this.plugins.selectWorkflow(request.task_id, request.selection, idle); break
      case 'plugin.disable': this.plugins.disable(request.digest, request.task_id); this.settleUnavailableStagedPluginApprovals(); this.pluginDrafts.revoke(request.digest); for (const pending of this.pluginIndependentCalls.values()) { try { pending.context.valid() } catch { pending.controller.abort() } }; this.pluginCalls.revoke(); this.pluginActions.check(); this.pluginUploads.check(); this.pluginProcesses.revoke(request.digest, request.task_id); this.pluginProcesses.reconcile((task, digest) => this.plugins.available(task, digest)); break
      case 'plugin.revoke': this.plugins.revoke(request.digest); this.settleUnavailableStagedPluginApprovals(); this.pluginDrafts.revoke(request.digest); for (const pending of this.pluginIndependentCalls.values()) { try { pending.context.valid() } catch { pending.controller.abort() } }; this.pluginCalls.revoke(); this.pluginActions.check(); this.pluginUploads.check(); this.pluginProcesses.revoke(request.digest); this.pluginProcesses.reconcile((task, digest) => this.plugins.available(task, digest)); break
      default: fail('PLUGIN_HOST_ONLY', 'Select a plugin directory through the native host picker')
    }
    this.requests.invalidateConfiguration(); return { updated: true }
  }
  private initializeRequests(): void {
    this.learningStorageReady = false
    if ((this.recovery.status() as Row).phase !== 'blocked') {
      try { assertLearningPreflight(this.db); this.learningStorageReady = true }
      catch (error) { if (!(error instanceof ContractError && error.code === 'LEARNING_DB_PREFLIGHT')) throw error }
    }
    this.learningPreflight = this.learningStorageReady
    this.handouts = new StructuredHandouts(this.db, resource => this.bundle(resource),
      (intent, callbacks) => this.publishHandoutChange(intent, callbacks), (task, payload) => { this.record(task, 'content.read.metrics', payload) })
    const materials = new LearningMaterials(this.db, this.root, row => this.journal.assertResource(row), (task, pdf, output) => this.derivations.pdfIndex(task, pdf, output))
    const publication: LearningPublicationHost = {
      check: (task, bundle) => { checkPersonalBindings(this.db, task, bundle, true); this.checkedBundle(task, bundle, 'learning-preflight') },
      read: resource => this.bundle(resource),
      publish: (run, operation, expected, pages, recheck, confirm, signal, direct) => this.publishLearningPages(run, operation, expected, pages, recheck, confirm, signal, direct),
    }
    const threadContext = this.threadContext = new ThreadContext(this.db, this.journal.workspaceIdentity(), this.features.contextPolicy ?? 'continuous')
    this.learningHarness = new LearningHarnessRuntime(this.db, this.models, (task, kind, payload) => this.record(task, kind, payload),
      (run, materials, materialWrite, delegated) => [...this.learningContentTools(run, materialWrite, delegated), ...(!delegated ? [...this.learningPluginTools(run, materials), ...this.learningMontyTools(run)] : [])],
      materials, publication, this.features.prepareLearningHelp !== false, threadContext)
    this.learningHarness.registerContentAdapter(this.handouts.service)
    this.studyProgress = this.learningHarness.studyProgress
    this.studyHome = new StudyHome(this.db, this.studyProgress, this.epoch, this.journal.workspaceIdentity(),
      (scope, now) => this.cardFlow.status(scope, now).learnable)
    this.annotations = new Annotations(this.db, this.learningHarness)
    this.cards = new Cards(this.db, () => this.studyHome.preferences(), this.features.cardFlowReadOnly)
    this.cardFlow = new CardFlow(this.db, this.cards, () => this.studyHome.preferences())
    this.learningHarness.reviewSkills = new ReviewSkills(this.db, this.learningHarness, this.cards, this.annotations, this.studyHome, () => this.libraryJobs,
      { workspace_generation: this.journal.workspaceIdentity(), expected_epoch: this.epoch }, write => {
        if (!this.learningStorageReady) fail('NOT_AVAILABLE', '学习数据暂不可用')
        if (write) { this.acceptWork(); this.recovery.assertWrite() }
      })
    this.cardDrafts = new CardDrafts(this.db, this.models, this.learningHarness, this.studyProgress, this.epoch, () => ({ mode: this.approvalMode,
      model: this.approvalModel, revision: (this.models.list() as Row[]).find(item => item.id === this.approvalModel)?.revision }),
      (task, id) => this.queries.messageText(task, id).text, () => { this.acceptWork(); this.recovery.assertWrite() })
    this.learningHarness.hostWaitTool = (run, materials, name) => this.learningPluginTools(run, materials).find(tool => tool.definition.function.name === name && tool.hostWait)
    if (this.learningStorageReady) this.handouts.service.reconcileInterrupted()
    this.requests = new RequestQueue(this.db, this.epoch, config => this.requestSelection(config), (task, resource) => this.requestMaterial(task, resource), () => !this.closing && !this.closed && (this.recovery.status() as Row).phase === 'idle', async (task, resources) => {
      for (const resource of resources) {
        this.acceptWork()
        const row = this.one(workspaceResourceRowSql, task, resource.id)
        await readPluginResource(this.root, row as any, 0, true)
        this.acceptWork()
        this.journal.assertResource(row)
        const current = this.one(workspaceResourceRowSql, task, resource.id)
        if (json(current) !== json(row)) fail('REQUEST_MATERIAL_UNAVAILABLE', 'Material changed during final verification')
      }
    }, (task, request) => this.requestAdmissionAvailable(task, request), (task, request, input) => {
      const conversation = input.conversation ?? captureConversation(this.db, task)
      const agent_thread = activeThread(this.db, task)
      if (input.learning_feedback?.material_question) {
        const accepted_answer = this.learningHarness.practice.accept(task, input.learning_feedback, request, input.text)
        return { conversation, user_record_id: this.record(task, 'learning.practice.input', { agent_thread, request_id: request, learning_feedback: input.learning_feedback }),
          ...(accepted_answer ? { accepted_answer } : {}) }
      }
      const record = this.record(task, 'message.user', { agent_thread, text: input.text, request_id: request, resource_ids: input.client_selection?.resource_ids ?? [], import_ids: input.client_selection?.import_ids ?? [],
        ...(input.conversation_reference_id ? { reference_message_id: input.conversation_reference_id } : {}),
        ...(input.reply_intent ? { reply_intent: input.reply_intent } : {}),
        ...(input.learning_workspace?.clarification_id ? { clarification_id: input.learning_workspace.clarification_id } : {}),
        ...(input.skill_name ? { skill_name: input.skill_name } : {}),
        ...(input.learning_workspace ? { learning_workspace: input.learning_workspace } : {}), ...(input.learning_guidance ? { learning_object_id: input.learning_guidance.object_id } : {}) })
      if (input.learning_guidance?.attempt) this.learningHarness.continuity.attempt(task, request, input.learning_guidance, input.text, input.learning_guidance.method)
      const preference = !input.learning_guidance && this.learningPreflight && this.learningHarness.continuity.preference(task)
      const verbosity = this.studyHome.preferences().verbosity
      let context_binding
      if (threadContext.policy !== 'legacy' && !input.learning_feedback && !input.learning_guidance && !input.learning_workspace?.clarification_id) {
        try { context_binding = threadContext.bind(task, agent_thread, record, conversation, input.reply_intent?.parent_message_id) }
        catch (error) {
          if (threadContext.policy === 'continuous') throw historyError(error)
          console.warn('M8_SHADOW_BINDING_UNAVAILABLE')
        }
      }
      return { conversation, user_record_id: record, context_binding, ...(preference ? { learning_preference: preference } : {}), ...(verbosity !== 'normal' ? { verbosity } : {}) }
    }, {
      kernel: this.learningHarness.kernel, variant: authorityLearningVariant.identity,
      skillLoading: this.features.skillLoading,
      ...(this.features.declaredTurnOutcome ? { turnProtocol: 'declared-v1' as const } : {}),
      preflight: () => this.assertAuthorityPreflight(),
      clarificationAvailable: (task, question) => !!this.learningHarness.resolveFlowResult(task, { kind: 'message', id: question }, question),
      guidance: (task, request, text, selection, independent) => this.learningHarness.guidance.bind(task, request, text, selection, undefined, independent),
      feedback: (_model, task, binding, text) => {
        if (!this.learningPreflight) fail('LEARNING_FEEDBACK_UNAVAILABLE', 'Learning feedback is unavailable for new requests.')
        if ('material_question' in binding) return this.learningHarness.practice.verify(task, binding, text)
        return verifyLearningFeedback(this.db, task, binding, resource => this.bundle(resource))
      },
      start: (run, config, attachments) => this.learningHarness.start(run, config, attachments.map(item => ({ id: item.id }))),
    })
    this.learningHarness.enqueueHelp = (task, ...input) => this.requests.enqueuePreparation(task, ...input, payload => this.record(task, 'learning.help.input', payload))
    this.learningHarness.settleClarifications = run => this.requests.reconcileClarifications({runId:run.id})
    this.learningHarness.workEnded = (run, workId) => {
      this.requests.reconcileClarifications({runId:run.id})
      this.revokeStagedPluginApprovals(run.taskId, run.id, workId)
    }
    if (this.closing) this.requests.close()
  }
  private assertAuthorityPreflight(): void {
    if (!this.learningPreflight) fail('LEARNING_DB_PREFLIGHT', 'Resolve the storage preflight before accepting learning work')
  }
  private currentLearningDocument(task: string, documentId: string) {
    return this.db.prepare(`SELECT 1 FROM views v JOIN surfaces s ON s.id=v.surface_id
      JOIN view_history h ON h.task_id=s.task_id AND h.view_id=v.id AND h.view_revision=v.revision AND h.bundle_resource_id=v.bundle_resource_id
      JOIN harness_content_heads c ON c.task_id=h.task_id AND c.document_id=h.view_id AND c.version=h.id
      WHERE s.task_id=? AND v.id=? AND ${currentLearningPageSql('s.task_id', 'v.id', 'v.revision')}`).get(task, documentId)
  }

  private learningContentTools(run: HarnessRun, materialWrite: boolean, delegated?: { workId: string; grants(): readonly string[] }): HarnessTool[] {
    const task = run.taskId, service = this.handouts.service
    const authority: ContentAuthority = {
      taskId: task, principal: delegated?.workId ?? run.id,
      valid: () => {
        if (this.task(task).state !== 'active') fail('CONTENT_ACCESS_DENIED', 'The task no longer accepts content work')
      },
      retainVersion: (doc, version) => { if (!this.learningHarness.presentation.isMaterial(task, doc.documentId)) this.handouts.retainVersion(this.handouts.history(doc, version)) },
      allows: (action, doc, block) => {
        if (delegated && !delegated.grants().includes(`content:${action}:${doc.documentId}`)) return false
        if (!this.learningHarness.presentation.isMaterial(task, doc.documentId)) return action !== 'write' && !!this.currentLearningDocument(task, doc.documentId)
        if ('version' in doc && typeof doc.version === 'string' && !this.learningHarness.presentation.hasConfirmedVersion(task, doc.documentId, doc.version)) return false
        if (action === 'discover' || !block) {
          if (!this.learningHarness.canReadMaterial(task, doc.documentId)) return false
        } else if (!this.learningHarness.canReadMaterialBlock(task, doc.documentId, block)) return false
        return action !== 'write' || materialWrite
      },
    }
    const reads = service.readTools(authority, true).map(tool => ({ ...tool, refreshResult: true }))
    if (materialWrite) {
      return [...reads, ...service.writeTools(authority, 'Markdown text, one structured learning block, or an array of blocks.', {
        operations: learningMaterialEdits, positionRefOnly: true, bodySchema: { anyOf: [{ type: 'string' }, learningBlockInput, { type: 'array', items: learningBlockInput, minItems: 1 }] }, encodeBody: encodeLearningEditBody,
        delivery: { location: 'Replaces or inserts at the chosen location in the existing material. Keeps its directory entry.', result: outcome => {
          const anchor = this.db.prepare(`SELECT json_extract(result_ref,'$.anchor') FROM harness_delivery_receipts WHERE run_id=? AND slot_key=? AND business_ref=?`)
            .pluck().get(run.id, `edit/${outcome.operationId}`, outcome.businessRef) as string | null | undefined
          return { kind: 'learning-material', id: outcome.document.documentId, version: outcome.document.version, locator: outcome.businessRef, ...(anchor ? { anchor } : {}) }
        } },
      })]
    }
    return reads
  }

  private registerHandout(task: string, documentId: string, revision: number, manifest?: ChapterManifest): void {
    if (!this.handouts) return
    try { this.handouts.register({ taskId: task, documentId }, revision, manifest?.content_tree) }
    catch (error) {
      // A projection failure leaves the previously published page readable.
      if (!(error instanceof ContractError)) throw error
      this.record(task, 'content.registration.unavailable', { document_id: documentId, source_revision: revision, reason: error.code })
    }
  }

  private async publishHandoutChange(intent: Parameters<NonNullable<ContentAdapter['publish']>>[0], callbacks: Parameters<NonNullable<ContentAdapter['publish']>>[1]): Promise<void> {
    const address = intent.current, task = address.taskId, documentId = address.documentId, runId = intent.principal
    const run = this.db.prepare('SELECT request_id,input_record_id FROM harness_runs WHERE id=? AND task_id=?').get(runId, task) as { request_id: string; input_record_id: string } | undefined
    if (!run) return fail('CONTENT_ACCESS_DENIED', 'The original learning request is unavailable')
    let phase: import('./harness/structured-content').ContentPhase = intent
    const valid = () => { this.acceptWork(); this.recovery.assertWrite(); phase.valid() }
    valid(); callbacks.check()
    const history = this.handouts.history(address, address.version), tree = this.handouts.tree(history) ?? fail('CONTENT_VERSION_UNAVAILABLE', 'This handout has no current index')
    const view = this.one('SELECT v.* FROM views v JOIN surfaces s ON s.id=v.surface_id WHERE s.task_id=? AND v.id=? AND v.revision=? AND v.bundle_resource_id=?', task, documentId, history.view_revision, history.bundle_resource_id), previous = this.bundle(history.bundle_resource_id)
    const operations = intent.submission.edits.map(handoutOperation)
    if (operations.some(op => 'html' in op && /<\s*style(?=[\s/>])/i.test(op.html))) fail('CONTENT_SHARED_SCOPE_REQUIRED', 'Use scoped inline styles for a local handout edit')
    const start = performance.now(), heap = process.memoryUsage().heapUsed
    const assembled = applyContentOperations({ html: previous.html, tree, operations })
    const bundle = { ...previous, html: assembled.html }
    validateManagedBundleInput(bundle)
    this.record(task, 'content.rebuild.metrics', { document_id: documentId, base_version: address.version,
      host_read_bytes: this.db.prepare('SELECT byte_length FROM resources WHERE id=?').pluck().get(history.bundle_resource_id),
      rebuild_ms: performance.now() - start, heap_delta_bytes: process.memoryUsage().heapUsed - heap })
    const surface = this.one('SELECT id,revision FROM surfaces WHERE task_id=?', task)
    const request: SurfaceWrite = { type: 'write', input: { type: 'surface.update', surface_id: surface.id, expected_revision: surface.revision, operations: [{ type: 'view.replace',
      view_id: documentId, expected_view_revision: view.revision, bundle: { type: 'inline', bundle }, state_transition: { type: 'preserve', expected_state_revision: view.state_revision, compatibility_version: bundle.state.compatibility_version } }] } }
    const approvalOperations = [...new Set(operations.flatMap(op => op.type === 'delete' ? ['content.delete' as const] : op.type === 'move' ? ['content.move' as const] : []))]
    const graph = contentBlocks(intent.current)
    const headings = new Set(intent.submission.edits.flatMap(edit => [
      ...('blockId' in edit ? [edit.blockId] : []), ...('parentId' in edit ? [edit.parentId] : []),
    ]).map(blockId => {
      let block = graph.byId.get(blockId)
      while (block && !block.title && block.parentId) block = graph.byId.get(block.parentId)
      return block?.title ?? intent.current.title
    }).filter(title => title !== intent.current.title))
    const editTarget = [intent.current.title, ...headings].join(' / ').slice(0, 160)
    const source = { type: 'learning.content', content_operation_id: intent.operationId,
      harness: { run_id: runId, request_id: run.request_id, operation_key: intent.operationId }, ...(approvalOperations.length ? { approval_operations: approvalOperations } : {}),
      edit_target_label: editTarget }
    const prior = this.db.prepare(`SELECT a.id,p.binding_json,p.decision,p.expires_at FROM actions a JOIN approvals p ON p.action_id=a.id
      WHERE a.task_id=? AND a.result='not_executed' AND a.source_json=? AND a.request_json=? ORDER BY a.rowid DESC LIMIT 1`)
      .get(task, json(source), json(request.input)) as Row | undefined
    if (prior?.decision === 'deny') fail('APPROVAL_INVALID', 'The original edit was denied')
    const approvalBinding = prior && JSON.parse(prior.binding_json)
    const resumesApproval = !!(prior && approvalBinding?.runtime_epoch !== this.epoch && Date.parse(prior.expires_at) > Date.now())
    const action = resumesApproval ? prior!.id as string : id()
    this.db.transaction(() => {
      valid(); callbacks.check()
      if (resumesApproval) {
        this.db.prepare("UPDATE actions SET state='registered',result=NULL,result_json=NULL,ended_at=NULL,commit_valid=1 WHERE id=?").run(action)
        this.db.prepare("UPDATE approvals SET binding_json=json_set(binding_json,'$.runtime_epoch',?),validity='valid' WHERE action_id=?").run(this.epoch, action)
        this.record(task, 'content.approval.resumed', { operation_id: intent.operationId, action_id: action })
      } else this.db.prepare("INSERT INTO actions(id,task_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,'mutation','registered',?,?,1,?)")
        .run(action, task, json(source), json(request.input), now())
    }).immediate()
    this.learningPublicationSources.set(action, { task, valid })
    const saved = JSON.parse(this.one('SELECT config_selection_json FROM requests WHERE id=? AND task_id=?', run.request_id, task).config_selection_json)
    const context: ExecutionActionContext = { id: action, signal: intent.signal, valid }
    try {
      await this.replaceSurface(task, null, request, intent.signal, context, {
        approvalOperations, contentScoped: true, resumeApproval: resumesApproval, check: () => { valid(); callbacks.check(phase === intent ? undefined : phase) },
        wait: async (kind, pending) => {
          if (!phase.wait) return pending()
          const resumed = await phase.wait(`${action}:${kind}:${id()}`, async waiting => {
            const bound: ToolWaitScope = { ...waiting, valid: () => { this.acceptWork(); this.recovery.assertWrite(); waiting.valid() } }
            this.learningPublicationSources.set(action, { task, valid: bound.valid })
            try { return await pending(bound) }
            finally { this.learningPublicationSources.delete(action) }
          })
          phase = resumed.phase
          this.learningPublicationSources.set(action, { task, valid })
          return resumed.value
        },
        ...(saved.approval_mode === 'assisted' ? { assess: async (approval: string, signal: AbortSignal, waiting?: ToolWaitScope) => {
          let model: ModelLease | undefined
          try {
            model = this.models.acquire(saved.approval_id, 'approval')
            if (model.revision !== saved.approval_revision) fail('REQUEST_CONFIGURATION_CHANGED', 'The original approval model changed')
            const messages: ChatMessage[] = [{ role: 'system', content: approvalTemplate }, { role: 'user', content: json({ source, action: intent.submission,
              user_request: JSON.parse(this.one('SELECT input_json FROM requests WHERE id=? AND task_id=?', run.request_id, task).input_json).text }) }]
            await this.evaluateApproval(task, approval, model, messages, signal, waiting?.valid ?? valid, waiting?.review.bind(null, model))
          } catch (error) {
            if (!this.closed && !signal.aborted) this.db.prepare("UPDATE approvals SET handling='awaiting_human',evaluation_json=? WHERE id=? AND decision='pending' AND validity='valid' AND handling='evaluating'").run(json({ code: error instanceof ModelError || error instanceof ContractError ? error.code : 'INVALID_APPROVAL_RESPONSE' }), approval)
          } finally { model?.release() }
        } } : {}),
        prepared: () => undefined, committing: () => callbacks.committing(phase === intent ? undefined : phase),
        committed: () => {
          const next = this.handouts.atRevision(address, view.revision + 1), chapters = new ChapterState(this.db), manifest = chapters.manifest(task, documentId)
          if (manifest && manifest.view_revision === view.revision && manifest.content_tree?.root_id === tree.root_id) {
            chapters.installManifest({ ...manifest, chapters: treeChapters(assembled.tree, manifest.chapters), content_tree: assembled.tree,
              view_revision: next.view_revision, state_revision: view.state_revision + 1, bundle_resource_id: next.bundle_resource_id, manifest_revision: manifest.manifest_revision + 1 }, manifest.manifest_revision)
          } else this.handouts.saveTree(next, assembled.tree)
          callbacks.committed({ snapshot: this.handouts.project(next, assembled.tree), businessRef: action }, phase === intent ? undefined : phase)
        }
      })
    } finally { this.learningPublicationSources.delete(action) }
  }

  private authorizedPluginOriginal(task: string, operationId: string) {
    const row = this.pluginCalls.original(task, operationId)
    if (!row || this.task(task).state !== 'active' || !row.package_digest
      || !this.pluginDirectory.discovery(task).some(item => item.id === row.capability_id && item.package_digest === row.package_digest))
      return fail('PLUGIN_CALL_UNAVAILABLE', 'The original operation is not available with the current task and plugin authorization.')
    return row
  }

  private pluginReceiptTarget(original: NonNullable<ReturnType<PluginCalls['original']>>) {
    if (original.state !== 'ended' || original.execution !== 'unknown' || !original.may_have_dispatched
      || !['task-write', 'external-write'].includes(original.effect ?? '')) return
    const copy = this.plugins.get(original.package_digest)
    const capability = copy.manifest.contributes.find(c => c.kind === 'tool' && pluginCapabilityId(copy.digest, c.id) === original.capability_id)
    if (!capability) return fail('PLUGIN_CALL_UNAVAILABLE', 'The original plugin capability is unavailable.')
    return { copy, capability }
  }

  private async lookupPluginReceipt(task: string, operationId: string, authorizeOrigin: () => void, readStatus: () => unknown, signal?: AbortSignal): Promise<unknown> {
    const epoch = this.epoch, db = this.db, authority = this.plugins.authorizationRevision()
    const guard = () => {
      signal?.throwIfAborted()
      this.acceptWork()
      if (this.epoch !== epoch || this.db !== db || this.plugins.authorizationRevision() !== authority)
        return fail('PLUGIN_CALL_UNAVAILABLE', 'Workspace or plugin authorization changed during the original operation check.')
      authorizeOrigin()
      return this.authorizedPluginOriginal(task, operationId)
    }
    const original = guard()
    const withCleanup = (result: unknown) => {
      const cleanup = this.pluginProcesses.receiptCleanup(task, operationId)
      return cleanup === 'unconfirmed' ? { ...(result as Row), receipt_cleanup: cleanup } : result
    }
    const target = this.pluginReceiptTarget(original)
    if (!target) return withCleanup(readStatus())
    if ((this.recovery.status() as Row).phase !== 'idle') return { ...(readStatus() as Row), state: 'unknown', receipt_lookup: 'maintenance' }
    const { copy, capability } = target
    const outcome = await this.pluginReceipts.lookup(copy, {
      operation_id: operationId, task_id: task, package_digest: copy.digest, capability: capability.id,
    }, original.capability_id, signal)
    const current = guard()
    if (current.execution !== 'unknown') return withCleanup(readStatus())
    const unknown = (reason: typeof outcome.kind | 'maintenance' | 'receipt_too_large') => ({ ...(readStatus() as Row), state: 'unknown', receipt_lookup: reason })
    if (outcome.kind !== 'confirmed') return withCleanup(unknown(outcome.kind))
    try {
      return withCleanup(this.pluginCalls.confirmOriginal(outcome.receipt, () => { guard(); this.recovery.assertWrite() }))
    } catch (error) {
      if (error instanceof ContractError && error.code === 'PLUGIN_RESULT_REQUIRES_RESOURCE') return unknown('receipt_too_large')
      if (error instanceof ContractError && ['MAINTENANCE_BUSY', 'MAINTENANCE_BLOCKED'].includes(error.code)) return unknown('maintenance')
      throw error
    }
  }

  private learningMontyTools(run: HarnessRun): HarnessTool[] {
    if (!this.learningHarness.kernel.bind(run, 'monty', () => this.monty.available)) return []
    const task = run.taskId
    const guard = () => {
      this.acceptWork()
      this.currentHarnessRun(task, run.id)
      if (!this.monty.available || this.task(task).state !== 'active') fail('HARNESS_SCOPE_DENIED', 'Calculation unavailable for this task')
    }
    const identity = (scope: ToolScope) => ({ run_id: run.id, request_id: run.requestId, operation_key: scope.operationKey,
      work_id: scope.workId ?? fail('HARNESS_SCOPE_DENIED', 'Calculation requires a work identity') })
    const lookup = (save: boolean, work?: string, key?: string, operation?: string) => {
      const column = save ? 'source_json' : 'limits_json'
      const source = save ? "actions WHERE json_extract(source_json,'$.type')='monty.save'" : "calls WHERE capability_id=@capability"
      return this.db.prepare(`SELECT id,result_json,state FROM ${source} AND task_id=@task AND run_id IS NULL
        AND json_extract(${column},'$.harness.run_id')=@run AND json_extract(${column},'$.harness.request_id')=@request
        AND (@work IS NULL OR json_extract(${column},'$.harness.work_id')=@work)
        AND (@key IS NULL OR json_extract(${column},'$.harness.operation_key')=@key) AND (@operation IS NULL OR id=@operation)`)
        .get({ task, run: run.id, request: run.requestId, work: work ?? null, key: key ?? null, operation: operation ?? null, capability: MONTY_ID }) as Row | undefined
    }
    const owned = (save: boolean, scope: ToolScope, operation: unknown) => {
      scope.valid(); guard()
      const row = lookup(save, identity(scope).work_id, undefined, String(operation))
      const receipt = row?.result_json && JSON.parse(row.result_json)
      if (row?.state !== 'ended' || receipt?.execution !== 'success' || receipt.delivery !== 'delivered') fail('HARNESS_SCOPE_DENIED', 'Use a delivered result of this work')
      return receipt.data
    }
    const durable = (save: boolean): Pick<HarnessTool, 'contract' | 'inspectOperation' | 'reconcile'> => {
      const inspect = (key: string, work?: string) => {
        const row = lookup(save, work, key)
        if (!row) return
        const result = row.result_json && JSON.parse(row.result_json)
        return result?.operation_id === row.id ? result : { operation_id: row.id, execution: 'unknown', delivery: 'failed' }
      }
      return { contract: { version: 1, effect: 'external', authorize: guard, evidence: value => {
        const result = value as Row
        return { operationId: result.operation_id, state: result.execution === 'unknown' ? 'unknown'
          : result.execution === 'success' && result.delivery === 'delivered' ? 'confirmed' : 'not_applied' }
      } }, inspectOperation: inspect,
        reconcile: (key, work) => {
          const result = inspect(key, work)
          return result ? { confirmed: true, result } : { confirmed: false, notDispatched: true }
        } }
    }
    const definition = (name: string, description: string, properties: object = {}, required = Object.keys(properties)): HarnessTool['definition'] =>
      ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } })
    const operation_id = { type: 'string', minLength: 1, maxLength: 100 }
    return [
      { definition: definition('read_monty_contract', 'Discover the local Monty calculation capability, input format and limits.'), interruptibleRead: true,
        validateReplay: guard, run: () => { guard(); return montyContract } },
      { definition: definition('calculate_monty', montyContract.description, montyContract.input_schema.properties), ...durable(false),
        leaseMs: montyContract.limits.wall_ms + 30000, validateReplay: guard,
        run: (input, signal, scope) => {
          const harness = identity(scope)
          const valid = () => { scope.valid(); guard(); this.recovery.assertWrite() }
          valid()
          if (lookup(false, harness.work_id, scope.operationKey)) fail('HARNESS_OPERATION_UNKNOWN', 'Inspect the original calculation; never replay it')
          return this.monty.call(task, run.id, input, [], signal, { harness, valid, authorize: request => {
            if (request.type !== 'call' || request.input.capability !== MONTY_ID || request.input.references.length || !isDeepStrictEqual(request.input.arguments, input))
              fail('HARNESS_SCOPE_DENIED', 'Only explicit calculation inputs are authorized')
          } }).finally(() => { if (!this.closed) this.settlePluginCleanup() })
        } },
      { definition: definition('read_monty_result', 'Read a saved JSON result by calculation operation_id. Continue at next_offset in bytes.',
          { operation_id, offset: { type: 'integer', minimum: 0 } }, ['operation_id']), interruptibleRead: true, refreshResult: true,
        run: async (input, _signal, scope) => {
          const resource = owned(false, scope, input.operation_id).result_resource?.id
          if (!resource) fail('MONTY_INLINE_RESULT', 'This result is already inline')
          const row = this.one(workspaceResourceRowSql, task, resource)
          this.journal.assertResource(row)
          const part = await readPluginResource(this.root, row as Parameters<typeof readPluginResource>[1], Number(input.offset ?? 0))
          owned(false, scope, input.operation_id); this.journal.assertResource(row)
          return part
        } },
      { definition: definition('save_monty_field', 'Create a new task data record from one numeric field of an inline JSON calculation. Never updates existing records.',
          { operation_id, field: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,63}$' } }), ...durable(true), validateReplay: guard,
        run: (input, signal, scope) => {
          const harness = identity(scope), field = String(input.field)
          const result = owned(false, scope, input.operation_id).value
          if (result?.type !== 'json' || !result.value || !Object.hasOwn(result.value, field) || typeof result.value[field] !== 'number' || ['prototype', 'constructor'].includes(field)) fail('MONTY_FIELD_INVALID', 'Choose a non-reserved numeric result field')
          const valid = () => { scope.valid(); guard(); this.recovery.assertWrite() }
          valid()
          if (lookup(true, harness.work_id, scope.operationKey)) fail('HARNESS_OPERATION_UNKNOWN', 'Inspect the original save')
          const action = id(), request: Extract<ModelRequest, { type: 'write' }>['input'] = { type: 'task_data.create', data: { schema: { type: 'object', properties: { [field]: { type: 'number' } }, required: [field], additionalProperties: false }, value: { [field]: result.value[field] }, references: [] } }
          return this.dataWrite(task, null, request, signal, { id: action, valid, signal }, { harness, calculation: String(input.operation_id) })
        } },
      { definition: definition('read_monty_field', 'Read a record by save_monty_field operation_id from this work.', { operation_id }), interruptibleRead: true, refreshResult: true,
        run: (input, _signal, scope) => {
          const saved = owned(true, scope, input.operation_id)
          const row = this.one('SELECT value_json FROM task_data WHERE task_id=? AND id=? AND revision=?', task, saved.id, saved.revision)
          return { id: saved.id, value: JSON.parse(row.value_json) }
        } },
    ]
  }

  private learningPluginTools(run: HarnessRun, materials: () => readonly string[]): HarnessTool[] {
    const task = run.taskId
    const available = () => this.pluginDirectory.discovery(task).filter(item => typeof item.id === 'string' && item.id.startsWith('plugin:'))
    const grants = this.learningHarness.kernel.bind(run, 'plugins', () => available().map(item => item.id as string))
    if (!grants.length) return []
    const grant = new LearningToolGrant(this.db, task, materials, grants)
    const contract = (name: string, description: string, parameters: object): HarnessTool['definition'] => ({ type: 'function', function: { name, description, parameters } })
    const capability = { type: 'string', pattern: '^plugin:[a-f0-9]{64}:[a-f0-9]{32}$' }
    const checkCapability = (id: string) => {
      if (!grants.includes(id) || !available().some(item => item.id === id)) fail('HARNESS_SCOPE_DENIED', 'Plugin capability is no longer enabled in this task')
    }
    const checkInvocation = (input: Readonly<Record<string, unknown>>, requireWritable = true) => {
      const request = validateModel({ type: 'call', input: { ...input, references: input.references ?? [] } })
      if (request.type !== 'call') return fail('HARNESS_SCOPE_DENIED', 'The input must be a plugin call')
      if (requireWritable) this.recovery.assertWrite()
      checkCapability(request.input.capability); grant.authorize(task, request)
      return request
    }
    const selection = this.one('SELECT config_selection_json FROM requests WHERE id=? AND task_id=?', run.requestId, task)
    const saved = JSON.parse(selection.config_selection_json)
    const lookup = (id: string, work?: string, key?: string, resumed = false) => this.db.prepare(`SELECT c.*,a.id AS action_id,a.source_json,p.id AS approval_id,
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
        model = this.models.acquire(saved.approval_id, 'approval')
        if (model.revision !== saved.approval_revision) fail('REQUEST_CONFIGURATION_CHANGED', 'The original approval model changed')
        const messages: ChatMessage[] = [{ role: 'system', content: approvalTemplate }, { role: 'user', content: json({
          source: { type: 'run', id: run.id, task_id: task, level: 'task' }, action: payload,
          permission: 'Only this exact enabled plugin invocation, with the listed material references. No trust, deletion, new capability or cross-task permission.',
          user_request: this.one('SELECT input_json FROM requests WHERE id=? AND task_id=?', run.requestId, task).input_json,
        }) }]
        model.accounting = event => { if (!this.closed) this.record(task, 'model.request.accounting', { ...event, run_id: run.id }) }
        await this.evaluateApproval(task, approval, model, messages, signal, valid)
      } catch (error) {
        if (!this.closed && !signal.aborted) this.db.prepare("UPDATE approvals SET handling='awaiting_human',evaluation_json=? WHERE id=? AND decision='pending' AND validity='valid' AND handling='evaluating'").run(json({ code: error instanceof ModelError || error instanceof ContractError ? error.code : 'INVALID_APPROVAL_RESPONSE' }), approval)
      } finally { model?.release() }
    }
    const invoke = async (input: Readonly<Record<string, unknown>>, signal: AbortSignal, scope: ToolScope, resume?: Row) => {
      const request = checkInvocation(input)
      const references = new Set(request.input.references.map(reference => reference.target.id))
      const valid = () => { scope.valid(); checkInvocation(input) }
      const identity = { run_id: run.id, request_id: run.requestId, operation_key: resume ? JSON.parse(resume.limits_json).harness.operation_key : scope.operationKey,
        ...(scope.workId ? { work_id: scope.workId } : {}) }
      const result = await this.pluginCalls.call(task, request.input.capability, request.input.arguments, request.input.references, {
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
        checkApproval: (action, payload) => this.checkApproval(action, payload, task, null, 'plugin-invoke-v1'),
      }, undefined, resume ? { callId: resume.id, actionId: resume.action_id, operationKey: scope.operationKey } : {
        approval: (action, payload) => {
          const current = () => { checkInvocation(input); this.assertStagedPluginOwner(task, action, identity) }
          this.prepareStagedPluginApproval(task, action, payload, identity,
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
        run: async (input, _signal, scope) => { const id = String(input.capability); checkCapability(id); const result = await this.pluginDirectory.capability(task, id); scope.valid(); checkCapability(id); return result } },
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
            const cleanup = this.pluginProcesses.receiptCleanup(task, row.id)
            return cleanup === 'unconfirmed' ? { ...status(row), receipt_cleanup: cleanup } : status(row)
          }
          if ((this.recovery.status() as Row).phase !== 'idle') return { ...status(row), state: 'unknown', receipt_lookup: 'maintenance' }
          if (!this.pluginReceiptProviders.allows(target.copy.digest, target.capability.id)) return { ...status(row), state: 'unknown', receipt_lookup: 'not_registered' }
          return scope.suspend ? scope.suspend() : checkPluginStatus(input, scope.workId, signal, scope.valid)
        } },
      { definition: contract('await_plugin_approval', 'Wait for the decision on an exact pending plugin operation. Other work can continue.', sameOperation),
        permitsIndependentReads: true, refreshResult: true, run: (input, _signal, scope) => {
          const row = readOwned(input, scope.workId), state = status(row)
          const work = this.learningHarness.kernel.work(task, run.id).find(item => item.id === scope.workId) ?? fail('HARNESS_SCOPE_DENIED', 'Work is unavailable')
          this.learningHarness.kernel.declareInputWait(run, work, scope.operationKey, { kind: 'plugin.approval', subject: row.id })
          return state
        }, reconcile: (key, workId) => {
          const work = this.learningHarness.kernel.work(task, run.id).find(item => item.id === workId)
          const wait = work && this.learningHarness.kernel.inputWait(run, work, key)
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

  private assertStagedPluginOwner(task: string, action: string, harness: PluginHarnessSource, restoring = false) {
    this.recovery.assertWrite()
    const owner = this.learningHarness.kernel.run(task, harness.run_id)
    const work = this.learningHarness.kernel.work(task, owner.id).find(item => item.id === harness.work_id)
    const call = this.db.prepare(`SELECT c.capability_id FROM actions a JOIN calls c ON c.id=a.call_id AND c.task_id=a.task_id
      WHERE a.id=? AND a.task_id=? AND a.commit_valid=1 AND c.commit_valid=1 AND c.state='waiting' AND c.wait_reason='approval'
      AND c.dispatch='not_sent' AND json_extract(c.limits_json,'$.staged_approval') IS 1 AND json_extract(c.limits_json,'$.harness.run_id')=?
      AND json_extract(c.limits_json,'$.harness.work_id')=? AND json_extract(c.limits_json,'$.harness.operation_key')=?`)
      .get(action, task, owner.id, harness.work_id ?? null, harness.operation_key) as { capability_id: string } | undefined
    if (!work || owner.requestId !== harness.request_id || !call || !this.pluginDirectory.discovery(task).some(item => item.id === call.capability_id))
      return fail('PLUGIN_SOURCE_INVALID', 'Original plugin approval is no longer available')
    if ((work.state === 'ready' || restoring && owner.reason === 'paused' && work.state === 'waiting')
      && ['queued', 'running', 'waiting'].includes(owner.state) && this.task(task).state === 'active'
      && !this.db.prepare('SELECT 1 FROM harness_runs WHERE task_id=? AND target_id=? AND generation>?').get(task, owner.targetId, owner.generation)) return
    this.learningHarness.kernel.guard(owner, work, work.state === 'waiting')
  }

  private prepareStagedPluginApproval(task: string, action: string, payload: unknown, harness: PluginHarnessSource,
    assess?: (approval: string, signal: AbortSignal) => Promise<void>): void {
    const approval = id(), expiry = new Date(Date.now() + defaults.approval.ttl_ms).toISOString()
    this.db.transaction(() => {
      this.assertStagedPluginOwner(task, action, harness)
      this.db.prepare("UPDATE actions SET state='waiting',wait_reason='approval' WHERE id=? AND state='registered'").run(action)
      this.db.prepare("INSERT INTO approvals VALUES (?,?,'pending','valid',?,?,?,NULL,?)").run(approval, action, assess ? 'assisted' : 'manual',
        assess ? 'evaluating' : 'awaiting_human', expiry, json({ action_id: action, task_id: task, run_id: null, runtime_epoch: this.epoch, request: json(payload),
          policy: 'plugin-invoke-v1', created_at: now(), harness }))
      this.record(task, 'harness.approval.bound', { run_id: harness.run_id, action_id: action, request_id: harness.request_id })
    }).immediate()
    this.scheduleStagedPluginExpiry(approval, expiry)
    if (assess) {
      const controller = new AbortController()
      this.stagedPluginAssessments.set(approval, controller)
      setImmediate(() => { void assess(approval, controller.signal).finally(() => {
        this.stagedPluginAssessments.delete(approval)
        if (this.closed || controller.signal.aborted) return
        const validity = this.db.prepare('SELECT validity FROM approvals WHERE id=?').pluck().get(approval)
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

  private restoreStagedPluginApprovals(): void {
    const pending = this.db.prepare(`SELECT a.id action_id,a.task_id,a.source_json,a.request_json,p.id,p.binding_json,p.expires_at FROM calls c
      JOIN actions a ON a.call_id=c.id AND a.task_id=c.task_id JOIN approvals p ON p.action_id=a.id
      WHERE c.state='waiting' AND json_extract(c.limits_json,'$.staged_approval') IS 1`).all() as Row[]
    for (const row of pending) {
      const { harness } = JSON.parse(row.source_json), binding = JSON.parse(row.binding_json)
      try {
        this.assertStagedPluginOwner(row.task_id, row.action_id, harness, true)
        if (binding.action_id !== row.action_id || binding.task_id !== row.task_id || binding.policy !== 'plugin-invoke-v1'
          || binding.request !== row.request_json || !isDeepStrictEqual(binding.harness, harness)) fail('APPROVAL_BINDING_CHANGED', 'Original plugin approval binding changed')
        this.db.prepare(`UPDATE approvals SET binding_json=json_set(binding_json,'$.runtime_epoch',?),
          handling=CASE WHEN handling='evaluating' THEN 'awaiting_human' ELSE handling END WHERE id=?`).run(this.epoch, row.id)
        this.scheduleStagedPluginExpiry(row.id, row.expires_at)
      } catch { this.finishStagedPluginApproval(row.id, 'revoked') }
    }
  }

  private revokeStagedPluginApprovals(task: string, runId: string, workId?: string): void {
    const affected = this.db.prepare(`SELECT p.id FROM calls c JOIN actions a ON a.call_id=c.id JOIN approvals p ON p.action_id=a.id
      WHERE c.task_id=? AND c.state='waiting' AND json_extract(c.limits_json,'$.staged_approval') IS 1
      AND json_extract(c.limits_json,'$.harness.run_id')=? AND (? IS NULL OR json_extract(c.limits_json,'$.harness.work_id')=?)`)
      .pluck().all(task, runId, workId ?? null, workId ?? null) as string[]
    for (const approval of affected) this.finishStagedPluginApproval(approval, 'revoked')
  }

  private settleUnavailableStagedPluginApprovals(): void {
    const staged = this.db.prepare(`SELECT p.id,c.task_id,json_extract(c.limits_json,'$.package_digest') digest
      FROM calls c JOIN actions a ON a.call_id=c.id AND a.task_id=c.task_id JOIN approvals p ON p.action_id=a.id
      WHERE c.state='waiting' AND c.dispatch='not_sent' AND json_extract(c.limits_json,'$.staged_approval') IS 1`)
      .all() as { id: string; task_id: string; digest: string }[]
    for (const approval of staged) {
      if (!this.plugins.available(approval.task_id, approval.digest)) this.finishStagedPluginApproval(approval.id, 'revoked')
    }
  }

  private finishStagedPluginApproval(approval: string, validity: 'revoked' | 'expired' | 'valid'): void {
    const row = this.db.prepare(`SELECT c.id,c.task_id,a.id action FROM approvals p JOIN actions a ON a.id=p.action_id
        JOIN calls c ON c.id=a.call_id AND c.task_id=a.task_id WHERE p.id=? AND c.state='waiting' AND c.wait_reason='approval'
        AND c.dispatch='not_sent' AND json_extract(c.limits_json,'$.staged_approval') IS 1`).get(approval) as Row | undefined
    if (!row) return
    this.db.transaction(() => {
      this.db.prepare("UPDATE approvals SET validity=?,handling='resolved' WHERE id=? AND (validity='valid' OR validity=?)").run(validity, approval, validity)
      this.db.prepare("UPDATE actions SET state='ended',result='not_executed',wait_reason=NULL,commit_valid=0,ended_at=? WHERE id=?").run(now(), row.action)
      this.db.prepare("UPDATE calls SET state='ended',execution='not_executed',wait_reason=NULL,commit_valid=0,ended_at=? WHERE id=?").run(now(), row.id)
      this.learningHarness.wakeInputWaits(row.task_id)
    }).immediate()
    const key = `staged-plugin:${approval}`
    clearTimeout(this.timers.get(key)); this.timers.delete(key)
    this.stagedPluginAssessments.get(approval)?.abort()
  }
  private requestAdmissionAvailable(task: string, request: string): boolean {
    const run = this.learningHarness.kernel.byRequest(task, request)
    if (!run || !isCurrentLearningRun(run)) return false
    try { this.assertAuthorityPreflight() } catch (error) { if (error instanceof ContractError) return false; throw error }
    return this.learningHarness.canStart(task, run.id)
  }
  private currentHarnessRun(task: string, id: string): void {
    this.task(task)
    if (!isCurrentLearningRun(this.learningHarness.kernel.run(task, id))) fail('HARNESS_PROTOCOL_RETIRED', 'This execution protocol has been retired')
  }
  private requestSelection(config: string): Row {
    const list = this.models.list() as Row[]
    const available = (id: string) => {
      const model = list.find(m => m.id === id)
      if (!model) fail('MODEL_NOT_CONFIGURED', 'Select a configured model')
      if (model.credential_missing) fail('CREDENTIAL_REQUIRED', 'Restore the channel credential before use')
      return model
    }
    const main = available(config)
    const approval = this.approvalMode === 'assisted' ? available(this.approvalModel) : undefined
    return { id: config, revision: main.revision, base_url: main.base_url, wire_model_id: main.wire_model_id, compatibility_profile: main.compatibility_profile, approval_mode: this.approvalMode, ...(approval ? { approval_id: approval.id, approval_revision: approval.revision } : {}) }
  }
  private requestMaterial(task: string, id: string): Row {
    const row = this.one(workspaceResourceRowSql, task, id)
    this.journal.assertResource(row)
    if (row.byte_length <= 262144) this.materials.readText(row, 0)
    return { id: row.id, display_name: row.display_name, byte_length: row.byte_length, media_type: row.media_type, sha256: row.sha256 }
  }
  private rebindDatabase(file: string): Database.Database {
    this.libraryJobs?.close()
    this.libraryJobs = undefined
    void this.exportChecks.stop().catch(() => {})
    if(this.monty?.busy()) fail('MONTY_CLEANUP_ACTIVE','Calculation cleanup must end before database switch')
    this.requests?.close()
    this.learningHarness.close()
    this.materials.close()
    this.pluginDrafts.close(); for (const pending of this.pluginIndependentCalls.values()) pending.controller.abort(); this.pluginIndependentCalls.clear(); this.pluginUploads.close(); this.pluginActions.close(); this.pluginCalls.close(); this.pluginProcesses.close()
    this.storage.close()
    if (this.db.open) this.db.close()
    this.db = openBusinessDatabase(this.root, file)
    this.epoch = id(); this.sync.clear(); this.syncFacts.clear()
    this.retirePreviousExecution()
    this.storage = new StorageLifecycle(this.db, this.root, this.epoch, (action, task) => this.storageOwner(action, task))
    this.materials = new MaterialImports(this.db, this.root, this.epoch, this.storage, this.journal, (task, kind, data) => { this.record(task, kind, data) })
    this.storage.pause(true)
    this.queries.rebind(this.db)
    this.readCursors.reset()
    this.initializePlugins()
    this.initializeRequests()
    this.recoverLearningRuns()
    this.openLibraryJobs()
    return this.db
  }
  private executionBusy(): boolean {
    if (this.libraryJobs?.busy()) return true
    return !!(this.pluginProcesses?.cleaning(undefined, false) || this.monty?.busy() || this.exports?.busy() || this.requests?.busy() || this.learningHarness?.busy() || this.surfaceWaiters.size || this.surfaceCompletions.size || this.approvalWaiters.size || this.models.busy() || this.db.prepare("SELECT id FROM runs WHERE state IN ('running','waiting') UNION ALL SELECT id FROM actions WHERE state!='ended' UNION ALL SELECT id FROM calls WHERE state!='ended' UNION ALL SELECT id FROM cleanup_jobs WHERE necessary=1 AND state!='done' LIMIT 1").get())
  }
  private pluginInstanceEvent(event: PluginInstanceEvent): void {
    if (this.closed || !this.db?.open) return
    const affected = event.call_ids.flatMap(call => {
      const row = this.db.prepare('SELECT id,task_id,run_id FROM calls WHERE id=?').get(call) as Row | undefined
      return row ? [row] : []
    })
    this.db.transaction(() => {
      for (const task of new Set(affected.map(call => call.task_id as string))) {
        const job = this.db.prepare("SELECT id,state,detail_json FROM cleanup_jobs WHERE task_id=? AND owner_kind='plugin_instance' AND owner_id=?").get(task, event.instance_id) as Row | undefined
        const state = event.kind === 'cleanup_confirmed' ? 'done' : event.kind === 'cleanup_failed' ? 'failed' : 'pending'
        const detail = json({ instance_id: event.instance_id, instance_key: event.instance_key, call_ids: event.call_ids, reason: event.reason })
        if (job?.state === 'done') continue
        if (job) this.db.prepare('UPDATE cleanup_jobs SET state=?,detail_json=?,next_attempt_at=NULL WHERE id=?').run(state, detail, job.id)
        else this.db.prepare("INSERT INTO cleanup_jobs(id,task_id,owner_kind,owner_id,necessary,state,detail_json) VALUES (?,?,'plugin_instance',?,1,?,?)").run(id(), task, event.instance_id, state, detail)
        this.record(task, `plugin.instance.${event.kind}`, { ...event })
      }
    })()
    setImmediate(() => {
      if (this.closed || !this.db.open) return
      this.settlePluginCleanup()
    })
  }
  private settlePluginCleanup(): void {
    if (this.closed || !this.db?.open) return
    for (const row of this.db.prepare("SELECT id,task_id FROM runs WHERE commit_valid=0 AND intended_terminal IS NOT NULL AND state IN ('running','waiting')").all() as Row[]) {
      if (!this.pluginCalls.busyRun(row.id) && !this.pluginProcesses.cleaning(row.task_id)) this.db.prepare("UPDATE runs SET state=intended_terminal,wait_reason=NULL,ended_at=? WHERE id=?").run(now(), row.id)
    }
    for (const row of this.db.prepare("SELECT id FROM tasks WHERE state='stopping'").all() as Row[]) {
      if (!this.monty.busy(row.id) && !this.pluginProcesses.cleaning(row.id) && !this.pluginCalls.busy(row.id) && !this.pluginActions.busy(row.id) && !this.db.prepare("SELECT 1 FROM runs WHERE task_id=? AND state IN ('running','waiting')").get(row.id)) this.db.prepare("UPDATE tasks SET state='stopped',revision=revision+1 WHERE id=? AND state='stopping'").run(row.id)
    }
  }
  async shutdown(): Promise<void> {
    this.closing = true
    if (this.shutdownFlight) { this.pluginProcesses.retryCleanup(); return this.shutdownFlight }
    this.shutdownFlight = this.shutdownOnce()
    try { await this.shutdownFlight } catch (error) { this.shutdownFlight = undefined; throw error }
  }
  private shutdownFlight?: Promise<void>
  private async shutdownOnce(): Promise<void> {
    this.noteAssist.close()
    this.mistakeAssist.close()
    if (this.closed) return
    this.requests.close()
    this.learningHarness.close()
    // Recovery can replace managers and the selected database; drain it before taking cleanup references.
    await this.recovery.settled()
    for (const pending of this.pluginIndependentCalls.values()) pending.controller.abort()
    this.pluginDrafts.close(); this.pluginActions.close(); this.pluginCalls.cancelAll(); this.pluginUploads.close()
    await Promise.all([...this.exportReaders.keys()].map(id => this.cancelExport(id)))
    await this.exportChecks.stop()
    await this.pluginProcesses.shutdown()
    await this.pluginCalls.drain()
    await this.monty.shutdown()
    this.close()
  }
  close(): void {
    this.noteAssist.close()
    this.mistakeAssist.close()
    if (this.closed) return
    this.libraryJobs?.close()
    this.learningHarness?.close()
    for (const controller of this.stagedPluginAssessments.values()) controller.abort()
    this.stagedPluginAssessments.clear()
    void this.exportChecks.stop().catch(() => {})
    if (this.monty?.busy()) fail('MONTY_CLEANUP_ACTIVE', 'Wait for calculation shutdown before closing storage')
    if (this.exportReaders.size) fail('EXPORT_GENERATION_ACTIVE', 'Wait for shutdown before closing an active export reader')
    this.pluginDrafts?.close(); for (const pending of this.pluginIndependentCalls.values()) pending.controller.abort(); this.pluginIndependentCalls.clear(); this.pluginUploads?.close(); this.pluginActions?.close(); this.pluginCalls?.close(); this.pluginProcesses?.close()
    this.closed = true
    this.requests?.close()
    this.materials.close()
    this.storage.close()
    for (const waiter of this.approvalWaiters.values()) { clearTimeout(waiter.timer); waiter.resolve() }
    this.approvalWaiters.clear(); this.models.close()
    for (const waiter of this.surfaceWaiters.values()) { clearTimeout(waiter.timer); waiter.resolve(false) }; this.surfaceWaiters.clear()
    for (const completion of this.surfaceCompletions.values()) completion.resolve(); this.surfaceCompletions.clear()
    for (const timer of this.timers.values()) clearTimeout(timer); this.timers.clear(); this.exports.close(); this.gc.close(); this.recovery.close(); this.journal.close(); this.plugins.close(); if (this.db.open) this.db.close(); this.owner.close() }
  private one(sql: string, ...args: unknown[]): Row { const row = this.db.prepare(sql).get(...args) as Row | undefined; if (!row) fail('NOT_FOUND', 'Object not found'); return row }
  private task(taskId: string): Row { const t = this.one('SELECT * FROM tasks WHERE id=?', taskId); if (t.state === 'deleting') fail('NOT_FOUND', 'Task deleted'); return t }
  tasks(): Task[] { return this.db.prepare("SELECT id,title,state,revision FROM tasks WHERE state!='deleting' ORDER BY rowid DESC").all() as Task[] }
  private record(taskId: string, kind: string, payload: unknown): string {
    const t = this.task(taskId), eventId = id()
    this.db.prepare('INSERT INTO records VALUES (?,?,?,?,?,?)').run(eventId, taskId, t.next_sequence, kind, json(payload), now())
    this.db.prepare('UPDATE tasks SET next_sequence=next_sequence+1,revision=revision+1 WHERE id=?').run(taskId)
    if (this.threadContext) {
      try { this.threadContext.invalidate(taskId, kind, payload) }
      catch { console.warn('M8_SHADOW_INVALIDATION_UNAVAILABLE') }
    }
    return eventId
  }
  private operationReceipt(generation: string, key: string) {
    if (generation !== this.journal.workspaceIdentity()) fail('STALE_WORKSPACE', '工作区已改变，请重新加载')
    return this.db.prepare('SELECT digest,receipt_json FROM workspace_operation_receipts WHERE workspace_generation=? AND operation_key=?')
      .get(generation, key) as { digest: string; receipt_json: string | null } | undefined
  }
  private workspaceWrite(input: Extract<IpcRequest, { type: 'host.task.edit' }> | (SectionChange & { task_id: string }), apply: (task: Row) => { id: string; revision: number }) {
    const payload = 'title' in input ? json([input.type, input.action, input.task_id, input.expected_revision, input.expected_epoch, input.title, input.include_materials]) : json(input, Object.keys(input).sort())
    return this.commitStudy(input, () => {
      const task = this.task(input.task_id)
      if (this.taskArchived(input.task_id)) fail('READ_ONLY', '请先恢复已归档的任务')
      const receipt = apply(task)
      return { task: receipt.id, receipt }
    }, payload)
  }
  private commitStudy(input: StudyWrite, apply: () => { task: string | null; receipt: object }, payload = json(input, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)) {
    this.acceptWork()
    this.recovery.assertWrite()
    const { operation_key, workspace_generation, expected_epoch } = input
    const digest = createHash('sha256').update(payload).digest('hex')
    return this.db.transaction(() => {
      const prior = this.operationReceipt(workspace_generation, operation_key)
      if (prior) {
        if (prior.digest !== digest) fail('KEY_REUSED', '操作键已用于其他请求')
        if (!prior.receipt_json) fail('NOT_FOUND', '任务已删除')
        return JSON.parse(prior.receipt_json)
      }
      if (expected_epoch !== this.epoch) fail('STALE_WORKSPACE', '运行环境已改变，请重新加载')
      const result = apply()
      const receipt = { operation_key, ...result.receipt }
      this.db.prepare('INSERT INTO workspace_operation_receipts(workspace_generation,operation_key,digest,task_id,receipt_json) VALUES (?,?,?,?,?)')
        .run(workspace_generation, operation_key, digest, result.task, json(receipt))
      return receipt
    }).immediate()
  }
  private editTask(input: Extract<IpcRequest, { type: 'host.task.edit' }>) {
    return this.workspaceWrite(input, task => {
      const { action, task_id, expected_revision } = input
      if (task.revision !== expected_revision) fail('REVISION_CONFLICT', '任务已更新，请重新核对后再操作')
      if (action === 'move') return { id: task_id, revision: expected_revision, order_revision: this.queries.moveTask(task_id, input.before_task_id, input.order_revision) }
      const title = input.title.trim()
      if (!title || (action === 'duplicate') !== (input.include_materials !== undefined)) fail('INVALID_REQUEST', '请检查任务名称和复制范围')
      if (action === 'rename') {
        this.db.prepare('UPDATE tasks SET title=?,revision=revision+1 WHERE id=?').run(title, task_id)
        return { id: task_id, revision: expected_revision + 1, title }
      }
      const copy = this.create(title).task
      if (input.include_materials) {
        if (task.state !== 'active') fail('READ_ONLY', '请先恢复原任务')
        this.db.prepare('INSERT INTO task_resources SELECT ?,resource_id FROM library_bindings WHERE task_id=? AND active=1').run(copy.id, task_id)
        this.db.prepare('INSERT INTO library_bindings SELECT ?,resource_id,1 FROM task_resources WHERE task_id=?').run(copy.id, copy.id)
        this.db.prepare('UPDATE library_items SET revision=revision+1 WHERE resource_id IN (SELECT resource_id FROM library_bindings WHERE task_id=?)').run(copy.id)
      }
      return { id: copy.id, revision: copy.revision, new_task_id: copy.id }
    })
  }
  create(title: string): Snapshot {
    this.acceptWork()
    this.recovery.assertWrite()
    const taskId = id()
    this.db.transaction(() => {
      this.db.prepare("INSERT INTO tasks VALUES (?,?,'active',1,1)").run(taskId, title)
      this.db.prepare('INSERT INTO surfaces VALUES (?,?,1,?)').run(id(), taskId, json({ slots: [{ id: 'main', groups: [] }] }))
    })()
    return this.snapshot(taskId)
  }
  private bundle(resourceId: string): Bundle {
    const resource = this.one('SELECT * FROM resources WHERE id=?', resourceId)
    this.journal.assertResource(resource)
    if (resource.byte_length > defaults.surface.inline_bundle_bytes) fail('BUNDLE_SIZE_LIMIT', 'Saved bundle exceeds the enabled inline limit')
    const body = resourceBody(this.root, resource as Parameters<typeof resourceBody>[1])
    return JSON.parse(body.toString()) as Bundle
  }
  private checkedBundle(taskId: string, bundle: Bundle, scope: string) {
    const resources = bundleResources(this.db, taskId, bundle)
    const byName = new Map(bundle.references.map((ref, i) => [ref.name, resources[i]!]))
    let imageBytes = 0
    return checkBundle(bundle, scope, name => { const r = byName.get(name); if (!r) fail('RESOURCE_MISSING', 'Resource name is unavailable'); this.journal.assertResource(r); imageBytes += Math.ceil(r.byte_length / 3) * 4; if (imageBytes > 16 * 1024 * 1024) fail('SURFACE_PAGE_SIZE_LIMIT', 'Expanded View images exceed enabled page limit'); return imageUrl(this.root, r) })
  }
  private cancelExport(id: string): void | Promise<void> {
    const reader = this.exportReaders.get(id)
    if (reader) { reader.cancelling = true; return reader.generation.stop().then(() => { this.exportReaders.delete(id); this.exports.cancel(id) }) }
    this.exports.cancel(id)
  }
  private collectExportResources(task: string, history: string, bundleId: string, resources: Map<string, any>): string[] {
    const frozen = JSON.parse(this.one('SELECT evidence_snapshot_json FROM view_history WHERE id=? AND task_id=?', history, task).evidence_snapshot_json)
    if (frozen.resources !== undefined && !Array.isArray(frozen.resources)) fail('EXPORT_HISTORY_INVALID', 'Historical resource facts are invalid')
    for (const resource of [this.one('SELECT * FROM resources WHERE id=?', bundleId), ...(frozen.resources ?? [])]) {
      const current = this.one('SELECT r.* FROM resources r JOIN task_resources t ON t.resource_id=r.id WHERE t.task_id=? AND r.id=?', task, resource.id)
      if (json(current) !== json(resource)) fail('EXPORT_RESOURCE_CHANGED', 'Historical resource metadata changed')
      this.journal.assertResource(resource); resources.set(resource.id, resource)
    }
    return (frozen.resources ?? []).map((r: Row) => r.id)
  }
  private exportCitations(task: string, history: string): NonNullable<ExportInput['views'][number]['citations']> {
    const saved = JSON.parse(this.one('SELECT evidence_snapshot_json FROM view_history WHERE id=? AND task_id=?', history, task).evidence_snapshot_json)
    return (saved.learning_sources ?? []).map((ref: import('../shared/types').SourceRef) => this.learningHarness.exportCitation(task, ref))
  }
  private learningPublicationPending(task: string, history: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM view_history h
      JOIN harness_delivery_receipts published ON ${learningPageReceiptBindingSql('published', 'h')}
      JOIN harness_runs r ON r.id=published.run_id AND r.task_id=h.task_id AND ${currentLearningRunSql('r')}
      JOIN harness_slots s ON s.run_id=r.id AND s.required=1
      LEFT JOIN harness_delivery_receipts confirmed ON confirmed.run_id=s.run_id AND confirmed.slot_key=s.slot_key
      WHERE h.task_id=? AND h.id=? AND confirmed.run_id IS NULL LIMIT 1`).get(task, history)
  }
  private checkViewExport(task: string, view: Row): Row {
    const historical = view.view_id !== undefined
    const history = historical ? view : this.one('SELECT id FROM view_history WHERE task_id=? AND view_id=? AND view_revision=?', task, view.id, view.revision)
    const revision = historical ? view.view_revision : view.revision
    const resources = new Map<string, any>(), resourceIds = this.collectExportResources(task, history.id, view.bundle_resource_id, resources)
    if ([...resources.values()].reduce((bytes, resource) => bytes + resource.byte_length, 0) > 8 * 1024 * 1024) fail('EXPORT_RESOURCE_SIZE_LIMIT', 'Selected immutable resources exceed the enabled 8 MiB source limit; reduce the selection')
    const bundle = this.bundle(view.bundle_resource_id)
    checkPersonalBindings(this.db, task, bundle)
    const diagnostics: import('./static-export').ExportIssue[] = []
    const generated = generateExport({ root: this.root, title: this.task(task).title, resources: [...resources.values()], views: [{ bundle_id: view.bundle_resource_id, resource_ids: resourceIds, fragment_ids: bundle.export.filter(f => f.category === 'learning').map(f => f.id), citations: this.exportCitations(task, history.id), publication_pending: this.learningPublicationPending(task, history.id) }], answers: [] }, issue => diagnostics.push(issue))
    return { id: view.id, revision, view_id: historical ? view.view_id : view.id, history_id: history.id, selection: 'default-learning-only', complete: generated.issues.length === 0, issues: diagnostics, issue_codes: generated.issues, excluded_personal_fragments: bundle.export.filter(f => ['answer', 'feedback', 'mixed_personal'].includes(f.category)).map(f => f.id), notice: 'Checks this View revision only, not a saved file or semantic classification. No export job was created.' }
  }
  private resolveExportSelection(r: Row): { rows: Row[]; selected: SelectedExportAnswer[]; materials: ExportMaterialBinding[]; resources: Map<string, any>; input: ExportInput } {
    const hasMaterials = Object.hasOwn(r, 'material_selection'), uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
    const fields = Object.keys(r).filter(key => !['offset', 'feedback_ids', 'material_selection'].includes(key)).sort().join(',')
    if (!['answer_ids,task_id,type', 'answer_ids,task_id,type,view_ids', 'answer_ids,expected_revision,task_id,type,view_ids', 'answer_ids,expected_revision,fragment_selection,task_id,type,view_ids'].includes(fields) || (r.view_ids !== undefined && (!Array.isArray(r.view_ids) || !hasMaterials && !r.view_ids.length || r.view_ids.length > 50 || new Set(r.view_ids).size !== r.view_ids.length || r.view_ids.some((value: unknown) => typeof value !== 'string'))) || !Array.isArray(r.answer_ids) || r.answer_ids.length > 50 || new Set(r.answer_ids).size !== r.answer_ids.length || r.answer_ids.some((x: unknown) => typeof x !== 'string')) fail('INVALID_REQUEST', 'Invalid export selection')
    if (hasMaterials && (!Array.isArray(r.material_selection) || !r.material_selection.length || r.material_selection.length + (r.view_ids?.length ?? 0) > 50 || new Set(r.material_selection.map((ref: Row) => ref?.document_id)).size !== r.material_selection.length || r.material_selection.some((ref: Row) =>
      !ref || typeof ref !== 'object' || Object.keys(ref).sort().join(',') !== 'document_id,version' || typeof ref.document_id !== 'string' || !uuid.test(ref.document_id) || typeof ref.version !== 'string' || !uuid.test(ref.version)))) fail('INVALID_REQUEST', 'Select published materials by document and version')
    if (r.feedback_ids !== undefined && (!Array.isArray(r.feedback_ids) || r.feedback_ids.length > r.answer_ids.length || new Set(r.feedback_ids).size !== r.feedback_ids.length || r.feedback_ids.some((value: unknown) => typeof value !== 'string' || value.length > 200))) fail('INVALID_REQUEST', 'Invalid explicit feedback selection')
    if (r.fragment_selection !== undefined && (!Array.isArray(r.view_ids) || !Array.isArray(r.fragment_selection) || r.fragment_selection.length !== r.view_ids.length || new Set(r.fragment_selection.map((s: Row) => s?.view_id)).size !== r.view_ids.length || r.fragment_selection.some((s: Row) => !s || Object.keys(s).sort().join(',') !== 'fragment_ids,view_id' || !r.view_ids.includes(s.view_id) || !Array.isArray(s.fragment_ids) || new Set(s.fragment_ids).size !== s.fragment_ids.length || s.fragment_ids.some((id: unknown) => typeof id !== 'string')))) fail('INVALID_REQUEST', 'Fragment selection must cover each explicitly selected View exactly once')
    if (r.expected_revision !== undefined && (!Number.isSafeInteger(r.expected_revision) || this.one('SELECT revision FROM surfaces WHERE task_id=?', r.task_id).revision !== r.expected_revision)) fail('VERSION_CONFLICT', 'Surface changed; reopen the export selection')
    const availableViews = `SELECT v.*,h.id history_id FROM views v JOIN surfaces s ON s.id=v.surface_id JOIN view_history h ON h.view_id=v.id AND h.task_id=s.task_id AND h.view_revision=v.revision WHERE s.task_id=? AND ${currentWorkspacePageSql('s.task_id', 'v.id', 'v.revision')}`
    const rows: Row[] = r.view_ids ? r.view_ids.map((view: string) => this.one(`${availableViews} AND v.id=?`, r.task_id, view)) : hasMaterials ? [] : this.db.prepare(`${availableViews} ORDER BY v.rowid LIMIT 51`).all(r.task_id) as Row[]
    if ((!rows.length && !hasMaterials) || rows.length > 50) fail('EXPORT_VIEW_LIMIT', 'Select 1–50 published materials or Views')
    const resources = new Map<string, any>()
    const documents = (r.material_selection as import('../shared/learning-presentation').LearningFragmentRef[] | undefined ?? []).map(ref => this.learningHarness.materialForExport(r.task_id, ref, true))
    for (const document of documents) for (const resource of document.resources) resources.set(resource.id, resource)
    const collect = (history: string, bundleId: string): string[] => {
      return this.collectExportResources(r.task_id, history, bundleId, resources)
    }
    rows.forEach(v => {
      v.resource_ids = collect(v.history_id, v.bundle_resource_id)
      const bundle = this.bundle(v.bundle_resource_id)
      checkPersonalBindings(this.db, r.task_id, bundle)
      const selection = r.fragment_selection?.find((s: Row) => s.view_id === v.id)
      v.fragments = (selection ? selection.fragment_ids.map((id: string) => {
        const fragment = bundle.export.find(f => f.id === id)
        if (!fragment || fragment.category === 'unclassified') fail('EXPORT_SELECTION_INVALID', 'Selected fragment is missing or unclassified')
        if (fragment.category !== 'learning' && (!fragment.personal_binding || !r.answer_ids.includes(fragment.personal_binding.answer_id))) fail('EXPORT_PERSONAL_SELECTION_REQUIRED', 'Explicitly select the matching answer and original question for each personal fragment')
        return fragment
      }) : bundle.export.filter(f => f.category === 'learning')).map((f: Bundle['export'][number]) => ({ id: f.id, category: f.category, ...(f.personal_binding ? { personal_binding: f.personal_binding } : {}) }))
    })
    let answerBytes = 0
    const countAnswerBytes = (bytes: number) => {
      answerBytes += bytes
      if (answerBytes > 8 * 1024 * 1024) fail('EXPORT_ANSWER_SIZE_LIMIT', 'Selected answers and feedback exceed the enabled 8 MiB limit; reduce the selection')
    }
    const practice = this.learningHarness.practice
    const feedback = new Map<string, { answer_id: string; message_id: string; text: string }>()
    for (const id of r.feedback_ids ?? []) {
      const item = practice.exportFeedback(r.task_id, { feedbackId: id }) ?? exportLearningFeedback(this.db, r.task_id, id, r.answer_ids)
      if (!r.answer_ids.includes(item.answer_id) || feedback.has(item.answer_id)) fail('EXPORT_FEEDBACK_UNAVAILABLE', 'Select at most one confirmed feedback for each selected answer.')
      countAnswerBytes(Buffer.byteLength(item.text))
      feedback.set(item.answer_id, item)
    }
    const selected: SelectedExportAnswer[] = r.answer_ids.map((answer: string): SelectedExportAnswer => {
      const item = feedback.get(answer), base = { answer_id: answer, ...(item ? { feedback_id: item.message_id } : {}) }
      const attempt = practice.exportAttempt(r.task_id, answer)
      if (attempt) {
        const { question, response } = attempt, snapshot = this.learningHarness.questionForExport(r.task_id, question)
        countAnswerBytes(Buffer.byteLength(json(response)))
        return { binding: { ...base, question }, input: { practice_question: snapshot,
          value: 'text' in response ? response.text : snapshot.body.choices?.[response.choice] ?? response,
          label: `正式作答 · 原题版本 ${question.question_revision}`, feedback: item?.text } }
      }
      countAnswerBytes(this.one('SELECT length(CAST(value_json AS BLOB)) n FROM answers WHERE id=? AND task_id=?', answer, r.task_id).n)
      const row = this.one(`SELECT a.id,a.value_json,h.id history_id,h.view_id,h.view_revision,h.bundle_resource_id FROM answers a
        JOIN view_history h ON h.id=a.view_history_id AND h.task_id=a.task_id JOIN records m ON m.id=a.event_id AND m.task_id=a.task_id AND m.kind='answer.submitted'
        WHERE a.id=? AND a.task_id=? AND ${currentWorkspacePageSql('h.task_id', 'h.view_id', 'h.view_revision')}`, answer, r.task_id)
      return { binding: { ...base, history_id: row.history_id }, originalView: { id: row.view_id, revision: row.view_revision, history_id: row.history_id },
        input: { bundle_id: row.bundle_resource_id, resource_ids: collect(row.history_id, row.bundle_resource_id), value: JSON.parse(row.value_json),
          label: `正式作答 · 原题版本 ${row.view_revision}`, feedback: item?.text, citations: this.exportCitations(r.task_id, row.history_id) } }
    })
    if ([...resources.values()].reduce((bytes, resource) => bytes + resource.byte_length, 0) > 8 * 1024 * 1024) fail('EXPORT_RESOURCE_SIZE_LIMIT', 'Selected immutable resources exceed the enabled 8 MiB source limit; reduce the selection')
    const task = this.task(r.task_id)
    const input: ExportInput = {
      root: this.root, title: task.title, resources: [...resources.values()], ...(documents.length ? { materials: documents.map(document => document.material) } : {}),
      views: rows.map(v => ({ bundle_id: v.bundle_resource_id, resource_ids: v.resource_ids, fragment_ids: v.fragments.map((f: Row) => f.id),
        citations: v.fragments.length ? this.exportCitations(r.task_id, v.history_id) : [], publication_pending: this.learningPublicationPending(r.task_id, v.history_id) })),
      answers: selected.map(answer => answer.input)
    }
    return { rows, selected, materials: documents.map(document => document.binding), resources, input }
  }
  private assertExportSelectionReadable(job: ExportJob): void {
    const fixed = job.snapshot as ExportSelectionBindings | null
    if (fixed?.version !== 3 && fixed?.version !== 4 && fixed?.version !== 5) return
    const verify = (history: Row, selected: boolean) => {
      this.collectExportResources(job.task_id, history.id, history.bundle_resource_id, new Map())
      if (selected) this.exportCitations(job.task_id, history.id)
    }
    try {
      if (fixed.version !== 3) for (const material of fixed.materials) {
        const { document_id, version } = material
        const current = this.learningHarness.materialForExport(job.task_id, { document_id, version }, true)
        if (!isDeepStrictEqual(material, current.binding)) fail('EXPORT_SOURCE_CHANGED', 'A material dependency changed')
        for (const resource of current.resources) if (!isDeepStrictEqual(job.resources.find(item => item.id === resource.id), resource)) fail('EXPORT_SOURCE_CHANGED', 'A material image changed')
      }
      for (const view of fixed.views) verify(this.one('SELECT id,bundle_resource_id FROM view_history WHERE id=? AND task_id=? AND view_id=? AND view_revision=?', view.history_id, job.task_id, view.view_id, view.view_revision), view.fragments.length > 0)
      for (const answer of fixed.answers) {
        if ('question' in answer) {
          const practice = this.learningHarness.practice
          const attempt = practice.exportAttempt(job.task_id, answer.answer_id)
          if (!isDeepStrictEqual(attempt?.question, answer.question)) fail('EXPORT_SOURCE_CHANGED', 'A submitted answer no longer matches its original question')
          this.learningHarness.questionForExport(job.task_id, answer.question)
          if (answer.feedback_id && practice.exportFeedback(job.task_id, { feedbackId: answer.feedback_id })?.answer_id !== answer.answer_id)
            fail('EXPORT_SOURCE_CHANGED', 'Feedback no longer matches the selected answer')
          continue
        }
        const history = this.one(`SELECT h.id,h.bundle_resource_id FROM answers a JOIN records m ON m.id=a.event_id AND m.task_id=a.task_id AND m.kind='answer.submitted'
          JOIN view_history h ON h.id=a.view_history_id AND h.task_id=a.task_id
          WHERE a.id=? AND a.task_id=? AND a.view_history_id=?`, answer.answer_id, job.task_id, answer.history_id)
        verify(history, true)
        if (answer.feedback_id) exportLearningFeedback(this.db, job.task_id, answer.feedback_id, [answer.answer_id])
      }
    } catch (error) {
      if (error instanceof ContractError) fail('EXPORT_SOURCE_CHANGED', 'An original selection is no longer available. Cancel this preview and confirm a new selection.')
      throw error
    }
  }
  private exportDiagnostic(issue: ExportIssue, { rows, selected, input }: ReturnType<RuntimeStore['resolveExportSelection']>): ExportIssue & Row {
    if (issue.material_index !== undefined) {
      const { document_id, version, title } = input.materials![issue.material_index]!
      return { ...issue, source: 'learning_material', document_id, version, title }
    }
    if (issue.answer_index !== undefined) {
      const answer = selected[issue.answer_index]!, source = answer.originalView!
      return { ...issue, source: 'original_question', view_id: source.id, revision: source.revision, history_id: source.history_id, answer_id: answer.binding.answer_id }
    }
    const source = rows[issue.view_index]!
    return { ...issue, source: 'current_view', view_id: source.id, revision: source.revision, history_id: source.history_id }
  }
  private exportRequest(r: Row): unknown {
    if (typeof r.task_id !== 'string') fail('INVALID_REQUEST', 'Export requires a task')
    this.task(r.task_id)
    if (r.type === 'export.list' && Object.keys(r).sort().join(',') === 'task_id,type') return this.exports.list(r.task_id)
    if (r.type === 'export.answers') {
      if (Object.keys(r).some(key => !['type', 'task_id', 'cursor'].includes(key)) || r.cursor !== undefined && (typeof r.cursor !== 'string' || !r.cursor || r.cursor.length > 4096)) fail('INVALID_REQUEST', 'Invalid export answer directory')
      return this.queries.exportAnswers(r.task_id, r.cursor)
    }
    if (r.type === 'export.feedback') {
      const ident = (value: unknown) => typeof value === 'string' && !!value && value.length <= 200
      if (Object.keys(r).some(key => !['type','task_id','answer_id','before','feedback_id'].includes(key)) || !ident(r.answer_id)
        || r.feedback_id !== undefined && (!ident(r.feedback_id) || r.before !== undefined)
        || r.before !== undefined && (!Number.isSafeInteger(r.before) || r.before < 1)) fail('INVALID_REQUEST', 'Invalid export feedback directory')
      const practice = this.learningHarness.practice
      const attempt = practice.exportAttempt(r.task_id, r.answer_id), before = r.before ?? Number.MAX_SAFE_INTEGER
      try {
        if (attempt) this.learningHarness.questionForExport(r.task_id, attempt.question)
        else {
          const row = this.one(`SELECT h.id,h.bundle_resource_id FROM answers a
            JOIN records m ON m.id=a.event_id AND m.task_id=a.task_id AND m.kind='answer.submitted'
            JOIN view_history h ON h.id=a.view_history_id AND h.task_id=a.task_id
            WHERE a.id=? AND a.task_id=? AND ${currentWorkspacePageSql('h.task_id', 'h.view_id', 'h.view_revision')}`, r.answer_id, r.task_id)
          this.collectExportResources(r.task_id, row.id, row.bundle_resource_id, new Map())
          this.exportCitations(r.task_id, row.id)
        }
      } catch (error) {
        if (error instanceof ContractError) return fail('EXPORT_FEEDBACK_UNAVAILABLE', 'The original answer or question is no longer readable.')
        throw error
      }
      const rows = attempt ? practice.listExportFeedback(r.task_id, r.answer_id, before, r.feedback_id)
        : listFormFeedback(this.db, r.task_id, r.answer_id, before, r.feedback_id)
      if (r.feedback_id && !rows.length) return fail('EXPORT_FEEDBACK_UNAVAILABLE', 'The selected feedback is no longer readable for this answer.')
      const items = rows.slice(0, 20)
      return { items, next_before: rows.length > items.length ? items.at(-1)!.ordinal : null }
    }
    if (r.type === 'export.catalog') {
      if (Object.keys(r).sort().join(',') !== 'expected_revision,offset,task_id,type' || !Number.isSafeInteger(r.offset) || r.offset < 0 || !Number.isSafeInteger(r.expected_revision)) fail('INVALID_REQUEST', 'Invalid export directory')
      const surface = this.one('SELECT id,revision,layout_json FROM surfaces WHERE task_id=?', r.task_id)
      if (surface.revision !== r.expected_revision) fail('VERSION_CONFLICT', 'Surface changed; reopen the export selection')
      const ids = this.visibleViewOrder(r.task_id, surface.id, JSON.parse(surface.layout_json).slots.flatMap((slot: Row) => slot.groups.flatMap((group: Row) => group.views)))
      return { items: ids.slice(r.offset, r.offset + 20).map(id => {
        const row = this.one('SELECT v.id,v.revision,v.bundle_resource_id,h.id history_id FROM views v JOIN surfaces s ON s.id=v.surface_id JOIN view_history h ON h.view_id=v.id AND h.view_revision=v.revision WHERE s.task_id=? AND v.id=?', r.task_id, id)
        const bundle = this.bundle(row.bundle_resource_id)
        return { id: row.id, revision: row.revision, history_id: row.history_id, fragments: bundle.export.map(f => ({ id: f.id, category: f.category, ...(f.personal_binding ? { personal_binding: f.personal_binding } : {}), selectable: f.category !== 'unclassified' && (f.category === 'learning' || !!f.personal_binding) })) }
      }), offset: r.offset, total: ids.length, revision: surface.revision }
    }
    if (r.type === 'export.check') {
      if (r.offset !== undefined && (!Number.isSafeInteger(r.offset) || r.offset < 0)) fail('INVALID_REQUEST', 'Invalid export diagnosis offset')
      const resolved = this.resolveExportSelection(r), { input } = resolved
      const issues: Row[] = []
      const generated = generateExport(input, issue => issues.push(this.exportDiagnostic(issue, resolved)))
      const offset = r.offset ?? 0
      return { complete: generated.issues.length === 0, selection_hash: createHash('sha256').update(json([input, issues, generated.issues])).digest('hex'), issues: issues.slice(offset, offset + 50), issue_count: issues.length, offset, next_offset: offset + 50 < issues.length ? offset + 50 : null, notice: 'Read-only check of this exact selection, including frozen original questions. No job or pin was created. Actual export validates again.' }
    }
    if (r.type === 'export.check.start') {
      if (Object.hasOwn(r, 'offset')) fail('INVALID_REQUEST', 'Start does not accept a diagnosis offset')
      if (this.exportChecks.busy()) fail('EXPORT_CHECK_BUSY', 'Cancel the active check and wait for worker exit before starting another')
      const request = JSON.parse(json(r)), resolved = this.resolveExportSelection(request)
      const identity = (value: typeof resolved) => json([value.rows.map(v => [v.id, v.revision, v.history_id, v.fragments]), value.selected.map(answer => answer.binding), value.input])
      const source = identity(resolved), captured = captureCheck(resolved.input), fingerprint = captured.fingerprint, epoch = this.epoch
      return this.exportChecks.start(r.task_id, captured, () => {
        if (this.closed || this.epoch !== epoch) fail('EXPORT_SOURCE_CHANGED', 'Runtime generation changed')
        this.task(request.task_id)
        const next = this.resolveExportSelection(request)
        if (identity(next) !== source || captureCheck(next.input).fingerprint !== fingerprint) fail('EXPORT_SOURCE_CHANGED', 'Selection or verified resource source changed')
      }, result => ({ ...result, issues: result.issues.map(issue => this.exportDiagnostic(issue, resolved)) }))
    }
    if (r.type === 'export.check.status' || r.type === 'export.check.cancel') {
      if (Object.keys(r).filter(key => key !== 'offset').sort().join(',') !== 'check_id,task_id,type' || typeof r.check_id !== 'string' || (r.offset !== undefined && (r.type !== 'export.check.status' || !Number.isSafeInteger(r.offset) || r.offset < 0))) fail('INVALID_REQUEST', 'Invalid ephemeral check lookup')
      return r.type === 'export.check.cancel' ? this.exportChecks.cancel(r.task_id, r.check_id) : this.exportChecks.status(r.task_id, r.check_id, r.offset ?? 0)
    }
    if (r.type === 'export.prepare') {
      if (Object.hasOwn(r, 'offset')) fail('INVALID_REQUEST', 'Export prepare does not accept a diagnosis offset')
      this.recovery.assertWrite()
      const { rows, selected, materials, resources, input } = this.resolveExportSelection(r)
      const answers = selected.map(answer => answer.binding), task = this.task(r.task_id)
      const version = answers.some(answer => 'question' in answer) ? { version: 5, materials } : materials.length ? { version: 4, materials } : { version: 3 }
      const job = this.exports.create(task.id, this.epoch, this.journal.selected(), [...resources.values()], { ...version, title: task.title, views: rows.map(v => ({ view_id: v.id, history_id: v.history_id, view_revision: v.revision, fragments: v.fragments })), answer_ids: r.answer_ids, answers })
      if (!this.exportRunner) {
        try { const result = generateExport(input), preview = this.exports.preview(job.id, result.html, result.issues); return { ...this.exports.public(job.id), html: preview.html } }
        catch (error) { this.exports.generationFailed(job.id, error instanceof ContractError ? error.code : 'EXPORT_GENERATION_FAILED'); throw error }
      }
      try {
        const reader = { generation: this.exportRunner(input), cancelling: false }
        this.exportReaders.set(job.id, reader)
        void reader.generation.result.then(result => {
          if (!this.closed && !reader.cancelling && this.exports.get(job.id).phase === 'preparing') {
            this.assertExportSelectionReadable(job)
            this.exports.preview(job.id, result.html, result.issues)
          }
        }).catch(error => {
          if (!this.closed && !reader.cancelling) this.exports.generationFailed(job.id, error instanceof ContractError ? error.code : 'EXPORT_GENERATION_FAILED')
        }).finally(() => { if (!reader.cancelling) this.exportReaders.delete(job.id) }).catch(() => {})
        return this.exports.public(job.id)
      } catch (error) { this.exports.generationFailed(job.id, 'EXPORT_GENERATION_FAILED'); throw error }
    }
    if (typeof r.operation_id !== 'string') fail('INVALID_REQUEST', 'Export requires its original operation ID')
    const job = this.exports.get(r.operation_id)
    if (job.task_id !== r.task_id) fail('EXPORT_NOT_FOUND', 'Export is not in this task')
    if (r.type === 'export.status' && Object.keys(r).sort().join(',') === 'operation_id,task_id,type') {
      if (job.phase === 'preview') this.assertExportSelectionReadable(job)
      return this.exports.public(job)
    }
    if (r.type === 'export.cancel' && Object.keys(r).sort().join(',') === 'operation_id,task_id,type') { const stopped = this.cancelExport(job.id); return stopped ? stopped.then(() => this.exports.public(job.id)) : this.exports.public(job.id) }
    if (r.type === 'export.preview' && Object.keys(r).sort().join(',') === 'operation_id,task_id,type' && job.phase === 'preview') {
      this.assertExportSelectionReadable(job); return { ...this.exports.public(job), html: job.html }
    }
    if (r.type === 'export.internal.inspect' && Object.keys(r).sort().join(',') === 'operation_id,task_id,type' && job.phase === 'unknown' && job.destination) return { html: job.html, destination: job.destination }
    if (r.type === 'export.internal.resolve' && Object.keys(r).sort().join(',') === 'operation_id,phase,task_id,type' && ['saved', 'failed'].includes(r.phase)) { this.exports.resolve(job.id, r.phase); return this.exports.public(job.id) }
    if (job.epoch !== this.epoch || job.selected !== this.journal.selected()) fail('EXPORT_SOURCE_INVALID', 'Old export cannot resume after restart or generation change')
    if (r.type === 'export.internal.valid' && Object.keys(r).sort().join(',') === 'operation_id,task_id,type' && job.phase === 'saving') {
      this.recovery.assertWrite()
      this.assertExportSelectionReadable(job)
      return { valid: true }
    }
    if (r.type === 'export.internal.begin' && Object.keys(r).sort().join(',') === 'operation_id,partial,target,task_id,temporary,type' && typeof r.partial === 'boolean' && typeof r.target === 'string' && typeof r.temporary === 'string') {
      this.recovery.assertWrite()
      this.assertExportSelectionReadable(job)
      for (const resource of job.resources) { this.journal.assertResource(resource); const current = this.one('SELECT * FROM resources WHERE id=?', resource.id); if (json(current) !== json(resource)) fail('EXPORT_RESOURCE_CHANGED', 'Export resource metadata changed') }
      const next = this.exports.beginSave(job.id, r.target, r.temporary, r.partial)
      return { html: next.html, ...this.exports.public(job.id) }
    }
    if (r.type === 'export.internal.finish' && Object.keys(r).sort().join(',') === 'operation_id,phase,reason,task_id,type' && ['saved', 'failed', 'unknown'].includes(r.phase) && (r.reason === null || typeof r.reason === 'string' && /^[A-Z_]+$/.test(r.reason))) {
      this.exports.finish(job.id, r.phase, r.reason); return this.exports.public(job.id)
    }
    if (r.type === 'export.internal.created' && Object.keys(r).sort().join(',') === 'identity,operation_id,task_id,type') { this.exports.created(job.id, r.identity); return this.exports.public(job.id) }
    fail('INVALID_REQUEST', 'Invalid export operation')
  }
  snapshot(taskId: string, viewOffset = 0): Snapshot {
    if ((this.recovery.status() as Row).phase === 'idle') {
      this.settlePluginCleanup()
    }
    const row = this.task(taskId)
    const task: Task = { id: row.id, title: row.title, state: row.state, revision: row.revision }
    const surface = this.one('SELECT * FROM surfaces WHERE task_id=?', taskId)
    const totalStored = this.one('SELECT count(*) n FROM views WHERE surface_id=?', surface.id).n
    const layout = JSON.parse(surface.layout_json) as NonNullable<Snapshot['surface']['layout']>, stored = layout.slots.flatMap(slot => slot.groups.flatMap(group => group.views))
    if (new Set(stored).size !== totalStored || stored.length !== totalStored) fail('INVALID_LAYOUT', 'Persisted layout does not match current Views')
    const ordered = this.visibleViewOrder(taskId, surface.id, stored), total = ordered.length
    const offset = Math.min(viewOffset, Math.max(0, Math.floor((total - 1) / 10) * 10))
    const rows = ordered.slice(offset, offset + 10).map(viewId => this.one('SELECT * FROM views WHERE surface_id=? AND id=?', surface.id, viewId))
    const pageLayout = filterWorkspaceLayout(layout, new Set(rows.map(v => v.id)))
    let renderedBytes = 0
    const views = rows.map(v => {
      const bundle = this.bundle(v.bundle_resource_id)
      let checked: ReturnType<typeof checkBundle>, error: { code: string; message: string } | undefined
      try { checked = this.checkedBundle(taskId, bundle, 'v-' + v.id) }
      catch (cause) {
        if (!(cause instanceof ContractError) || cause.code !== 'VIEW_TOP_LAYER_DISABLED') throw cause
        checked = { bundle, html: '', css: '' }
        error = { code: cause.code, message: '此 View 含越界原生界面行为，已阻止呈现。原内容、草稿和历史仍保留。' }
      }
      renderedBytes += Buffer.byteLength(checked.html) + Buffer.byteLength(checked.css) + Buffer.byteLength(v.draft_json) + Buffer.byteLength(json(checked.bundle))
      if (renderedBytes > 16 * 1024 * 1024) fail('SURFACE_PAGE_SIZE_LIMIT', 'Enabled View page exceeds 16 MiB; use fewer or smaller resources')
      const chapters = new ChapterState(this.db)
      const manifest = chapters.manifest(taskId, v.id)
      return { id: v.id, revision: v.revision, state_revision: v.state_revision, draft: JSON.parse(v.draft_json), bundle: checked.bundle, presentation: { html: checked.html, css: checked.css, ...(error ? { error } : {}) }, ...(manifest && manifest.view_revision === v.revision ? { chapter_manifest: manifest } : {}) }
    })
    const harness = harnessTaskProjection(this.db, taskId, run => this.learningHarness.preview(run), authorityLearningVariant.identity)
    const boardRecords = `AND (r.kind IN ('answer.submitted','material.imported','material.removed','library.bound','library.unbound') OR (r.kind!='conversation.delivery' AND ${currentConversationMessage}))
      AND ${workspaceAnswerEventSql('r')}`
    return {
      runtime_epoch: this.epoch, workspace_generation: this.journal.workspaceIdentity(), task, task_archived: this.taskArchived(taskId), surface: { id: surface.id, revision: surface.revision, layout: pageLayout }, view_page: { offset, limit: 10, total },
      ...(harness ? { harness } : {}),
      task_data: { items: this.db.prepare('SELECT id,revision FROM task_data WHERE task_id=? ORDER BY rowid DESC LIMIT 200').all(taskId) as { id: string; revision: number }[], total: this.one('SELECT count(*) AS total FROM task_data WHERE task_id=?', taskId).total },
      views,
      approval_total: this.one(`SELECT count(*) n FROM approvals p JOIN actions a ON a.id=p.action_id WHERE a.task_id=? ${this.boardApprovalFilter()}`, taskId).n,
      record_total: this.one(`SELECT count(*) n FROM records r WHERE task_id=? ${boardRecords}`, taskId).n,
      approvals: this.approvals(taskId),
      message_requests: this.requests.messageRequests(taskId),
      agent_thread: activeThread(this.db, taskId), agent_threads: agentThreads(this.db, taskId),
      history_reset:this.db.prepare("SELECT id FROM records WHERE task_id=? AND kind IN ('conversation.thread','conversation.cleared','learning.material.deleted') ORDER BY sequence DESC LIMIT 1").pluck().get(taskId) as string|undefined,
      surface_updates: [...this.surfaceWaiters].filter(([action, w]) => w.taskId === taskId && (this.db.prepare(`SELECT 1 FROM actions a WHERE a.id=? AND a.task_id=? ${this.boardApprovalFilter()}`).get(action, taskId))).map(([action_id, w]) => ({ action_id, run_id: w.runId, request: { input: { operations: (w.request as Row).input.operations.map((op: Row) => ({ type: op.type, ...(op.view_id ? { view_id: op.view_id } : {}) })) } }, request_truncated: true, reset_requires_confirmation: w.reset, expires_at: w.expires })),
      runs: harness?.runs.map(({ preview: _preview, activity: _activity, ...run }) => run) ?? [],
      records: boundedRecent((this.db.prepare(`SELECT id,kind,created_at,CASE WHEN length(CAST(payload_json AS BLOB))<=4096 THEN payload_json ELSE json_object('text',substr(json_extract(payload_json,'$.text'),1,600),'truncated',json('true'),'original_event_id',id,'feedback_for',json_extract(payload_json,'$.feedback_for')) END payload_json FROM records r WHERE task_id=? ${boardRecords} ORDER BY sequence DESC LIMIT 200`).all(taskId) as Row[]).map(r => ({ id: r.id, kind: r.kind, payload: snapshotValue(r.payload_json, { kind: 'event', id: r.id }), created_at: r.created_at })), 96 * 1024).reverse(),
      answer_total: this.one('SELECT count(*) AS n FROM answers WHERE task_id=?', taskId).n,
      answers: boundedRecent((this.db.prepare("SELECT id,created_at,CASE WHEN length(CAST(raw_json AS BLOB))+length(CAST(value_json AS BLOB))<=4096 THEN raw_json ELSE 'null' END raw_json,CASE WHEN length(CAST(raw_json AS BLOB))+length(CAST(value_json AS BLOB))<=4096 THEN value_json END value_json FROM answers WHERE task_id=? ORDER BY rowid DESC LIMIT 200").all(taskId) as Row[]).map(a => ({ id: a.id, raw: JSON.parse(a.raw_json), value: a.value_json === null ? null : JSON.parse(a.value_json), ...(a.value_json === null ? { truncated: true } : {}), created_at: a.created_at })), 96 * 1024).reverse()
    }
  }
  private visibleViewOrder(task: string, surface: string, stored: string[]): string[] {
    const available = workspaceViewIds(this.db, task, surface)
    return stored.filter(view => available.has(view))
  }
  private taskArchived(task: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM task_organization WHERE task_id=? AND archived=1').get(task)
  }
  private subscribe(task: string, viewOffset = 0, after?: Extract<IpcRequest, { type: 'sync.subscribe' }>['after']): unknown {
    if ((this.recovery.status() as Row).phase === 'idle') this.settlePluginCleanup()
    this.task(task)
    const pageKey = json([task, viewOffset])
    const facts = json([
      this.one('SELECT revision FROM tasks WHERE id=?', task), this.taskArchived(task),
      this.db.prepare('SELECT revision,state_revision FROM views WHERE surface_id IN (SELECT id FROM surfaces WHERE task_id=?) ORDER BY id').all(task),
      harnessCursor(this.db, task, authorityLearningVariant.identity), activeAttempts(this.db, task, authorityLearningVariant.identity), this.learningHarness.previewVersion(task),
      this.requests.messageRequests(task),
      this.approvals(task),
      [...this.surfaceWaiters].filter(([, value]) => value.taskId === task).map(([key]) => key)
    ])
    let cached = this.syncFacts.get(pageKey)
    if (!cached || cached.key !== facts) { cached = { key: facts, snapshot: this.snapshot(task, viewOffset) }; this.syncFacts.set(pageKey, cached) }
    if (this.syncFacts.size > 8) for (const key of this.syncFacts.keys()) if (key !== pageKey) { this.syncFacts.delete(key); break }
    return this.sync.subscribe(cached.snapshot, (after?.view_offset ?? 0) === viewOffset ? after : undefined, viewOffset)
  }
  private view(taskId: string, viewId: string, revision: number, stateRevision: number): Row {
    this.task(taskId)
    const v = this.one(`SELECT v.* FROM views v JOIN surfaces s ON s.id=v.surface_id WHERE v.id=? AND s.task_id=? AND ${currentWorkspacePageSql('s.task_id', 'v.id', 'v.revision')}`, viewId, taskId)
    if (v.revision !== revision || v.state_revision !== stateRevision) fail('VERSION_CONFLICT', 'Content or draft changed; retain local input and reload remote state')
    return v
  }
  private qualify(taskId: string, runId: string): Row {
    this.acceptWork()
    this.journal.assertMaterials(this.db.prepare('SELECT r.id,r.storage_key FROM resources r JOIN task_resources t ON t.resource_id=r.id WHERE t.task_id=?').all(taskId) as Row[])
    this.recovery.assertWrite()
    if (this.closed) fail('SOURCE_INVALID', 'Runtime closed')
    if (this.task(taskId).state !== 'active') fail('SOURCE_INVALID', 'Task is not active')
    const run = this.one('SELECT * FROM runs WHERE id=? AND task_id=?', runId, taskId)
    if (!run.commit_valid || !['running', 'waiting'].includes(run.state) || run.runtime_epoch !== this.epoch) fail('SOURCE_INVALID', 'Run has no commit permission')
    return run
  }
  private modelConfiguration(raw: import('../shared/contracts.generated').HostModelRequest): unknown {
    switch (raw.type) {
      case 'model.configure': return this.models.configureConnection(raw)
      case 'model.thinking': return this.models.setThinking(raw)
      case 'model.channel.configure': return this.models.configureChannel(raw)
      case 'model.channel.model': return this.models.configureChannelModel(raw)
      case 'model.channel.remove': return this.models.removeChannel(raw.channel_id)
      case 'model.channel.discover': return this.models.discoverChannel(raw.channel_id, raw.operation_id)
      case 'model.list': return { models: this.models.list(), channels: this.models.channelList(), storage: this.models.storageStatus(), approval: { mode: this.approvalMode, model_id: this.approvalModel }, features: { view_replacement: this.features.viewReplacement, learning_harness: this.learningPreflight, monty: this.learningPreflight && this.monty.available } }
      case 'model.test':
        if (raw.capabilities && raw.role) fail('INVALID_REQUEST', 'Choose either capability or role verification')
        if (raw.capabilities) return this.models.testCapabilities(raw.model_id, raw.operation_id)
        return raw.role ? this.models.test(raw.model_id, raw.role, raw.operation_id) : this.models.testConnection(raw.model_id, raw.operation_id)
      case 'model.discover': return this.models.discover(raw.model_id, raw.operation_id, raw.include_metadata)
      case 'model.probe': return this.models.probe(raw)
      case 'model.cancel': return this.models.cancel(raw.operation_id)
      case 'model.remove': return this.models.removeConnection(raw.model_id).then(() => ({ removed: true }))
      case 'model.remember': return this.models.remember(raw.model_id).then(() => ({ remembered: true }))
      case 'model.credential.delete': return this.models.deleteCredential(raw.model_id).then(() => ({ deleted: true }))
      case 'approval.configure': {
        if (raw.mode === 'assisted') {
          if (!raw.confirm_external_processing) fail('CONFIRMATION_REQUIRED', 'Explicitly confirm sending necessary approval data to this service')
          if (!raw.model_id) fail('MODEL_NOT_CONFIGURED', 'Select a configured approval model')
        }
        return this.models.setApprovalModel(raw.mode === 'assisted' ? raw.model_id : '')
      }
    }
  }
  private boardApprovalFilter(): string {
    return `AND ${workspaceActionSql('a')}`
  }
  private approvals(taskId: string): Snapshot['approvals'] {
    return boundedRecent((this.db.prepare(`SELECT p.id,p.action_id,p.decision,p.validity,p.handling,p.mode,p.expires_at,CASE WHEN length(CAST(p.evaluation_json AS BLOB))<=4096 THEN p.evaluation_json ELSE NULL END evaluation_json,CASE WHEN length(CAST(CASE WHEN json_extract(p.binding_json,'$.version')=2 THEN json_extract(p.binding_json,'$.resolved') ELSE a.request_json END AS BLOB))<=4096 THEN CASE WHEN json_extract(p.binding_json,'$.version')=2 THEN json_extract(p.binding_json,'$.resolved') ELSE a.request_json END END request_json,json_extract(a.request_json,'$.type') request_type,substr(json_extract(a.request_json,'$.capability'),1,160) capability,substr(COALESCE(json_extract(a.source_json,'$.edit_target_label'),json_extract(a.request_json,'$.id')),1,160) target_id,COALESCE(json_extract(a.source_json,'$.approval_operations'),CASE WHEN json_extract(a.request_json,'$.type')='surface.update' THEN (SELECT json_group_array(DISTINCT json_extract(value,'$.type')) FROM json_each(a.request_json,'$.operations')) END) operation_types,a.run_id,json_extract(a.source_json,'$.harness.run_id') harness_run,h.input_record_id harness_message,a.result FROM approvals p JOIN actions a ON a.id=p.action_id LEFT JOIN harness_runs h ON h.task_id=a.task_id AND h.id=json_extract(a.source_json,'$.harness.run_id') WHERE a.task_id=? ${this.boardApprovalFilter()} ORDER BY CASE WHEN p.decision='pending' AND p.validity='valid' THEN 0 ELSE 1 END,a.rowid DESC LIMIT 100`).all(taskId) as Row[]).map(p => ({ id: p.id, action_id: p.action_id, run_id: p.run_id ?? p.harness_run, ...(p.decision === 'pending' && p.validity === 'valid' && p.harness_message ? { message_ids: [p.harness_message] } : {}), decision: p.decision, validity: p.validity, handling: p.handling, mode: p.mode, expires_at: p.expires_at, summary: { type: p.request_type, ...(p.capability || p.target_id ? { target: p.capability || p.target_id } : {}), ...(p.operation_types ? { operations: JSON.parse(p.operation_types) } : {}) }, request: p.request_json ? JSON.parse(p.request_json) : { type: 'long_request', source: { kind: 'action', id: p.action_id } }, ...(p.request_json ? {} : { request_truncated: true }), evaluation: p.evaluation_json ? snapshotValue(p.evaluation_json, { kind: 'approval', id: p.id }) : null, result: p.result })), 96 * 1024)
  }
  private query(taskId: string, request: Extract<ModelRequest, { type: 'list' | 'read' }>, source = 'host'): unknown {
    if (request.type === 'read' && modelReadOptions(request)) return this.readCursors.read(taskId, source, request, restored => this.queryPage(taskId, restored, source))
    return this.queryPage(taskId, request, source)
  }
  private queryPage(taskId: string, request: Extract<ModelRequest, { type: 'list' | 'read' }>, source: string): unknown {
    if (request.type === 'read' && request.input.target.kind !== 'resource' && (request.input.content || request.input.cursor?.startsWith('c.'))) fail('RESOURCE_RANGE_INVALID', 'Content selection applies only to immutable text resources')
    this.journal.assertMaterials(this.db.prepare('SELECT r.id,r.storage_key FROM resources r JOIN task_resources t ON t.resource_id=r.id WHERE t.task_id=?').all(taskId) as Row[])
    this.task(taskId)
    const kind = request.type === 'list' ? request.input.kind : request.input.target.kind
    if (request.type === 'read' && (kind === 'call' || kind === 'action')) {
      const from = kind === 'call' ? 'calls c' : 'actions a JOIN calls c ON c.id=a.call_id AND c.task_id=a.task_id'
      const target = kind === 'call' ? 'c' : 'a'
      const operation = this.db.prepare(`SELECT c.id FROM ${from} WHERE ${target}.id=? AND ${target}.task_id=?
        AND ${kind === 'call' ? workspaceCallSql('c') : workspaceActionSql('a')}
        AND c.capability_id LIKE 'plugin:%' AND json_extract(c.limits_json,'$.harness.run_id') IS NOT NULL
        AND json_extract(c.limits_json,'$.effect') IN ('task-write','external-write')`).pluck().get(request.input.target.id, taskId) as string | undefined
      if (operation) this.authorizedPluginOriginal(taskId, operation)
    }
    if (kind === 'summary') {
      if (request.type === 'list') return { items: [], next_cursor: null }
      fail('NOT_FOUND', 'No current summary is available')
    }
    if (kind === 'plugin' || kind === 'capability') {
      const epoch = this.epoch
      return this.pluginQueries.query(taskId, source, request).then(result => {
        if (this.closed || this.epoch !== epoch) fail('QUERY_SOURCE_CHANGED', 'Runtime changed during plugin query; restart the query explicitly')
        this.task(taskId)
        return result
      })
    }
    return this.queries.query(taskId, source, request)
  }
  private validateDataReferences(taskId: string, references: { name: string; target: { kind: string; id: string; expected_revision?: number } }[], format = diagnosticContext('tool.call', 'tool_arguments', 'resubmit_tool_call'), base = '/references'): void {
    const names = new Set<string>()
    for (const [index, reference] of references.entries()) {
      if (names.has(reference.name)) throw structuredError('INVALID_REFERENCES', format, [issue('DUPLICATE_REFERENCE_NAME', `${base}/${index}/name`, 'A name unique within references', 'Give this reference an unused name or remove the duplicate.')], 'Reference names must be locally unique')
      names.add(reference.name)
      const targetPath = `${base}/${index}/target`
      if (reference.target.kind === 'task_data') {
        if (reference.target.expected_revision === undefined) throw structuredError('INVALID_REFERENCES', format, [issue('REQUIRED_FIELD', `${targetPath}/expected_revision`, 'The exact revision of the referenced task_data', 'Read the authorized task_data and set expected_revision to its current revision.')], 'Task data references require an exact expected_revision')
        const target = this.db.prepare('SELECT revision FROM task_data WHERE id=? AND task_id=?').get(reference.target.id, taskId) as Row | undefined
        if (!target) fail('REFERENCE_UNAVAILABLE', 'Referenced data is unavailable within this task')
        if (target.revision !== reference.target.expected_revision) fail('VERSION_CONFLICT', 'Referenced data revision changed; read the current target and explicitly update the reference')
        continue
      }
      if (reference.target.kind !== 'resource') throw structuredError('UNSUPPORTED_REFERENCES', format, [issue('INVALID_VALUE', `${targetPath}/kind`, 'resource or task_data', 'Use an authorized same-task resource or task_data reference.')], 'Only same-task resource and task_data references are enabled')
      if (reference.target.expected_revision !== undefined) throw structuredError('INVALID_REFERENCES', format, [issue('FIELD_COMBINATION', `${targetPath}/expected_revision`, 'No revision on a resource reference', 'Remove expected_revision and keep the exact immutable resource ID.')], 'Immutable resources use exact resource IDs, not mutable revision numbers')
      const resource = this.db.prepare(workspaceResourceRowSql).get(taskId, reference.target.id) as Row | undefined
      if (!resource) fail('REFERENCE_UNAVAILABLE', 'Referenced resource is unavailable within this task')
      this.journal.assertResource(resource)
      resourceBody(this.root, resource as Parameters<typeof resourceBody>[1])
    }
  }
  private checkDataRemoval(taskId: string, dataId: string): void {
    const incoming = this.db.prepare("SELECT 1 FROM object_references WHERE task_id=? AND target_kind='task_data' AND target_id=? AND blocks_remove=1 LIMIT 1").get(taskId, dataId)
    if (incoming) fail('OBJECT_REFERENCED', 'Current business references (including stale versions) block removal. Explicitly unlink referencing objects first; nothing was removed or cascaded.')
  }
  private resourceCreate(taskId: string, runId: string | null, input: Extract<Extract<ModelRequest, { type: 'write' }>['input'], { type: 'resource.create' }>, context?: ExecutionActionContext): unknown {
    const serialized = input.content.type === 'text' ? input.content.text : json(input.content.value)
    const body = Buffer.from(serialized)
    const format = diagnosticContext('write.resource.create', 'operation_input', 'resubmit_tool_call')
    if (input.content.type === 'text' && body.toString('utf8') !== serialized) throw structuredError('INVALID_DATA', format, [issue('INVALID_TEXT', '/content/text', 'Valid Unicode scalar values', 'Replace unpaired surrogate code units.')])
    if (body.length > defaults.resource.inline_bytes || Buffer.byteLength(json(input)) > defaults.transport.rpc_message_bytes) throw structuredError('RESOURCE_LIMIT', format, [issue('SIZE_LIMIT', '/content', `Inline resource within ${defaults.resource.inline_bytes} bytes and the transport limit`, 'Reduce the size of the text or JSON.')])
    const actionId = context?.id ?? id(), resourceId = id(), stageId = id(), sha256 = digest(body)
    if (!context) this.db.prepare("INSERT INTO actions (id,task_id,run_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,?,'mutation','registered',?,?,1,?)").run(actionId, taskId, runId, json({ type: 'run', id: runId, level: 'task' }), json(input), now())
    try {
      if (context?.owner?.purpose === 'production' && input.content.type === 'json') {
        const value = input.content.value
        if (value && typeof value === 'object' && !Array.isArray(value) && value.profile === 'managed-v1') {
          const bundle = validateManagedBundleInput(value, 'resource.create')
          checkPersonalBindings(this.db, taskId, bundle, true)
          this.checkedBundle(taskId, bundle, context.owner.attempt_id)
        }
      }
      this.journal.assertResource({ id: resourceId, storage_key: resourceId })
      this.storage.publish({ id: stageId, taskId, actionId, key: resourceId, bytes: body.length, sha256 }, body)
      const mediaType = input.content.type === 'text' ? 'text/plain; charset=utf-8' : 'application/json'
      resourceBody(this.root, { id: resourceId, storage_key: resourceId, sha256, byte_length: body.length, media_type: mediaType, display_name: input.display_name, created_at: now() })
      return this.db.transaction(() => {
        this.sourceValid(taskId, runId, context)
        const action = this.one('SELECT * FROM actions WHERE id=? AND task_id=?', actionId, taskId)
        if (!action.commit_valid || action.state === 'ended') fail('SOURCE_INVALID', 'Resource action no longer has commit permission')
        this.db.prepare('INSERT INTO resources VALUES (?,?,?,?,?,?,?)').run(resourceId, resourceId, sha256, body.length, mediaType, input.display_name, now())
        this.db.prepare('INSERT INTO task_resources VALUES (?,?)').run(taskId, resourceId)
        this.storage.commit(stageId, resourceId)
        const result = { request_type: 'write', operation_id: actionId, execution: 'success', delivery: 'delivered', truncated: false, data: { id: resourceId, media_type: mediaType, byte_length: body.length, sha256 } }
        this.record(taskId, 'resource.created', { action_id: actionId, resource_id: resourceId })
        this.db.prepare("UPDATE actions SET state='ended',result='success',commit_valid=0,authorization_json=?,result_json=?,ended_at=? WHERE id=?").run(json({ basis: 'default_resource_create' }), json(result), now(), actionId)
        return result
      })()
    } catch (error) {
      this.db.prepare("UPDATE actions SET state='ended',result='not_executed',commit_valid=0,result_json=?,ended_at=? WHERE id=? AND state!='ended'").run(json({ code: error instanceof ContractError ? error.code : 'RESOURCE_SAVE_FAILED' }), now(), actionId)
      this.storage.failed(actionId)
      if (error instanceof ContractError) throw error
      fail('RESOURCE_SAVE_FAILED', 'Resource publication failed; no valid resource reference was committed')
    }
  }
  private dataWrite(taskId: string, runId: string | null, input: Extract<ModelRequest, { type: 'write' }>['input'] & { type: 'task_data.create' | 'task_data.replace' | 'task_data.remove' }, signal: AbortSignal, context?: ExecutionActionContext, calculation?: { harness: PluginHarnessSource; calculation: string }): Promise<unknown> {
    const isNew = input.type === 'task_data.create'
    const removing = input.type === 'task_data.remove'
    const format: DiagnosticContext = diagnosticContext(`write.${input.type}`, 'operation_input', 'resubmit_tool_call')
    const base = isNew ? '/data' : ''
    const policy = removing ? 'task-data-remove-v1' : 'task-data-v1'
    const prior = isNew ? undefined : this.one('SELECT * FROM task_data WHERE id=? AND task_id=?', input.id, taskId)
    if (!isNew && prior!.revision !== input.expected_revision) fail('VERSION_CONFLICT', 'Data revision changed')
    if (!isNew && this.db.prepare("SELECT p.id FROM approvals p JOIN actions a ON a.id=p.action_id WHERE a.run_id=? AND p.decision='deny' AND json_extract(a.request_json,'$.id')=?").get(runId, input.id)) fail('APPROVAL_DENIED', 'This target was denied in the current Run; only a new explicit user request may reconsider it')
    if (removing) this.checkDataRemoval(taskId, input.id)
    if (!removing) {
      const schema = isNew ? input.data.schema : JSON.parse(prior!.schema_json)
      const value = isNew ? input.data.value : input.value, references = isNew ? input.data.references : input.references
      this.validateDataReferences(taskId, references, format, `${base}/references`)
      if (Buffer.byteLength(json({ schema, value, references })) > defaults.data.object_bytes || Buffer.byteLength(json(schema)) > defaults.data.local_schema_bytes) throw structuredError('DATA_LIMIT', format, [issue('SIZE_LIMIT', base, `Data within ${defaults.data.object_bytes} bytes and schema within ${defaults.data.local_schema_bytes} bytes`, 'Reduce the value, references or schema size.')])
      try { schemaCheck(schema) } catch (error) {
        if (!isNew || !(error instanceof ContractError) || error.code !== 'UNSUPPORTED_BUNDLE') throw error
        throw structuredError(error.code, format, [issue('INVALID_SCHEMA', '/data/schema', error.message, 'Correct the submitted local schema and make data.value match it.')])
      }
      const validator = new Ajv2020({ allErrors: true, strict: false })
      if (!validator.validate(schema, value)) {
        const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
        const rootTypeError = validator.errors?.find(error => error.keyword === 'type' && error.instancePath === '')
        const detail = rootTypeError ? `value: expected ${rootTypeError.params.type}, received ${actual}. ` : ''
        const hint = actual === 'string' && ['object', 'array'].includes(schema.type) ? 'Do not JSON.stringify value or wrap JSON in quotes; supply the actual JSON object/array matching the fixed schema. ' : ''
        const problems = schemaIssues(validator.errors, { schema, input: value, path: path => `${base}/value${isNew ? '' : path}` })
          .map(problem => problem.code === 'INVALID_VALUE' ? { ...problem, expected: 'One of the values in the data schema' } : problem)
        throw structuredError('INVALID_DATA', format, hint ? [issue('INVALID_TYPE', `${base}/value`, `Actual JSON ${schema.type}`, hint.trim()), ...problems] : problems,
          `${detail}${hint}No data was changed. ${isNew ? 'Make the value match the submitted schema.' : 'Read the fixed schema and correct the value before resubmitting.'}`)
      }
    }
    const actionId = context?.id ?? id(), dataId = isNew ? id() : input.id
    if (calculation && (!context || !isNew || runId !== null)) fail('HARNESS_SCOPE_DENIED', 'Calculation output can only create a new record')
    if (!context || calculation) this.db.prepare("INSERT INTO actions (id,task_id,run_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,?,'mutation','registered',?,?,1,?)").run(actionId, taskId, runId, json(calculation ? { type: 'monty.save', ...calculation } : { type: 'run', id: runId, level: 'task' }), json(input), now())
    const auto = !removing && (isNew || (runId !== null && prior!.creator_run_id === runId && prior!.auto_edit_valid === 1))
    const commit = () => this.db.transaction(() => {
      this.sourceValid(taskId, runId, context)
      const action = this.one('SELECT * FROM actions WHERE id=? AND task_id=?', actionId, taskId)
      if (!action.commit_valid || action.state === 'ended' || signal.aborted) fail('SOURCE_INVALID', 'Action is no longer executable')
      if (!auto) this.checkApproval(actionId, input, taskId, runId, policy)
      if (!isNew) {
        const current = this.one('SELECT * FROM task_data WHERE id=? AND task_id=?', dataId, taskId)
        if (current.revision !== input.expected_revision) fail('VERSION_CONFLICT', 'Approved data version changed; create a new action after reading')
        if (auto && (current.creator_run_id !== runId || !current.auto_edit_valid)) fail('AUTHORIZATION_CHANGED', 'Automatic modification eligibility changed')
      }
      if (removing) {
        this.checkDataRemoval(taskId, dataId)
        this.db.prepare('DELETE FROM task_data WHERE id=? AND task_id=?').run(dataId, taskId)
      } else {
        const references = isNew ? input.data.references : input.references
        this.validateDataReferences(taskId, references, format, `${base}/references`)
        if (isNew) this.db.prepare('INSERT INTO task_data VALUES (?,?,1,?,?,?,?,1)').run(dataId, taskId, json(input.data.schema), json(input.data.value), json(references), runId)
        else this.db.prepare('UPDATE task_data SET revision=revision+1,value_json=?,references_json=? WHERE id=? AND task_id=?').run(json(input.value), json(references), dataId, taskId)
      }
      this.db.prepare("DELETE FROM object_references WHERE task_id=? AND source_kind='task_data' AND source_id=?").run(taskId, dataId)
      if (!removing) for (const reference of isNew ? input.data.references : input.references) this.db.prepare("INSERT INTO object_references VALUES (?,'task_data',?,?,?,?,?,?,?)").run(taskId, dataId, reference.name, reference.target.kind, reference.target.id, reference.target.expected_revision ?? null, reference.target.kind === 'resource' ? 1 : 0, reference.target.kind === 'task_data' ? 1 : 0)
      const result = { request_type: 'write', operation_id: actionId, execution: 'success', delivery: 'delivered', truncated: false, data: removing ? { id: dataId, removed: true, removed_revision: input.expected_revision } : { id: dataId, revision: isNew ? 1 : input.expected_revision + 1 } }
      this.record(taskId, removing ? 'task_data.removed' : 'task_data.changed', { action_id: actionId, ...result.data })
      this.db.prepare("UPDATE actions SET state='ended',result='success',commit_valid=0,authorization_json=?,result_json=?,ended_at=? WHERE id=?").run(json({ basis: auto ? 'default' : 'single_approval' }), json(result), now(), actionId)
      return result
    })()
    const execute = async () => {
      try {
        if (!auto) await this.awaitApproval(taskId, runId, actionId, input, signal, policy, context)
        return commit()
      } catch (e) {
        if (!this.closed) this.db.prepare("UPDATE actions SET state='ended',result='not_executed',commit_valid=0,result_json=?,ended_at=? WHERE id=? AND state!='ended'").run(json({ code: e instanceof ContractError ? e.code : 'ACTION_FAILED' }), now(), actionId)
        throw e
      }
    }
    return execute()
  }
  private checkApproval(actionId: string, input: unknown, taskId: string, runId: string | null, policy = 'task-data-v1', resolved?: unknown): void {
    const approval = this.one('SELECT * FROM approvals WHERE action_id=?', actionId)
    const terminal = JSON.parse(approval.evaluation_json ?? 'null')?.code
    if (terminal === approvalFormatFailure) fail(approvalFormatFailure, 'The approval model could not produce a valid assessment; the operation was not executed.')
    if (terminal === 'APPROVAL_BINDING_CHANGED') fail(terminal, 'Original approval binding changed; the operation was not executed.')
    const binding = JSON.parse(approval.binding_json)
    if (resolved !== undefined ? binding.version !== 2 || json(binding.resolved) !== json(resolved) : binding.version !== undefined || binding.resolved !== undefined) fail('APPROVAL_BINDING_CHANGED', 'Resolved bundle approval changed')
    if (approval.decision !== 'approve' || approval.validity !== 'valid' || Date.parse(approval.expires_at) <= Date.now()) fail('APPROVAL_INVALID', 'Approval denied, expired or revoked')
    if (this.one('SELECT request_json FROM actions WHERE id=?', actionId).request_json !== json(input)) fail('APPROVAL_BINDING_CHANGED', 'Action payload changed')
    if (binding.action_id !== actionId || binding.policy !== policy || binding.task_id !== taskId || binding.run_id !== runId || binding.runtime_epoch !== this.epoch || binding.request !== json(input)) fail('APPROVAL_BINDING_CHANGED', 'Single action binding changed')
    const source = JSON.parse(this.one('SELECT source_json FROM actions WHERE id=? AND task_id=?', actionId, taskId).source_json)
    if (json(binding.owner) !== json(source.owner) || json(binding.harness) !== json(source.harness)) fail('APPROVAL_BINDING_CHANGED', 'Approval execution ownership changed')
  }
  private async awaitApproval(taskId: string, runId: string | null, actionId: string, input: unknown, signal: AbortSignal, policy = 'task-data-v1', context?: ExecutionActionContext, resolved?: { version: number; effective_request: unknown; sources: BundleSource[] }, customAssessment?: (approval: string, signal: AbortSignal) => Promise<void>, resume = false): Promise<void> {
    const original = resume ? this.one('SELECT * FROM approvals WHERE action_id=?', actionId) : undefined
    if (original?.decision === 'approve') { this.checkApproval(actionId, input, taskId, runId, policy, resolved); return }
    const mode = original?.mode ?? (policy !== 'task-data-remove-v1' && customAssessment ? 'assisted' : 'manual'), approvalId = original?.id ?? id(), expiry = original?.expires_at ?? new Date(Date.now() + defaults.approval.ttl_ms).toISOString()
    this.db.transaction(() => {
      this.sourceValid(taskId, runId, context)
      const harness = JSON.parse(this.one('SELECT source_json FROM actions WHERE id=? AND task_id=?', actionId, taskId).source_json).harness
      if (!original && mode === 'assisted') {
        const signature = canonical({ operation: approvalOperation(policy, input, resolved?.effective_request), owner: context?.owner })
        const previous = this.db.prepare(`SELECT p.binding_json FROM approvals p JOIN actions a ON a.id=p.action_id
          WHERE a.task_id=? AND a.run_id IS ? AND json_extract(p.evaluation_json,'$.code')=?
          AND json_extract(p.binding_json,'$.policy')=? AND json_extract(p.binding_json,'$.runtime_epoch')=?`).all(taskId, runId, approvalFormatFailure, policy, this.epoch) as Row[]
        if (previous.some(row => {
          const binding = JSON.parse(row.binding_json)
          return json(binding.harness) === json(harness) && canonical({ operation: approvalOperation(policy, JSON.parse(binding.request), binding.resolved?.effective_request), owner: binding.owner }) === signature
        })) fail(approvalFormatFailure, 'An equivalent approval already ended with invalid format. This operation was not executed.')
      }
      this.db.prepare("UPDATE actions SET state='waiting',wait_reason='approval' WHERE id=?").run(actionId)
      if (!original) this.db.prepare('INSERT INTO approvals VALUES (?,?,\'pending\',\'valid\',?,?,?,NULL,?)').run(approvalId, actionId, mode, mode === 'assisted' ? 'evaluating' : 'awaiting_human', expiry, json({ action_id: actionId, task_id: taskId, run_id: runId, runtime_epoch: this.epoch, request: json(input), policy, created_at: now(), ...(context?.owner ? { owner: context.owner } : {}), ...(harness ? { harness } : {}), ...(resolved ? { version: 2, resolved } : {}) }))
      this.actionState(runId, 'waiting', 'approval', context)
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
      this.sourceValid(taskId, runId, context)
      if (signal.aborted) fail('SOURCE_INVALID', 'Cancelled while awaiting approval')
      this.checkApproval(actionId, input, taskId, runId, policy, resolved)
    } finally {
      assessmentController.abort(); await assessment
      signal.removeEventListener('abort', stopAssessment)
      signal.removeEventListener('abort', abort); this.wakeApproval(approvalId)
      if (context?.identity?.call_id) { this.pluginProcesses.waiting(context.identity.call_id, false); if (!this.closed) this.db.prepare("UPDATE calls SET wait_reason=NULL WHERE id=? AND wait_reason='plugin_approval'").run(context.identity.call_id) }
      this.restoreActionState(runId, context)
    }
  }
  private wakeApproval(approvalId: string): void { const waiter = this.approvalWaiters.get(approvalId); if (waiter) { clearTimeout(waiter.timer); this.approvalWaiters.delete(approvalId); waiter.resolve() } }
  private expireApproval(approvalId: string): void {
    if (this.closed) return
    const updated = this.db.prepare("UPDATE approvals SET validity='expired' WHERE id=? AND validity='valid' AND expires_at<=?").run(approvalId, now())
    if (updated.changes) this.finishStagedPluginApproval(approvalId, 'expired')
    this.wakeApproval(approvalId)
  }
  private decide(taskId: string, approvalId: string, decision: 'approve' | 'deny', actor: 'human' | 'model', reason?: string): unknown {
    const expiring = this.one('SELECT p.expires_at FROM approvals p JOIN actions a ON a.id=p.action_id WHERE p.id=? AND a.task_id=?', approvalId, taskId)
    if (Date.parse(expiring.expires_at) <= Date.now()) { this.expireApproval(approvalId); fail('APPROVAL_EXPIRED', 'Approval expired') }
    return this.db.transaction(() => {
      const p = this.one('SELECT p.*,a.task_id,a.run_id,a.commit_valid,a.source_json,a.state AS action_state FROM approvals p JOIN actions a ON a.id=p.action_id WHERE p.id=? AND a.task_id=?', approvalId, taskId)
      if (p.validity !== 'valid' || p.decision !== 'pending' || !p.commit_valid || p.action_state !== 'waiting') fail('APPROVAL_INVALID', 'Approval is no longer pending/executable')
      if (Date.parse(p.expires_at) <= Date.now()) { this.expireApproval(approvalId); fail('APPROVAL_EXPIRED', 'Approval expired') }
      const source = JSON.parse(p.source_json)
      if (p.run_id) fail('HARNESS_PROTOCOL_RETIRED', 'The original approval belongs to a retired execution')
      else if (source.harness?.work_id) this.assertStagedPluginOwner(taskId, p.action_id, source.harness)
      else { const context = this.pluginInvocationSources.get(p.action_id) ?? this.learningPublicationSources.get(p.action_id); if (context) context.valid(); else if (!this.pluginActions.owner(p.action_id, taskId)) fail('PLUGIN_SOURCE_INVALID', 'Independent action source ended') }
      if (actor === 'human' && p.handling !== 'awaiting_human') fail('APPROVAL_EVALUATING', 'Assisted evaluation is still in progress')
      this.db.prepare("UPDATE approvals SET decision=?,handling='resolved',evaluation_json=? WHERE id=?").run(decision, json({ ...(p.evaluation_json ? JSON.parse(p.evaluation_json) : {}), decided_by: actor, decided_at: now(), reason: reason ?? 'Explicit host UI choice' }), approvalId)
      this.record(taskId, 'approval.decided', { approval_id: approvalId, action_id: p.action_id, decision, actor })
      if (source.harness?.work_id) {
        if (decision === 'deny') this.finishStagedPluginApproval(approvalId, 'valid')
        else this.learningHarness.wakeInputWaits(taskId)
      } else if (source.harness) this.learningHarness.approvalEvent(taskId, source.harness.run_id, p.action_id, decision)
      this.wakeApproval(approvalId)
      return { decision, validity: 'valid', action_id: p.action_id }
    })()
  }
  private async evaluateApproval(task: string, approvalId: string, lease: ModelLease, original: ChatMessage[], signal: AbortSignal, qualify: () => void, request?: ReviewRequest): Promise<void> {
    const read = () => this.one(`SELECT p.*,a.task_id,a.run_id,a.request_json,a.source_json,a.state AS action_state,a.commit_valid
      FROM approvals p JOIN actions a ON a.id=p.action_id WHERE p.id=? AND a.task_id=?`, approvalId, task)
    const binding = read()
    const live = () => {
      if (this.closed || signal.aborted) fail('SOURCE_INVALID', 'Approval evaluation was cancelled')
      qualify()
      const current = read()
      if (Date.parse(current.expires_at) <= Date.now()) { this.expireApproval(approvalId); fail('APPROVAL_EXPIRED', 'Approval expired') }
      if (current.validity !== 'valid' || current.decision !== 'pending' || current.handling !== 'evaluating' || current.action_state !== 'waiting' || !current.commit_valid) fail('APPROVAL_INVALID', 'Approval is not pending')
      if (['binding_json', 'expires_at', 'request_json', 'source_json', 'action_id', 'run_id'].some(key => current[key] !== binding[key])) {
        this.db.transaction(() => {
          this.db.prepare("UPDATE approvals SET validity='revoked',handling='resolved',evaluation_json=? WHERE id=?").run(json({ code: 'APPROVAL_BINDING_CHANGED' }), approvalId)
          this.db.prepare("UPDATE actions SET state='ended',wait_reason=NULL,result='not_executed',result_json=?,commit_valid=0,ended_at=? WHERE id=?").run(json({ code: 'APPROVAL_BINDING_CHANGED' }), now(), binding.action_id)
        })()
        this.wakeApproval(approvalId)
        fail('APPROVAL_BINDING_CHANGED', 'Original approval binding changed')
      }
      return current
    }
    const endFormatFailure = (diagnostic: InputDiagnostic, cause?: string) => {
      try { live() } catch { return }
      const ended = this.db.transaction(() => {
        const current = read()
        if (current.validity !== 'valid' || current.decision !== 'pending' || current.handling !== 'evaluating') return false
        this.db.prepare("UPDATE approvals SET validity='revoked',handling='resolved',evaluation_json=? WHERE id=?").run(json({ code: approvalFormatFailure, model_id: lease.id, model_revision: lease.revision, template: 'approval-v0.1', ...(cause ? { correction_error: cause } : {}) }), approvalId)
        this.db.prepare("UPDATE actions SET state='ended',wait_reason=NULL,result='not_executed',result_json=?,commit_valid=0,ended_at=? WHERE id=?").run(json({ code: approvalFormatFailure }), now(), current.action_id)
        this.record(task, 'approval.evaluation.format_failed', { approval_id: approvalId, action_id: current.action_id, run_id: current.run_id, code: approvalFormatFailure, diagnostic })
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
          const response = await (request ? request(messages, signal, preview, live, linked) : this.models.request(lease, task, messages, undefined, signal, preview, live, 'approval', linked))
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
        this.record(task, 'model.format.rejected', { code: 'INVALID_APPROVAL_RESPONSE', approval_id: approvalId, diagnostic: evaluation, phase: phase ? 'correction' : 'initial', ...(link ? { request_link: link } : {}) })
        if (correction || evaluation.next_action.kind === 'stop') { endFormatFailure(evaluation); return }
        correction = evaluation
        continue
      }
      this.db.prepare('UPDATE approvals SET evaluation_json=? WHERE id=?').run(json({ ...evaluation, model_id: lease.id, model_revision: lease.revision, template: 'approval-v0.1' }), approvalId)
      if (evaluation.decision === 'escalate') this.db.prepare("UPDATE approvals SET handling='awaiting_human' WHERE id=?").run(approvalId)
      else this.decide(task, approvalId, evaluation.decision, 'model', evaluation.reason)
      return
    }
  }
  private inspectReplacement(taskId: string, runId: string | null, input: SurfaceWrite['input'], context?: ExecutionActionContext): PreparedView[] {
    this.sourceValid(taskId, runId, context)
    const surface = this.one('SELECT * FROM surfaces WHERE id=? AND task_id=?', input.surface_id, taskId)
    if (surface.revision !== input.expected_revision) fail('VERSION_CONFLICT', 'Surface version changed; read again and submit a new action')
    checkSurfaceDuplicates(input.operations)
    const prepared = input.operations.filter(op => op.type !== 'layout.set').map(op => {
      if (op.type === 'view.create' && op.slot_id !== 'main') fail('UNSUPPORTED_OPERATION', 'Only main slot is enabled')
      const viewId = op.type === 'view.create' ? id() : op.view_id
      const loaded = op.type === 'view.remove' ? { bundle: this.bundle(this.view(taskId, viewId, op.expected_view_revision, op.expected_state_revision).bundle_resource_id) } : loadBundleSource(this.db, this.root, taskId, op.bundle, r => this.journal.assertResource(r))
      if (op.type !== 'view.remove') checkPersonalBindings(this.db, taskId, loaded.bundle, true)
      const checked = this.checkedBundle(taskId, loaded.bundle, 'v-' + viewId), bundle = checked.bundle
      let draft = bundle.state.initial as Record<string, unknown>, hasLocalInput = false, answers = 0
      if (op.type === 'view.replace' || op.type === 'view.remove') {
        const current = this.view(taskId, viewId, op.expected_view_revision, op.type === 'view.remove' ? op.expected_state_revision : op.state_transition.expected_state_revision)
        if (current.surface_id !== surface.id) fail('INVALID_TARGET', 'View is not in the requested Surface')
        const previous = op.type === 'view.remove' ? bundle : this.bundle(current.bundle_resource_id)
        draft = op.type === 'view.remove' ? JSON.parse(current.draft_json) : replacementDraft(previous, bundle, JSON.parse(current.draft_json), op.state_transition)
        hasLocalInput = previous.behaviors.length > 0
        answers = this.one('SELECT count(*) AS count FROM answers a JOIN view_history h ON h.id=a.view_history_id WHERE h.view_id=? AND a.task_id=?', viewId, taskId).count
        if (op.type === 'view.remove') {
          const denied = this.db.prepare("SELECT a.request_json FROM approvals p JOIN actions a ON a.id=p.action_id WHERE a.run_id=? AND p.decision='deny'").all(runId) as Row[]
          if (denied.some(a => { const r = JSON.parse(a.request_json); return r.type === 'surface.update' && r.operations.some((item: Row) => item.type === 'view.remove' && item.view_id === viewId) })) fail('APPROVAL_DENIED', 'View removal was denied in this Run; a new explicit request is required')
        }
      }
      const body = Buffer.from(json(bundle))
      return { op, viewId, resourceId: id(), stageId: id(), hash: createHash('sha256').update(body).digest('hex'), body, bundle, draft, hasLocalInput, answers, source: loaded.source, direct: bundleResources(this.db, taskId, bundle) }
    })
    this.surfaceLayout(taskId, input, prepared)
    return prepared
  }
  private surfaceLayout(taskId: string, input: SurfaceWrite['input'], prepared: PreparedView[]): NonNullable<Snapshot['surface']['layout']> {
    const surface = this.one('SELECT layout_json FROM surfaces WHERE id=?', input.surface_id)
    const layout = JSON.parse(surface.layout_json) as NonNullable<Snapshot['surface']['layout']>
    const stored = new Set(this.db.prepare('SELECT id FROM views WHERE surface_id=?').pluck().all(input.surface_id) as string[])
    const changes = input.operations.filter(op => op.type === 'layout.set')
    if (changes.length > 1) fail('INVALID_LAYOUT', 'At most one layout.set is permitted')
    const current = changes.length ? workspaceViewIds(this.db, taskId, input.surface_id) : stored
    for (const p of prepared) {
      if (p.op.type === 'view.remove') { stored.delete(p.viewId); current.delete(p.viewId) }
      if (p.op.type === 'view.create') {
        current.add(p.viewId)
        if (!changes.length) layout.slots[0]!.groups.push({ id: id(), type: 'column', views: [p.viewId] })
      }
    }
    if (!changes.length) return filterWorkspaceLayout(layout, stored)
    const requested = changes[0]!.layout, seen = new Set<string>(), groups = new Set<string>()
    if (requested.slots.length !== 1 || requested.slots[0]!.slot_id !== 'main') fail('INVALID_LAYOUT', 'Only main slot is enabled')
    const resolved = requested.slots[0]!.groups.map(group => {
      if (groups.has(group.id) || group.views.length > 50 || group.column_weights && (group.mode !== 'responsive_columns' || group.column_weights.length !== group.views.length)) fail('INVALID_LAYOUT', 'Duplicate group or invalid column weights')
      groups.add(group.id)
      const views = group.views.map(locator => {
        const target = locator.type === 'existing' ? locator.view_id : prepared.find(p => p.op.type === 'view.create' && p.op.client_ref === locator.client_ref)?.viewId
        if (!target || !current.has(target) || seen.has(target)) fail('INVALID_LAYOUT', 'Layout must reference each remaining View exactly once')
        seen.add(target); return target
      })
      return { id: group.id, type: group.mode, views, gap: group.gap, align: group.align, ...(group.column_weights ? { column_weights: group.column_weights } : {}) }
    })
    if (seen.size !== current.size) fail('INVALID_LAYOUT', 'Layout may not silently hide a current View; use view.remove')
    // Keep hidden pages in storage without letting them participate in the requested layout.
    const hidden = filterWorkspaceLayout(layout, new Set([...stored].filter(view => !current.has(view))))
    const retained = hidden.slots.flatMap(slot => slot.groups).map(group => {
      let groupId = group.id
      while (groups.has(groupId)) groupId = id()
      groups.add(groupId)
      return { ...group, id: groupId }
    })
    return { slots: [{ id: 'main', groups: [...resolved, ...retained] }] }
  }
  private canAutoReplaceView(task: string, run: string | null, op: Extract<SurfaceWrite['input']['operations'][number], { type: 'view.replace' }>): boolean {
    const current = this.view(task, op.view_id, op.expected_view_revision, op.state_transition.expected_state_revision)
    return run !== null && current.creator_run_id === run && current.auto_edit_valid === 1
  }
  private async replaceSurface(taskId: string, runId: string | null, request: SurfaceWrite, signal: AbortSignal, context?: ExecutionActionContext, publication?: SurfacePublicationHooks): Promise<unknown> {
    const input = request.input, actionId = context?.id ?? id()
    try {
      if (!this.features.viewReplacement) fail('CAPABILITY_DISABLED', 'View replacement is not yet verified and remains disabled')
      const prepared = this.inspectReplacement(taskId, runId, input, context)
      const replacements = input.operations.filter(op => op.type === 'view.replace')
      const autoReplace = () => replacements.every(op => this.canAutoReplaceView(taskId, runId, op))
      const needsApproval = !!publication?.approvalOperations?.length || input.operations.some(op => op.type === 'view.remove' || op.type === 'layout.set') || !autoReplace()
      const discardsInput = input.operations.some(op => op.type === 'view.remove' || op.type === 'view.replace' && op.state_transition.type === 'reset')
      const needsHostCheck = !!publication || discardsInput || input.operations.some(op => op.type === 'layout.set') || prepared.some(p => p.op.type === 'view.replace' && p.hasLocalInput)
      const resolved = needsApproval && prepared.some(p => p.source) ? { version: 1, effective_request: { ...input, operations: input.operations.map(op => { const p = prepared.find(p => p.op === op); return p?.source && op.type !== 'view.remove' && op.type !== 'layout.set' ? { ...op, bundle: { type: 'inline', bundle: p.bundle } } : op }) }, sources: prepared.filter(p => p.source).map(p => p.source!) } : undefined
      const evidence = captureEvidence(this.db, this.root, taskId, input.snapshot_sources)
      const preservesLayout = !!publication?.contentScoped && input.operations.every(op => op.type === 'view.replace')
      const check = (verifyFiles = true, waiting?: ToolWaitScope) => {
        if (waiting) waiting.valid()
        else publication?.check()
        this.checkSurfaceVersions(taskId, runId, input, prepared, waiting && context ? { ...context, valid: waiting.valid } : context, preservesLayout)
        checkEvidence(this.db, this.root, taskId, evidence, verifyFiles)
        if (!publication?.contentScoped) for (const p of prepared) if (p.op.type !== 'view.create') this.handouts.service.assertWholeDocumentAvailable(taskId, p.viewId)
      }
      const wait = <T>(phase: 'approval' | 'surface_host', pending: (waiting?: ToolWaitScope) => Promise<T>) => publication?.wait ? publication.wait(phase, pending) : pending()
      const waitingContext = (waiting?: ToolWaitScope) => waiting && context ? { ...context, valid: waiting.valid } : context
      if (!context) this.db.prepare("INSERT INTO actions (id,task_id,run_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,?,'mutation','registered',?,?,1,?)").run(actionId, taskId, runId, json({ type: 'run', id: runId, level: 'task' }), json(input), now())
      check()
      if (needsApproval) await wait('approval', waiting => this.awaitApproval(taskId, runId, actionId, input, signal, 'surface-replace-v1', waitingContext(waiting), resolved,
        publication?.assess ? (approval, signal) => publication.assess!(approval, signal, waiting) : undefined, publication?.resumeApproval))
      check()
      // Editable Views still flush local input; only discard requires a human response.
      const confirmation = needsHostCheck ? await wait('surface_host', waiting => this.awaitSurfaceHost(taskId, runId, actionId, request, signal, () => check(true, waiting), waitingContext(waiting))) : undefined
      this.sourceValid(taskId, runId, context)
      if (signal.aborted) fail('SOURCE_INVALID', 'Execution cancelled')
      if (needsApproval) this.checkApproval(actionId, input, taskId, runId, 'surface-replace-v1', resolved)
      for (const p of prepared) {
        if (p.op.type === 'view.remove') continue
        this.journal.assertResource({ id: p.resourceId, storage_key: p.resourceId })
        this.storage.publish({ id: p.stageId, taskId, actionId, key: p.resourceId, bytes: p.body.length, sha256: p.hash }, p.body)
      }
      check()
      return this.db.transaction(() => {
        if (confirmation && Date.parse(confirmation.expires_at) <= Date.now()) fail('CONFIRMATION_EXPIRED', 'Host confirmation expired before commit')
        check(false)
        const action = this.one('SELECT * FROM actions WHERE id=? AND task_id=?', actionId, taskId)
        if (!action.commit_valid || action.state === 'ended' || signal.aborted) fail('SOURCE_INVALID', 'Action is no longer executable')
        if (needsApproval) this.checkApproval(actionId, input, taskId, runId, 'surface-replace-v1', resolved)
        else if (!autoReplace()) fail('AUTHORIZATION_CHANGED', 'Automatic View modification eligibility changed')
        publication?.committing?.()
        const surface = this.one('SELECT * FROM surfaces WHERE id=? AND task_id=?', input.surface_id, taskId), layout = this.surfaceLayout(taskId, input, prepared)
        const views: Row[] = []
        for (const p of prepared) {
          if (p.op.type === 'view.remove') { this.db.prepare('DELETE FROM views WHERE id=? AND surface_id=?').run(p.viewId, surface.id); views.push({ view_id: p.viewId, removed: true }); continue }
          bundleResources(this.db, taskId, p.bundle).forEach(r => this.journal.assertResource(r))
          const draft = p.draft
          this.db.prepare('INSERT INTO resources VALUES (?,?,?,?,?,?,?)').run(p.resourceId, p.resourceId, p.hash, p.body.length, 'application/vnd.pliuna.bundle+json', 'managed-v1 bundle', now())
          this.db.prepare('INSERT INTO task_resources VALUES (?,?)').run(taskId, p.resourceId)
          const revision = p.op.type === 'view.create' ? 1 : p.op.expected_view_revision + 1
          if (p.op.type === 'view.create') {
            this.db.prepare('INSERT INTO views VALUES (?,?,1,?,1,?,?,?,1)').run(p.viewId, surface.id, p.resourceId, json(draft), p.bundle.state.compatibility_version, runId)
          } else {
            this.db.prepare('UPDATE views SET revision=revision+1,bundle_resource_id=?,state_revision=state_revision+1,draft_json=?,compatibility_version=? WHERE id=? AND surface_id=?').run(p.resourceId, json(draft), p.bundle.state.compatibility_version, p.viewId, surface.id)
          }
          const prior = publication?.contentScoped && p.op.type === 'view.replace' ? this.one('SELECT evidence_snapshot_json FROM view_history WHERE task_id=? AND view_id=? AND view_revision=?', taskId, p.viewId, p.op.expected_view_revision) : undefined
          saveHistory(this.db, id(), taskId, p.viewId, revision, p.resourceId, draft, evidence, bundleResources(this.db, taskId, p.bundle),
            prior ? JSON.parse(prior.evidence_snapshot_json).learning_sources : undefined)
          this.storage.commit(p.stageId, p.resourceId)
          views.push({ ...(p.op.type === 'view.create' ? { client_ref: p.op.client_ref } : {}), view_id: p.viewId, revision })
        }
        publication?.prepared(prepared)
        this.db.prepare('UPDATE surfaces SET revision=revision+1,layout_json=? WHERE id=?').run(json(layout), surface.id)
        const result = { action_id: actionId, revision: surface.revision + 1, views }
        const recordId = this.record(taskId, 'surface.published', result)
        this.db.prepare("UPDATE actions SET state='ended',wait_reason=NULL,result='success',commit_valid=0,authorization_json=?,result_json=?,ended_at=? WHERE id=?").run(json({ basis: needsApproval ? 'single_approval' : 'default', host_checked: !!confirmation, reset_confirmed: discardsInput, ...(confirmation ? { confirmed_by: discardsInput ? 'human' : 'host', ...confirmation } : {}) }), json(result), now(), actionId)
        publication?.committed(recordId, result.revision)
        return result
      })()
    } catch (error) {
      if (!this.closed) {
        this.db.prepare("UPDATE actions SET state='ended',wait_reason=NULL,result='not_executed',commit_valid=0,result_json=?,ended_at=? WHERE id=? AND state!='ended'").run(json({ code: error instanceof ContractError ? error.code : 'SAVE_FAILED' }), now(), actionId)
        this.storage.failed(actionId)
      }
      throw error
    } finally {
      this.surfaceCompletions.get(actionId)?.resolve(); this.surfaceCompletions.delete(actionId)
      if (!this.closed) {
        this.db.prepare("UPDATE approvals SET validity='revoked' WHERE action_id=? AND validity='valid'").run(actionId)
        this.restoreActionState(runId, context)
      }
    }
  }
  private checkSurfaceVersions(taskId: string, runId: string | null, input: SurfaceWrite['input'], prepared: PreparedView[], context?: ExecutionActionContext, preservesLayout = false): void {
    this.sourceValid(taskId, runId, context)
    if (!preservesLayout && this.one('SELECT revision FROM surfaces WHERE id=? AND task_id=?', input.surface_id, taskId).revision !== input.expected_revision) fail('VERSION_CONFLICT', 'Surface version changed; submit a new action')
    for (const p of prepared) {
      if (p.source && p.op.type !== 'view.remove') { const current = loadBundleSource(this.db, this.root, taskId, p.op.bundle, r => this.journal.assertResource(r)); if (json(current.source) !== json(p.source) || json(current.bundle) !== json(p.bundle)) fail('RESOURCE_CHANGED', 'Bundle source changed after inspection') }
      checkPersonalBindings(this.db, taskId, p.bundle, p.op.type !== 'view.remove')
      const direct = bundleResources(this.db, taskId, p.bundle); direct.forEach(r => this.journal.assertResource(r))
      if (json(direct) !== json(p.direct)) fail('RESOURCE_CHANGED', 'View resource identity changed since inspection')
      if (p.op.type !== 'view.replace' && p.op.type !== 'view.remove') continue
      const current = this.view(taskId, p.viewId, p.op.expected_view_revision, p.op.type === 'view.remove' ? p.op.expected_state_revision : p.op.state_transition.expected_state_revision)
      if (current.surface_id !== input.surface_id) fail('INVALID_TARGET', 'View moved outside the target Surface')
      const answers = this.one('SELECT count(*) AS count FROM answers a JOIN view_history h ON h.id=a.view_history_id WHERE h.view_id=? AND a.task_id=?', p.viewId, taskId).count
      if (answers !== p.answers) fail('VERSION_CONFLICT', 'User submitted an answer after replacement inspection; submit a new action')
    }
  }
  private async awaitSurfaceHost(taskId: string, runId: string | null, actionId: string, request: SurfaceWrite, signal: AbortSignal, check: () => void, context?: ExecutionActionContext): Promise<{ confirmed_at: string; expires_at: string }> {
    this.sourceValid(taskId, runId, context)
    const expires = new Date(Date.now() + defaults.approval.ttl_ms).toISOString()
    const reset = request.input.operations.some(op => op.type === 'view.remove' || op.type === 'view.replace' && op.state_transition.type === 'reset')
    this.db.prepare("UPDATE actions SET state='waiting',wait_reason='surface_host' WHERE id=? AND commit_valid=1").run(actionId)
    this.actionState(runId, 'waiting', 'surface_host', context)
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
    }
    finally { clearTimeout(timer); signal.removeEventListener('abort', abort); this.surfaceWaiters.delete(actionId) }
  }
  private async respondSurface(r: Extract<IpcRequest, { type: 'surface.respond' }>): Promise<unknown> {
    const waiter = this.surfaceWaiters.get(r.action_id)
    if (!waiter || waiter.taskId !== r.task_id) fail('SOURCE_INVALID', 'No pending host check for this action')
    this.sourceValid(r.task_id, waiter.runId, waiter.context)
    const action = this.one('SELECT * FROM actions WHERE id=? AND task_id=?', r.action_id, r.task_id)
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
    // Consume the response before waking the executor; it is not a reusable permit.
    const completion = this.surfaceCompletions.get(r.action_id)!
    this.surfaceWaiters.delete(r.action_id); clearTimeout(waiter.timer); waiter.resolve(r.proceed)
    await completion.promise
    const result = this.one('SELECT state,result,result_json FROM actions WHERE id=? AND task_id=?', r.action_id, r.task_id)
    if (r.proceed && result.result !== 'success') fail('SURFACE_NOT_COMMITTED', 'Replacement did not commit; query the action result, never automatically replay')
    return { accepted: true, ...result }
  }
  private storageOwner(action: string, task: string): boolean {
    const learning = this.learningPublicationSources.get(action)
    if (!learning) return this.monty?.owns(action, task) || this.pluginActions?.owner(action, task) || this.pluginUploads?.owns(action, task) || false
    if (learning.task !== task || !this.db.prepare("SELECT 1 FROM actions WHERE id=? AND task_id=? AND commit_valid=1 AND state!='ended'").get(action, task)) return false
    try { learning.valid(); return true } catch { return false }
  }

  private publishLearningPages(run: HarnessRun, operation: string, expected: number, pages: PageCandidate[], recheck: () => void,
    confirm: (pages: PublishedLearningPages) => void, signal: AbortSignal, direct = false): PublishedLearningPages {
    const task = run.taskId, action = id()
    const valid = () => { this.acceptWork(); this.recovery.assertWrite(); signal.throwIfAborted(); recheck() }
    valid()
    const surface = this.one('SELECT id,revision FROM surfaces WHERE task_id=?', task)
    if (surface.revision !== expected) fail('VERSION_CONFLICT', 'The layout changed after this request; its candidate was not applied.')
    if (direct && this.db.prepare(`SELECT 1 FROM actions WHERE task_id=? AND result='unknown'
      AND json_extract(source_json,'$.type')='learning.publication' LIMIT 1`).get(task))
      fail('LEARNING_LAYOUT_OPERATION_PENDING', 'Reconcile the previous publication before changing the same layout.')
    const operations = pages.map(page => ({ type: 'view.create' as const, client_ref: page.slot, slot_id: 'main', bundle: { type: 'inline' as const, bundle: page.bundle } }))
    const input: SurfaceWrite['input'] = { type: 'surface.update', surface_id: surface.id, expected_revision: expected,
      operations: [operations[0]!, ...operations.slice(1)] }
    const request = { type: 'write' as const, input }
    this.db.prepare("INSERT INTO actions(id,task_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,'mutation','registered',?,?,1,?)")
      .run(action, task, json({ type: 'learning.publication', harness: { run_id: run.id, request_id: run.requestId, operation_key: operation } }), json(request), now())
    this.learningPublicationSources.set(action, { task, valid })
    try { return this.publish(task, null, request, { id: action, valid, signal }, { run, pages, confirm, direct }).learning! }
    finally { this.learningPublicationSources.delete(action) }
  }

  private publish(taskId: string, runId: string | null, request: Extract<ModelRequest, { type: 'write' }>, context?: ExecutionActionContext,
    learning?: { run: HarnessRun; pages: PageCandidate[]; confirm(result: PublishedLearningPages): void; direct?: boolean }) {
    const input = request.input
    if (input.type !== 'surface.update') fail('UNSUPPORTED_OPERATION', 'Unsupported write')
    if (!context) checkSurfaceDuplicates(input.operations)
    const evidence = captureEvidence(this.db, this.root, taskId, input.snapshot_sources)
    const actionId = context?.id ?? id()
    if (!context) this.db.prepare("INSERT INTO actions (id,task_id,run_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,?,'mutation','registered',?,?,1,?)").run(actionId, taskId, runId, json({ type: 'run', id: runId }), json(request), now())
    try {
      if (context) checkSurfaceDuplicates(input.operations)
      const prepared = input.operations.map(op => {
        if (op.type !== 'view.create' || op.slot_id !== 'main') fail('UNSUPPORTED_OPERATION', 'Only create in main is enabled')
        const viewId = id(), resourceId = id(), stageId = id()
        const loaded = loadBundleSource(this.db, this.root, taskId, op.bundle, r => this.journal.assertResource(r))
        checkPersonalBindings(this.db, taskId, loaded.bundle, true)
        const checked = this.checkedBundle(taskId, loaded.bundle, 'v-' + viewId)
        const body = Buffer.from(json(checked.bundle)), hash = createHash('sha256').update(body).digest('hex')
        this.journal.assertResource({ id: resourceId, storage_key: resourceId })
        this.storage.publish({ id: stageId, taskId, actionId, key: resourceId, bytes: body.length, sha256: hash }, body)
        return { op, viewId, resourceId, stageId, historyId: id(), hash, body, bundle: checked.bundle, source: loaded.source, direct: bundleResources(this.db, taskId, checked.bundle) }
      })
      checkEvidence(this.db, this.root, taskId, evidence)
      const result = this.db.transaction(() => {
        this.sourceValid(taskId, runId, context)
        const surface = this.one('SELECT * FROM surfaces WHERE id=? AND task_id=?', input.surface_id, taskId)
        if (surface.revision !== input.expected_revision) fail('VERSION_CONFLICT', 'Surface version changed')
        checkEvidence(this.db, this.root, taskId, evidence, false)
        const layout = JSON.parse(surface.layout_json)
        for (const p of prepared) {
          if (p.source) { const loaded = loadBundleSource(this.db, this.root, taskId, p.op.bundle, r => this.journal.assertResource(r)); if (json(loaded.source) !== json(p.source) || json(loaded.bundle) !== json(p.bundle)) fail('RESOURCE_CHANGED', 'Bundle source changed') }
          checkPersonalBindings(this.db, taskId, p.bundle, true)
          const direct = bundleResources(this.db, taskId, p.bundle); direct.forEach(r => this.journal.assertResource(r))
          if (json(direct) !== json(p.direct)) fail('RESOURCE_CHANGED', 'View resource identity changed before publication')
          this.db.prepare('INSERT INTO resources VALUES (?,?,?,?,?,?,?)').run(p.resourceId, p.resourceId, p.hash, p.body.length, 'application/vnd.pliuna.bundle+json', 'managed-v1 bundle', now())
          this.db.prepare('INSERT INTO task_resources VALUES (?,?)').run(taskId, p.resourceId)
          this.db.prepare('INSERT INTO views VALUES (?,?,1,?,1,?,?,?,1)').run(p.viewId, surface.id, p.resourceId, json(p.bundle.state.initial), p.bundle.state.compatibility_version, runId)
          saveHistory(this.db, p.historyId, taskId, p.viewId, 1, p.resourceId, p.bundle.state.initial, evidence, p.direct,
            learning?.pages.find(page => page.slot === p.op.client_ref)?.sources)
          this.storage.commit(p.stageId, p.resourceId)
          layout.slots[0].groups.push({ id: id(), type: 'column', views: [p.viewId] })
        }
        this.db.prepare('UPDATE surfaces SET revision=revision+1,layout_json=? WHERE id=?').run(json(layout), surface.id)
        const publication = learning && { surface_revision: surface.revision + 1, pages: prepared.map(p => ({ slot: p.op.client_ref, view_id: p.viewId, view_revision: 1, history_id: p.historyId })) }
        const data = { action_id: actionId, revision: surface.revision + 1, views: prepared.map(p => ({ client_ref: p.op.client_ref, view_id: p.viewId })), ...(publication ? { learning: publication } : {}) }
        this.record(taskId, 'surface.published', data)
        this.db.prepare("UPDATE actions SET state='ended',result='success',commit_valid=0,result_json=?,ended_at=? WHERE id=?").run(json(data), now(), actionId)
        if (publication && learning?.direct) {
          for (const page of publication.pages) this.registerHandout(taskId, page.view_id, page.view_revision)
          learning.confirm(publication)
          for (const page of publication.pages) this.record(taskId, 'conversation.delivery', { text: '内容已发布。',
            request_id: learning.run.requestId, reply_to: learning.run.inputRecordId,
            learning_page: { history_id: page.history_id, revision: page.view_revision } })
        }
        return data
      })()
      return result
    } catch (error) {
      const failure = error instanceof ContractError ? { code: error.code, ...(learning?.direct ? { message: error.message, suggestion: error.suggestion, diagnostic: error.diagnostic } : {}) }
        : { code: 'SAVE_FAILED' }
      this.db.prepare("UPDATE actions SET state='ended',result='not_executed',commit_valid=0,result_json=?,ended_at=? WHERE id=?").run(json(failure), now(), actionId)
      this.storage.failed(actionId)
      throw error
    }
  }
  private readonly skillPackages = new SkillPackages()
  handle(raw: unknown, readSignal?: AbortSignal): unknown {
    this.acceptWork()
    if (raw && typeof raw === 'object' && String((raw as Row).type).startsWith('host.skills.')) {
      const input = raw as import('../shared/skill-package').SkillRequest
      if (input.type !== 'host.skills.list' && input.type !== 'host.skills.get') this.recovery.assertWrite()
      return manageSkills(this.db, this.skillPackages, input, this.journal.workspaceIdentity(), this.features.skillLoading === 'progressive')
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.skill.package') {
      this.recovery.assertWrite()
      return this.skillPackages.handle(this.db, raw as import('../shared/skill-package').SkillTransfer)
    }
    if (raw && typeof raw==='object' && (raw as Row).type==='host.workspace.archive.internal') {
      const input=raw as Row
      return this.recovery.archive(input.action,input.file,input.token,input.preview_id,()=>!!(this.models.recoverySettings().length || this.models.channelList().length || this.plugins.hasAuthority()))
    }
    if (raw && typeof raw==='object' && (raw as Row).type==='host.messages.clear') {
      const input = raw as StudyWrite & {action:string;scope?:string;preview_id:string;confirm:boolean}
      const inspect = () => {
        if (this.executionBusy() || this.db.prepare("SELECT 1 FROM requests WHERE state IN ('queued','confirmation_required') LIMIT 1").get()) fail('MAINTENANCE_EXECUTION_ACTIVE','请先处理运行中和排队的请求')
        const plan = clearableHistory(this.db)
        return {...plan,digest:digest(Buffer.from(json([[...plan.messages],plan.retained_dependencies,this.db.prepare('SELECT id,next_sequence FROM tasks ORDER BY id').all()]))) }
      }
      const keys = Object.keys(input).sort().join(',')
      if (keys==='action,scope,type' && input.action==='preview' && input.scope==='workspace') {
        this.recovery.assertWrite()
        const plan = inspect(), expires = Date.now()+120000, preview_id = id()
        this.clearPreview = {preview_id,expires,epoch:this.epoch,digest:plan.digest}
        return {preview_id,expires_at:new Date(expires).toISOString(),counts:plan.counts,retained_dependencies:plan.retained_dependencies}
      }
      if (keys!=='action,confirm,expected_epoch,operation_key,preview_id,type,workspace_generation' || input.action!=='confirm' || input.confirm!==true || typeof input.operation_key!=='string' || !/^[a-f0-9-]{36}$/.test(input.operation_key)) return fail('INVALID_REQUEST','请预览后明确确认')
      return this.commitStudy(input, () => {
        const preview = this.clearPreview, plan = inspect()
        if (!preview || preview.epoch!==this.epoch || preview.preview_id!==input.preview_id || preview.expires<=Date.now() || preview.digest!==plan.digest) return fail('STALE_PREVIEW','历史已变化或预览过期，请重新预览')
        for (const [task,messages] of plan.messages) this.record(task,'conversation.cleared',{messages})
        this.clearPreview = undefined
        return {task:null,receipt:{job_id:input.operation_key,counts:plan.counts,physical_deletion:false}}
      })
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.library.standalone') {
      const input = raw as StudyWrite & { entries: { display_name: string; body: string; textual: boolean }[] }
      if (!this.libraryJobs || !Array.isArray(input.entries) || !input.entries.length || input.entries.length > 50) return fail('INVALID_REQUEST','无效资料批次')
      const result = this.commitStudy(input, () => {
        let remaining = 16 * 1024 * 1024
        const items = input.entries.map(entry => {
          const body = Buffer.from(entry.body,'base64')
          remaining -= body.length
          if (remaining < 0) return fail('IMPORT_TOO_LARGE','独立导入每批最多 16 MiB')
          const hash = digest(body)
          const existing = this.materials.existingMaterial(hash, body.length, null)
          if (existing) {
            const { id } = existing.resource
            this.db.prepare('INSERT OR IGNORE INTO library_roots VALUES (?)').run(id)
            return { id, reused: true, job_id: this.db.prepare('SELECT job_id FROM library_jobs WHERE resource_id=?').pluck().get(id) }
          }
          const id = randomUUID()
          const media = entry.textual && Buffer.from(body.toString('utf8')).equals(body) ? 'text/plain; charset=utf-8' : 'application/octet-stream'
          this.journal.assertResource({ id, storage_key: id })
          publishResourceFile(this.root,id,body)
          this.db.prepare('INSERT INTO resources VALUES (?,?,?,?,?,?,?)').run(id,id,hash,body.length,media,entry.display_name.replace(/[\x00-\x1f\x7f/\\]/g,'_'),now())
          this.db.prepare('INSERT INTO library_roots VALUES (?)').run(id)
          this.db.prepare('INSERT INTO library_items(resource_id) VALUES (?)').run(id)
          return { id, job_id: this.db.prepare('SELECT job_id FROM library_jobs WHERE resource_id=?').pluck().get(id) }
        })
        return { task: null, receipt: { batch_id: input.operation_key, items } }
      })
      this.libraryJobs.wake()
      return result
    }
    if (raw && typeof raw === 'object' && ['host.job','host.library.process'].includes((raw as Row).type)) {
      if (!this.libraryJobs) return fail('NOT_AVAILABLE','资料处理不可用')
      return this.libraryJobs.handle(raw, (input, apply) => this.commitStudy(input, apply))
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.library') {
      if (!this.learningStorageReady) fail('NOT_AVAILABLE', '资料库暂不可用')
      const affected = new Set<string>()
      const result = library(this.db, this.queries, raw, (input, apply) => this.commitStudy(input, apply), row => {
        this.journal.assertResource(row)
        try {
          const file = fileLstatSync(managedFile(this.root, 'resources', row.storage_key))
          if (file.isFile() && file.nlink === 1 && file.size === row.size) return
        } catch {}
        fail('SOURCE_STALE', '原始资料缺失或不可读取，请重新导入')
      }, (task, ref) => this.learningHarness.exportCitation(task, ref), (task, resource_id, active) => {
        this.record(task, active ? 'library.bound' : 'library.unbound', { resource_id })
        affected.add(task)
      }, (id, version) => this.libraryJobs?.status(id, version), (id, version, offset) => this.materials.libraryPreview(id, version, offset))
      if ((raw as Row).operation_key) this.libraryJobs?.wake()
      for (const task of affected) {
        this.learningHarness.guidance.invalidate(task)
        this.requests.reconcileClarifications({ taskId: task })
        this.learningHarness.wakeInputWaits(task)
      }
      return result
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.mistake.assist') {
      if (!this.learningStorageReady) fail('NOT_AVAILABLE', '学习数据暂不可用')
      this.recovery.assertWrite()
      return this.mistakeAssist.handle(raw, this.db, this.models, this.epoch, (task, question) => this.learningHarness.practice.canRead(task, question))
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.mistake') {
      if (!this.learningStorageReady) fail('NOT_AVAILABLE', '学习数据暂不可用')
      return mistakes(this.db, raw, (task, question) => this.learningHarness.practice.canRead(task, question), (input, apply) => this.commitStudy(input, apply))
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.card_flow') {
      if (!this.learningStorageReady) fail('NOT_AVAILABLE', '学习数据暂不可用')
      return this.cardFlow.handle(raw, (input, apply) => {
        if (this.features.cardFlowReadOnly) fail('READ_ONLY', '闪卡学习流维护中，暂时只读')
        return this.commitStudy(input, apply)
      })
    }
    if (raw && typeof raw === 'object' && ['host.learning.card','host.learning.review','host.learning.round'].includes((raw as Row).type)) {
      if (!this.learningStorageReady) fail('NOT_AVAILABLE', '学习数据暂不可用')
      const input = raw as Row
      if (this.features.cardFlowReadOnly && input.type === 'host.learning.card' && !['list','get','draft_get','draft_list'].includes(input.action))
        fail('READ_ONLY', '闪卡学习流维护中，暂时只读')
      if (input.type === 'host.learning.card' && (['draft','draft_get','draft_list','discard'].includes(input.action) || input.action === 'commit' && 'draft_id' in input))
        return this.cardDrafts.handle(raw, (request, apply) => this.commitStudy(request, apply))
      return this.cards.handle(raw, (input, apply) => this.commitStudy(input, apply))
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.note.assist') {
      if (!this.learningStorageReady) fail('NOT_AVAILABLE', '学习数据暂不可用')
      this.recovery.assertWrite()
      return this.noteAssist.handle(raw, this.db, this.models, this.epoch, this.learningHarness, this.libraryJobs)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.note') {
      if (!this.learningStorageReady) fail('NOT_AVAILABLE', '学习数据暂不可用')
      return standaloneNotes(this.db, raw, (input, apply) => this.commitStudy(input, apply))
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.annotation') {
      if (!this.learningStorageReady) fail('NOT_AVAILABLE', '学习数据暂不可用')
      return this.annotations.handle(raw, (input, apply) => this.commitStudy(input, apply))
    }
    if (raw && typeof raw === 'object' && ['host.learning.session','host.learning.activity','host.learning.dashboard','host.learning.plan','host.learning.preferences'].includes((raw as Row).type)) {
      if (!this.learningStorageReady) fail('NOT_AVAILABLE', '学习数据暂不可用')
      return this.studyHome.handle(raw, (input, apply) => this.commitStudy(input, apply))
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.practice') {
      if (!validPractice(raw)) return fail('INVALID_REQUEST', 'Invalid material exercise action.')
      if (raw.action === 'submit' || raw.action === 'receipt') this.assertSubmissionEpoch(raw.expected_epoch)
      this.task(raw.task_id)
      if (raw.action === 'receipt' || raw.action === 'submit') {
        const { task_id, question } = raw, practice = this.learningHarness.practice
        const target = practice.read(task_id, question)
        if (raw.action === 'receipt') return practice.receipt(task_id, question, raw.intent_key)
        this.recovery.assertWrite()
        const { request_key, intent_key, response } = raw
        let accepted = false
        const receipt = this.requests.submitIndependent(task_id, request_key, { type: 'material-answer', question, intent_key, response }, () => {
          const original = practice.receipt(task_id, question, intent_key)
          if (original && isDeepStrictEqual(original.response, response)) return original
          const result = practice.submit(task_id, question, intent_key, response)
          accepted = true
          return result
        }, 'LEARNING_ANSWER_INTENT_CONFLICT')
        if (accepted && !target.retired) this.learningHarness.wakeInputWaits(task_id)
        return receipt
      }
      return this.learningHarness.practice.handle(raw, () => this.recovery.assertWrite())
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.reading') {
      const r = raw as Row, save = r.action === 'save', ident = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 200
      if (['progress', 'complete', 'reopen'].includes(r.action)) {
        const write = r.action !== 'progress'
        const fields = ['type', 'task_id', 'action', 'document_id', 'version', ...(write ? ['operation_key', 'workspace_generation', 'expected_epoch'] : [])]
        if (!fields.every(key => ident(r[key])) || Object.keys(r).some(key => !fields.includes(key) && !(write && ['expected_revision', 'section_key'].includes(key))) ||
          write && (!Number.isSafeInteger(r.expected_revision) || r.expected_revision < 0 || typeof r.section_key !== 'string' || !r.section_key || r.section_key.length > 65536))
          fail('INVALID_REQUEST', 'Invalid section progress request')
        if (!this.learningStorageReady) fail('NOT_AVAILABLE', '学习数据暂不可用')
        if (!write) { this.task(r.task_id); return this.studyProgress.read(r.task_id, r.document_id, r.version) }
        const change = r as SectionChange & { task_id: string }
        return this.workspaceWrite(change, task => {
          if (task.state !== 'active') fail('READ_ONLY', '请先恢复任务')
          return { id: r.task_id, ...this.studyProgress.read(r.task_id, r.document_id, r.version, change) }
        })
      }
      if (!ident(r.task_id) || Object.keys(r).sort().join(',') !== (save ? 'action,anchor,task_id,type' : 'action,task_id,type') ||
        (save ? !r.anchor || Object.keys(r.anchor).some(key => !['block_id', 'document_id', 'section_key'].includes(key)) || !ident(r.anchor.document_id) ||
          r.anchor.block_id !== undefined && !ident(r.anchor.block_id) || r.anchor.section_key !== undefined &&
          (!r.anchor.block_id || typeof r.anchor.section_key !== 'string' || !r.anchor.section_key.length || r.anchor.section_key.length > 1000) : r.action !== 'view'))
        fail('INVALID_REQUEST', 'Invalid reading position')
      this.task(r.task_id)
      if (!save) return this.learningHarness.practice.reading(r.task_id)
      this.recovery.assertWrite()
      return this.db.transaction(() => {
        const anchor = this.learningHarness.practice.reading(r.task_id, r.anchor)
        if (anchor && !this.taskArchived(r.task_id)) this.db.prepare(`INSERT INTO study_documents(task_id,document_id,last_read_at) VALUES (?,?,?)
          ON CONFLICT(task_id,document_id) DO UPDATE SET last_read_at=excluded.last_read_at`).run(r.task_id, anchor.document_id, Date.now())
        return anchor
      })()
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.material.help') {
      const r = raw as Row, open = r.purpose !== undefined, ident = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 200
      const selection = r.focus?.selection
      const point = (value: Row) => value && Object.keys(value).sort().join(',') === 'block_id,offset' && ident(value.block_id) && Number.isSafeInteger(value.offset) && value.offset >= 0
      if (!ident(r.task_id) || !r.focus || Object.keys(r.focus).sort().join(',') !== (selection ? 'block_id,document_id,selection,version' : 'block_id,document_id,version') ||
        selection && (Object.keys(selection).sort().join(',') !== 'end,start' || !point(selection.start) || !point(selection.end) || selection.start.block_id !== r.focus.block_id || open && r.purpose !== 'representation') ||
        ![r.focus.block_id, r.focus.document_id, r.focus.version].every(ident) || Object.keys(r).some(key => !(open
          ? ['focus', 'model_config_id', 'purpose', 'task_id', 'type', 'candidate_id', 'operation_key'] : ['focus', 'task_id', 'type']).includes(key)) ||
        open && (!materialHelpPurposes.includes(r.purpose) || !ident(r.model_config_id) || r.candidate_id !== undefined && !ident(r.candidate_id) ||
          r.operation_key !== undefined && (typeof r.operation_key !== 'string' || !/^[a-f0-9-]{36}$/.test(r.operation_key)) || r.candidate_id !== undefined && r.operation_key !== undefined))
        fail('INVALID_REQUEST', 'Invalid optional learning help selection')
      this.task(r.task_id)
      if (open) {
        this.recovery.assertWrite()
        this.assertAuthorityPreflight()
      }
      return this.learningHarness.materialHelp(r.task_id, r.focus, open ? { purpose: r.purpose, model: r.model_config_id,
        ...(r.candidate_id || r.operation_key ? { identity: { candidateId: r.candidate_id, operationKey: r.operation_key } } : {}) } : undefined, true)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.answer.retry-status') {
      const r = raw as Row
      if (Object.keys(r).sort().join(',') !== 'submission,type,workspace_generation' || typeof r.workspace_generation !== 'string' || !r.workspace_generation)
        return fail('INVALID_REQUEST', 'Invalid original answer lookup')
      this.assertAnswerProtocol(r.submission)
      const submission = validateIpc(r.submission)
      if (submission.type !== 'answer.submit') return fail('INVALID_REQUEST', 'Expected the original answer submission')
      this.assertSubmissionEpoch(submission.expected_epoch)
      if (r.workspace_generation !== this.journal.workspaceIdentity()) return fail('WORKSPACE_CHANGED', 'The original submission belongs to another workspace')
      return this.answerRetryStatus(submission)
    }
    if (raw && typeof raw === 'object' && ['host.learning.request', 'host.learning.request.abandon'].includes((raw as Row).type)) {
      const r = raw as Row
      if (Object.keys(r).some(key => !['request_key', 'task_id', 'type', 'expected_epoch'].includes(key)) || typeof r.task_id !== 'string' || typeof r.request_key !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(r.request_key) || typeof r.expected_epoch !== 'string' || !r.expected_epoch || r.expected_epoch.length > 200)
        fail('INVALID_REQUEST', 'Invalid original request lookup')
      this.assertSubmissionEpoch(r.expected_epoch)
      this.task(r.task_id)
      const result = r.type === 'host.learning.request.abandon' ? (() => {
        this.recovery.assertWrite()
        return this.requests.abandon(r.task_id, r.request_key)
      })() : this.requests.statusByKey(r.task_id, r.request_key)
      if (result?.answer?.question) this.learningHarness.practice.read(r.task_id, result.answer.question)
      return result
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.links') {
      if (!this.learningStorageReady) return fail('NOT_AVAILABLE','引用定位不可用')
      return this.learningHarness.links(raw,this.queries)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.bank') {
      if (!this.learningStorageReady) return fail('NOT_AVAILABLE', '学习数据暂不可用')
      const input = raw as import('../shared/learning-practice').BankRequest
      const { task_id: task, kind } = input
      const ident = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 200
      if (!ident(task) || !['question', 'quiz'].includes(kind)) return fail('INVALID_REQUEST', 'Invalid practice scope')
      this.task(task)
      const keys = Object.keys(input).sort().join(',')
      if (input.action === 'list' && keys === 'action,cursor,kind,task_id,type' && Number.isSafeInteger(input.cursor) && input.cursor >= 0)
        return this.learningHarness.bank.directory(task, kind, input.cursor)
      if (input.action !== 'decide' || keys !== 'action,confirm,expected_epoch,id,kind,operation_key,revision,task_id,token,type,workspace_generation' ||
        ![input.id, input.expected_epoch, input.workspace_generation, input.operation_key].every(ident) || typeof input.confirm !== 'boolean' ||
        !Number.isSafeInteger(input.revision) || input.revision < 1 || input.token !== null && !ident(input.token)) return fail('INVALID_REQUEST', 'Invalid practice decision')
      return this.commitStudy(input, () => {
        if (this.task(task).state !== 'active' || this.taskArchived(task)) fail('READ_ONLY', '任务只读')
        return { task, receipt: this.learningHarness.bank.decide(input) }
      })
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.material.delete') {
      if (!this.learningStorageReady) fail('NOT_AVAILABLE', '学习数据暂不可用')
      const input = raw as StudyWrite & { task_id: string; document_id: string; version: string; confirm: boolean }
      const { task_id: task, document_id: document, version } = input
      if (Object.keys(input).sort().join(',') !== 'confirm,document_id,expected_epoch,operation_key,task_id,type,version,workspace_generation' || input.confirm !== true ||
        ![task, document, version, input.expected_epoch, input.workspace_generation, input.operation_key].every(value => typeof value === 'string' && value.length && value.length <= 200))
        fail('INVALID_REQUEST', 'Invalid learning material deletion')
      return this.commitStudy(input, () => {
        if (this.task(task).state !== 'active' || this.taskArchived(task)) fail('READ_ONLY', '任务只读')
        if (this.db.prepare("SELECT 1 FROM harness_runs WHERE task_id=? AND state IN ('queued','running','waiting')").get(task))
          fail('READ_ONLY', '请先停止当前任务的 Agent，再删除学习材料。')
        if (this.learningHarness.bank.owns(task, document)) return fail('READ_ONLY', '请从练习目录删除试卷。')
        const current = this.learningHarness.listMaterials(task, undefined, undefined, document).materials[0]
        if (!current) fail('NOT_FOUND', '学习材料已不可用。')
        if (current.version !== version) fail('REVISION_CONFLICT', '学习材料已更新，请重新选择。')
        this.db.prepare('DELETE FROM learning_material_releases WHERE task_id=? AND document_id=?').run(task, document)
        this.db.prepare('DELETE FROM learning_material_reading WHERE task_id=? AND document_id=?').run(task, document)
        this.record(task, 'learning.material.deleted', { document_id: document, version })
        return { task, receipt: { document_id: document, deleted: true } }
      })
    }
    if (raw && typeof raw === 'object' && ['host.learning.materials', 'host.learning.material.source'].includes((raw as Row).type)) {
      const r = raw as Row, list = r.type === 'host.learning.materials'
      const ident = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 200
      const fields = list ? ['type', 'task_id', 'before', 'request_id', 'material_id'] : ['type', 'task_id', 'material_id', 'source_key']
      if (Object.keys(r).some(key => !fields.includes(key)) || !ident(r.task_id) || (list
        ? r.request_id !== undefined && !ident(r.request_id) || r.material_id !== undefined && (!ident(r.material_id) || r.request_id !== undefined) || r.before !== undefined && (!Number.isSafeInteger(r.before) || r.before < 1)
        : !ident(r.material_id) || typeof r.source_key !== 'string' || !/^S\d+\.\d+$/.test(r.source_key))) fail('INVALID_REQUEST', 'Invalid learning material selection')
      this.task(r.task_id)
      if (list && r.request_id) this.requests.locate(r.task_id, r.request_id)
      return list ? this.learningHarness.listMaterials(r.task_id, r.before, r.request_id, r.material_id) : this.learningHarness.materialSource(r.task_id, r.material_id, r.source_key)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.continuity') {
      const { task_id } = raw as Row
      if (typeof task_id !== 'string' || !task_id || task_id.length > 200) fail('INVALID_REQUEST', 'Invalid learning task')
      this.task(task_id)
      return this.learningHarness.continuity.handle(raw, () => this.recovery.assertWrite(), expected => this.assertSubmissionEpoch(expected))
    }
    if (raw && typeof raw === 'object' && ['host.learning.fragment', 'host.learning.fragment.export', 'host.learning.block', 'host.learning.media', 'host.learning.predict'].includes((raw as Row).type)) {
      const r = raw as Row, ident = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 200
      const byObject = r.object_id !== undefined, selector = byObject ? 'object_id' : r.material_id !== undefined ? 'material_id' : 'message_id'
      const read = r.type !== 'host.learning.fragment', media = r.type === 'host.learning.media', predict = r.type === 'host.learning.predict'
      const identifiers = [...(read ? ['document_id', 'version'] : selector === 'material_id' && r.version !== undefined ? ['version'] : []), ...(media || predict || r.type === 'host.learning.block' ? ['block_id'] : [])]
      const fields = ['type', 'task_id', selector, ...(byObject ? ['purpose', ...(r.candidate_id !== undefined ? ['candidate_id'] : [])] : []), ...identifiers, ...(media ? ['offset'] : predict ? ['choice'] : [])]
      if (Object.keys(r).length !== fields.length || Object.keys(r).some(key => !fields.includes(key)) ||
        ![r.task_id, r[selector], ...identifiers.map(id => r[id])].every(ident) ||
        byObject && (r.purpose !== 'representation' || r.candidate_id !== undefined && !ident(r.candidate_id)) || media && (!Number.isSafeInteger(r.offset) || r.offset < 0) ||
        predict && (!Number.isSafeInteger(r.choice) || r.choice < 0)) fail('INVALID_REQUEST', 'Invalid learning fragment selection')
      this.task(r.task_id)
      return this.learningHarness.present(r as import('../shared/learning-presentation').LearningPresentationRequest)
    }
    if (raw && typeof raw === 'object' && ['host.learning.guidance', 'host.learning.help', 'host.learning.stop', 'host.learning.page'].includes((raw as Row).type)) {
      const r = raw as Row, guidance = this.learningHarness.guidance
      const ident = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200
      if (r.type === 'host.learning.page') {
        if (Object.keys(r).sort().join(',') !== 'page,resource_id,task_id,type,version' || ![r.task_id, r.resource_id, r.version].every(ident) || !Number.isSafeInteger(r.page) || r.page < 1)
          fail('INVALID_REQUEST', 'Invalid learning page selection')
        this.task(r.task_id)
        return this.learningHarness.pagePosition(r.task_id, r.resource_id, r.version, r.page)
      }
      const view = r.type === 'host.learning.guidance', open = r.type === 'host.learning.help'
      const fields = ['type', 'task_id', 'object_id', ...(open ? ['purpose', 'model_config_id'] : [])]
      if (Object.keys(r).some(key => !fields.includes(key)) || !ident(r.task_id) || (!view || r.object_id !== undefined) && !ident(r.object_id)
        || open && (!helpPurposes.includes(r.purpose) || !ident(r.model_config_id))) fail('INVALID_REQUEST', 'Invalid learning help operation')
      this.task(r.task_id)
      if (view) return guidance.view(r.task_id, r.object_id)
      this.recovery.assertWrite()
      if (open) this.assertAuthorityPreflight()
      if (open) return this.learningHarness.requestHelp(r.task_id, r.object_id, r.purpose as HelpPurpose, r.model_config_id, true)
      guidance.stop(r.task_id, r.object_id)
      return { state: 'stopped' }
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.execution.flow') {
      const query = parseExecutionFlow(raw)
      this.task(query.task_id)
      const task = query.task_id
      let requested: ReturnType<RequestQueue['locate']> | undefined
      if (query.mode !== 'overview' && query.target.kind === 'request') {
        try { requested = this.requests.locate(task, query.target.id) }
        catch (error) {
          if (error instanceof ContractError && error.code === 'REQUEST_NOT_FOUND') fail('EXECUTION_FLOW_UNAVAILABLE', 'Execution is unavailable in this task')
          throw error
        }
      }
      const flow = learningExecutionFlow(this.db, requested?.matched && query.mode !== 'overview' ? { ...query, target: { kind: 'request', id: requested.requestId } } : query, this.epoch, { checking: id => this.requests.checkingRequest(id),
        resolveResult: (ref, receipt) => this.learningHarness.resolveFlowResult(task, ref, receipt),
        surface: [...this.surfaceWaiters].filter(([, wait]) => wait.taskId === query.task_id && wait.reset && Date.parse(wait.expires) > Date.now()).map(([id]) => id) })
      return requested?.matched && flow.mode !== 'overview' && query.mode !== 'overview' ? { ...flow, target: query.target, matched_reply: requested.matched } : flow
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.views.locate') {
      const r = raw as Row
      if (Object.keys(r).sort().join(',') !== 'revision,task_id,type,view_id' || typeof r.task_id !== 'string' || typeof r.view_id !== 'string' || !Number.isSafeInteger(r.revision) || r.revision < 1) fail('INVALID_REQUEST', 'Invalid view lookup')
      const surface = this.one('SELECT id,layout_json FROM surfaces WHERE task_id=?', r.task_id)
      this.one('SELECT id FROM views WHERE surface_id=? AND id=? AND revision=?', surface.id, r.view_id, r.revision)
      const layout = JSON.parse(surface.layout_json), ordered = layout.slots.flatMap((slot: Row) => slot.groups.flatMap((group: Row) => group.views)) as string[]
      const position = this.visibleViewOrder(r.task_id, surface.id, ordered).indexOf(r.view_id)
      if (position < 0) fail('EXECUTION_FLOW_UNAVAILABLE', 'View is unavailable in this task')
      return this.snapshot(r.task_id, Math.floor(position / 10) * 10)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.view') {
      const r = raw as Row
      if (Object.keys(r).sort().join(',') !== 'history_id,revision,task_id,type' || typeof r.task_id !== 'string' || typeof r.history_id !== 'string' || !Number.isSafeInteger(r.revision) || r.revision < 1) fail('INVALID_REQUEST', 'Invalid learning view lookup')
      this.task(r.task_id)
      const history = this.one(`SELECT id,view_id,view_revision,bundle_resource_id,evidence_snapshot_json FROM view_history h WHERE task_id=? AND id=? AND view_revision=? AND ${currentLearningPageSql('h.task_id', 'h.view_id', 'h.view_revision')}`, r.task_id, r.history_id, r.revision)
      this.learningHarness.assertSources(r.task_id, JSON.parse(history.evidence_snapshot_json).learning_sources ?? [])
      const checked = this.checkedBundle(r.task_id, this.bundle(history.bundle_resource_id), 'v-' + history.view_id)
      return { task_id: r.task_id, runtime_epoch: this.epoch, id: history.id, view_id: history.view_id, revision: history.view_revision, html: checked.html, css: checked.css }
    }
    if (raw && typeof raw === 'object' && ['host.learning.form-feedback', 'host.learning.form-feedback.status'].includes((raw as Row).type)) {
      const r = raw as Row
      const status = r.type === 'host.learning.form-feedback.status', ident = (a: unknown) => typeof a === 'string' && !!a && a.length <= 200
      if (Object.keys(r).some(key => !['type','task_id','answer_id', ...(status ? [] : ['message_id','cursor'])].includes(key)) || !ident(r.task_id) || !ident(r.answer_id)
        || r.message_id !== undefined && !ident(r.message_id) || r.cursor !== undefined && !r.message_id
        || r.cursor !== undefined && (typeof r.cursor !== 'string' || !r.cursor || r.cursor.length > 4096)) fail('INVALID_REQUEST', 'Invalid form feedback lookup')
      this.task(r.task_id)
      if (status) {
        if (!this.db.prepare('SELECT 1 FROM answers WHERE task_id=? AND id=?').get(r.task_id, r.answer_id)) return null
        const feedback = learningFormFeedback(this.db, r.task_id, { answerId: r.answer_id }, false)
        return { answer_id: r.answer_id, feedback: feedback ? { message_id: feedback.message_id, request_id: feedback.request_id } : null,
          latest_request: feedbackProgress(this.db, r.task_id, { answerId: r.answer_id }) }
      }
      return this.queries.formFeedbackText(r.task_id, r.answer_id, r.message_id, r.cursor)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.run.timeline') {
      const input = raw as Row
      if (Object.keys(input).sort().join(',') !== 'after,run_id,task_id,type' || typeof input.task_id !== 'string' || typeof input.run_id !== 'string' || !Number.isSafeInteger(input.after) || input.after < 0) fail('INVALID_REQUEST', 'Invalid timeline lookup')
      this.currentHarnessRun(input.task_id, input.run_id)
      return runTimeline(this.db, input.task_id, input.run_id, input.after)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.run.activity') {
      const r = raw as Row
      if (Object.keys(r).sort().join(',') !== 'run_id,task_id,type' || typeof r.task_id !== 'string' || typeof r.run_id !== 'string') fail('INVALID_REQUEST', 'Invalid Run activity lookup')
      this.currentHarnessRun(r.task_id, r.run_id)
      return runActivity(this.db, r.task_id, r.run_id)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.messages.latest') {
      const r = raw as Row
      if (Object.keys(r).sort().join(',') !== 'task_id,type' || typeof r.task_id !== 'string') fail('INVALID_REQUEST', 'Invalid latest message lookup')
      this.task(r.task_id)
      return latestConversationMessages(this.db, r.task_id)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.harness.events') {
      const r = raw as Row
      if (Object.keys(r).some(key => !['type','task_id','after'].includes(key)) || typeof r.task_id !== 'string' || !r.task_id || r.task_id.length > 200 ||
        r.after !== undefined && (!r.after || Object.keys(r.after).sort().join(',') !== 'cursor,runtime_epoch' || typeof r.after.runtime_epoch !== 'string' || r.after.runtime_epoch.length > 200 || !Number.isSafeInteger(r.after.cursor) || r.after.cursor < 0)) fail('INVALID_REQUEST', 'Invalid harness event cursor')
      this.task(r.task_id)
      return harnessEvents(this.db, r.task_id, this.epoch, r.after, authorityLearningVariant.identity)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.messages.thread') {
      const input = raw as Extract<import('../shared/types').HostRequest, {type:'host.messages.thread'}>
      const fields = ['type','task_id','expected_thread','operation_key','workspace_generation','expected_epoch',
        ...(input.action || input.target !== undefined ? ['target'] : []), ...(input.action ? ['action'] : []),
        ...(input.action === 'rename' ? ['title'] : [])]
      if (input.action !== undefined && input.action !== 'rename' && input.action !== 'delete' ||
        input.action === 'delete' && input.confirm !== true ||
        Object.keys(input).some(key => !fields.includes(key) && !(input.action === 'delete' && key === 'confirm')) || fields.some(key => {
        const value = (raw as Row)[key]
        return typeof value !== 'string' || !value.trim() || value.length > 200
      })) fail('INVALID_REQUEST', '无效会话请求')
      return this.commitStudy(input, () => {
        const task = input.task_id
        if (this.task(task).state !== 'active' || this.taskArchived(task)) fail('READ_ONLY', '任务只读')
        if (activeThread(this.db, task) !== input.expected_thread) fail('REVISION_CONFLICT', '会话已改变，请刷新后重试。')
        if (this.db.prepare("SELECT 1 FROM harness_runs WHERE task_id=? AND state IN ('queued','running','waiting')").get(task)
          || this.db.prepare("SELECT 1 FROM requests WHERE task_id=? AND state IN ('queued','confirmation_required')").get(task)) fail('REVISION_CONFLICT', '请等待 Agent 完成或停止后再切换会话。')
        const threads = agentThreads(this.db, task)
        if (input.target && !threads.some(item => item.id === input.target)) fail('NOT_FOUND', '会话不存在')
        if (input.action === 'rename') {
          const title = input.title.trim()
          this.record(task, 'conversation.renamed', { thread: input.target, title })
          return {task, receipt: {thread: input.target, title}}
        }
        if (input.action === 'delete') {
          const messages = threadMessageIds(this.db, task, input.target)
          if (messages.length) this.record(task,'conversation.cleared',{messages})
          this.record(task,'conversation.deleted',{thread:input.target})
          const next = input.target === input.expected_thread ? threads.find(item => item.id !== input.target)?.id : input.expected_thread
          const thread = next ?? randomUUID()
          if (thread !== input.expected_thread) this.record(task,'conversation.thread',{thread,created:!next})
          return {task, receipt:{thread, deleted:input.target}}
        }
        const thread = input.target ?? randomUUID()
        this.record(task, 'conversation.thread', { thread, created: !input.target })
        return { task, receipt: { thread } }
      })
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.messages.versions') {
      const input = raw as import('../shared/types').VersionSelection
      const selecting = input.action === 'select'
      const fields = ['type','task_id','group_id','action','version_id', ...(selecting ? ['expected_selection','operation_key','workspace_generation','expected_epoch'] : [])]
      if (!['list','select'].includes(input.action) || Object.keys(input).some(key => !fields.includes(key)) || fields.some(key => {
        const value = (raw as Row)[key]
        return !(key === 'version_id' && !selecting && value === undefined) && (typeof value !== 'string' || !value.trim() || value.length > 200)
      })) fail('INVALID_REQUEST', '无效版本请求')
      const task = input.task_id
      if (!selecting) {
        const versions = replyVersions(this.db, task).versions
        const version = versions.get(input.version_id ?? versions.get(input.group_id)?.selected_version_id ?? '')
        if (!version || version.group_id !== input.group_id) return fail('NOT_FOUND', '回答版本不存在')
        return { items: this.queries.messages(task, undefined, undefined, version.version_id).items, next_version_id: version.next_version_id }
      }
      return this.commitStudy(input, () => {
        if (this.task(task).state !== 'active' || this.taskArchived(task)) fail('READ_ONLY', '任务只读')
        const version = replyVersions(this.db, task).versions.get(input.version_id)
        if (!version || version.group_id !== input.group_id) return fail('NOT_FOUND', '回答版本不存在')
        if (version.selected_version_id !== input.expected_selection || this.db.prepare("SELECT 1 FROM harness_runs WHERE task_id=? AND state IN ('queued','running','waiting')").get(task)) fail('REVISION_CONFLICT', '回答正在更新，请稍后重试')
        this.record(task, 'conversation.selected', { version_group: input.group_id, version_id: input.version_id })
        return { task, receipt: { selected_version_id: input.version_id } }
      })
    }
    if (raw && typeof raw === 'object' && ['host.messages.page', 'host.messages.read'].includes((raw as Row).type)) {
      const r = raw as Row, page = r.type === 'host.messages.page'
      const fields = page ? ['type', 'task_id', 'before', 'after'] : ['type', 'task_id', 'message_id', 'cursor']
      if (Object.keys(r).some(key => !fields.includes(key)) || typeof r.task_id !== 'string' || !r.task_id || r.task_id.length > 200
        || [r.before, r.after, r.cursor].some(value => value !== undefined && (typeof value !== 'string' || !value || value.length > 4096))
        || (page ? r.before !== undefined && r.after !== undefined : typeof r.message_id !== 'string' || !r.message_id || r.message_id.length > 200)) fail('INVALID_REQUEST', 'Invalid task message lookup')
      if (!page) return this.queries.messageText(r.task_id, r.message_id, r.cursor)
      const messages = this.queries.messages(r.task_id, r.before, r.after)
      for (const message of messages.items) {
        const focus = message.learning_selection
        if (!focus) continue
        message.learning_selection_previews = [focus, ...focus.additional_selections ?? []].map(passage => {
          try {
            const quote = this.learningHarness.validateMaterialFocus(r.task_id, passage)?.quote
            return quote ? Array.from(quote.trim().replace(/\s+/g, ' ')).slice(0, 80).join('') : null
          } catch (error) {
            if (error instanceof ContractError) return null
            throw error
          }
        })
      }
      return messages
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.learning.source') {
      const r = raw as Row
      if (Object.keys(r).sort().join(',') !== 'message_id,source_key,task_id,type' || [r.task_id, r.message_id].some(id => typeof id !== 'string' || !id || id.length > 200) ||
        typeof r.source_key !== 'string' || !/^S\d+\.\d+$/.test(r.source_key)) fail('INVALID_REQUEST', 'Invalid learning source lookup')
      this.task(r.task_id)
      return this.learningHarness.openSource(r.task_id, learningSourceReference(this.db, r.task_id, r.message_id, r.source_key))
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.run.accounting') {
      const r = raw as Row
      if (Object.keys(r).some(key => !['type', 'task_id', 'run_id', 'cursor'].includes(key)) || typeof r.task_id !== 'string' || typeof r.run_id !== 'string' || (r.cursor !== undefined && (typeof r.cursor !== 'string' || r.cursor.length > 2048))) fail('INVALID_REQUEST', 'Invalid paged Run accounting lookup')
      this.task(r.task_id)
      return this.queries.accounting(r.task_id, r.run_id, r.cursor)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.thread.context') {
      const lookup = raw as Extract<import('../shared/types').HostRequest,{type:'host.thread.context'}>
      const fields = ['task_id','thread_id','model_id','workspace_generation','expected_epoch'] as const
      if (fields.some(key => typeof lookup[key] !== 'string' || !lookup[key].trim() || lookup[key].length > 200) ||
        Object.keys(lookup).some(key => !['type','model_revision',...fields].includes(key)) ||
        lookup.model_revision !== undefined && !Number.isSafeInteger(lookup.model_revision)) fail('INVALID_REQUEST','Invalid thread context lookup')
      if (lookup.expected_epoch !== this.epoch || lookup.workspace_generation !== this.journal.workspaceIdentity()) fail('STALE_WORKSPACE','运行环境已改变，请重新加载')
      if (!this.threadContext || this.task(lookup.task_id).state !== 'active' || this.taskArchived(lookup.task_id)) fail('READ_ONLY','任务只读')
      const model = this.models.contextModel(lookup.model_id)
      if (activeThread(this.db,lookup.task_id) !== lookup.thread_id || lookup.model_revision !== undefined && model.revision !== lookup.model_revision)
        fail('REVISION_CONFLICT','会话已改变，请刷新后重试。')
      return this.threadContext.view(lookup.task_id,lookup.thread_id,lookup.workspace_generation,model,this.features.skillLoading === 'progressive')
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.task.context') {
      const lookup = raw as Row
      if (Object.keys(lookup).sort().join(',') !== 'model_id,task_id,type' || [lookup.task_id, lookup.model_id].some(id => typeof id !== 'string' || !id || id.length > 200)) fail('INVALID_REQUEST', 'Invalid context lookup')
      this.task(lookup.task_id)
      return latestTaskContext(this.db, lookup.task_id, lookup.model_id)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.task.usage') {
      const r = raw as Row
      if (Object.keys(r).sort().join(',') !== 'task_id,type' || typeof r.task_id !== 'string' || !r.task_id || r.task_id.length > 200) fail('INVALID_REQUEST', 'Invalid task usage lookup')
      this.task(r.task_id)
      return this.queries.taskUsage(r.task_id)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.run.usage') {
      const r = raw as Row
      if (Object.keys(r).sort().join(',') !== 'run_id,task_id,type' || [r.task_id, r.run_id].some(id => typeof id !== 'string' || !id || id.length > 200)) fail('INVALID_REQUEST', 'Invalid Run usage lookup')
      this.task(r.task_id)
      return this.queries.runUsage(r.task_id, r.run_id)
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.run.results') {
      const r = raw as Row
      if (Object.keys(r).sort().join(',') !== 'offset,run_id,task_id,type' || typeof r.task_id !== 'string' || typeof r.run_id !== 'string' || !Number.isSafeInteger(r.offset) || r.offset < 0) fail('INVALID_REQUEST', 'Invalid Run result lookup')
      this.currentHarnessRun(r.task_id, r.run_id)
      const from = "(SELECT id,'action' kind,state,result,created_at FROM actions WHERE task_id=? AND COALESCE(run_id,json_extract(source_json,'$.harness.run_id'))=? UNION ALL SELECT id,'call' kind,state,execution result,created_at FROM calls WHERE task_id=? AND COALESCE(run_id,json_extract(limits_json,'$.harness.run_id'))=?)"
      const args = [r.task_id, r.run_id, r.task_id, r.run_id]
      const total = this.one(`SELECT count(*) n FROM ${from}`, ...args).n
      return { items: this.db.prepare(`SELECT * FROM ${from} ORDER BY created_at,id LIMIT 50 OFFSET ?`).all(...args, r.offset), total, offset: r.offset, notice: '只读原操作结果，不重放；success仅表示对应动作成功。' }
    }
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.views.page') {
      const r = raw as Row
      if (Object.keys(r).sort().join(',') !== 'expected_revision,offset,task_id,type' || typeof r.task_id !== 'string' || !Number.isSafeInteger(r.offset) || r.offset < 0 || r.offset % 10 || !Number.isSafeInteger(r.expected_revision)) fail('INVALID_REQUEST', 'Invalid View page')
      this.task(r.task_id)
      if (this.one('SELECT revision FROM surfaces WHERE task_id=?', r.task_id).revision !== r.expected_revision) fail('VERSION_CONFLICT', 'Surface changed; refresh before changing page')
      return this.snapshot(r.task_id, r.offset)
    }
    if (raw && typeof raw === 'object' && typeof (raw as Row).type === 'string' && (raw as Row).type.startsWith('export.')) return this.exportRequest(raw as Row)
    if (raw && typeof raw === 'object' && (raw as Row).type === 'host.capabilities') {
      if (Object.keys(raw).length !== 1) fail('INVALID_REQUEST', 'Unexpected capability fields')
      return {
        runtime_epoch: this.epoch, workspace_generation: this.journal.workspaceIdentity(), contract_version: 1,
        features: [
          { id: 'host.tasks.page', available: true },
          { id: 'host.operation.status', available: true },
          { id: 'host.messages.versions', available: true },
          { id: 'host.application', available: true },
          { id: 'host.messages.clear', available: this.learningStorageReady },
          { id: 'host.task.edit.rename', available: true },
          { id: 'host.task.edit.move', available: true },
          { id: 'host.learning.reading.progress', available: this.learningStorageReady },
          { id: 'host.learning.annotation', available: this.learningStorageReady },
          { id: 'host.learning.note', available: this.learningStorageReady },
          { id: 'host.learning.card', available: this.learningStorageReady },
          { id: 'host.learning.review', available: this.learningStorageReady },
          { id: 'host.learning.round', available: false },
          { id: 'host.learning.card_flow', available: this.learningStorageReady, ...(this.features.cardFlowReadOnly && { reason: 'READ_ONLY' }) },
          { id: 'host.learning.mistake', available: this.learningStorageReady },
          { id: 'host.learning.card.draft', available: this.learningStorageReady },
          ...['session', 'activity', 'dashboard', 'plan', 'preferences'].map(domain => ({ id: `host.learning.${domain}`, available: this.learningStorageReady })),
          { id: 'host.task.edit.duplicate', available: true },
          { id: 'host.task.edit.duplicate.materials', available: this.learningStorageReady },
          { id: 'host.library', available: this.learningStorageReady },
          { id: 'host.learning.links', available: this.learningStorageReady },
          { id: 'host.library.import', available: !!this.libraryJobs },
          { id: 'host.job', available: !!this.libraryJobs },
          { id: 'host.library.process.retry_ocr', available: !!this.libraryJobs?.nativeAvailable() },
          { id: 'host.library.process', available: !!this.libraryJobs },
          { id: 'material.list', available: true },
          { id: 'learning_harness', available: this.learningPreflight },
          { id: 'view_replacement', available: this.features.viewReplacement },
          { id: 'monty', available: this.monty.available }
        ]
      }
    }
    if (raw && typeof raw === 'object' && Object.keys(raw).length === 1 && (raw as Row).type === 'host.tasks') return this.tasks()
    if (raw && typeof raw === 'object' && typeof (raw as Row).type === 'string' && ((raw as Row).type.startsWith('model.') || (raw as Row).type === 'approval.configure')) {
      assertContract<import('../shared/contracts.generated').HostModelRequest>('host_model_request', raw, diagnosticContext('host_model_request', 'host_input', 'stop'))
      if ((raw as Row).type !== 'model.list') { this.recovery.assertWrite(); if (!['model.discover', 'model.probe', 'model.test', 'model.cancel', 'model.remember'].includes((raw as Row).type)) this.requests.invalidateConfiguration() }
      return this.modelConfiguration(raw)
    }
    if (raw && typeof raw === 'object' && typeof (raw as Row).type === 'string' && (raw as Row).type.startsWith('plugin.')) return this.pluginConfiguration(raw, readSignal)
    if (raw && typeof raw === 'object' && ['answer.submit', 'answer.status'].includes((raw as Row).type)) this.assertAnswerProtocol(raw)
    if (raw && typeof raw === 'object' && ['material.activity', 'material.reconcile', 'material.internal.register'].includes((raw as Row).type) &&
        !String((raw as Row).registration?.batch_id ?? '').startsWith('material-v2:'))
      fail('IMPORT_PROTOCOL_RETIRED', 'This material batch protocol is no longer supported.')
    const r = validateIpc(raw)
    if (r.type === 'host.operation.status') {
      const prior = this.operationReceipt(r.workspace_generation, r.operation_key)
      return prior?.receipt_json ? { state: 'confirmed', receipt: JSON.parse(prior.receipt_json) } : { state: 'unknown' }
    }
    const reads = ['storage.status', 'task.query', 'host.tasks.page', 'task.snapshot', 'task.data.read', 'operation.list', 'material.list', 'material.activity', 'material.status', 'material.read', 'request.list', 'request.status', 'answer.status', 'sync.subscribe']
    if (r.type === 'request.submit' || r.type === 'answer.submit' || r.type === 'answer.status') this.assertSubmissionEpoch(r.expected_epoch)
    if (!reads.includes(r.type) && r.type !== 'answer.submit' && !r.type.startsWith('maintenance.')) this.recovery.assertWrite(r.type === 'draft.save' ? r.maintenance_token : undefined)
    if (r.type.startsWith('request.')) {
      this.task((r as Row).task_id)
      const result = this.requests.handle(r)
      if (r.type === 'request.submit' && r.learning_workspace?.clarification_id) this.learningHarness.wakeInputWaits(r.task_id)
      return result
    }
    if (r.type === 'material.activity') return this.materials.activity(r.task_id, r.registration)
    if (r.type === 'material.reconcile') return this.materials.reconcile(r.task_id, r.registration)
    if (r.type.startsWith('material.')) {
      const task = (r as Row).task_id
      this.task(task)
      const result = this.materials.handle(r)
      if (r.type === 'material.delete') {
        this.learningHarness.guidance.invalidate(task)
        this.requests.reconcileClarifications({taskId:task})
      }
      if (['material.cancel', 'material.delete', 'material.internal.fail', 'material.internal.finish'].includes(r.type) && this.learningStorageReady) {
        if (result instanceof Promise) return result.finally(() => { if (this.db.open) { this.libraryJobs?.wake(); this.learningHarness.wakeInputWaits(task) } })
        this.libraryJobs?.wake()
        this.learningHarness.wakeInputWaits(task)
      }
      return result
    }
    switch (r.type) {
      case 'maintenance.status': return { ...(this.recovery.status() as Row), runtime_epoch: this.epoch, workspace_generation: this.journal.workspaceIdentity(), gc: this.gc.status(), gc_enabled: (this.gc.status() as Row).enabled && (this.recovery.status() as Row).phase !== 'blocked', gc_scope: 'registered_staging_verified_replicas_and_deleted_task_resources' }
      case 'maintenance.begin':
        if (r.expected_workspace && (r.expected_workspace.runtime_epoch !== this.epoch || r.expected_workspace.workspace_generation !== this.journal.workspaceIdentity()))
          return fail('WORKSPACE_CHANGED', 'The workspace changed after checking for pending writes.')
        return this.recovery.begin(r.inputs)
      case 'maintenance.cancel': return this.recovery.cancel(r.token)
      case 'maintenance.restore': return this.recovery.restore(r.token, r.point_id, r.database_sha256)
      case 'maintenance.create': return this.recovery.create(r.token, r.replace_id)
      case 'maintenance.resource.list': return this.resourceCleanup.list(r.before, r.summary)
      case 'maintenance.resource.status': return this.resourceCleanup.status(r.operation_id)
      case 'maintenance.resource.preview': this.recovery.checkPreparation(r.token); return this.resourceCleanup.preview(r.token, r.operation_id)
      case 'maintenance.resource.execute': return this.recovery.collect(r.token, () => this.resourceCleanup.execute(r.token, r.operation_id, false))
      case 'maintenance.resource.retry': return this.recovery.collect(r.token, () => this.resourceCleanup.execute(r.token, r.operation_id, true))
      case 'maintenance.replica.list': return this.replicas.list(r.summary, r.before)
      case 'maintenance.replica.status': return this.replicas.status(r.operation_id, r.authorization_id)
      case 'maintenance.replica.preview': this.recovery.checkPreparation(r.token); return this.replicas.preview(r.token, r.replica_id)
      case 'maintenance.replica.execute': return this.recovery.collect(r.token, () => this.replicas.execute(r.token, r.operation_id, false))
      case 'maintenance.replica.retry': return this.recovery.collect(r.token, () => this.replicas.execute(r.token, r.operation_id, true))
      case 'maintenance.replica.reauthorize.preview': this.recovery.checkPreparation(r.token); return this.replicas.previewReauthorization(r.token, r.operation_id)
      case 'maintenance.replica.reauthorize.confirm': return this.replicas.reauthorizationConfirmed(r.operation_id, r.authorization_id) ? this.replicas.status(r.operation_id, r.authorization_id) : this.recovery.collect(r.token, () => this.replicas.confirmReauthorization(r.token, r.operation_id, r.authorization_id))
      case 'maintenance.gc.status': return this.gc.status(r.operation_id)
      case 'maintenance.gc.list': return this.gc.list(r.before)
      case 'maintenance.gc.preview': this.recovery.checkPreparation(r.token); return this.gc.preview(r.token, r.after)
      case 'maintenance.gc.execute': return this.recovery.collect(r.token, () => this.gc.execute(r.token, r.operation_id, false))
      case 'maintenance.gc.retry': return this.recovery.collect(r.token, () => this.gc.execute(r.token, r.operation_id, true))
      case 'storage.status': return this.storage.status(r.after)
      case 'storage.retry': return this.storage.retry(r.job_id)
      case 'task.query': return this.query(r.task_id, r.query)
      case 'host.tasks.page': {
        const now = Date.now()
        const discardActions = [...this.surfaceWaiters].filter(([, waiter]) => waiter.reset && Date.parse(waiter.expires) > now).map(([id]) => id)
        return this.queries.taskPage(r.input, r.archived ?? false, discardActions, task => this.learningStorageReady ? this.studyProgress.summary(task) : {})
      }
      case 'sync.subscribe': return this.subscribe(r.task_id, r.view_offset, r.after)
      case 'task.create': return this.create(r.title)
      case 'host.task.edit': return this.editTask(r)
      case 'host.task.organize': {
        this.task(r.task_id)
        const current = this.db.prepare('SELECT archived,pin_order,archived_at FROM task_organization WHERE task_id=?').get(r.task_id) as { archived: number; pin_order: number | null; archived_at: number | null } | undefined
        const archived = r.field === 'archived' ? r.value : current?.archived === 1
        const pinned = r.field === 'pinned' ? r.value : current?.pin_order != null
        if (archived !== (current?.archived === 1) || pinned !== (current?.pin_order != null)) {
          const archivedAt = archived ? (current?.archived === 1 ? current.archived_at : Date.now()) : null
          this.db.prepare(`INSERT INTO task_organization(task_id,archived,pin_order,archived_at)
            VALUES (?,?,CASE WHEN ? THEN COALESCE(?,(SELECT COALESCE(MAX(pin_order),0)+1 FROM task_organization)) END,?)
            ON CONFLICT(task_id) DO UPDATE SET archived=excluded.archived,pin_order=excluded.pin_order,archived_at=excluded.archived_at`)
            .run(r.task_id, Number(archived), Number(pinned), current?.pin_order ?? null, archivedAt)
        }
        return { task_id: r.task_id, archived, pinned }
      }
      case 'task.snapshot': return this.snapshot(r.task_id, r.view_offset)
      case 'task.data.read': {
        this.task(r.task_id)
        const row = this.one('SELECT id,revision,schema_json,value_json FROM task_data WHERE id=? AND task_id=?', r.id, r.task_id)
        if (row.revision !== r.expected_revision) fail('VERSION_CONFLICT', 'Data revision changed; refresh the object list before reading')
        return { id: row.id, revision: row.revision, schema: JSON.parse(row.schema_json), value: JSON.parse(row.value_json) }
      }
      case 'draft.save': if (r.maintenance_token) this.recovery.consumeInput(r.maintenance_token, r.task_id, r.view_id); return this.saveDraft(r)
      case 'answer.submit': return this.submitAnswer(r)
      case 'answer.status': this.task(r.task_id); return this.requests.independentReceipt(r.task_id, r.request_key, 'answer.submit')
      case 'harness.pause': this.currentHarnessRun(r.task_id, r.run_id); this.learningHarness.pause(r.task_id, r.run_id); return this.snapshot(r.task_id)
      case 'harness.resume': this.currentHarnessRun(r.task_id, r.run_id); this.learningHarness.kernel.resume(r.task_id, r.run_id); return this.snapshot(r.task_id)
      case 'run.cancel': this.currentHarnessRun(r.task_id, r.run_id); this.learningHarness.cancel(r.task_id, r.run_id, 'USER_CANCELLED'); return this.snapshot(r.task_id)
      case 'task.stop': {
        this.task(r.task_id)
        this.learningHarness.cancelTask(r.task_id)
        this.db.transaction(() => {
          this.task(r.task_id)
          this.db.prepare("UPDATE tasks SET state='stopping' WHERE id=?").run(r.task_id)
          this.db.prepare('UPDATE runs SET commit_valid=0 WHERE task_id=?').run(r.task_id)
          this.db.prepare('UPDATE actions SET commit_valid=0 WHERE task_id=?').run(r.task_id)
          this.db.prepare("UPDATE approvals SET validity='revoked' WHERE action_id IN (SELECT id FROM actions WHERE task_id=?) AND validity='valid'").run(r.task_id)
        })()
        this.pluginUploads.cancelTask(r.task_id)
        for (const pending of this.pluginIndependentCalls.values()) if (pending.task === r.task_id) pending.controller.abort()
        this.pluginDrafts.cancelTask(r.task_id); this.pluginActions.cancelTask(r.task_id); this.pluginCalls.cancelTask(r.task_id); this.pluginProcesses.stopTask(r.task_id); this.requests.cancelTask(r.task_id); this.materials.cancelTask(r.task_id)
        this.settlePluginCleanup()
        return this.snapshot(r.task_id)
      }
      case 'task.resume': this.settlePluginCleanup(); if (this.pluginProcesses.cleaning(r.task_id)) fail('PLUGIN_CLEANUP_PENDING', 'Wait for confirmed plugin process exit before resuming'); return this.db.transaction(() => { const task = this.task(r.task_id); if (task.state !== 'stopped') fail('INVALID_STATE', 'Only stopped tasks may resume'); this.db.prepare("UPDATE tasks SET state='active',revision=revision+1 WHERE id=?").run(r.task_id); return this.snapshot(r.task_id) })()
      case 'task.delete': this.task(r.task_id); void this.exportChecks.stop(r.task_id).catch(() => {}); if (this.monty.busy(r.task_id)) fail('MONTY_EXECUTION_ACTIVE', 'Stop calculation and wait for confirmed cleanup before deleting the task'); if ([...this.exportReaders.keys()].some(id => this.exports.get(id).task_id === r.task_id)) return Promise.all([...this.exportReaders.keys()].filter(id => this.exports.get(id).task_id === r.task_id).map(id => this.cancelExport(id))).then(() => this.handle(r)); this.exports.cancelTask(r.task_id); if (this.pluginProcesses.ownsTask(r.task_id) || this.pluginCalls.busy(r.task_id) || this.pluginActions.busy(r.task_id) || this.pluginUploads.busy(r.task_id)) fail('PLUGIN_EXECUTION_ACTIVE', 'Stop plugin work and wait for its recorded result before deleting the task'); this.recovery.invalidateForDelete(r.task_id, r.invalidate_recovery_id); this.handle({ type: 'task.stop', task_id: r.task_id }); this.db.prepare("UPDATE tasks SET state='deleting' WHERE id=?").run(r.task_id); if (!this.db.prepare("SELECT id FROM runs WHERE task_id=? AND state IN ('running','waiting')").get(r.task_id)) this.purge(r.task_id); return { deleted: true, resource_cleanup: 'retained_pending_explicit_confirmation' }
      case 'approval.decide': return this.decide(r.task_id, r.approval_id, r.decision, 'human')
      case 'surface.respond': return this.respondSurface(r)
      case 'operation.list': this.task(r.task_id); return boundedRecent((this.db.prepare(`SELECT id,state,result,created_at,CASE WHEN length(CAST(result_json AS BLOB))<=4096 THEN result_json END result_json FROM actions a WHERE task_id=? AND ${workspaceActionSql('a')} ORDER BY rowid DESC LIMIT ?`).all(r.task_id, r.limit) as Row[]).map(row => ({ ...row, ...(row.result_json === null ? { detail_notice: '详情请按原动作 ID 读取；未重新执行' } : {}) })), 96 * 1024)
      default: return fail('UNSUPPORTED_OPERATION', 'This IPC method is not enabled in the development slice')
    }
  }
  private saveDraft(r: Extract<IpcRequest, { type: 'draft.save' }>): unknown {
    if (Buffer.byteLength(json(r.fields)) > defaults.data.object_bytes) fail('INPUT_TOO_LARGE', 'Draft too large')
    return this.db.transaction(() => {
      const v = this.view(r.task_id, r.view_id, r.view_revision, r.expected_state_revision), bundle = this.bundle(v.bundle_resource_id), draft = JSON.parse(v.draft_json)
      for (const field of r.fields) {
        fieldSchema(bundle.state.schema, field.path)
        if (!bundle.behaviors.some(b => (b.type === 'input' || b.type === 'toggle') && b.field === field.path)) fail('INVALID_FIELD', 'Field is not user editable')
        setField(draft, field.path, field.value)
      }
      checkDraft(bundle, draft)
      this.db.prepare('UPDATE views SET draft_json=?,state_revision=state_revision+1,auto_edit_valid=0 WHERE id=?').run(json(draft), v.id)
      return { state_revision: v.state_revision + 1 }
    })()
  }
  private assertAnswerProtocol(raw: unknown): void {
    if (raw && typeof raw === 'object' && (raw as Row).protocol !== 'managed-answer/v2')
      fail('HARNESS_PROTOCOL_RETIRED', 'This managed answer operation uses a retired protocol. Read confirmed answers from the submission history.')
  }
  private answerSubmissionPayload(r: ManagedAnswerSubmission) {
    const { task_id: _task, expected_epoch: _epoch, request_key, ...payload } = r
    return { ...payload, intent_key: r.intent_key ?? `submission:${request_key}` }
  }
  private prepareAnswer(r: ManagedAnswerSubmission, intent: string) {
    this.recovery.assertWrite()
    if (answerReceipt(this.db, r, intent))
      return fail('ANSWER_INTENT_CONFLICT', 'Another submission already saved the response for this intent')
    const practiceWork = r.intent_key ? assertOpenFormIntent(this.db, r, r.intent_key) : undefined
    const view = this.view(r.task_id, r.view_id, r.view_revision, r.expected_state_revision)
    const bundle = this.bundle(view.bundle_resource_id), draft = JSON.parse(view.draft_json)
    const value = answerValues(bundle, draft, r.form_id)
    const history = this.one('SELECT id FROM view_history WHERE view_id=? AND view_revision=? AND task_id=?', view.id, view.revision, r.task_id)
    return { practiceWork, view, bundle, draft, value, history }
  }
  private answerRetryStatus(r: ManagedAnswerSubmission): ManagedAnswerRetry {
    this.task(r.task_id)
    return this.db.transaction((): ManagedAnswerRetry => {
      try {
        const payload = this.answerSubmissionPayload(r)
        const original = this.requests.inspectIndependent<ManagedAnswerReceipt>(r.task_id, r.request_key, payload, 'ANSWER_INTENT_CONFLICT')
        if (original) return { state: 'answer_accepted', task_id: r.task_id, request_key: r.request_key, answer: original.receipt }
        this.prepareAnswer(r, payload.intent_key)
        return { state: 'retryable' }
      } catch (error) {
        if (!(error instanceof ContractError)) throw error
        return { state: 'unavailable', code: error.code, message: error.message }
      }
    })()
  }
  private submitAnswer(r: ManagedAnswerSubmission): ManagedAnswerReceipt {
    this.task(r.task_id)
    const { task_id, request_key, intent_key: explicitIntent } = r
    const payload = this.answerSubmissionPayload(r), intent_key = payload.intent_key
    return this.requests.submitIndependent(task_id, request_key, payload, () => {
      const binding = explicitIntent ? { intent_key: explicitIntent } : {}
      const { practiceWork, view, bundle, draft, value, history } = this.prepareAnswer(r, intent_key), raw: Row = {}
      for (const field of bundle.forms.find(f => f.id === r.form_id)!.fields) { const val = getField(draft, field); if (val !== undefined) setField(raw, field, val) }
      const answerId = id(), eventId = this.record(r.task_id, 'answer.submitted', { answer_id: answerId, view_id: view.id, view_history_id: history.id, view_revision: view.revision, form_id: r.form_id, ...(r.intent_key ? { intent_key: r.intent_key } : {}) })
      this.db.prepare('INSERT INTO answers VALUES (?,?,?,?,?,?,?,?)').run(answerId, r.task_id, history.id, r.form_id, json(raw), json(value), eventId, now())
      if (this.learningStorageReady) this.learningHarness.continuity.formal(r, answerId)
      saveAnswerReceipt(this.db, r, intent_key, answerId)
      if (practiceWork) this.learningHarness.matchFormPractice(task_id, practiceWork)
      this.db.prepare('UPDATE views SET auto_edit_valid=0 WHERE id=?').run(view.id)
      return { answer_id: answerId, event_id: eventId, ...binding }
    }, 'ANSWER_INTENT_CONFLICT')
  }
  private purge(taskId: string): void {
    // Marked deleting before cleanup; a crash can only resume deletion, never restore access.
    if(this.monty?.busy(taskId))return
    this.journal.beforeDelete(taskId, this.db)
    this.db.transaction(() => {
      const notes = this.db.prepare('SELECT note_id FROM study_note_links WHERE task_id=?').pluck().all(taskId) as string[]
      purgeRunnerTask(this.db, taskId)
      const removeNote = this.db.prepare('DELETE FROM study_notes WHERE id=?')
      for (const id of notes) removeNote.run(id)
      for (const table of ['harness_content_cursors', 'harness_content_reads', 'harness_content_positions', 'harness_content_operations', 'harness_content_heads', 'harness_content_versions', 'learning_content_history'])
        if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) this.db.prepare(`DELETE FROM ${table} WHERE task_id=?`).run(taskId)
      this.db.prepare('DELETE FROM approvals WHERE action_id IN (SELECT id FROM actions WHERE task_id=?)').run(taskId)
      for (const table of ['answers', 'view_history', 'object_references', 'staging', 'cleanup_jobs', 'task_resources', 'task_data', 'actions', 'calls']) this.db.prepare(`DELETE FROM ${table} WHERE task_id=?`).run(taskId)
      this.db.prepare('DELETE FROM views WHERE surface_id IN (SELECT id FROM surfaces WHERE task_id=?)').run(taskId)
      for (const table of ['surfaces', 'runs', 'requests', 'records']) this.db.prepare(`DELETE FROM ${table} WHERE task_id=?`).run(taskId)
      this.db.prepare('DELETE FROM tasks WHERE id=?').run(taskId)
    })()

  }
}

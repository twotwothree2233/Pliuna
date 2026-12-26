import type { LearningFeedbackProgress, LearningPracticeRequest, LearningReadingRequest } from './learning-practice'
import type { ExecutionFlowQuery } from './execution-flow'
import type { LearningHelpRequest } from './learning-guidance'
import type { LearningDeliveryKind, LearningMaterialFocus, LearningPresentationRequest } from './learning-presentation'
import type { MaterialHelpPurpose } from './learning-guidance'
import type { LearningContinuityRequest } from './learning-continuity'
import type { Bundle, DeliveryRecord, ExecutionScope, IpcRequest, HostModelRequest, HostPluginRequest, RunnerRun, SyncDelta } from './contracts.generated'
export type { ArtifactCandidate, ArtifactIndex, ChapterDependency, ChapterInheritance, ChapterIntent, ChapterManifest, ChapterOwnership, ChapterProposal, ChapterPublication, ChapterRegion, ChapterReplacement, ChapterUpdate, CompositionBatch, CompositionScope, ConsumptionStage, ContentLineage, ContentNode, ContentOperation, ContentOperationPlan, ContentTree, ContributionInventory, ContributionInventoryRef, DeliveryQuery, DeliveryRecord, ExecutionAttempt, ExecutionScope, ContentPlan, InputEvent, LogicalWork, Outline, OutlineSection, OutcomeRequirement, PresentationPlan, PublicationEntry, PublicationManifest, RunnerRun, WorkDependency, WorkOutputDeclaration } from './contracts.generated'
export type MaterialRegistration = Extract<IpcRequest, { type: 'material.activity' }>['registration']
export type MaterialImportFact = { operation_id: string; batch_id: string; state: 'waiting' | 'importing' | 'success' | 'failed' | 'cancelled'; registration?: MaterialRegistration }
export type MaterialActivity = { task_id: string; registration: MaterialRegistration; runtime_epoch: string;
  state: 'active' | 'settled' | 'missing' | 'task_gone' | 'unknown'; items: MaterialImportFact[] }
export interface Task { id: string; title: string; state: 'active' | 'stopping' | 'stopped' | 'deleting'; revision: number }
export type TaskDirectoryPhase = 'ready' | 'review' | 'running'
export interface TaskListItem extends Task { archived: boolean; pinned: boolean; archived_at: number | null; phase: TaskDirectoryPhase; last_activity_at: string | null; progress?: { completed: number; total: number }; last_read_at?: number }
export interface View { id: string; revision: number; state_revision: number; draft: Record<string, unknown>; bundle: Bundle; presentation: { html: string; css: string; error?: { code: string; message: string } }; chapter_manifest?: import('./contracts.generated').ChapterManifest }
export interface Run { id: string; state: string; primary_reason: string | null; wait_reason?: string | null; budget_json?: string; source?: RunnerRun; message_id?: string | null; created_at?: string }
export interface HarnessRunProjection extends Run {
  engine: 'harness'; request_id: string; message_id: string; missing_requirement_ids: string[]; preview?: { text: string }
  activity?: { thinking: boolean; tools: { id: number; name: string; state: 'running' | 'done' | 'failed' }[] }
}
export interface HarnessTaskProjection { cursor: number; runs: HarnessRunProjection[]; review_revision?: number; plan_revision?: number }
export interface RecordEntry { id: string; kind: string; payload: Record<string, unknown>; created_at: string; owner?: ExecutionScope; delivery?: DeliveryRecord }
export interface LatestMessages { request: Pick<RecordEntry, 'id' | 'kind' | 'created_at'> | null; reply: Pick<RecordEntry, 'id' | 'kind' | 'created_at'> | null }
export type SourceLines = { line?: number; end_line?: number }
export type SourceRef = SourceLines & { key: string; task_id: string; resource_id: string; version: string; start_offset: number; end_offset: number; pdf?: { page: number; derived_resource_id: string; derived_version: string } }
export type LearningSource = SourceLines & { label: string; text: string; display_markup?: string; original_text?: Pick<SourceRef, 'resource_id' | 'version' | 'start_offset' | 'end_offset'>; original_pdf?: { resource_id: string; version: string; byte_length: number; page: number } }
export interface ReplyVersion {
  group_id: string; version_id: string; selected_version_id: string; ordinal: number; version_count: number
  parent_version_id?: string; previous_version_id?: string; next_version_id?: string; question_id: string; group_sequence: number
}
export type VersionSelection = import('./study-home').StudyWrite & { type: 'host.messages.versions'; action: 'select'; task_id: string; group_id: string; version_id: string; expected_selection: string }
export interface TaskMessage extends Partial<ReplyVersion> {
  note_previews?: string[]
  practice_previews?: string[]
  skill_name?: string
  automatic_skill?: { name: string; files: number }
  retry_of?: string
  id: string; sequence: number; created_at: string; role: 'user' | 'assistant'; kind: string
  text: string; truncated: boolean; request_id: string | null; run_id: string | null; reply_to: string | null; reference_message_id: string | null
  execution?: Run
  edit_parent_id?: string
  request_state?: MessageRequestState
  sources?: { key: string; label: string; page?: number }[]
  source_keys?:string[]; citation_spans?:import('./learning-presentation').CitationSpan[]
  learning_object_id?: string
  learning_guidance_origin?: true
  delivery?: LearningDeliveryKind
  learning_fragment?: true
  learning_document_id?: string
  quiz_only?: boolean
  learning_document_title?: string
  learning_document_block_id?: string
  learning_selection?: LearningMaterialFocus
  learning_selection_previews?: (string | null)[]
  material_reference_names?: string[]
  learning_page?: { history_id: string; revision: number }
}
export interface MessageRequestState { id: string; state: string; code: string | null; format_blocked?: boolean; missing_requirement_ids?: string[] }
export interface TaskMessagePage {
  selected_groups?: string[]
  items: TaskMessage[]; older_cursor: string | null; update_cursor: string; more_updates: boolean
}
export interface TaskMessageText extends Partial<ReplyVersion> { text: string; next_cursor: string | null }
export type LearningFormFeedbackPage = TaskMessageText & { message_id: string }
export type LearningFormFeedbackStatus = { answer_id: string; feedback: { message_id: string; request_id: string } | null; latest_request: LearningFeedbackProgress | null }
export type ManagedAnswerSubmission = Extract<IpcRequest, { type: 'answer.submit' }>
export type ManagedAnswerReceipt = { answer_id: string; event_id: string; intent_key?: string }
export type ManagedAnswerRetry = { state: 'retryable' }
  | { state: 'answer_accepted'; task_id: string; request_key: string; answer: ManagedAnswerReceipt }
  | { state: 'unavailable'; code: string; message: string }
export interface HostCapabilities {
  app_version: string
  contract_version: 1
  workspace_generation: string
  runtime_epoch: string
  features: { id: string; available: boolean; reason?: string }[]
}
export interface TaskContextUsage { tokens: number; estimated: boolean }
export interface ThreadContextView {
  task_id:string; thread_id:string; model_id:string; workspace_generation:string; revision:number; model_revision:number
  phase:'empty'|'ready'|'running'|'compacting'|'degraded'|'unavailable'
  capacity_tokens:number|null
  projected:{ input_tokens:number|null; measurement:'tokenizer'|'estimate'|'reported'|'unknown'; remaining_input_tokens:number|null; includes_draft:false }
  last_main:{ input_tokens:number|null; measurement:'reported'|'estimate'|'unknown'; cached_tokens:number|null; completed_at:number }|null
  history:{ included_turns:number; summarized_turns:number; omitted_turns:number }
  change_reason?:'append'|'reclaim'|'compaction'|'model'|'branch'|'permissions'|'reset'
}
export type HostMessageRequest =
  | { type:'host.thread.context'; task_id:string; thread_id:string; model_id:string; expected_epoch:string; workspace_generation:string; model_revision?:number }
  | { type: 'host.task.context'; task_id: string; model_id: string }
  | import('./skill-package').SkillTransfer
  | import('./skill-package').SkillRequest
  | { type:'host.application'; action:'reveal_data'|'check_update' }
  | { type:'host.messages.clear'; action:'preview'; scope:'workspace' }
  | (import('./study-home').StudyWrite & { type:'host.messages.clear'; action:'confirm'; preview_id:string; confirm:true })
  | { type:'host.workspace.archive'; action:'inspect' }
  | { type:'host.workspace.archive'; action:'export'; token:string }
  | { type:'host.workspace.archive'; action:'restore'; token:string; preview_id:string; confirm_replace:true }
  | import('./study-home').StudyRequest
  | import('./annotations').AnnotationRequest
  | import('./annotations').NoteRequest
  | import('./annotations').NoteAssistRequest
  | import('./cards').CardRequest
  | import('./card-flow').CardFlowRequest
  | import('./library').LibraryRequest
  | import('./library').ProcessRequest
  | import('./library').JobRequest
  | import('./learning-presentation').LearningLinksRequest
  | import('./library').LibraryImport
  | import('./mistakes').MistakeRequest
  | import('./mistakes').MistakeAssistRequest
  | import('./card-drafts').CardDraftRequest
  | { type: 'host.capabilities' }
  | LearningHelpRequest
  | LearningPresentationRequest
  | LearningPracticeRequest
  | LearningReadingRequest
  | LearningContinuityRequest
  | import('./learning-practice').BankRequest
  | { type: 'host.learning.materials'; task_id: string; before?: number; request_id?: string; material_id?: string }
  | (import('./study-home').StudyWrite & { type: 'host.learning.material.delete'; task_id: string; document_id: string; version: string; confirm: true })
  | { type: 'host.learning.material.source'; task_id: string; material_id: string; source_key: string }
  | { type: 'host.learning.material.help'; task_id: string; focus: LearningMaterialFocus; purpose?: MaterialHelpPurpose; model_config_id?: string; candidate_id?: string; operation_key?: string }
  | { type: 'host.learning.request' | 'host.learning.request.abandon'; task_id: string; request_key: string; expected_epoch: string }
  | { type: 'host.learning.answer.retry-status'; workspace_generation: string; submission: ManagedAnswerSubmission }
  | { type: 'host.learning.form-feedback'; task_id: string; answer_id: string; message_id?: string; cursor?: string }
  | { type: 'host.learning.form-feedback.status'; task_id: string; answer_id: string }
  | { type: 'host.messages.page'; task_id: string; before?: string; after?: string }
  | VersionSelection
  | { type: 'host.messages.versions'; action: 'list'; task_id: string; group_id: string; version_id?: string }
  | (import('./study-home').StudyWrite & { type: 'host.messages.thread'; task_id: string; expected_thread: string } & (
      { action?: undefined; target?: string } | { action: 'rename'; target: string; title: string } | { action: 'delete'; target: string; confirm: true }))
  | { type: 'host.messages.read'; task_id: string; message_id: string; cursor?: string }
  | { type: 'host.learning.source'; task_id: string; message_id: string; source_key: string }
export interface RunnerFinalAnswer {
  id: string; kind: 'runner.answer'; created_at: string; purpose: 'final_answer'
  request_id: string; intent_revision: number; input_event_id: string; run_id: string
}
export interface RunnerGoalProjection {
  request_id: string; intent_revision: number; input_event_id: string; title: string; state: 'active' | 'withdrawn'
  run: Run | null
  waits: { reason: string; run_id?: string; work_id?: string; approval_id?: string; batch_id?: string; operation_id?: string }[]
  delivery: 'pending' | 'accepted' | 'published' | 'pending_update' | 'incomplete'
  artifact_count?: number
  unresolved_count: number
  request: LatestMessages['request']; reply: RunnerFinalAnswer | null
}
export interface RunnerScopeProjection {
  composition_version: number; state: 'working' | 'partial' | 'complete'
  required_content_count: number; unresolved_count: number; pending_update_count: number; published_count: number
}
export interface RunnerProjection {
  goals: RunnerGoalProjection[]; next_cursor: string | null; scope: RunnerScopeProjection | null
}
export interface RunActivity {
  request: string | null
  items: { id: string; type: 'tool' | 'reply'; name: string; operation: string | null; target_kind: string | null; target_id: string | null; label: string | null; execution: string | null; delivery: string | null; error: string | null; blocked_by_error?: string }[]
}
export type RunnerFlowRole = 'Router' | 'Worker' | 'Collator' | 'Host'
export const liveFlowPageSize = 8
export type LiveFlowState = 'queued' | 'running' | 'waiting' | 'approval' | 'input' | 'unknown' | 'closing' | 'publishing'
export interface LiveFlowSource { request_id?: string; message_id?: string; run_id?: string }
export interface LiveFlowHandoff { sequence: number; from: RunnerFlowRole; kind: 'work' | 'indexes' | 'plan' | 'output' | 'feedback' | 'missing_input' }
export interface LiveFlowItem {
  id: string; role: RunnerFlowRole; kind: 'request' | 'run' | 'work' | 'batch' | 'chapter'
  state: LiveFlowState; reason?: string; work_role?: string; run_id?: string; sources: LiveFlowSource[]
  source_count?: number; approval_id?: string; action_id?: string; handoff?: LiveFlowHandoff
}
export interface LiveFlowLane { items: LiveFlowItem[]; total: number; page: number }
export interface LiveFlowSnapshot {
  task_id: string; runtime_epoch: string; through_sequence: number; lanes: Record<RunnerFlowRole, LiveFlowLane>
  focus?: { role: RunnerFlowRole; id: string }
}
export interface TaskUsageSummary {
  task_id: string; through_sequence: number
  dispatched_requests: number; reported_requests: number; cache_reported_requests: number
  input_tokens: number; output_tokens: number; cached_input_tokens: number
  cache_hit_ratio: number | null
}
export interface RunUsageSummary extends TaskUsageSummary { run_id: string }
export type SyncCursor = NonNullable<Extract<IpcRequest, { type: 'sync.subscribe' }>['after']>
export interface SyncReply extends SyncCursor { snapshot?: Snapshot; deltas: SyncDelta[] }
export interface Snapshot {
  harness?: HarnessTaskProjection
  task_archived?: boolean
  message_requests?: MessageRequestState[]
  history_reset?:string
  agent_thread?: string
  agent_threads?: { id: string; title: string | null; ordinal: number; updated: string }[]
  runtime_epoch: string; workspace_generation?: string; task: Task; surface: { id: string; revision: number; layout?: { slots: { id: string; groups: { id: string; type: string; views: string[]; gap?: string; align?: string; column_weights?: number[] }[] }[] } }; views: View[];
  view_page?: { offset: number; limit: number; total: number };
  task_data: { items: { id: string; revision: number }[]; total: number };
  approvals: { id: string; action_id: string; run_id: string | null; message_ids?: string[]; decision: string; validity: string; handling: string; mode: string; expires_at: string; summary?: { type: string; target?: string; operations?: string[] }; request: unknown; request_truncated?: boolean; evaluation: unknown; result: string | null }[];
  approval_total?: number; record_total?: number;
  answer_total: number;
  runs: Run[]; records: RecordEntry[]; answers: { id: string; raw: unknown; value: unknown; truncated?: boolean; created_at: string }[]
  surface_updates: { action_id: string; run_id: string | null; request: unknown; request_truncated?: boolean; reset_requires_confirmation: boolean; expires_at: string }[]
}
export interface ExportSelection {
  task_id: string
  answer_ids: string[]
  feedback_ids?: string[]
  view_ids?: string[]
  expected_revision?: number
  fragment_selection?: { view_id: string; fragment_ids: string[] }[]
  material_selection?: import('./learning-presentation').LearningFragmentRef[]
}
export type ExportFeedbackReference = { answer_id: string; feedback_id: string }
export type ExportFeedbackVersion = { feedback_id: string; request_id: string; created_at: string; ordinal: number; excerpt: string }
export type ExportFeedbackPage = { items: ExportFeedbackVersion[]; next_before: number | null }
export type ExportRequest = { type: 'export.answers'; task_id: string; cursor?: string }
  | { type: 'export.feedback'; task_id: string; answer_id: string; before?: number; feedback_id?: string }
  | { type: 'export.catalog'; task_id: string; offset: number; expected_revision: number }
  | (ExportSelection & ({ type: 'export.check'; offset?: number } | { type: 'export.check.start' | 'export.prepare' }))
  | { type: 'export.check.status'; task_id: string; check_id: string; offset?: number }
  | { type: 'export.check.cancel'; task_id: string; check_id: string }
  | { type: 'export.list'; task_id: string }
  | { type: 'export.status' | 'export.cancel' | 'export.preview'; task_id: string; operation_id: string }
  | { type: 'export.save'; task_id: string; operation_id: string; partial: boolean }
  | { type: 'export.resolve'; task_id: string; operation_id: string; acknowledge: boolean }
export type HostRequest = ExecutionFlowQuery | { type: 'host.views.locate'; task_id: string; view_id: string; revision: number } | { type: 'host.learning.view'; task_id: string; history_id: string; revision: number } | IpcRequest | HostModelRequest | HostPluginRequest | ExportRequest | HostMessageRequest | { type: 'host.harness.events'; task_id: string; after?: { runtime_epoch: string; cursor: number } } | { type: 'host.messages.latest' | 'host.task.usage'; task_id: string } | { type: 'host.run.activity' | 'host.run.usage'; task_id: string; run_id: string } | { type: 'host.run.accounting'; task_id: string; run_id: string; cursor?: string } | { type: 'host.run.results'; task_id: string; run_id: string; offset: number } | { type: 'host.views.page'; task_id: string; offset: number; expected_revision: number } | { type: 'host.tasks' } | { type: 'host.cache.clear' } | { type: 'host.directory.clear' } | { type: 'host.directory.lookup'; base_url: string; provider_id: string; wire_model_id: string; refresh: boolean }
  | { type: 'host.run.timeline'; task_id: string; run_id: string; after: number }
export interface RunTimeline {
  items: { cursor: number; kind: string; created_at: number; tool: string | null; status: string | null }[]
  next: number | null
}
export type HostResponse = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string; requestDispatch?: 'not_dispatched' | 'unknown'; diagnostic?: import('./input-diagnostic').InputDiagnostic } }
export interface Bridge {
  setLanguage?(language: 'en' | 'zh-CN'): void
  readonly platform: string; readonly transport?: 'desktop' | 'web'
  dropHandles?(files: File[]): Promise<string[]>
  request(request: HostRequest, receiptCaller?: string): Promise<HostResponse>
  cancelReceipt(caller: string): void
}
declare global { interface Window { pliuna: Bridge } }

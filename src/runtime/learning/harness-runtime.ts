import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { ContractError, structuredError } from '../../shared/validation'
import { diagnosticContext, issue, type InputDiagnostic } from '../../shared/input-diagnostic'
import defaults from '../../shared/contracts/development-defaults.json'
import { HarnessKernel, type HarnessRun, type Lane, type WaitKey } from '../harness/kernel'
import { runModelWork, type HarnessTool, type ModelCheckpoint, type ToolScope } from '../harness/model-turn'
import { authorizeTool, registeredTool, type ToolContract, type ToolResultRef } from '../harness/tool-contract'
import { executionFlow } from '../harness/execution-flow'
import type { FlowDetail, FlowResult } from '../../shared/execution-flow'
import { operationStatusTool } from '../harness/operation-tools'
import { SegmentLedger } from '../harness/segments'
import { workHistoryTool } from '../harness/turn-context'
import { workTools } from '../harness/work-tools'
import { QueryCursors } from '../harness/query-cursors'
import { resultLimit } from '../harness/tool-feedback'
import { ModelError, type ChatMessage, type ToolCall } from '../model/adapter'
import { normalizeToolInputJson } from '../model/json-normalization'
import { capacityPlan, rejectedContext } from '../model/capacity'
import type { ModelLease, ModelService } from '../model/service'
import { authorityLearningVariant, deliveryPlanningWork, explicitPreparationWork, learningContext, learningVariant, learningWorkspacePublicationWork, learningWorkspaceWork, tutoringReplySlot } from './harness-variant'
import type { LearningMaterials } from './materials'
import type { SourceRef } from '../../shared/types'
import { learningDelivery, learningDirectReply, learningDirectReplyDefinition, learningPlanDefinition, learningPlanTool, learningPublication, learningRouteKey, previousLearningPublication, retryLearningPublication, validatePlanMode, type LearningEdit, type LearningEditTarget, type LearningPublication, type LearningRoute } from './publication-plan'
import { artifactSlot, deliveryKey, learningPublicationTool, learningPageTools, projectPublicationTranscript, publishedLearningContext, publishedPageReader, publishedSummaryMessages, reconcileLearningPublication, workspacePageTools, type LearningPublicationHost } from './publication'
import { confirmLearningFeedback, formalLearningAnswer, formalPracticeContext, parkLearningFeedback, practiceMessages, type LearningFeedback } from './practice'
import type { BlockMetadata, BlockRef } from '../harness/structured-content'
import type { ContentService } from '../harness/content-service'
import { contentBlocks } from '../harness/content-index'
import { confirmedHarnessAnswer, type ConversationBinding } from '../runner/conversation'
import { LearningGuidance, type BoundGuidance, type GuidanceEvidence, type Preparation } from './guidance'
import { helpPurposes, materialHelpPurposes, type CandidatePurpose, type HelpPurpose, type MaterialHelpPurpose } from '../../shared/learning-guidance'
import { LearningPresentation, compactLearningPresentationSchema, learningBlockInput, learningBlockSchema, learningPresentationSchema, materialPresentationSchema, presentationText, publicExercise, type StoredLearningBlock } from './presentation'
import type { LearningFragmentOwner, LearningFragmentRef, LearningMaterialFocus, LearningMediaResource, LearningPresentationRequest, MaterialQuestion } from '../../shared/learning-presentation'
import { MaterialPractice, materialPracticeContext, materialPracticeMessages } from './material-practice'
import { LearningContinuity } from './continuity'
import type { LearningFact } from '../../shared/learning-continuity'
import type { ReadingAnchor } from '../../shared/learning-practice'
import type { HelpMode } from '../../shared/learning-guidance'
import { learningMarkdownSections, parseContentMarkup, structuredTitleKey } from '../../shared/formatted-content'
import { learningQuestion, learningQuestionAnswer } from './clarifications'

type RecordEvent = (taskId: string, kind: string, payload: Record<string, unknown>) => string
type ExtraTools = (run: HarnessRun, materials: () => readonly string[], stage: 'planning' | 'delivery' | 'workspace', edit?: LearningEdit, focus?: LearningMaterialFocus, materialWrite?: boolean, delegated?: { workId: string; grants(): readonly string[] }) => HarnessTool[]
const planRules = 'Choose delivery from the request and its conversation. Use deliver_learning_reply for chat or clarification. For a new artifact or a requested change, bind a plan first. Keep sections in one handout unless separate documents are wanted. If the learner requests a chat recap after publication, include summary in the plan; otherwise omit it. Artifact bodies belong in the publication tools.'
const editRules = 'Change only the bound blocks. Read their baselines and submit HTML via the edit tool. Report the outcome without repeating the edited body. Check content_status when uncertain.'
type LearningConversationInput = { text: string; conversation: ConversationBinding }
type LearningClarification = { question: string; focus?: LearningMaterialFocus }
type WorkspaceReply = 'answer' | 'sidebar' | 'clarification' | 'coordination' | 'new_material'
type ReplyBody = ReturnType<typeof answerEvidence> & { contentSources: BlockRef[] }
type SavedLearningInput = LearningConversationInput & { material_scope?: 'request'; client_selection?: { resource_ids: string[]; import_ids: string[] }; learning_workspace?: { delivery: 'material' | 'sidebar'; current_material?: LearningFragmentRef; focus?: LearningMaterialFocus; clarification_id?: string }; learning_publication_retry?: LearningConversationInput; learning_feedback?: LearningFeedback; learning_guidance?: BoundGuidance; learning_preparation?: Preparation; learning_preference?: HelpMode }
const materialEditingGuidance = 'Update existing learning material in place by default. To preserve the original, insert the addition where it belongs. Publish separate material for a separate result. A selected passage is context. Ask when you need the learner to decide.'
const workspaceReplyGuidance = 'Final text without tool calls is a reply in the Agent pane. Use the material tools to publish or change content in the learning area. Use the message tool when you need to send a message before continuing or wait for an answer.'
const residentWork = { app: 32, task: 8, appForegroundReserve: 4, taskForegroundReserve: 2 }
const modelLeaseMs = 30_000 // Renewable liveness window, independent of the configured request deadline.
const materialPlanTool = 'plan_learning_material', materialUnitTool = 'publish_learning_unit', materialPublishTool = 'publish_learning_material'
type MaterialPublication = { document: string; operation: string; title: string; units?: string[]; legacySlots?: true }
const publicationKey = { ...deliveryKey, description: 'Publication identity within this request. Omit for the shared default; use a different key for a separate material.' }
const publicationUnitSlot = (publication: MaterialPublication, index: number) => publication.legacySlots ? unitSlot(index) : `material/${publication.document}/${unitSlot(index)}`
const isWorkspaceWork = (key: string) => key === learningWorkspaceWork || key === learningWorkspacePublicationWork || key === explicitPreparationWork
type ScheduledRun = { run: HarnessRun; config: string; attachments: readonly { id: string }[] }
const unitSlot = (index: number) => `unit/${index + 1}`
const materialTitle = { type: 'string', minLength: 1, maxLength: 180, pattern: '\\S' }
const singleBodyShape = (blocksForMaterialOnly = false) => ({
  if: { required: ['blocks'] },
  then: { properties: { text: false, ...(blocksForMaterialOnly ? { delivery: { const: 'new_material' } } : {}) } },
  else: { required: ['text'] },
})
// Models sometimes copy only the inner citation key. Avoid consuming Markdown links or path segments.
const citation = /\[\[(S\d+\.\d+)\]\]|(?<!\[)\[(S\d+\.\d+)\](?![\]([:])|(?<![\w.[`/])(S\d+\.\d+)(?![\w\]`/:]|\.\w)/g

function authorizedTranscript(messages: readonly ChatMessage[], tools: readonly HarnessTool[], forHistory = false): ChatMessage[] {
  const definitions = new Map(tools.map(tool => [tool.definition.function.name, tool]))
  let callGroup = new Map<string, ToolCall>()
  return messages.map(message => {
    if (message.role === 'assistant') {
      const tool_calls = message.tool_calls?.map(call => ({ ...call, function: { ...call.function } }))
      callGroup = new Map(tool_calls?.map(call => [call.id, call]))
      return tool_calls ? { ...message, tool_calls } : message
    }
    if (message.role !== 'tool') return message
    const call = callGroup.get(message.tool_call_id ?? ''), tool = call && definitions.get(call.function.name)
    if (!call) return message
    if (forHistory && call.function.name === 'read_work_history' && JSON.parse(message.content ?? 'null')?.status === 'ok')
      return { ...message, content: JSON.stringify({ status: 'reference', note: 'Read the original cursor.' }) }
    if (!tool) {
      const result = JSON.parse(message.content ?? 'null')
      if (result?.status === 'invalid' && result.code === 'HARNESS_TOOL_UNAVAILABLE') return message
      call.function.arguments = '{}'
      const fix = 'Use the tools currently offered to rediscover authorized content.'
      return { ...message, content: JSON.stringify({ status: 'failed', code: 'CONTENT_ACCESS_DENIED', message: 'The previous tool and its receipt are no longer available to this work.', fields: [{ path: '/name', fix }] }) }
    }
    if (!tool || !tool.validateReplay && !tool.contract) return message
    try {
      const result = JSON.parse(message.content ?? 'null')
      if (result?.status === 'ok') {
        const args = normalizeToolInputJson(call.function.arguments)
        if (args.kind !== 'parsed' || !args.value || typeof args.value !== 'object' || Array.isArray(args.value)) throw new ContractError('HARNESS_TOOL_ARGUMENTS', 'The recorded arguments are not a JSON object.')
        authorizeTool(call.function.name, registeredTool(tool), args.value as Record<string, unknown>, 'replay')
        if (result.data?.details_available === true && typeof result.data.result_ref === 'string' && definitions.has('operation_status'))
          definitions.get('operation_status')!.validateReplay?.({ operation_key: result.data.result_ref })
        else tool.validateReplay?.(args.value as Record<string, unknown>, result.data)
      }
      return message
    } catch (error) {
      call.function.arguments = '{}'
      const fix = 'Query the current authorized list or the original operation status before using this result.'
      // Do not forward the previous input, result, or error text once the replay check fails.
      return { ...message, content: JSON.stringify({ status: 'failed', code: 'LEARNING_SOURCE_UNAVAILABLE',
        message: 'The previous result could not be revalidated and has been withheld.', fields: [{ path: '/arguments', fix }],
        ...(error instanceof ContractError ? { details: { cause_code: error.code } } : {}) }) }
    }
  })
}

function readEvidenceExcerpts(transcript: readonly ChatMessage[], task: string, materials: LearningMaterials) {
  const available = new Map<string, GuidanceEvidence>()
  let reads = new Set<string>()
  for (const item of transcript) {
    if (item.role === 'assistant') reads = new Set(item.tool_calls?.filter(call => call.function.name === 'read_request_material').map(call => call.id))
    if (item.role !== 'tool' || !item.content || !reads.has(item.tool_call_id ?? '')) continue
    const data = JSON.parse(item.content).data
    const ref = data?.source_ref as SourceRef | undefined
    if (!ref || !/^S\d+\.\d+$/.test(ref.key) || data.citation !== `[[${ref.key}]]` || typeof data.text !== 'string') continue
    try { materials.source(task, ref, false); available.set(ref.key, { ref, text: data.text }) } catch { /* A revoked reference cannot become part of a new reply. */ }
  }

  return available
}

function readEvidence(transcript: readonly ChatMessage[], task: string, materials: LearningMaterials) {
  return new Map([...readEvidenceExcerpts(transcript, task, materials)].map(([key, item]) => [key, item.ref]))
}

function structuredEvidence(transcript: readonly ChatMessage[]): BlockRef[] {
  let reads = new Set<string>()
  const refs = new Map<string, BlockRef>()
  for (const item of transcript) {
    if (item.role === 'assistant') reads = new Set(item.tool_calls?.filter(call => call.function.name === 'content_read').map(call => call.id))
    if (item.role !== 'tool' || !item.content || !reads.has(item.tool_call_id ?? '')) continue
    const result = JSON.parse(item.content), ref = result?.status === 'ok' ? result.data?.source as BlockRef | undefined : undefined
    if (ref) refs.set(JSON.stringify(ref), ref)
  }
  return [...refs.values()]
}

function contentOutcomes(transcript: readonly ChatMessage[]): { state: string; code?: string }[] {
  const outcomes = new Map<string, { state: string; code?: string }>()
  let writes = new Set<string>()
  for (const item of transcript) {
    if (item.role === 'assistant') writes = new Set(item.tool_calls?.filter(call => ['content_submit', 'content_status'].includes(call.function.name)).map(call => call.id))
    if (item.role !== 'tool' || !item.content || !writes.has(item.tool_call_id ?? '')) continue
    const result = JSON.parse(item.content)
    if (result?.status === 'ok' && result.data?.operationId) outcomes.set(result.data.operationId, result.data)
  }
  return [...outcomes.values()]
}

function answerEvidence(text: string, available: ReadonlyMap<string, SourceRef>) {
  const used = new Map<string, SourceRef>()
  return { text: text.replace(citation, (match, canonicalKey, bracketedKey, bareKey) => {
    if (bareKey && !available.has(bareKey)) return match
    const key = canonicalKey ?? bracketedKey ?? bareKey
    const ref = available.get(key)
    if (!ref) return '［来源未核实］'
    used.set(key, ref)
    return `[[${key}]]`
  }), sources: [...used.values()] }
}
function declaredAnswerEvidence(text: string, available: ReadonlyMap<string, SourceRef>) {
  const sources = new Map<string, SourceRef>()
  for (const [, key] of text.matchAll(/\[\[(S\d+\.\d+)\]\]/g)) {
    const ref = available.get(key!)
    if (ref) sources.set(ref.key, ref)
  }
  return { text, sources: [...sources.values()] }
}
export class LearningHarnessRuntime {
  readonly kernel: HarnessKernel
  readonly segments: SegmentLedger
  readonly guidance: LearningGuidance
  readonly presentation: LearningPresentation
  readonly continuity: LearningContinuity
  readonly practice: MaterialPractice
  enqueueHelp?: (task: string, origin: string, model: string, value: Preparation, key: string) => string
  workEnded?: (run: HarnessRun, workId?: string) => void
  private readonly active = new Map<string, { runId: string; taskId: string; lane: Lane; controller: AbortController; done: Promise<string> }>()
  private readonly scheduledRuns = new Map<string, ScheduledRun>()
  private scheduledPump = false
  private readonly previews = new Map<string, { taskId: string; text: string }>()

  constructor(private readonly db: Database.Database, private readonly models: ModelService, private readonly record: RecordEvent, private readonly extraTools: ExtraTools, private readonly bindEdit: (run: HarnessRun, target: LearningEditTarget) => LearningEdit, private readonly materials: LearningMaterials, private readonly publicationHost: LearningPublicationHost, private readonly prepareHelp = true) {
    this.kernel = new HarnessKernel(db, [learningVariant, authorityLearningVariant])
    // Historical pilot budgets stay in the database for audit, not enforcement.
    this.segments = new SegmentLedger(db, this.kernel)
    this.presentation = new LearningPresentation(db)
    this.guidance = new LearningGuidance(db, materials, publicationHost.read, (task, request) => {
      const run = this.kernel.byRequest(task, request)
      if (run) this.cancel(task, run.id, 'LEARNING_OBJECT_CHANGED')
    }, (task, focus, question_revision) => {
      const entry = this.presentation.snapshot(task, focus.document_id)?.blocks.find(block => block.id === focus.block_id)
      if (entry?.kind !== 'exercise' && focus.block_id !== 'transfer') return this.materialHelpInput(task, focus)
      const question = { document_id: focus.document_id, block_id: focus.block_id, question_revision }
      const { body } = this.readQuestion(task, question)
      return { text: presentationText([body]), refs: [], exercise: { canReveal: body.reveal !== 'after_submit' || this.practice.hasFormal(task, question), solution: body.solution } }
    })
    this.continuity = new LearningContinuity(db, this.guidance)
    this.practice = new MaterialPractice(db, this.kernel, this.guidance, this.continuity,
      (task, question) => this.readQuestion(task, question), (task, object, purpose, model, open, selection) => this.requestHelp(task, object, purpose, model, open, selection),
      (task, run) => this.cancel(task, run, 'USER_CANCELLED'),
      (task, q) => q.block_id === 'transfer' ? [] : this.presentation.questionVersions(this.fragmentOwner(task, { material_id: q.document_id }), q.block_id, q.question_revision),
      (task, anchor) => {
        const owner = this.fragmentOwner(task, { material_id: anchor.document_id })
        const document: ReadingAnchor = { document_id: anchor.document_id }
        if (!anchor.block_id) return document
        const current = this.presentation.snapshot(task, anchor.document_id)
        const block = current?.blocks.find(block => block.id === anchor.block_id && block.parentId === current.rootId)
        if (!block || !current || !this.canReadMaterialBlock(task, anchor.document_id, block)) return document
        const result: ReadingAnchor = { ...document, block_id: block.id }
        if (anchor.section_key === structuredTitleKey && block.title) result.section_key = anchor.section_key
        else if (anchor.section_key && block.kind === 'markdown') {
          const body = this.presentation.read(owner, current.version, block.id).body
          if (body.kind === 'markdown' && parseContentMarkup(body.text).headings.some(heading => heading.key === anchor.section_key)) result.section_key = anchor.section_key
        }
        return result
      })
  }

  private readQuestion(task: string, question: MaterialQuestion) {
    if (question.block_id === 'transfer' && question.question_revision === 1) {
      const value = this.guidance.transferSnapshot(task, question.document_id)
      if (value) return { body: { kind: 'exercise' as const, label: '变式练习', question: value.text }, current: true, version: '1', origin: value.origin }
    }
    const owner = this.fragmentOwner(task, { material_id: question.document_id })
    const release = this.presentation.releaseOwner(task, question.document_id)!
    return { ...this.presentation.question(owner, question), origin: release.request_id }
  }

  private currentMaterials(task: string, input: SavedLearningInput, fallback: readonly string[]): readonly string[] {
    const explicit = input.client_selection
    if (!explicit) return fallback
    return explicit.resource_ids.length || explicit.import_ids.length
      ? [...new Set([...explicit.resource_ids, ...this.materials.imports(task, explicit.import_ids)])]
      : this.materials.imports(task)
  }

  private inputReady(task: string, key: WaitKey): boolean {
    if (key.kind === 'plugin.approval') return !this.db.prepare(`SELECT 1 FROM calls c JOIN actions a ON a.call_id=c.id AND a.task_id=c.task_id
      JOIN approvals p ON p.action_id=a.id WHERE c.task_id=? AND c.id=? AND c.state='waiting' AND c.commit_valid=1
      AND p.decision='pending' AND p.validity='valid' AND p.expires_at>?`).get(task, key.subject, new Date().toISOString())
    if (key.kind === 'material.import') return this.materials.importStatus(task, key.subject).state !== 'pending'
    if (key.kind === 'learning.material.answer') return this.practice.submitted(task, key.subject)
    if (key.kind === 'learning.form.answer') {
      const raw = this.db.prepare("SELECT json_extract(input_json,'$.learning_feedback') FROM requests WHERE task_id=? AND id=?").pluck().get(task, key.subject) as string | undefined
      return !!raw && !!formalLearningAnswer(this.db, task, JSON.parse(raw) as LearningFeedback)
    }
    return key.kind === 'learning.clarification' && !!learningQuestionAnswer(this.db, task, key.subject)
  }

  assertSources(task: string, sources: readonly SourceRef[]): void {
    for (const source of sources) this.materials.source(task, source, false)
  }

  resolveFlowResult(task: string, ref: ToolResultRef, receipt: string): FlowResult | undefined {
    try {
      if (ref.kind === 'message' && ref.id === receipt) {
        const raw = this.db.prepare(`SELECT r.payload_json FROM records r JOIN tasks t ON t.id=r.task_id
          WHERE r.task_id=? AND r.id=? AND t.state NOT IN ('deleting','stopping') AND ${confirmedHarnessAnswer}`).pluck().get(task, ref.id) as string | undefined
        if (!raw) return
        const body = JSON.parse(raw)
        this.assertSources(task, body.sources ?? [])
        for (const source of (body.content_sources ?? []) as BlockRef[]) {
          if (this.presentation.isMaterial(task, source.documentId)) {
            const block = this.presentation.snapshot(task, source.documentId, source.version)?.blocks.find(block => block.id === source.blockId)
            if (!block || !this.canReadMaterial(task, source.documentId) || !this.canReadMaterialBlock(task, source.documentId, block)) return
          } else {
            const original = this.db.prepare(`SELECT evidence_snapshot_json FROM view_history WHERE task_id=? AND view_id=? AND CAST(view_revision AS TEXT)=?`)
              .pluck().get(task, source.documentId, source.version) as string | undefined
            if (!original) return
            this.assertSources(task, JSON.parse(original).learning_sources ?? [])
          }
        }
        return { kind: 'message', id: ref.id, version: typeof ref.version === 'number' ? ref.version : 1 }
      }
      if (ref.kind === 'learning-material' && typeof ref.version === 'string' && this.canReadMaterial(task, ref.id)) {
        const snapshot = this.presentation.snapshot(task, ref.id, ref.version)
        if (snapshot?.blocks.some(block => block.parentId !== null && (!ref.anchor || ref.anchor === block.id) && this.canReadMaterialBlock(task, ref.id, block)))
          return { kind: 'material', id: receipt, document_id: ref.id, version: ref.version, ...(ref.anchor ? { block_id: ref.anchor } : {}) }
      }
      if (ref.kind === 'content-page' && typeof ref.version === 'number') {
        const page = this.db.prepare('SELECT view_id,evidence_snapshot_json FROM view_history WHERE task_id=? AND id=? AND view_revision=?')
          .get(task, ref.id, ref.version) as { view_id: string; evidence_snapshot_json: string } | undefined
        if (!page || page.view_id !== ref.locator) return
        this.assertSources(task, JSON.parse(page.evidence_snapshot_json).learning_sources ?? [])
        return { kind: 'history', id: ref.id, view_id: page.view_id, version: ref.version }
      }
    } catch (error) { if (!(error instanceof ContractError)) throw error }
  }

  private importGrants(task: string, imports: readonly string[]): string[] {
    return imports.filter(id => this.materials.importStatus(task, id).state !== 'unavailable').map(id => `material-import:${id}`)
  }

  private grantedMaterials(task: string, ids: readonly string[], grants: readonly string[]): readonly string[] {
    const fromImports = this.materials.imports(task, grants.filter(grant => grant.startsWith('material-import:')).map(grant => grant.slice('material-import:'.length)))
    return ids.filter(id => grants.includes(`read:${id}`) || fromImports.includes(id))
  }

  wakeInputWaits(task?: string) {
    this.kernel.wakeInputWaits((owner, key) => this.inputReady(owner.taskId, key), task)
    this.pump()
  }

  registerContentAdapter(service: ContentService) {
    const owner = (task: string, principal: string) => {
      const workRun = this.db.prepare('SELECT run_id FROM harness_work WHERE id=?').pluck().get(principal) as string | undefined
      return this.kernel.run(task, workRun ?? principal)
    }
    const editingWork = (run: HarnessRun, intent: { principal: string; attemptId?: string }) => {
      const workId = intent.attemptId && this.db.prepare('SELECT work_id FROM harness_attempts WHERE id=? AND run_id=?').pluck().get(intent.attemptId, run.id)
      return this.kernel.work(run.taskId, run.id).find(item => item.id === workId && item.state === 'running'
        && (intent.principal === run.id || item.id === intent.principal))
    }
    service.addAdapter(this.presentation.revisionAdapter(intent => {
      const run = owner(intent.current.taskId, intent.principal), task = run.taskId
      const row = this.db.prepare('SELECT input_json FROM requests WHERE task_id=? AND id=?').pluck().get(task, run.requestId) as string
      const input = JSON.parse(row) as SavedLearningInput
      const selection = this.kernel.binding<{ attachments: string[] }>(run, 'execution-configuration')
      const original = [...(selection?.attachments ?? []), ...(input.material_scope === 'request' ? [] : input.conversation.resource_ids ?? [])]
      const work = editingWork(run, intent)
      const current = () => this.currentMaterials(task, input, original)
      const allowed = () => {
        const ids = current()
        const live = new Set([...ids.map(id => `read:${id}`), ...this.importGrants(task, input.client_selection?.import_ids ?? [])])
        const grants = work && this.kernel.workRegistration(run, work, live)?.grants
        return grants ? this.grantedMaterials(task, ids, grants) : ids
      }
      const materials = this.materials.forRequest(task, work?.kind === 'agent' ? allowed() : original, input.learning_workspace ? allowed : undefined)
      const sources = readEvidence(work ? this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [] : [], task, this.materials)
      return { resolve: (key, kind) => { const id = materials.resourceFor(key); return id ? this.materials.media(task, id, kind) : undefined }, sources }
    }, (task, resource) => this.mediaAvailable(task, resource), (task, refs) => {
      for (const ref of refs) this.materials.source(task, ref, false)
    }, (intent, request, version, anchor) => {
      intent.valid()
      const task = intent.current.taskId, run = owner(task, intent.principal)
      const work = editingWork(run, intent)
      if (!work || !intent.attemptId) throw new ContractError('HARNESS_LEASE_EXPIRED', 'The original edit attempt is inactive.')
      const model = this.kernel.binding<{ config: { id?: string } }>(run, 'execution-configuration')?.config.id
      const workspaceAgent = isWorkspaceWork(work.key) || work.kind === 'agent'
      const slot = workspaceAgent ? `edit/${intent.operationId}` : tutoringReplySlot
      this.kernel.declareDelivery(run, work, [{ key: slot, required: !workspaceAgent }])
      const candidate = this.kernel.candidate(run, work, slot, intent.attemptId, { version }, intent.valid)
      const receipt = this.kernel.confirm(run, work, candidate, intent.valid, () => ({ version: 1,
        result: { kind: 'learning-material', id: intent.current.documentId, version, ...(anchor ? { anchor } : {}) },
        ref: this.record(task, 'harness.answer', {
          text: '已更新原处的学习材料。', delivery: 'learning-material', fragment_id: intent.current.documentId,
          revision_operation_id: intent.operationId, material_version: version, request_id: request, run_id: run.id, reply_to: run.inputRecordId, model_config_id: model,
        }) }))
      return receipt.businessRef
    }, (task, principal) => owner(task, principal).requestId))
  }

  canReadMaterial(task: string, document: string): boolean {
    try { this.fragmentOwner(task, { material_id: document }); return true }
    catch (error) { if (error instanceof ContractError) return false; throw error }
  }

  canReadMaterialBlock(task: string, document: string, block: BlockMetadata): boolean {
    try {
      for (const source of this.presentation.blockSources(task, document, block)) this.materials.source(task, source, false)
      return true
    } catch (error) { if (error instanceof ContractError) return false; throw error }
  }

  validateMaterialFocus(task: string, focus: LearningMaterialFocus): void {
    this.fragmentOwner(task, { material_id: focus.document_id })
    const snapshot = this.presentation.snapshot(task, focus.document_id, focus.version)
    if (!snapshot?.blocks.some(block => block.id === focus.block_id && block.parentId === snapshot.rootId && this.canReadMaterialBlock(task, focus.document_id, block)))
      throw new ContractError('CONTENT_VERSION_UNAVAILABLE', '请重新关联要追问的段落。')
  }

  private precedingClarification(task: string, conversation: ConversationBinding): LearningClarification | undefined {
    if (!conversation.reply_to_request_id) return undefined
    const row = this.db.prepare(`SELECT r.payload_json FROM records r
      WHERE r.task_id=? AND r.sequence<=? AND json_extract(r.payload_json,'$.request_id')=?
      AND json_extract(r.payload_json,'$.delivery')='learning-clarification' AND ${confirmedHarnessAnswer}
      ORDER BY r.sequence DESC LIMIT 1`).get(task, conversation.through_sequence, conversation.reply_to_request_id) as { payload_json: string } | undefined
    if (!row) return undefined
    const { text, clarification_focus } = JSON.parse(row.payload_json) as { text: string; clarification_focus?: LearningMaterialFocus }
    return { question: text, focus: clarification_focus }
  }

  bindMaterialEdit(run: HarnessRun, target: LearningEditTarget, focus?: LearningMaterialFocus): LearningEdit {
    const { taskId } = run, { document_id, version, block_ids } = target
    this.fragmentOwner(taskId, { material_id: document_id })
    const current = this.presentation.snapshot(taskId, document_id), baseline = this.presentation.snapshot(taskId, document_id, version)
    if (!current || !baseline?.operations.length || current.version !== version)
      throw new ContractError('CONTENT_VERSION_CHANGED', 'Use the current material version from content_list.')
    const graph = contentBlocks(baseline)
    if (block_ids.some(id => graph.byId.get(id)?.parentId !== baseline.rootId))
      throw new ContractError('CONTENT_ACCESS_DENIED', 'Use only the intended material and exact bound blocks.')
    if (focus?.document_id === document_id && block_ids.includes(focus.block_id)) {
      const read = this.presentation.snapshot(taskId, document_id, focus.version)?.blocks.find(block => block.id === focus.block_id)
      const now = graph.byId.get(focus.block_id)
      if (!read || read.revision !== now?.revision || read.positionRevision !== now?.positionRevision)
        throw new ContractError('CONTENT_VERSION_CHANGED', 'The selected paragraph changed. Ask the learner to confirm the current paragraph before replacing it.')
    }
    return { documentId: document_id, version, targets: block_ids, scope: block_ids, material: true }
  }

  private mediaAvailable(task: string, resource: LearningMediaResource): boolean {
    try { return this.materials.media(task, resource.resource_id, resource.mime.startsWith('audio/') ? 'audio' : 'image')?.version === resource.version }
    catch { return false }
  }

  private materialHelpInput(task: string, focus: LearningMaterialFocus) {
    this.validateMaterialFocus(task, focus)
    const release = this.presentation.releaseOwner(task, focus.document_id)!
    if (release.learning_object_id) {
      const view = this.guidance.target(task, { object_id: release.learning_object_id, mode: 'hint' })
      if (view.restricted || view.row.mode === 'hint') throw new ContractError('LEARNING_HELP_LOCKED', 'This paragraph has limited help.')
    }
    const current = this.presentation.snapshot(task, focus.document_id)!, read = this.presentation.snapshot(task, focus.document_id, focus.version)!
    const block = current.blocks.find(block => block.id === focus.block_id)
    if (!block || (block.kind === 'prediction' || block.kind === 'exercise') || read.blocks.find(item => item.id === block.id)?.revision !== block.revision)
      throw new ContractError('CONTENT_VERSION_CHANGED', 'This optional help belongs to a previous or restricted paragraph.')
    const owner = this.fragmentOwner(task, { material_id: focus.document_id })
    const value = this.presentation.read(owner, current.version, block.id)
    if (value.resource && !this.mediaAvailable(task, value.resource)) throw new ContractError('LEARNING_SOURCE_UNAVAILABLE', 'This optional help depended on withdrawn media.')
    const text = presentationText([value.body])
    const refs = this.presentation.sourceRefs(task, focus.document_id).filter(ref => text.includes(`[[${ref.key}]]`))
    return { text, refs, release, revision: block.revision }
  }

  materialHelp(task: string, focus: LearningMaterialFocus, open?: { purpose: MaterialHelpPurpose; model: string; prepare?: boolean; identity?: { candidateId?: string; operationKey?: string } }, exposeIdentity = false) {
    return this.db.transaction(() => {
      const { release, revision } = this.materialHelpInput(task, focus)
      const id = this.guidance.materialObject(task, focus, revision, release.request_id, !!open)
      if (!id) return null
      const selected = open && this.requestHelp(task, id, open.purpose, open.model, !open.prepare, open.identity).candidate_id
      return this.guidance.view(task, id, exposeIdentity, open && selected ? { purpose: open.purpose, id: selected } : undefined)
    }).immediate()
  }

  private fragmentOwner(task: string, selection: LearningFragmentOwner) {
    const resolve = () => {
      if (!this.db.prepare("SELECT 1 FROM tasks WHERE id=? AND state NOT IN ('deleting','stopping')").get(task))
        throw new ContractError('CONTENT_ACCESS_DENIED', 'The original task is no longer readable.')
      if ('object_id' in selection) return this.guidance.representation(task, selection.object_id, selection.candidate_id)
      if ('material_id' in selection) {
        if (!this.presentation.isMaterial(task, selection.material_id)) throw new ContractError('CONTENT_ACCESS_DENIED', 'The original material is no longer readable.')
        const current = this.presentation.snapshot(task, selection.material_id)
        if (current && current.blocks.length > 1 && !current.blocks.some(block => block.parentId === current.rootId && this.canReadMaterialBlock(task, selection.material_id, block)))
          throw new ContractError('LEARNING_SOURCE_UNAVAILABLE', 'The material no longer has an accessible block.')
        return selection.material_id
      }
      const row = this.db.prepare(`SELECT json_extract(payload_json,'$.fragment_id') AS id, json_extract(payload_json,'$.sources') AS sources FROM records
        WHERE task_id=? AND id=? AND kind='harness.answer' AND json_extract(payload_json,'$.delivery')='learning-text'`).get(task, selection.message_id) as { id: string; sources?: string } | undefined
      if (!row?.id) throw new ContractError('CONTENT_ACCESS_DENIED', 'The original message does not contain this learning fragment.')
      for (const source of JSON.parse(row.sources ?? '[]') as SourceRef[]) this.materials.source(task, source, false)
      return row.id
    }
    const documentId = resolve()
    return { taskId: task, documentId, ...('material_id' in selection ? { readable: (block: BlockMetadata) => this.canReadMaterialBlock(task, documentId, block) } : {}), valid: () => {
      if (documentId !== resolve()) throw new ContractError('CONTENT_ACCESS_DENIED', 'The original learning fragment has changed.')
    } }
  }

  materialSource(task: string, document: string, key: string) {
    const source = this.presentation.sourceRefs(task, document).find(ref => ref.key === key)
    if (!source) throw new ContractError('LEARNING_SOURCE_UNAVAILABLE', 'This source is not bound to the material.')
    return this.materials.open(task, source, false)
  }

  listMaterials(task: string, before?: number, request?: string, document?: string) {
    const page = this.presentation.list(task, before, request, document)
    return { ...page, materials: page.materials.flatMap(material => {
      if (!this.canReadMaterial(task, material.document_id)) return []
      const available = new Set<string>()
      for (const ref of this.presentation.sourceRefs(task, material.document_id)) {
        try { this.materials.source(task, ref, false); available.add(ref.key) }
        catch (error) { if (!(error instanceof ContractError)) throw error }
      }
      return [{ ...material, sources: material.sources.filter(ref => available.has(ref.key)) }]
    }) }
  }

  present(request: LearningPresentationRequest) {
    const owner = this.fragmentOwner(request.task_id, request)
    const available = (resource: LearningMediaResource) => this.mediaAvailable(request.task_id, resource)
    const historical = 'material_id' in request && request.type !== 'host.learning.predict'
    if (request.type === 'host.learning.fragment') return this.presentation.manifest(owner, available, historical ? request.version : undefined)
    if (owner.documentId !== request.document_id) throw new ContractError('CONTENT_ACCESS_DENIED', 'The block belongs to another learning fragment.')
    if (request.type === 'host.learning.fragment.export') {
      if (!historical) this.presentation.assertVersion(owner, request.version)
      return { text: this.presentation.manifest(owner, available, historical ? request.version : undefined).blocks.map(block => block.fallback).join('\n\n') }
    }
    const read = () => this.presentation.read(owner, request.version, request.block_id, historical)
    const result = read()
    if (request.type === 'host.learning.predict') {
      const selected = result.body.kind === 'prediction' && result.body.choices[request.choice]
      if (!selected) throw new ContractError('INVALID_REQUEST', 'Choose an available response for this prediction.')
      return { feedback: selected.feedback }
    }
    if (request.type === 'host.learning.block') return result.body.kind === 'prediction' ? { ...result.body, choices: result.body.choices.map(({ label }) => ({ label })) }
      : result.body.kind === 'exercise' ? publicExercise(result.body)
      : { ...result.body, ...((result.body.kind === 'image' || result.body.kind === 'audio') ? { available: !!result.resource && available(result.resource) } : {}) }
    if (!result.resource) throw new ContractError('LEARNING_SOURCE_UNAVAILABLE', 'This block has no media to play.')
    return this.materials.mediaChunk(request.task_id, result.resource, request.offset, () => { read() })
  }

  requestHelp(task: string, object: string, purpose: CandidatePurpose, model: string, open: boolean, selection?: { candidateId?: string; operationKey?: string }) {
    return this.guidance.request(task, object, purpose, open, (value, key) => {
      const origin = this.guidance.target(task, value).row.origin_request_id
      if (!this.enqueueHelp) throw new ContractError('LEARNING_GUIDANCE_UNAVAILABLE', 'Optional work cannot be admitted.')
      return this.enqueueHelp(task, origin, model, value, key)
    }, selection)
  }

  busy(task?: string): boolean {
    return task === undefined ? this.active.size > 0 : [...this.active.values()].some(value => value.taskId === task)
  }

  preview(runId: string): string | undefined { return this.previews.get(runId)?.text }
  previewVersion(taskId: string): unknown {
    return [...this.previews].filter(([, preview]) => preview.taskId === taskId).map(([id, preview]) => [id, preview.text])
  }

  canStart(taskId: string, runId: string, workKey?: string): boolean {
    const work = this.kernel.readyWork(this.kernel.run(taskId, runId)).find(item => workKey === undefined || item.key === workKey)
    if (!work || this.active.has(work.id) || this.active.size >= residentWork.app) return false
    const active = [...this.active.values()], local = active.filter(run => run.taskId === taskId)
    if (local.length >= residentWork.task) return false
    const lane = work.lane
    if (lane === 'background' && (active.filter(run => run.lane === 'background').length >= residentWork.app - residentWork.appForegroundReserve
      || local.filter(run => run.lane === 'background').length >= residentWork.task - residentWork.taskForegroundReserve)) return false
    return !this.db.prepare(`SELECT 1 FROM runs WHERE task_id=@task AND state IN ('running','waiting')
      UNION ALL SELECT 1 FROM actions WHERE task_id=@task AND result='unknown' AND call_id IS NULL AND json_extract(source_json,'$.harness.run_id') IS NOT @run
        AND COALESCE(json_extract(source_json,'$.type'),'') NOT IN ('learning.content','learning.publication','host_import')
      UNION ALL SELECT 1 FROM cleanup_jobs WHERE task_id=@task AND necessary=1 AND state!='done' AND owner_kind!='plugin_instance' LIMIT 1`).get({ task: taskId, run: runId })
  }

  start(run: HarnessRun, config: string, attachments: readonly { id: string }[]): Promise<string> | string {
    const ready = this.kernel.readyWork(run).find(item => this.canStart(run.taskId, run.id, item.key))
    if (!ready) return ''
    const result = this.startWork(run, config, attachments, ready.key)
    if (isWorkspaceWork(ready.key) || ready.kind === 'agent') {
      this.scheduledRuns.set(run.id, { run, config, attachments })
      this.pump()
    }
    return result
  }

  private pump(): void {
    if (this.scheduledPump) return
    this.scheduledPump = true
    queueMicrotask(() => {
      this.scheduledPump = false
      if (!this.db.open) return
      for (const [id, { run, config, attachments }] of this.scheduledRuns) {
        const current = this.kernel.run(run.taskId, id)
        if (!['queued', 'running', 'waiting'].includes(current.state) || current.reason === 'paused') { this.scheduledRuns.delete(id); continue }
        for (const next of this.kernel.readyWork(run)) {
          if (next.kind !== 'agent' && !isWorkspaceWork(next.key) || !this.canStart(run.taskId, id, next.key)) continue
          try { void this.startWork(current, config, attachments, next.key) }
          catch (error) {
            const work = this.kernel.work(run.taskId, id).find(item => item.id === next.id)
            if (work?.state === 'ready') this.kernel.finish(run, this.kernel.activate(run, undefined, work.key), {
              state: 'failed', reason: error instanceof ContractError || error instanceof ModelError ? error.code : 'HARNESS_EXECUTION_FAILED',
            })
          }
        }
      }
    })
  }

  private startWork(run: HarnessRun, config: string, attachments: readonly { id: string }[], key: string): Promise<string> | string {
    const lease = this.models.acquire(config, 'main'), controller = new AbortController()
    try {
      const row = this.db.prepare(`SELECT q.input_json AS input,r.payload_json AS message,r.kind FROM requests q
        JOIN records r ON r.task_id=q.task_id AND r.id=? WHERE q.task_id=? AND q.id=?`).get(run.inputRecordId, run.taskId, run.requestId) as { input: string; message: string; kind: string } | undefined
      if (!row) throw new ContractError('HARNESS_INPUT_INVALID', 'Original request binding is unavailable')
      const input = JSON.parse(row.input) as SavedLearningInput, message = JSON.parse(row.message)
      const prep = input.learning_preparation, guidance = input.learning_guidance
      const feedbackBinding = input.learning_feedback
      const materialBinding = feedbackBinding && 'material_question' in feedbackBinding ? feedbackBinding : undefined
      const target = prep || guidance ? this.guidance.target(run.taskId, (prep ?? guidance)!) : undefined
      if (message.request_id !== run.requestId || (prep ? row.kind !== 'learning.help.input' || message.origin_request_id !== target?.row.origin_request_id
        : materialBinding ? row.kind !== 'learning.practice.input' || JSON.stringify(message.learning_feedback) !== JSON.stringify(materialBinding)
        : row.kind !== 'message.user' || message.text !== input.text || JSON.stringify(message.learning_workspace) !== JSON.stringify(input.learning_workspace))) throw new ContractError('HARNESS_INPUT_INVALID', 'Original request binding changed')
      const execution = this.db.transaction(() => {
        const selection = this.kernel.bind(run, 'execution-configuration', () => ({ config: lease.config, revision: lease.revision, attachments: attachments.map(item => item.id) }))
        if (JSON.stringify(selection) !== JSON.stringify({ config: lease.config, revision: lease.revision, attachments: attachments.map(item => item.id) }))
          throw new ContractError('HARNESS_INPUT_INVALID', 'The accepted model configuration or material selection changed during recovery')
        const work = this.kernel.activate(run, undefined, key)
        const savedCheckpoint = this.kernel.readCheckpoint<ModelCheckpoint>(run, work)
        const delegated = work.kind === 'agent'
        const workspaceAgent = isWorkspaceWork(work.key) || delegated
        const terminalReply = work.key === learningWorkspaceWork && !delegated && !prep && !feedbackBinding && !target?.restricted
        if (terminalReply && input.learning_workspace?.delivery === 'sidebar') this.kernel.bindTerminalDelivery(run, work, tutoringReplySlot)
        const route = this.kernel.binding<LearningRoute>(run, learningRouteKey)
        const oldPublication = this.kernel.binding<LearningPublication | null>(run, 'learning-publication')
        const planning = !workspaceAgent && !prep && !feedbackBinding && (work.key === deliveryPlanningWork || !route && oldPublication === undefined)
        const publication = planning ? undefined : route?.mode === 'publication' ? route.plan : oldPublication ?? undefined
        const previous = planning && !input.learning_workspace && previousLearningPublication(this.db, run, input.conversation)
        const original = !planning && route?.mode === 'publication' && route.originalRequestId ? this.db.prepare(`SELECT q.input_json, b.body_json
          FROM requests q JOIN harness_runs h ON h.task_id=q.task_id AND h.request_id=q.id
          JOIN harness_bindings b ON b.run_id=h.id AND b.binding_key='execution-configuration' WHERE q.task_id=? AND q.id=?`)
          .get(run.taskId, route.originalRequestId) as { input_json: string; body_json: string } | undefined : undefined
        if (!planning && route?.mode === 'publication' && route.originalRequestId && !original)
          throw new ContractError('HARNESS_INPUT_INVALID', 'The original publication inputs are unavailable')
        const saved = original ? JSON.parse(original.input_json) as SavedLearningInput : input
        const { text: originalInstructions, conversation } = saved.learning_publication_retry ?? saved
        const selected = original ? (JSON.parse(original.body_json) as { attachments: string[] }).attachments : selection.attachments
        const inherited = saved.material_scope === 'request' ? [] : conversation?.resource_ids ?? []
        const authorized = target?.restricted || prep && prep.purpose !== 'representation' ? [] : [...selected, ...inherited, ...(publication?.pages.flatMap(page => page.resourceIds) ?? [])]
        const dynamicMaterials = workspaceAgent && !target?.restricted && !prep
        const currentMaterials = () => dynamicMaterials ? this.currentMaterials(run.taskId, saved, authorized) : authorized
        const canWriteMaterials = saved.learning_workspace?.delivery === 'material' && !target?.restricted && (workspaceAgent || guidance?.mode !== 'hint')
        const importIds = workspaceAgent && !target?.restricted ? saved.client_selection?.import_ids ?? [] : []
        const delegable = () => new Set([...currentMaterials().filter(id => this.materials.available(run.taskId, id)).map(id => `read:${id}`),
          ...this.importGrants(run.taskId, importIds),
          ...(workspaceAgent && !target?.restricted ? this.presentation.documentIds(run.taskId).filter(id => this.canReadMaterial(run.taskId, id)).flatMap(id =>
            [`content:discover:${id}`, `content:read:${id}`, ...(canWriteMaterials ? [`content:write:${id}`] : [])]) : []),
          ...(canWriteMaterials ? ['learning:publish'] : [])])
        const registration = delegated ? this.kernel.workRegistration(run, work, delegable()) : undefined
        const instructions = registration?.instruction ?? originalInstructions
        const grants = () => this.kernel.workRegistration(run, work, delegable())?.grants ?? [...delegable()]
        const workMaterials = () => delegated ? this.grantedMaterials(run.taskId, currentMaterials(), grants()) : currentMaterials()
        const ownsMaterialScope = dynamicMaterials && (!delegated || registration?.grants.some(grant => grant.startsWith('read:') || grant.startsWith('material-import:')))
        const materials = this.materials.forRequest(run.taskId, delegated ? workMaterials() : authorized,
          ownsMaterialScope ? workMaterials : undefined, ownsMaterialScope ? new QueryCursors(this.db, work.id, 'materials') : undefined)
        const edit = route?.mode === 'edit' ? route.edit : undefined
        const selectedFocus = delegated ? undefined : saved.learning_workspace?.focus
        const currentMaterial = delegated || target?.restricted ? undefined : saved.learning_workspace?.current_material
        const clarification = !workspaceAgent && saved.learning_workspace && !selectedFocus && instructions.trim() ? this.precedingClarification(run.taskId, conversation) : undefined
        const focusStatus = () => {
          if (!selectedFocus) return undefined
          try { this.validateMaterialFocus(run.taskId, selectedFocus); return 'available' }
          catch (error) { if (error instanceof ContractError) return 'unavailable'; throw error }
        }
        const focus = (focusStatus() === 'available' ? selectedFocus : undefined) ?? clarification?.focus
        const replyFocus = edit?.material && edit.targets.length === 1 ? { document_id: edit.documentId, version: edit.version, block_id: edit.targets[0]! } : focus
        const workspaceDialogue = !planning && !!saved.learning_workspace && !prep && !feedbackBinding && route?.mode === 'dialogue'
        const materialWrite = workspaceAgent && canWriteMaterials && (!delegated || !!registration?.grants.some(grant => grant.startsWith('content:write:')))
        const extra = !workspaceAgent && (feedbackBinding || prep) || target?.restricted || delegated && !registration?.grants.some(grant => grant.startsWith('content:')) ? []
          : this.extraTools(run, dynamicMaterials ? workMaterials : () => selected, workspaceAgent ? 'workspace' : planning ? 'planning' : 'delivery', edit, focus, materialWrite,
            delegated ? { workId: work.id, grants } : undefined)
        const hasContent = extra.some(tool => tool.definition.function.name === 'content_read')
        const contentRules = hasContent && !workspaceAgent
          ? planning ? 'Read relevant blocks when needed. If the request calls for editing existing material, bind the exact target. If the target remains unclear, ask before writing.'
            : 'Use the relevant blocks of existing handouts and cite the heading and version read.' : ''
        const units = !planning && !workspaceAgent && route?.mode === 'material' ? route : undefined
        const orderedPublishing = canWriteMaterials && (!delegated || grants().includes('learning:publish'))
        const stageRules = planning ? (saved.learning_workspace ? '' : planRules) : publication ? this.publicationInstructions(publication, materials.keyFor)
          : units ? `Publish each complete unit using publish_learning_unit. Units belong to one material and can arrive in any order. Plan: ${JSON.stringify(units.units)}`
          : edit ? `${edit.material ? 'Read the target and any real dependencies completely at the bound version. Apply the change with content_submit using the returned readRefs. Replace in place, or insert next to the target if keeping the original. If you still need a decision from the learner, use deliver_learning_reply with delivery clarification and leave the material unchanged.' : editRules} Planned targets: ${JSON.stringify({ documentId: edit.documentId, version: edit.version, blockIds: edit.targets })}.` : ''
        const helpRules = prep ? target?.material?.exercise ? (prep.purpose === 'transfer' ? 'Write only a new question in a different situation that tests the same idea. Do not name the method, supply its solution, or repeat the original question.' : prep.purpose === 'hint' ? 'Give only a useful hint for this question. Do not give the answer or decisive steps.' : 'Provide a worked solution for this question.')
          : target?.material ? 'Prepare the requested optional help using only the bound paragraph and verified excerpts. For source help, explain where the cited evidence supports the paragraph or state that the paragraph has no verified source. Never invent a reference.'
          : 'Prepare only the named optional help for the original object. Return standalone Markdown. For a transfer question, choose a new situation testing the same idea. Provide the question only; do not name its method or reveal its result.'
          : guidance?.attempt ? `Give formative feedback on the learner’s actual attempt. Identify an evidenced strength or error and a useful next step. This is a chat attempt, never a formal grade. Do not assume unshown reasoning.${target?.restricted ? ' The question is restricted: do not provide its answer or decisive steps.' : ' For an evaluable result you may report an outcome with the reply.'}`
          : guidance ? `The bound learning object stays the same for this request. Preferred help: ${guidance.mode}. Follow explicit current instructions. For an explicit request to open prepared help or stop, use use_learning_help. In a restricted question never provide its answer or decisive steps.`
          : input.learning_preference ? `The learner saved a default preference for ${input.learning_preference} help. Follow the explicit request first.` : ''
        const workspaceInstructions = saved.learning_workspace && (planning || workspaceDialogue || workspaceAgent) ? [saved.learning_workspace.delivery === 'material'
          ? workspaceAgent ? materialEditingGuidance
            : 'Choose the result from the learner’s intent. Publish standalone learning material in the center. Use sidebar when the learner wants a conversational reply. If you cannot tell whether to reply there or update the material, ask one specific question with clarification before changing anything.'
          : 'The learner chose an Agent pane reply for this request. Answer or ask a clarification there.',
        focus && !workspaceAgent ? 'A referenced paragraph supplies context. It does not imply a request to edit.' : '',
        clarification ? 'The preceding clarification is conversation context. Use it when the current message answers that question.' : '',
        !instructions.trim() ? workspaceAgent ? 'No learning goal was supplied. The learner is starting from materials.' : 'No learning goal was supplied. Use the bound source material to infer a useful starting point. Explain its topic and scope in the material, and ask only if a meaningful start is impossible.' : ''].join(' ') : ''
        const practiceRules = feedbackBinding && workspaceAgent ? 'The selected question and attempt are data. Use read_learning_attempt to inspect the original version and authorized answers, or await_learning_answer for an explicitly needed formal submission. Use deliver_learning_reply with practice_feedback to place feedback under this attempt. A formative attempt is not a formal grade; do not disclose protected solutions.' : ''
        const context = feedbackBinding && !workspaceAgent ? undefined : learningContext(this.db, run.taskId, { text: prep ? (target!.row.goal || `Prepare optional ${prep.purpose}.`) : planning ? input.text : instructions, conversation }, lease.config,
          [stageRules, contentRules, delegated ? '' : helpRules, terminalReply ? workspaceReplyGuidance : '', workspaceInstructions, practiceRules, prep?.explicit ? 'Use deliver_learning_reply with candidate to save optional help privately. Saving does not end the work.' : ''].filter(Boolean).join('\n') || undefined,
          delegated || !!target?.restricted || !workspaceAgent && (!!prep || guidance?.mode === 'hint' || guidance?.attempt === 'transfer'), workspaceAgent, workspaceAgent ? work.id : undefined)
        const tools = context ? [...materials.tools, ...context.tools, ...extra] : []
        if (workspaceAgent) for (let index = 0; index < tools.length; index++) {
          const entry = tools[index]!, name = entry.definition.function.name
          if (!entry.refreshResult || !entry.interruptibleRead || !entry.validateReplay) continue
          tools[index] = { ...entry, run: async (input, signal, scope) => {
            const key = `query:${work.id}:${scope.operationKey}`
            const saved = this.kernel.binding<{ tool: string; input: unknown; data: unknown }>(run, key)
            if (saved) {
              if (saved.tool !== name || JSON.stringify(saved.input) !== JSON.stringify(input)) throw new ContractError('HARNESS_OPERATION_CONFLICT', 'The original query does not match.')
              entry.validateReplay!(input, saved.data)
              return saved.data
            }
            const data = await entry.run(input, signal, scope)
            const bytes = Buffer.byteLength(JSON.stringify({ status: 'ok', data }))
            if (bytes > defaults.read.content_response_bytes) throw resultLimit(bytes, true)
            scope.valid(); entry.validateReplay!(input, data)
            return this.kernel.bind(run, key, () => ({ tool: name, input, data })).data
          } }
        }
        if (workspaceAgent) tools.push(operationStatusTool(this.kernel, run, work, () => tools),
          workHistoryTool(() => authorizedTranscript(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [], tools, true)))
        const canReadDeliveryOutcome = workspaceAgent && !delegated && !target?.restricted && !prep && !feedbackBinding
        if (canReadDeliveryOutcome) {
          const readOutcome = (args: Readonly<Record<string, unknown>>) => {
            const request_id = args.request_id === undefined ? run.requestId : String(args.request_id)
            if (!this.db.prepare(`SELECT 1 FROM harness_runs h JOIN records m ON m.id=h.input_record_id AND m.task_id=h.task_id
              JOIN tasks t ON t.id=h.task_id AND t.state='active' WHERE h.task_id=? AND h.request_id=? AND (m.sequence<=? OR h.id=?)`)
              .get(run.taskId, request_id, conversation.through_sequence, run.id)) throw new ContractError('EXECUTION_FLOW_UNAVAILABLE', 'This request is outside the available conversation.',
                'Omit request_id for the current request, or use an exact request ID from this conversation.')
            const result = executionFlow(this.db, { type: 'host.execution.flow', task_id: run.taskId, mode: 'locate', target: { kind: 'request', id: request_id } }, '', {
              resolveResult: (ref, receipt) => this.resolveFlowResult(run.taskId, ref, receipt),
            }) as FlowDetail
            return { request_id, state: result.request.state, reply: result.request.reply ?? null, required_missing: result.request.missing,
              pending_operations: result.request.unknown, confirmed: result.delivery.items.flatMap(item => item.result ? [item.result] : []),
              more_deliveries: result.delivery.next_cursor !== null }
          }
          tools.push({ definition: { type: 'function', function: { name: 'read_delivery_outcome', description: 'Check confirmed results and delivery state. Omit request_id to check this request.',
            parameters: { type: 'object', additionalProperties: false, properties: { request_id: { type: 'string', minLength: 1, maxLength: 200, description: 'Exact ID of a request in this conversation.' } } } } },
          interruptibleRead: true, refreshResult: true, run: readOutcome,
          validateReplay: (args, previous) => {
            const current = readOutcome(args)
            const old = previous as ReturnType<typeof readOutcome> | undefined
            if (old && JSON.stringify(old) !== JSON.stringify(current)) throw new ContractError('EXECUTION_FLOW_CHANGED', 'The delivery state changed; read the current outcome.')
          } })
        }
        if (workspaceAgent && !target?.restricted) tools.push(...workTools(this.kernel, run, work, delegable, () => this.pump()))
        if (workspaceAgent && !delegated && !target?.restricted) tools.push({
          definition: { type: 'function', function: { name: 'read_learning_clarification', description: 'Read a question and its exact answer by clarification_id. Use the id returned when asking, or the one attached to the current request.',
            parameters: { type: 'object', additionalProperties: false, required: ['clarification_id'], properties: { clarification_id: { type: 'string', minLength: 1 } } } } },
          interruptibleRead: true, refreshResult: true,
          run: args => {
            const id = String(args.clarification_id), question = learningQuestion(this.db, run.taskId, id)
            if (!question || (question.run_id !== run.id && id !== saved.learning_workspace?.clarification_id))
              throw new ContractError('LEARNING_CLARIFICATION_UNAVAILABLE', 'The clarification does not belong to this request.')
            let selected: LearningMaterialFocus | undefined
            if (question.focus) {
              const focus = JSON.parse(question.focus) as LearningMaterialFocus
              try { this.validateMaterialFocus(run.taskId, focus); selected = focus }
              catch (error) { if (!(error instanceof ContractError)) throw error }
            }
            return { clarification_id: id, question: question.question, ...(selected ? { selected_paragraph: selected } : {}), answer: learningQuestionAnswer(this.db, run.taskId, id) ?? null }
          },
        })
        if (workspaceAgent && !target?.restricted) {
          const allowedImport = (operation: string) => importIds.includes(operation) && (!delegated || grants().includes(`material-import:${operation}`))
          const queryImport = (operation: string) => allowedImport(operation) ? this.materials.importStatus(run.taskId, operation) : { operation_id: operation, state: 'unavailable' as const }
          const inspectImport = (operation: string) => {
            const found = queryImport(operation)
            if (found.state === 'unavailable') throw new ContractError('LEARNING_SOURCE_UNAVAILABLE', 'The import is unavailable to this work.', 'Use an import ID from this request, or ask the learner to attach the material.')
            return found
          }
          const definition = (name: string, description: string): HarnessTool['definition'] => ({ type: 'function', function: { name, description,
            parameters: { type: 'object', additionalProperties: false, required: ['operation_id'], properties: { operation_id: { type: 'string', minLength: 1, maxLength: 200 } } } } })
          tools.push({ definition: definition('material_import_status', 'Read the current status of an explicitly selected import.'),
            interruptibleRead: true, refreshResult: true, run: input => inspectImport(String(input.operation_id)),
            validateReplay: input => { inspectImport(String(input.operation_id)) } }, {
            definition: definition('await_material_import', 'Wait for a selected import only if this work needs its result. Other registered work continues.'),
            permitsIndependentReads: true, refreshResult: true,
            run: (input, _signal, scope) => {
              const found = inspectImport(String(input.operation_id))
              scope.valid()
              this.kernel.declareInputWait(run, work, scope.operationKey, { kind: 'material.import', subject: found.operation_id })
              return found.state === 'pending' ? { ...found, state: 'waiting' } : found
            },
            reconcile: operation => {
              const key = this.kernel.inputWait(run, work, operation)
              return key ? { confirmed: true, result: inspectImport(key.subject) } : { confirmed: false }
            },
          })
        }
        let selectedSource: GuidanceEvidence | undefined
        const evidenceExcerpts = (transcript: readonly ChatMessage[]) => {
          const available = readEvidenceExcerpts(transcript, run.taskId, this.materials)
          if (selectedSource) { try { this.materials.source(run.taskId, selectedSource.ref, false); available.set(selectedSource.ref.key, selectedSource) } catch { /* Revoked before delivery. */ } }
          return available
        }
        const evidence = (transcript: readonly ChatMessage[]) => new Map([...evidenceExcerpts(transcript)].map(([key, item]) => [key, item.ref]))
        const deliveryContext: Record<string, unknown> = {
          ...(canReadDeliveryOutcome ? { request_id: run.requestId } : {}),
          ...(focus ? { selected_paragraph: focus } : {}), ...(clarification ? { preceding_clarification: clarification.question } : {}),
          ...(workspaceAgent && !delegated && saved.learning_workspace?.clarification_id ? { clarification_id: saved.learning_workspace.clarification_id } : {}),
          ...(workspaceAgent && !target?.restricted ? { delegable_grants: grants(), ...(registration ? { work_key: work.key, dependencies: registration.needs } : {}) } : {}),
        }
        const currentDeliveryData = () => {
          const { selected_paragraph: _previous, ...data } = deliveryContext
          const status = focusStatus(), explicit = saved.client_selection?.resource_ids ?? selected
          const currentSnapshot = currentMaterial && this.canReadMaterial(run.taskId, currentMaterial.document_id)
            ? this.presentation.snapshot(run.taskId, currentMaterial.document_id) : undefined
          const materialContext = !currentMaterial ? {} : currentSnapshot ? { current_material: currentMaterial, current_material_version: currentSnapshot.version }
            : { current_material_status: 'unavailable' }
          return { role: 'user' as const, content: JSON.stringify({ delivery_context: { ...data,
            ...materialContext,
            ...(status === 'available' ? { selected_paragraph: selectedFocus } : status ? { selected_paragraph_status: status } : {}),
            ...(!delegated && !target?.restricted ? { attachments: materials.inventory(explicit),
              selected_resources: explicit.map(id => ({ resource_id: id, state: this.materials.available(run.taskId, id) ? 'available' : 'unavailable' })),
              imports: importIds.map(id => this.materials.importStatus(run.taskId, id)) } : {}),
          } }) }
        }
        const blockCandidates = (input: unknown, sources?: ReadonlyMap<string, SourceRef>, address?: Parameters<LearningPresentation['validate']>[3]) => this.presentation.validate(input, (key, kind) => {
          const resource = materials.resourceFor(key)
          return resource ? this.materials.media(run.taskId, resource, kind) : undefined
        }, sources, address)
        const markdownCandidates = (text: string): StoredLearningBlock[] => workspaceAgent ? [{ body: { kind: 'markdown', text } }]
          : learningMarkdownSections(text).flatMap(section => blockCandidates([{ kind: 'markdown', text: section }]))
        const legacySections = (blocks: StoredLearningBlock[]) => blocks.flatMap(block =>
          block.body.kind === 'markdown' && !block.body.expand_label ? markdownCandidates(block.body.text).map(part => ({ ...part, sources: block.sources })) : [block])
        const effectKey = (key: string) => `learning-effect:${work.id}:${key}`
        const reconcileEffect = (key: string) => {
          const receipt = this.kernel.binding<unknown>(run, effectKey(key))
          return receipt === undefined ? { confirmed: false as const } : { confirmed: true as const, result: receipt }
        }
        const reconcileMaterialEffect = (key: string) => {
          const saved = reconcileEffect(key)
          if (!saved.confirmed) throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'The dispatched learning effect has no receipt. Check formal content and work status before choosing another action.')
          return saved
        }
        // The effect and its replay receipt commit together. No effect changes work state.
        const workspaceEffect = <T,>(scope: ToolScope, apply: () => T): T => this.db.transaction(() => {
          scope.valid()
          return this.kernel.bind(run, effectKey(scope.operationKey), apply)
        }).immediate()
        const unresolvedMainReply = (except = '') => !!this.db.prepare(`SELECT 1 FROM harness_operations o JOIN harness_operation_state s USING(work_id,operation_key)
          WHERE o.work_id=? AND o.tool=? AND o.operation_key!=? AND json_extract(s.input,'$.delivery')='sidebar'
          AND json_extract(s.input,'$.delivery_key') IS NULL AND json_extract(s.input,'$.message_role')='answer'
          AND (s.state IN ('dispatched','unknown') OR json_extract(s.evidence_json,'$.state') IN ('pending','unknown')) LIMIT 1`)
          .get(work.id, learningDirectReply, except)
        const publicationBinding = (key?: string) => key === undefined ? 'learning-material:default' : `learning-material:key:${key}`
        const findPublication = (key?: string): MaterialPublication | undefined => {
          const saved = this.kernel.binding<MaterialPublication>(run, publicationBinding(key))
          if (saved || key !== undefined) return saved
          // Existing in-flight plans retain their original document and unit slots.
          const legacy = this.kernel.binding<LearningRoute>(run, learningRouteKey)
          if (legacy?.mode === 'material') return { document: this.kernel.binding<string>(run, 'ordered-material-document') ?? run.id,
            operation: legacy.operation, title: legacy.title, units: legacy.units, legacySlots: true }
          if (this.presentation.isMaterial(run.taskId, run.id)) return { document: run.id, operation: 'confirmed', title: this.materialTitle(run.taskId) }
        }
        const assertPublicationGrant = () => {
          const allowed = grants()
          if (!canWriteMaterials || delegated && (!allowed.includes('learning:publish') || registration?.grants.some(grant => !allowed.includes(grant))))
            throw new ContractError('HARNESS_WORK_ACCESS_DENIED', 'This work may publish only with its currently authorized inputs and learning:publish grant.')
        }
        const materialProof = (value: unknown) => {
          const published = value as { receipt?: string; document?: string; version?: string }
          return published.receipt && published.document && published.version ? { state: 'confirmed' as const, results: [
            { kind: 'learning-material', id: published.document, version: published.version, locator: published.receipt },
          ] } : { state: 'none' as const }
        }
        const validateReplySources = (sources: readonly SourceRef[], contentSources: readonly BlockRef[]) => {
          for (const ref of sources) this.materials.source(run.taskId, ref, false)
          const read = tools.find(tool => tool.definition.function.name === 'content_read')?.validateReplay
          for (const source of contentSources) {
            if (!read) throw new ContractError('CONTENT_ACCESS_DENIED', 'A reply dependency is no longer readable.')
            read({}, { source })
          }
        }
        const validateMaterialEffect = (_input: unknown, output: unknown) => {
          const record = output as { receipt?: string; document?: string; version?: string } | undefined
          if (!record?.receipt) return
          if (record.document && this.presentation.isMaterial(run.taskId, record.document)) {
            const snapshot = this.presentation.snapshot(run.taskId, record.document, record.version)
            if (!snapshot || snapshot.blocks.some(block => !this.canReadMaterialBlock(run.taskId, record.document!, block)))
              throw new ContractError('CONTENT_ACCESS_DENIED', 'A protected publication dependency was withdrawn.')
          }
          const raw = this.db.prepare('SELECT payload_json FROM records WHERE id=? AND task_id=?').pluck().get(record.receipt, run.taskId) as string | undefined
          const body = raw && JSON.parse(raw)
          validateReplySources(body?.sources ?? [], body?.content_sources ?? [])
        }
        const createPublication = (scope: ToolScope, tool: string, key: string | undefined, title: string, units?: string[]) => {
          assertPublicationGrant()
          const existing = findPublication(key)
          if (existing) {
            const snapshot = this.canReadMaterial(run.taskId, existing.document) ? this.presentation.snapshot(run.taskId, existing.document) : undefined
            throw structuredError('LEARNING_PUBLICATION_ALREADY_BOUND', diagnosticContext(tool, 'operation_input', 'resubmit_tool_call'),
              [issue('LEARNING_PUBLICATION_ALREADY_BOUND', '/publication_key', 'An unused publication identity',
                `${existing.units ? 'Continue the ordered plan with publish_learning_unit. ' : ''}${snapshot ? `Use content_list or content_read for document ${existing.document} at version ${snapshot.version}, then content_submit to revise it. ` : ''}Use a different publication_key only for an independent material.`)])
          }
          return this.kernel.bind<MaterialPublication>(run, publicationBinding(key), () => ({
            document: key === undefined ? run.id : randomUUID(), operation: `${work.id}:${scope.operationKey}`, title, ...(units ? { units } : {}),
          }))
        }
        const attemptData = () => {
          if (!materialBinding) {
            const answer = formalLearningAnswer(this.db, run.taskId, feedbackBinding!)
            return answer ? formalPracticeContext(answer, this.publicationHost.read(answer.bundle_resource_id), this.continuity.formalById(run.taskId, answer.id)?.help)
              : { submission: 'not_submitted', question: feedbackBinding }
          }
          const value = this.practice.input(run.taskId, materialBinding!)
          const current = value?.target ?? this.practice.read(run.taskId, materialBinding!.material_question)
          const used = value && (value.attempt.answer_id ? this.continuity.formalById(run.taskId, value.attempt.answer_id) : this.continuity.attemptByRequest(run.taskId, run.requestId))
          return materialPracticeContext(current, value, used?.help.map(item => item.purpose))
        }
        if (workspaceAgent && feedbackBinding && !delegated) {
          const name = (tool: string, description: string): HarnessTool['definition'] => ({ type: 'function', function: { name: tool, description,
            parameters: { type: 'object', additionalProperties: false } } })
          tools.push({ definition: name('read_learning_attempt', 'Read the bound original question and its exact submitted or formative attempt.'),
            interruptibleRead: true, refreshResult: true, run: attemptData, validateReplay: () => { attemptData() } })
          if (materialBinding && !materialBinding.formative || 'view_id' in feedbackBinding) tools.push({ definition: name('await_learning_answer', 'Wait for the exact formal answer linked to this request. Other work can continue.'),
            refreshResult: true, permitsIndependentReads: true,
            run: (_args, _signal, scope) => workspaceEffect(scope, () => {
              const key = materialBinding ? { kind: 'learning.material.answer', subject: materialBinding.intent_key }
                : { kind: 'learning.form.answer', subject: run.requestId }
              this.kernel.declareInputWait(run, work, scope.operationKey, key)
              return { state: this.inputReady(run.taskId, key) ? 'submitted' : 'waiting' }
            }), reconcile: reconcileEffect })
        }
        const publishReply = (value: ReplyBody, blocks?: StoredLearningBlock[], title?: string, outcome?: WorkspaceReply, pages?: { history_id: string; view_revision: number }[], waits = false, creation?: MaterialPublication) => {
          const destination = input.learning_workspace?.delivery
          const clarify = outcome === 'clarification', sidebar = destination === 'sidebar' || outcome === 'sidebar'
          const formal = workspaceAgent ? !!creation : destination === 'material' && !clarify && !sidebar && outcome !== 'coordination'
          const document = creation?.document ?? run.id
          let published: ReturnType<LearningPresentation['register']> | undefined
          if (formal || !destination && blocks) {
            const visible = blocks ? formal && !workspaceAgent ? legacySections(blocks) : blocks : markdownCandidates(value.text)
            published = this.presentation.register(run.taskId, document, formal ? this.presentation.associateSources(visible, value.sources, !workspaceAgent) : visible,
              formal ? title ?? this.materialTitle(run.taskId) : '', formal)
          }
          const delivery = clarify ? 'learning-clarification' : outcome === 'coordination' ? 'learning-coordination' : sidebar ? 'learning-sidebar' : formal ? 'learning-material' : 'learning-text'
          const ref = this.record(run.taskId, 'harness.answer', { text: formal ? '学习材料已发布。' : value.text, ...(!formal && value.sources.length ? { sources: value.sources } : {}),
            ...(value.contentSources.length ? { content_sources: value.contentSources } : {}), ...(published ? { fragment_id: published.document_id, ...(formal ? { material_version: published.version } : {}) } : {}),
            ...(pages?.length ? { published_pages: pages } : {}),
            ...(waits ? { wait_for_answer: true } : {}),
            ...(clarify && replyFocus ? { clarification_focus: replyFocus } : {}), delivery, request_id: run.requestId, run_id: run.id, reply_to: run.inputRecordId, model_config_id: config })
          if (formal) this.presentation.release({ task: run.taskId, document, request: run.requestId, title: title ?? this.materialTitle(run.taskId), receipt: ref,
            object: guidance?.object_id, published: 1, required: 1, sources: value.sources })
          return { ref, version: 1, document: published?.document_id, material_version: published?.version,
            ...(workspaceAgent && formal && published ? { result: { kind: 'learning-material', id: published.document_id, version: published.version } }
              : workspaceAgent ? { result: { kind: 'message', id: ref } } : {}) }
        }
        const prepareParagraph = (document: string, selection: { block: number; purpose: MaterialHelpPurpose }, blocks?: StoredLearningBlock[]) => {
          const { block, purpose } = selection
          const current = this.presentation.snapshot(run.taskId, document)
          const selected = blocks?.[block - 1]
          const offset = workspaceAgent || !blocks ? block : selected && legacySections([selected]).length === 1 ? legacySections(blocks.slice(0, block - 1)).length + 1 : undefined
          const published = offset === undefined ? undefined : current?.blocks[offset]
          if (!current || !published) throw new ContractError('LEARNING_PARAGRAPH_UNAVAILABLE', 'The selected block number did not resolve to a published paragraph.')
          this.materialHelp(run.taskId, { document_id: current.documentId, version: current.version, block_id: published.id }, { purpose, model: config, prepare: true, ...(workspaceAgent ? { identity: {} } : {}) })
        }
        const helpWarning = (path: string, purpose: string, error: unknown) => {
          const known = error instanceof ContractError ? error : undefined
          const code = known?.code ?? 'LEARNING_HELP_ADMISSION_FAILED'
          const message = known?.message ?? 'Optional help could not be prepared; the primary delivery was confirmed.'
          this.record(run.taskId, 'learning.help.skipped', { purpose, request_id: run.requestId, code })
          return { path, purpose, code, message, ...(known?.suggestion ? { suggestion: known.suggestion } : {}), ...(known?.diagnostic ? { diagnostic: known.diagnostic } : {}) }
        }
        const paragraphParameter = { type: 'object', additionalProperties: false, required: ['block', 'purpose'], properties: {
          block: { type: 'integer', minimum: 1 }, purpose: { enum: materialHelpPurposes },
        }, description: 'Optionally prepare one extra for a specific published block, numbered from one.' }
        const publishedPages = (keys: readonly string[]) => keys.map(key => {
          const receipt = this.kernel.delivery(run, artifactSlot(key))
          const history = receipt && this.db.prepare('SELECT evidence_snapshot_json FROM view_history WHERE task_id=? AND id=? AND view_revision=?')
            .pluck().get(run.taskId, receipt.businessRef, receipt.businessVersion) as string | undefined
          if (!history || !receipt) throw new ContractError('HARNESS_PREREQUISITE_MISSING', `The named page ${key} is not confirmed.`)
          for (const source of (JSON.parse(history).learning_sources ?? []) as SourceRef[]) this.materials.source(run.taskId, source, false)
          return { history_id: receipt.businessRef, view_revision: receipt.businessVersion }
        })
        if (workspaceAgent && orderedPublishing) tools.push({
          refreshResult: true,
          contract: { version: 1, effect: 'content-write', available: () => canWriteMaterials && (!delegated || grants().includes('learning:publish')),
            authorize: assertPublicationGrant, evidence: materialProof },
          definition: { type: 'function', function: { name: materialPublishTool, description: 'Publish a separate learning material with a title and one body. To edit existing material, use content_submit.',
            parameters: { type: 'object', additionalProperties: false, required: ['title'], ...singleBodyShape(), properties: {
              title: materialTitle, text: { type: 'string', pattern: '\\S', description: 'Markdown body.' }, blocks: { ...materialPresentationSchema, description: 'Structured blocks instead of text.' },
              publication_key: publicationKey, finish: { type: 'boolean', description: 'Set true to end the work after successful publication.' },
              based_on_pages: { type: 'array', items: deliveryKey, uniqueItems: true },
              ...(this.prepareHelp ? { prepare_paragraph: paragraphParameter } : {}),
            } } } },
          reconcile: reconcileMaterialEffect,
          validateReplay: validateMaterialEffect,
          run: (args, _signal, scope) => workspaceEffect(scope, () => {
            const title = String(args.title).trim(), key = args.publication_key as string | undefined
            const transcript = authorizedTranscript(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [], tools)
            const available = evidence(transcript)
            const blocks = args.blocks === undefined ? markdownCandidates(String(args.text)) : blockCandidates(args.blocks, available, { tool: materialPublishTool, path: '/blocks' })
            const reply: ReplyBody = { ...declaredAnswerEvidence(presentationText(blocks.map(item => item.body)), available), contentSources: structuredEvidence(transcript) }
            reply.sources = [...new Map([...reply.sources, ...blocks.flatMap(block => block.sources ?? [])].map(source => [source.key, source])).values()]
            validateReplySources(reply.sources, reply.contentSources)
            const pages = publishedPages((args.based_on_pages ?? []) as string[])
            const creation = createPublication(scope, materialPublishTool, key, title)
            const slot = `material/${creation.document}`
            this.kernel.declareDelivery(run, work, [{ key: slot, required: false }])
            const candidate = this.kernel.candidate(run, work, slot, scope.attemptId!, reply, scope.valid)
            const receipt = this.kernel.confirm<ReplyBody>(run, work, candidate, scope.valid, value => publishReply(value, blocks, title, 'new_material', pages, false, creation))
            let warning: ReturnType<typeof helpWarning> | undefined
            if (args.prepare_paragraph) {
              const selection = args.prepare_paragraph as { block: number; purpose: MaterialHelpPurpose }
              try { prepareParagraph(creation.document, selection, blocks) }
              catch (error) { warning = helpWarning(error instanceof ContractError && error.code === 'LEARNING_PARAGRAPH_UNAVAILABLE' ? '/arguments/prepare_paragraph/block' : '/arguments/prepare_paragraph', selection.purpose, error) }
            }
            if (args.finish === true) this.kernel.bind(run, `explicit-finish:${work.id}:${scope.operationKey.split(':')[0]}`, () => true)
            return { mode: 'material', receipt: receipt.businessRef, document: creation.document, version: receipt.result?.version,
              publication_key: key ?? null, ...(warning ? { warnings: [warning] } : {}) }
          }),
        })
        if (planning || workspaceAgent) {
          if (focus && saved.learning_workspace?.delivery !== 'sidebar' && this.prepareHelp && guidance?.mode !== 'hint' && !target?.restricted) tools.push({
            refreshResult: workspaceAgent,
            definition: { type: 'function', function: { name: 'open_material_help', description: 'Open a specific optional candidate, or request a new one, for the selected paragraph.',
              parameters: { type: 'object', additionalProperties: false, required: ['purpose'], properties: { purpose: { enum: materialHelpPurposes },
                ...(workspaceAgent ? { candidate_id: { type: 'string', minLength: 1 } } : {}) } } } },
            reconcile: key => workspaceAgent ? reconcileEffect(key) : this.kernel.binding<LearningRoute>(run, learningRouteKey)?.operation === key && this.kernel.delivery(run, tutoringReplySlot)
              ? { confirmed: true, result: { mode: 'action' } } : { confirmed: false },
            run: (args, _signal, scope) => this.db.transaction(() => {
              scope.valid()
              if (workspaceAgent) return workspaceEffect(scope, () => {
                const purpose = args.purpose as MaterialHelpPurpose
                const result = this.materialHelp(run.taskId, focus, { purpose, model: config, identity: { candidateId: args.candidate_id as string | undefined } }, true)?.help[purpose]
                return { mode: 'action', state: result?.state ?? null, candidate_id: result?.candidate_id }
              })
              if (this.kernel.binding(run, learningRouteKey) || !scope.attemptId) throw new ContractError('LEARNING_DELIVERY_PLAN_ALREADY_BOUND', 'This action needs a new request.')
              const state = this.materialHelp(run.taskId, focus, { purpose: args.purpose as MaterialHelpPurpose, model: config })
              this.kernel.bind<LearningRoute>(run, learningRouteKey, () => ({ operation: scope.operationKey, mode: 'dialogue' }))
              this.kernel.declareDelivery(run, work, learningDelivery())
              const candidate = this.kernel.candidate(run, work, tutoringReplySlot, scope.attemptId, {}, scope.valid)
              this.kernel.confirm(run, work, candidate, scope.valid, () => ({ version: 1, ref: this.record(run.taskId, 'harness.answer', {
                text: '补充内容会在原段落下显示。', delivery: 'learning-action', request_id: run.requestId, run_id: run.id, reply_to: run.inputRecordId, model_config_id: config,
              }) }))
              return { mode: 'action', state: state?.help[args.purpose as MaterialHelpPurpose]?.state }
            }).immediate(),
          })
          const parent = input.conversation?.reply_to_request_id && this.db.prepare(`SELECT id FROM records WHERE task_id=? AND kind='harness.answer'
            AND json_extract(payload_json,'$.request_id')=? AND json_extract(payload_json,'$.fragment_id') IS NOT NULL ORDER BY sequence DESC LIMIT 1`)
            .pluck().get(run.taskId, input.conversation.reply_to_request_id) as string | undefined
          if (parent && !input.learning_workspace && !target?.restricted && guidance?.mode !== 'hint') {
            const owner = () => this.fragmentOwner(run.taskId, { message_id: parent })
            const selectors = { block_id: { type: 'string' }, version: { type: 'string' } }
            const inspect = 'inspect_learning_fragment', replace = 'replace_learning_block'
            tools.push({
              definition: { type: 'function', function: { name: inspect, description: 'Inspect the prior structured reply only when needed. Omit version and block_id to list block IDs and kinds; supply both to read a single block before an explicit edit.',
                parameters: { type: 'object', additionalProperties: false, properties: selectors, dependencies: { block_id: ['version'], version: ['block_id'] } } } },
              run: (args, _signal, scope) => {
                scope.valid()
                const selected = owner()
                if (args.block_id === undefined) {
                  const { version, blocks } = this.presentation.manifest(selected)
                  return { version, blocks: blocks.map(({ id, kind }) => ({ id, kind })) }
                }
                const block = this.presentation.read(selected, String(args.version), String(args.block_id))
                this.kernel.bind(run, `learning-inspection:${String(args.version)}:${String(args.block_id)}`, () => true)
                return block.body
              },
              validateReplay: args => { if (args.version) this.presentation.assertVersion(owner(), String(args.version)); else owner().valid() },
            }, {
              definition: { type: 'function', function: { name: replace, description: 'When explicitly asked to edit the prior structured reply, replace the one block read in this request. Keep its type and all unrelated blocks. Call alone.',
                parameters: { type: 'object', additionalProperties: false, required: [...Object.keys(selectors), 'block'], properties: { ...selectors, block: learningBlockSchema } } } },
              reconcile: key => this.kernel.binding<LearningRoute>(run, learningRouteKey)?.operation === key && this.kernel.delivery(run, tutoringReplySlot)
                ? { confirmed: true, result: { updated: true } } : { confirmed: false },
              run: (args, _signal, scope) => this.db.transaction(() => {
                scope.valid()
                const version = String(args.version), id = String(args.block_id)
                if (this.kernel.binding<LearningRoute>(run, learningRouteKey) || !scope.attemptId || !this.kernel.binding(run, `learning-inspection:${version}:${id}`))
                  throw new ContractError('CONTENT_ACCESS_DENIED', 'Read the current block and its version in this request before replacing it.')
                const selected = owner(), prior = this.presentation.read(selected, version, id)
                const next = blockCandidates([args.block], undefined, { tool: replace, path: '/block', single: true })[0]!
                if ((next.body.kind === 'image' || next.body.kind === 'audio') && !next.resource) next.resource = prior.resource
                const ref = this.presentation.replace(selected, version, id, next)
                this.kernel.bind<LearningRoute>(run, learningRouteKey, () => ({ operation: scope.operationKey, mode: 'dialogue' }))
                this.kernel.declareDelivery(run, work, learningDelivery())
                const candidate = this.kernel.candidate(run, work, tutoringReplySlot, scope.attemptId, ref, scope.valid)
                this.kernel.confirm(run, work, candidate, scope.valid, () => ({ version: 1, ref: this.record(run.taskId, 'harness.answer', {
                  text: /\p{Script=Han}/u.test(input.text) ? '已更新原处的学习片段。' : 'I updated the learning fragment in place.', delivery: 'learning-action',
                  request_id: run.requestId, run_id: run.id, reply_to: run.inputRecordId, model_config_id: config,
                }) }))
                return { updated: true }
              }).immediate(),
            })
          }
          if (selection.attachments.length || previous || input.learning_workspace) Object.assign(deliveryContext, {
            attachments: materials.inventory(selection.attachments), ...(input.learning_workspace ? { delivery: input.learning_workspace.delivery, goal_provided: !!instructions.trim() } : {}),
            ...(previous ? { previous_publication: { state: previous.state, is_immediate: previous.requestId === input.conversation.reply_to_request_id, page_count: previous.plan.pages.length, page_kinds: [...new Set(previous.plan.pages.map(page => page.kind))], atomic: previous.plan.atomic, summary: previous.plan.summary } } : {}),
          })
          if (guidance && !delegated) tools.push({
            refreshResult: workspaceAgent,
            definition: { type: 'function', function: { name: 'use_learning_help', description: 'Open help on this object or apply the learner’s explicit request to stop tutoring on this object.',
              parameters: { type: 'object', additionalProperties: false, required: ['purpose'], properties: { purpose: { enum: [...helpPurposes, 'stop'] }, ...(workspaceAgent ? { candidate_id: { type: 'string', minLength: 1 } } : {}) } } } },
            reconcile: key => workspaceAgent ? reconcileEffect(key) : this.kernel.binding<LearningRoute>(run, learningRouteKey)?.operation === key && this.kernel.delivery(run, tutoringReplySlot)
              ? { confirmed: true, result: { mode: 'action' } } : { confirmed: false },
            run: (args, _signal, scope) => this.db.transaction(() => {
              scope.valid()
              const purpose = args.purpose as HelpPurpose | 'stop'
              if (workspaceAgent) return workspaceEffect(scope, () => ({ mode: 'action', ...(purpose === 'stop'
                ? (this.guidance.stop(run.taskId, guidance.object_id), { state: 'stopped' }) : this.requestHelp(run.taskId, guidance.object_id, purpose, config, true, { candidateId: args.candidate_id as string | undefined })) }))
              if (this.kernel.binding<LearningRoute>(run, learningRouteKey) || !scope.attemptId) throw new ContractError('LEARNING_DELIVERY_PLAN_ALREADY_BOUND', 'This action needs a new request.')
                const state = purpose === 'stop' ? (this.guidance.stop(run.taskId, guidance.object_id), 'stopped') : this.requestHelp(run.taskId, guidance.object_id, purpose, config, true).state
              const zh = /\p{Script=Han}/u.test(input.text)
              const text = state === 'stopped' ? (zh ? '已停止本次辅导。' : 'This tutoring session has stopped.')
                : state === 'locked' ? (zh ? '这道题暂不能查看该内容。' : 'This question does not allow that help yet.')
                : (zh ? '请在原题下查看补充帮助及其状态。' : 'See the optional help and its status under the original question.')
              this.kernel.bind<LearningRoute>(run, learningRouteKey, () => ({ operation: scope.operationKey, mode: 'dialogue' }))
              this.kernel.declareDelivery(run, work, learningDelivery())
              const candidate = this.kernel.candidate(run, work, tutoringReplySlot, scope.attemptId, { text }, scope.valid)
              this.kernel.confirm<{ text: string }>(run, work, candidate, scope.valid, value => ({ version: 1, ref: this.record(run.taskId, 'harness.answer', {
                text: value.text, delivery: 'learning-action', request_id: run.requestId, run_id: run.id, reply_to: run.inputRecordId, model_config_id: config,
              }) }))
              return { mode: 'action', state }
            }).immediate(),
          })
        }
        if (planning || workspaceDialogue || edit?.material || workspaceAgent && (!delegated || grants().includes('learning:publish'))) {
          const direct = learningDirectReplyDefinition.function
          const params = direct.parameters as { properties: Record<string, unknown> }
          const workspace = input.learning_workspace
          const offersMaterial = !edit && !target?.restricted && (workspaceAgent ? workspace?.delivery === 'material' : guidance?.mode !== 'hint' && workspace?.delivery !== 'sidebar')
          const typedReply = !workspaceAgent && (!!edit || workspace?.delivery === 'material' && !!(focus || clarification))
          const solePrivate = prep?.explicit && (target?.restricted || target?.row.state === 'material')
          const deliveries = workspaceAgent ? [...(solePrivate ? [] : ['sidebar', 'clarification', 'coordination']), ...(offersMaterial ? ['new_material'] : []),
            ...(prep?.explicit && !delegated ? ['candidate'] : []), ...(feedbackBinding && !delegated ? ['practice_feedback'] : [])]
            : edit ? ['clarification'] : workspace?.delivery === 'sidebar' ? ['answer', 'sidebar', 'clarification']
            : [...(typedReply || workspaceAgent ? [] : ['answer']), 'sidebar', 'clarification', ...(workspaceAgent && !offersMaterial ? [] : ['new_material'])]
          const destination = {
            sidebar: ['Send a conversational reply or progress update.', 'communication'],
            coordination: ['Send an independent coordination message.', 'communication'],
            clarification: ['Ask the learner a question in the Agent pane.', 'communication'],
            new_material: ['Create a separate formal document in the learning area.', 'content-write'],
            candidate: ['Save optional help privately.', 'internal'],
            practice_feedback: ['Attach feedback to the selected attempt.', 'communication'],
          } as const
          const replyContract: ToolContract | undefined = workspaceAgent ? { version: 2, effect: 'communication', evidence: (value, input) => {
            const output = value as { receipt?: string; document?: string; version?: string }
            if (!output.receipt || input.delivery === 'candidate') return { state: 'none' }
            return output.document ? materialProof(output) : { state: 'confirmed', results: [{ kind: 'message', id: output.receipt }] }
          }, target: {
            parameter: 'delivery', choices: (delegated ? ['new_material'] : deliveries).flatMap(value => {
              if (!(value in destination)) return []
              const [description, effect] = destination[value as keyof typeof destination]
              return [{ value, description, effect, ...(['coordination', 'new_material'].includes(value) ? { advertise: false as const } : {}), available: () => {
                if (value !== 'new_material') return !delegated
                const current = grants()
                return offersMaterial && (!delegated || current.includes('learning:publish') && !registration?.grants.some(grant => !current.includes(grant)))
              } }]
            }),
          } } : undefined
          const reply: HarnessTool = {
            refreshResult: workspaceAgent,
            contract: replyContract,
            definition: { ...learningDirectReplyDefinition, function: { ...direct,
              ...(workspace ? { description: workspaceAgent ? 'Send a message or ask a question in the Agent pane. No change to the material.'
                : edit ? 'Ask a necessary question in the Agent pane before changing the material. Call alone.'
                : workspace.delivery === 'sidebar' ? 'Reply or ask a question in the Agent pane. Call alone.'
                : 'Deliver a reply, publish standalone learning material, or ask a question. Call alone.' } : {}),
              parameters: { ...params, ...(typedReply || workspaceAgent ? { required: ['text', 'delivery'] } : {}),
              ...(workspaceAgent && offersMaterial ? { required: ['delivery'], ...singleBodyShape(true) } : {}), properties: { ...params.properties,
              ...(offersMaterial ? { blocks: workspaceAgent ? { ...materialPresentationSchema, description: 'Only for new_material. Supply blocks instead of text; put any Markdown in a block.' }
                : workspace ? materialPresentationSchema : learningPresentationSchema } : {}),
              ...(workspace || workspaceAgent ? { delivery: { enum: delegated ? ['new_material'] : deliveries, description: edit ? 'Use clarification when the edit cannot proceed without the learner’s answer.'
                : workspaceAgent ? 'Select the intended destination.'
                : `Use sidebar for a conversational answer and clarification for a question before proceeding.${workspace?.delivery === 'sidebar' ? ''
                  : typedReply ? ' Use new_material only for a separate learning goal.' : ' Use answer or new_material to publish in the learning area.'}` }, ...(!edit ? { title: materialTitle } : {}) } : {}),
              ...(!edit && guidance?.attempt && !target?.restricted ? { attempt_result: { enum: ['correct', 'partial', 'incorrect', 'unassessed'] } } : {}),
              ...(!edit && guidance && this.prepareHelp ? { optional_help: { type: 'array', items: { enum: helpPurposes }, uniqueItems: true, description: 'Only genuinely useful optional help justified by this explicit learning objective. Omit for a simple reply.' } } : {}),
              ...(workspace?.delivery === 'material' && offersMaterial && this.prepareHelp ? { prepare_paragraph: paragraphParameter } : {}),
              ...(workspaceAgent ? { ...(offersMaterial ? { publication_key: publicationKey } : {}), delivery_key: deliveryKey, based_on_pages: { type: 'array', items: deliveryKey, uniqueItems: true },
                ...(terminalReply ? { message_role: { enum: ['answer', 'progress'], description: 'For sidebar: answer marks the main reply, progress marks an update. Omit for an ordinary message.' } } : {}),
                wait_for_answer: { type: 'boolean', description: 'For clarification only. Set true to suspend this work until the exact question is answered; unrelated work can proceed.' },
                finish: { type: 'boolean', description: 'Set true only if this is your last action and you explicitly choose to finish this work.' } } : {}),
            } } } },
            reconcile: key => {
              if (workspaceAgent) return reconcileMaterialEffect(key)
              const saved = this.kernel.binding<LearningRoute>(run, learningRouteKey)
              const receipt = this.kernel.delivery(run, tutoringReplySlot)
              const confirmed = planning ? saved?.operation === key && receipt : receipt && this.kernel.binding(run, `learning-reply:${key}`)
              return confirmed ? { confirmed: true, result: { mode: 'dialogue' } } : { confirmed: false }
            },
            run: (args, _signal, scope) => this.db.transaction(() => {
              scope.valid()
              if (workspaceAgent && args.delivery === 'new_material' && !(savedCheckpoint?.group && !savedCheckpoint.group.toolNames?.includes(materialPublishTool)
                && scope.operationKey.startsWith(`${savedCheckpoint.nextRound}:`)))
                throw structuredError('HARNESS_TOOL_UNAVAILABLE', diagnosticContext(learningDirectReply, 'operation_input', 'resubmit_tool_call'),
                  [issue('HARNESS_TOOL_UNAVAILABLE', '/delivery', 'An offered reply destination', 'Use publish_learning_material to create a separate material.')])
              if (workspaceAgent && args.delivery === 'candidate' && prep?.explicit && !delegated) return workspaceEffect(scope, () => {
                const refs = declaredAnswerEvidence(String(args.text), evidence(authorizedTranscript(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [], tools))).sources
                return { candidate_id: this.guidance.complete(run.taskId, run.requestId, prep, String(args.text), refs), state: 'ready' }
              })
              if (workspaceAgent && args.delivery === 'practice_feedback' && feedbackBinding && !delegated) return workspaceEffect(scope, () => {
                if (this.kernel.delivery(run, 'practice-feedback')) throw new ContractError('HARNESS_DELIVERY_SLOT_CONFLICT', 'This feedback operation already has a result.')
                if (!this.kernel.hasDeliverySlot(run, 'practice-feedback')) this.kernel.declareDelivery(run, work, [{ key: 'practice-feedback', required: false }])
                const candidate = this.kernel.candidate(run, work, 'practice-feedback', scope.attemptId!, { text: String(args.text) }, scope.valid)
                const receipt = this.kernel.confirm<{ text: string }>(run, work, candidate, scope.valid, value => {
                  if (materialBinding) return { version: 1, ref: this.practice.commit(run, materialBinding, value.text) }
                  const answer = formalLearningAnswer(this.db, run.taskId, feedbackBinding)
                  if (!answer) throw new ContractError('LEARNING_ANSWER_UNAVAILABLE', 'The exact original response has not been submitted.')
                  if (this.db.prepare('SELECT 1 FROM learning_feedback_receipts WHERE task_id=? AND answer_id=?').get(run.taskId, answer.id))
                    throw new ContractError('LEARNING_FEEDBACK_ALREADY_CONFIRMED', 'This answer already has official form feedback. Publish a separate explanation if requested.')
                  const ref = confirmLearningFeedback(this.db, run, answer, () => this.record(run.taskId, 'harness.answer', {
                    text: value.text, feedback_for: { answer_id: answer.id, view_history_id: answer.view_history_id, view_revision: answer.view_revision, form_id: answer.form_id },
                    delivery: 'learning-feedback', request_id: run.requestId, run_id: run.id, reply_to: run.inputRecordId, model_config_id: config,
                  }))
                  this.continuity.feedback(run.taskId, `formal:${answer.id}`, ref)
                  return { version: 1, ref }
                })
                return { receipt: receipt.businessRef, state: 'confirmed' }
              })
              if (delegated && !grants().includes('learning:publish')) throw new ContractError('HARNESS_WORK_ACCESS_DENIED', 'This work no longer has publication permission')
              if (delegated && (args.delivery !== 'new_material' || registration?.grants.some(grant => !grants().includes(grant))))
                throw new ContractError('HARNESS_WORK_ACCESS_DENIED', 'This work may only publish with its currently authorized inputs')
              if (!scope.attemptId || !workspaceAgent && (this.kernel.delivery(run, tutoringReplySlot) || planning && this.kernel.binding(run, learningRouteKey)))
                throw new ContractError('LEARNING_DELIVERY_PLAN_ALREADY_BOUND', 'Only an eligible request without a confirmed reply can deliver one.')
              if (workspaceAgent && args.wait_for_answer === true && (args.delivery !== 'clarification' || args.finish === true))
                throw new ContractError('HARNESS_WAIT_INVALID', 'wait_for_answer requires clarification without finish.')
              if (edit && this.db.prepare(`SELECT 1 FROM harness_content_operations WHERE task_id=? AND principal=?
                AND state IN ('registered','awaiting_approval','committing','unknown','committed') LIMIT 1`).get(run.taskId, run.id))
                throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'Resolve the existing edit operation before sending a clarification.')
              if (planning) {
                this.kernel.bind<LearningRoute>(run, learningRouteKey, () => ({ operation: scope.operationKey, mode: 'dialogue' }))
                this.kernel.declareDelivery(run, work, learningDelivery())
              } else if (!workspaceAgent) {
                this.kernel.bind(run, `learning-reply:${scope.operationKey}`, () => true)
              }
              const transcript = authorizedTranscript(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [], tools)
              const available = evidence(transcript)
              const replyDelivery = (workspace || workspaceAgent ? args.delivery ?? 'answer' : undefined) as WorkspaceReply | undefined
              const clarify = replyDelivery === 'clarification'
              const unkeyedSidebar = terminalReply && replyDelivery === 'sidebar' && !args.delivery_key
              const formal = workspaceAgent ? replyDelivery === 'new_material' : workspace?.delivery === 'material' && !clarify && replyDelivery !== 'sidebar' && replyDelivery !== 'coordination'
              if (workspaceAgent && args.publication_key !== undefined && !formal)
                throw structuredError('LEARNING_PUBLICATION_KEY_INVALID', diagnosticContext(learningDirectReply, 'operation_input', 'resubmit_tool_call'),
                  [issue('LEARNING_PUBLICATION_KEY_INVALID', '/publication_key', 'A material creation', 'Remove publication_key from a message or clarification.')])
              const blocks = args.blocks === undefined || clarify || workspace && !formal ? undefined : blockCandidates(args.blocks, available)
              const reply = { ...(workspaceAgent ? declaredAnswerEvidence : answerEvidence)(blocks ? presentationText(blocks.map(item => item.body)) : String(args.text), available), contentSources: structuredEvidence(transcript) }
              if (blocks) reply.sources = [...new Map([...reply.sources, ...blocks.flatMap(block => block.sources ?? [])].map(source => [source.key, source])).values()]
              const pages = publishedPages((workspaceAgent ? args.based_on_pages ?? [] : []) as string[])
              const deliver = () => {
                const isMainReply = unkeyedSidebar && args.message_role === 'answer' && !this.kernel.delivery(run, tutoringReplySlot)
                if (isMainReply && unresolvedMainReply(scope.operationKey))
                  throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'The original main reply is awaiting reconciliation. Check its operation before sending another main reply.')
                if (isMainReply || unkeyedSidebar && args.message_role === undefined) this.kernel.bindTerminalDelivery(run, work, tutoringReplySlot)
                const slot = workspaceAgent && !isMainReply ? (args.delivery_key ? artifactSlot(args.delivery_key) : `reply:${work.id}:${scope.operationKey}`) : tutoringReplySlot
                const title = typeof args.title === 'string' ? args.title : undefined
                const key = args.publication_key as string | undefined
                const creation = workspaceAgent && formal ? createPublication(scope, learningDirectReply, key, title ?? this.materialTitle(run.taskId)) : undefined
                if (workspaceAgent && !this.kernel.hasDeliverySlot(run, slot)) this.kernel.declareDelivery(run, work, [{ key: slot, required: false }])
                const candidate = this.kernel.candidate(run, work, slot, scope.attemptId!, reply, scope.valid)
                let material: { document: string; version?: string } | undefined
                const receipt = this.kernel.confirm<typeof reply>(run, work, candidate, scope.valid, value => {
                  const published = publishReply(value, blocks, title, replyDelivery, pages, args.wait_for_answer === true, creation)
                  if (published.document) material = { document: published.document, version: published.material_version }
                  return published
                })
                if (unkeyedSidebar && args.message_role === undefined) this.kernel.noteTerminalReplyFallback(run, work, slot)
                if (workspaceAgent && args.wait_for_answer === true)
                  this.kernel.declareInputWait(run, work, scope.operationKey, { kind: 'learning.clarification', subject: receipt.businessRef })
                if (workspaceAgent && args.finish === true) this.kernel.bind(run, `explicit-finish:${work.id}:${scope.operationKey.split(':')[0]}`, () => true)
                return { mode: 'dialogue', receipt: receipt.businessRef, document: material?.document,
                  ...(creation ? { publication_key: key ?? null, version: material?.version } : {}),
                  ...(clarify ? { clarification_id: receipt.businessRef, waiting: args.wait_for_answer === true } : {}) }
              }
              const withOptionalHelp = () => {
                const delivered = deliver()
                const warnings: { path: string; purpose: string; code: string; message: string; suggestion?: string; diagnostic?: InputDiagnostic }[] = []
                const skipped = (path: string, purpose: string, error: unknown) => warnings.push(helpWarning(path, purpose, error))
                if (formal && args.prepare_paragraph) {
                  const selection = args.prepare_paragraph as { block: number; purpose: MaterialHelpPurpose }
                  try { prepareParagraph(delivered.document ?? run.id, selection, blocks) }
                  catch (error) { skipped(error instanceof ContractError && error.code === 'LEARNING_PARAGRAPH_UNAVAILABLE' ? '/arguments/prepare_paragraph/block' : '/arguments/prepare_paragraph', selection.purpose, error) }
                }
                if (!clarify && guidance?.attempt) this.continuity.feedback(run.taskId, `attempt:${run.requestId}`, delivered.receipt, args.attempt_result as LearningFact['result'])
                if (guidance && !target?.restricted) this.guidance.rememberEvidence(run.taskId, guidance.object_id, [...evidenceExcerpts(transcript).values()])
                if (!clarify && guidance && this.prepareHelp && Array.isArray(args.optional_help)) for (const [index, purpose] of (args.optional_help as CandidatePurpose[]).entries()) {
                  try { this.requestHelp(run.taskId, guidance.object_id, purpose, config, false, workspaceAgent ? {} : undefined) }
                  catch (error) { skipped(`/arguments/optional_help/${index}`, purpose, error) }
                }
                return { ...delivered, ...(warnings.length ? { warnings } : {}) }
              }
              const delivered = workspaceAgent ? workspaceEffect(scope, withOptionalHelp) : withOptionalHelp()
              return workspaceAgent ? delivered : { mode: 'dialogue', ...(delivered.warnings ? { warnings: delivered.warnings } : {}) }
            }).immediate(),
            ...(workspaceAgent ? { validateReplay: validateMaterialEffect } : {}),
          }
          if (!workspaceAgent) tools.push(reply)
          else {
            const schema = reply.definition.function.parameters as { properties: Record<string, unknown> }
            const { blocks: _blocks, title: _title, publication_key: _key, prepare_paragraph: _prepare, ...messageFields } = schema.properties
            tools.push({ ...reply, offerParameters: { type: 'object', additionalProperties: false, required: ['delivery', 'text'], properties: messageFields } })
          }
        }
        if (planning) {
          tools.push({
            definition: learningPlanDefinition(hasContent && input.learning_workspace?.delivery !== 'sidebar' && !target?.restricted, input.learning_workspace?.delivery, !!focus),
            reconcile: key => {
              const saved = this.kernel.binding<LearningRoute>(run, learningRouteKey)
              return saved?.operation === key ? { confirmed: true, result: { mode: saved.mode } } : { confirmed: false }
            },
            run: (args, _signal, scope) => this.db.transaction(() => {
              scope.valid()
              if (this.kernel.binding<LearningRoute>(run, learningRouteKey)) throw new ContractError('LEARNING_DELIVERY_PLAN_ALREADY_BOUND', 'The run already holds its validated delivery plan.')
              validatePlanMode(args, !!focus)
              if (input.learning_workspace && (args.mode === 'publication' || args.mode === 'retry_previous' || input.learning_workspace.delivery === 'sidebar' && args.mode !== 'dialogue'))
                throw new ContractError('LEARNING_DELIVERY_TARGET', 'Use an allowed delivery for this learning workspace request.')
              if (target?.restricted && args.mode !== 'dialogue') throw new ContractError('LEARNING_HELP_LOCKED', 'Use the conversation to offer help without revealing the answer.')
              let retry: ReturnType<typeof retryLearningPublication> | undefined
              if (args.mode === 'retry_previous') {
                try { retry = retryLearningPublication(this.db, run, previous || undefined) }
                catch (error) {
                  if (!(error instanceof ContractError) || !error.code.startsWith('LEARNING_RETRY_')) throw error
                  this.kernel.bind<LearningRoute>(run, learningRouteKey, () => ({ operation: scope.operationKey, mode: 'blocked', reason: error.code }))
                  return { mode: 'blocked', reason: error.code }
                }
              }
              const plan = retry?.plan ?? (args.mode === 'publication' ? learningPublication(args, selection.attachments, materials.resourceFor) : undefined)
              const result: LearningRoute = plan ? { operation: scope.operationKey, mode: 'publication', plan, ...(retry ? { originalRequestId: retry.originalRequestId } : {}) }
                : args.mode === 'edit' ? { operation: scope.operationKey, mode: 'edit', edit: (() => {
                  const requested = args.edit_target as LearningEditTarget | undefined ?? (focus && { document_id: focus.document_id,
                    version: this.presentation.snapshot(run.taskId, focus.document_id)?.version ?? focus.version, block_ids: [focus.block_id] })
                  if (!requested) throw new ContractError('LEARNING_DELIVERY_TARGET', 'Select the material blocks to revise.')
                  const grant = this.kernel.binding<{ reads: string[] }>(run, 'structured-content-grant')
                  if (input.learning_workspace?.delivery === 'material') {
                    if (!grant?.reads.includes(requested.document_id) || !this.presentation.isMaterial(run.taskId, requested.document_id))
                      throw new ContractError('CONTENT_ACCESS_DENIED', 'Select the formal learning material to revise.')
                    return this.bindMaterialEdit(run, requested, focus)
                  }
                  return this.bindEdit(run, requested)
                })() }
                : { operation: scope.operationKey, mode: 'dialogue' }
              this.kernel.bind(run, learningRouteKey, () => result)
              this.kernel.declareDelivery(run, work, learningDelivery(plan))
              if (plan) this.capturePublicationBaseline(run)
              return { mode: result.mode }
            }).immediate(),
          })
        }
        if (planning || workspaceAgent) {
          if (orderedPublishing) tools.push({
            ...(workspaceAgent ? { contract: { version: 1, effect: 'internal', authorize: assertPublicationGrant } as const } : {}),
            definition: { type: 'function', function: { name: materialPlanTool, description: workspaceAgent ? 'Create the identity and ordered units of a new material. The directory shows it after the first confirmed unit.' : 'Optionally publish new material in ordered teaching units. Call alone to start a multi-unit publication.',
              parameters: { type: 'object', additionalProperties: false, required: ['title', 'units', ...(!workspaceAgent && focus ? ['new_material'] : [])], properties: { title: materialTitle,
                ...(workspaceAgent ? { publication_key: publicationKey } : {}),
                ...(!workspaceAgent && focus ? { new_material: { const: true, description: 'Only for a separate learning goal explicitly requested by the learner.' } } : {}),
                units: { type: 'array', minItems: 2, items: materialTitle } } } } },
            reconcile: key => {
              const saved = this.kernel.binding<LearningRoute>(run, learningRouteKey)
              if (workspaceAgent && (saved?.operation !== key || saved.mode !== 'material')) return reconcileMaterialEffect(key)
              return saved?.operation === key && saved.mode === 'material'
                ? { confirmed: true, result: { mode: 'material', title: saved.title, units: saved.units } } : { confirmed: false }
            },
            run: (args, _signal, scope) => this.db.transaction(() => {
              scope.valid()
              if (workspaceAgent) return workspaceEffect(scope, () => {
                const key = args.publication_key as string | undefined
                const title = String(args.title), units = args.units as string[]
                const publication = createPublication(scope, materialPlanTool, key, title, units)
                this.kernel.declareDelivery(run, work, units.map((_, index) => ({ key: publicationUnitSlot(publication, index), required: true })))
                return { mode: 'material', document: publication.document, publication_key: key ?? null, title, units }
              })
              if (this.kernel.binding(run, learningRouteKey)) throw new ContractError('LEARNING_DELIVERY_PLAN_ALREADY_BOUND', 'Use the existing unit plan.')
              const route = { mode: 'material' as const, title: String(args.title), units: args.units as string[], operation: scope.operationKey }
              this.kernel.bind<LearningRoute>(run, learningRouteKey, () => route)
              this.kernel.declareDelivery(run, work, route.units.map((_, i) => ({ key: unitSlot(i), required: true, ...(!workspaceAgent && i ? { needs: [unitSlot(i - 1)] } : {}) })))
              return { mode: 'material', title: route.title, units: route.units }
            }).immediate(),
          })
        } else this.kernel.declareDelivery(run, work, units ? units.units.map((_, i) => ({ key: unitSlot(i), required: true, ...(i ? { needs: [unitSlot(i - 1)] } : {}) }))
          : prep ? [] : feedbackBinding ? [{ key: 'practice-feedback', required: !workspaceAgent }] : learningDelivery(publication))
        if (units || workspaceAgent && orderedPublishing) tools.push({
          refreshResult: workspaceAgent,
          ...(workspaceAgent ? { contract: { version: 1, effect: 'content-write', authorize: assertPublicationGrant, evidence: materialProof } as const,
            validateReplay: validateMaterialEffect } : {}),
          definition: { type: 'function', function: { name: materialUnitTool, description: workspaceAgent
            ? 'Publish one unit at its declared position using the key returned by the plan (omit it for the default). Each confirmed unit is immediately visible.'
            : 'Publish one complete teaching unit from the ordered plan. Set unit to its one-based number.',
            parameters: { type: 'object', additionalProperties: false, required: ['unit'], ...(workspaceAgent ? singleBodyShape() : { anyOf: [{ required: ['text'] }, { required: ['blocks'] }] }),
              properties: { ...(workspaceAgent ? { publication_key: publicationKey } : {}), unit: { type: 'integer', minimum: 1, ...(units ? { maximum: units.units.length } : {}) }, text: { type: 'string', pattern: '\\S' },
                blocks: workspaceAgent ? { type: 'array', items: learningBlockInput, minItems: 1, description: 'Supply blocks instead of text; put any Markdown in a block.' } : materialPresentationSchema } } } },
          reconcile: key => {
            if (workspaceAgent) return reconcileMaterialEffect(key)
            const saved = this.kernel.binding<{ unit: number }>(run, `material-operation:${key}`)
            return saved ? { confirmed: true, result: { unit: saved.unit, accepted: true } } : { confirmed: false }
          },
          run: (args, _signal, scope) => this.db.transaction(() => {
            scope.valid()
            const unit = Number(args.unit), attempt = scope.attemptId
            if (!attempt) throw new ContractError('HARNESS_LEASE_EXPIRED', 'A publication needs a live attempt.')
            if (workspaceAgent) return workspaceEffect(scope, () => {
              assertPublicationGrant()
              const key = args.publication_key as string | undefined
              const publication = findPublication(key), planned = publication?.units
              if (!publication || !planned || unit > planned.length) throw structuredError('LEARNING_PUBLICATION_SLOT', diagnosticContext(materialUnitTool, 'operation_input', 'resubmit_tool_call'),
                [issue('LEARNING_PUBLICATION_SLOT', planned ? '/unit' : '/publication_key', 'A unit of an ordered publication',
                  planned ? `Use a unit number from 1 to ${planned.length}.` : 'Use the publication identity returned by plan_learning_material.')])
              const slot = publicationUnitSlot(publication, unit - 1), eligible = () => scope.valid()
              const documentId = publication.document
              if (this.kernel.delivery(run, slot)) throw new ContractError('LEARNING_PUBLICATION_SLOT', 'The unit is already published. Use content_submit to edit it.')
              const available = evidence(authorizedTranscript(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [], tools))
              const blocks = args.blocks === undefined ? markdownCandidates(String(args.text)) : blockCandidates(args.blocks, available, { tool: materialUnitTool, path: '/blocks' })
              const sources = [...new Map([...declaredAnswerEvidence(presentationText(blocks.map(block => block.body)), available).sources,
                ...blocks.flatMap(block => block.sources ?? [])].map(ref => [ref.key, ref])).values()]
              const candidate = this.kernel.candidate(run, work, slot, attempt, { blocks, sources }, eligible)
              let materialVersion: string | undefined
              const receipt = this.kernel.confirm<{ blocks: StoredLearningBlock[]; sources: SourceRef[] }>(run, work, candidate, eligible, value => {
                for (const source of value.sources) this.materials.source(run.taskId, source, false)
                const exists = !!this.presentation.releaseOwner(run.taskId, documentId)
                const earlier = exists ? this.presentation.sourceRefs(run.taskId, documentId) : []
                if (!exists) this.presentation.register(run.taskId, documentId, [], publication.title, true)
                const document = this.presentation.appendUnit({ taskId: run.taskId, documentId, valid: eligible }, unit, planned[unit - 1]!,
                  this.presentation.associateSources(value.blocks, value.sources, false))
                materialVersion = document.version
                const ref = this.record(run.taskId, 'harness.answer', { text: '学习材料已发布。', delivery: 'learning-material', fragment_id: documentId,
                  material_version: materialVersion, request_id: run.requestId, run_id: run.id, reply_to: run.inputRecordId, model_config_id: config })
                this.presentation.release({ task: run.taskId, document: documentId, request: run.requestId, title: publication.title, receipt: ref, object: guidance?.object_id,
                  published: planned.filter((_, i) => !!this.kernel.delivery(run, publicationUnitSlot(publication, i))).length + 1, required: planned.length,
                  sources: [...new Map([...earlier, ...value.sources].map(source => [source.key, source])).values()] })
                return { ref, version: unit, result: { kind: 'learning-material', id: documentId, version: materialVersion } }
              })
              return { unit, accepted: true, document: documentId, publication_key: key ?? null, version: materialVersion, receipt: receipt.businessRef }
            })
            if (!units || unit > units.units.length) throw new ContractError('LEARNING_PUBLICATION_SLOT', 'Choose a unit number from the ordered material.')
            const saved = this.kernel.binding<{ unit: number }>(run, `material-operation:${scope.operationKey}`)
            if (saved) return { unit: saved.unit, accepted: true }
            const blocks = args.blocks === undefined ? markdownCandidates(String(args.text)) : legacySections(blockCandidates(args.blocks, undefined, { tool: materialUnitTool, path: '/blocks' }))
            const available = evidence(authorizedTranscript(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [], tools))
            const sources = answerEvidence(presentationText(blocks.map(block => block.body)), available).sources
            const eligible = () => scope.valid(), lookup = this.db.prepare('SELECT payload FROM learning_material_prepared WHERE task_id=? AND document_id=? AND unit=?')
            if (this.kernel.delivery(run, unitSlot(unit - 1)) || lookup.get(run.taskId, run.id, unit)) throw new ContractError('LEARNING_PUBLICATION_SLOT', 'This unit was already accepted.')
            this.db.prepare('INSERT INTO learning_material_prepared VALUES (?,?,?,?,?)').run(run.taskId, run.id, unit, scope.operationKey, JSON.stringify({ blocks, sources }))
            this.kernel.bind(run, `material-operation:${scope.operationKey}`, () => ({ unit }))
            let published = units.units.findIndex((_, i) => !this.kernel.delivery(run, unitSlot(i)))
            while (published >= 0 && published < units.units.length) {
              const prepared = lookup.get(run.taskId, run.id, published + 1) as { payload: string } | undefined
              if (!prepared) break
              const candidate = this.kernel.candidate(run, work, unitSlot(published), attempt, JSON.parse(prepared.payload) as { blocks: StoredLearningBlock[]; sources: SourceRef[] }, eligible)
              const position = published + 1, heading = units.units[published]!
              this.kernel.confirm<{ blocks: StoredLearningBlock[]; sources: SourceRef[] }>(run, work, candidate, eligible, value => {
                for (const source of value.sources) this.materials.source(run.taskId, source, false)
                if (position === 1) this.presentation.register(run.taskId, run.id, [], units.title, true)
                this.presentation.appendUnit({ taskId: run.taskId, documentId: run.id, valid: eligible }, position, heading, value.blocks)
                const earlier = position > 1 ? this.presentation.sourceRefs(run.taskId, run.id) : []
                const ref = this.record(run.taskId, 'harness.answer', { text: '学习材料已发布。',
                  delivery: 'learning-material', fragment_id: run.id, request_id: run.requestId, run_id: run.id, reply_to: run.inputRecordId, model_config_id: config })
                this.presentation.release({ task: run.taskId, document: run.id, request: run.requestId, title: units.title, receipt: ref, object: guidance?.object_id,
                  published: position, required: units.units.length, sources: [...new Map([...earlier, ...value.sources].map(source => [source.key, source])).values()] })
                this.db.prepare('DELETE FROM learning_material_prepared WHERE task_id=? AND document_id=? AND unit=?').run(run.taskId, run.id, position)
                return { ref, version: position }
              })
              published++
            }
            return { unit, accepted: true, published }
          }).immediate(),
        })
        if (workspaceAgent && canWriteMaterials && !delegated) tools.push(...workspacePageTools({
          db: this.db, kernel: this.kernel, run, work, host: this.publicationHost,
          sourceRefs: () => evidence(authorizedTranscript(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [], tools)),
          checkSources: sources => { for (const source of sources) this.materials.source(run.taskId, source, false) },
          availableResource: id => workMaterials().includes(id) && this.materials.available(run.taskId, id),
        }))
        if (prep?.purpose === 'representation' && !target?.restricted) tools.push({
          definition: { type: 'function', function: { name: 'prepare_learning_representation', description: 'Register an alternative representation for this object, including accessible fallbacks. Call once, then provide a brief standalone text version.',
            parameters: { type: 'object', additionalProperties: false, required: ['blocks'], properties: { blocks: learningPresentationSchema } } } },
          run: (args, _signal, scope) => this.db.transaction(() => {
            scope.valid()
            this.guidance.assertCurrent(run.taskId, prep.object_id)
            this.kernel.bind(run, 'learning-representation', () => ({ operation: scope.operationKey, ref: this.presentation.register(run.taskId, `${prep.candidate_id}:presentation`, blockCandidates(args.blocks, undefined, { tool: 'prepare_learning_representation', path: '/blocks' })) }))
            return { registered: true }
          }).immediate(),
          reconcile: key => this.kernel.binding<{ operation: string }>(run, 'learning-representation')?.operation === key
            ? { confirmed: true, result: { registered: true } } : { confirmed: false },
        })
        const feedback = feedbackBinding && !materialBinding ? formalLearningAnswer(this.db, run.taskId, feedbackBinding) : undefined
        const materialFeedback = materialBinding && this.practice.input(run.taskId, materialBinding)
        if (!workspaceAgent && feedbackBinding && !feedback && !materialFeedback) { parkLearningFeedback(this.kernel, run, work, feedbackBinding); return null }
        let detailedCustomTool: HarnessTool['definition'] | undefined
        if (publication) {
          const baseline = this.capturePublicationBaseline(run)
          const inputs = [...tools]
          const publicationTools = learningPageTools({ db: this.db, kernel: this.kernel, run, work, plan: publication, baseline, host: this.publicationHost,
            materialKey: materials.keyFor,
            sourceRefs: () => readEvidence(authorizedTranscript(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [], inputs), run.taskId, this.materials),
            onPublished: (attemptId, eligible) => {
              if (publication.summary || this.kernel.delivery(run, tutoringReplySlot)) return
              const pages = publication.pages.map(page => this.kernel.delivery(run, page.slot))
              if (pages.some(page => !page)) return
              const chinese = /\p{Script=Han}/u.test(input.text)
              const text = publication.pages.every(page => page.kind === 'exercise')
                ? chinese ? '练习已发布。请在练习页填写并提交。' : 'The exercise is ready. Enter and submit your answer on the exercise page.'
                : chinese ? '讲义已发布。请在内容区查看。' : 'The study material is published and ready to view.'
              const candidate = this.kernel.candidate(run, work, tutoringReplySlot, attemptId, { text }, eligible)
              this.kernel.confirm<{ text: string }>(run, work, candidate, eligible, value => ({ version: 1, ref: this.record(run.taskId, 'harness.answer', {
                text: value.text, published_pages: pages.map(page => ({ slot: page!.slot, history_id: page!.businessRef, view_revision: page!.businessVersion })),
                delivery: 'learning-artifact',
                request_id: run.requestId, run_id: run.id, reply_to: run.inputRecordId, model_config_id: config,
              }) }))
            } })
          tools.push(...publicationTools.tools)
          detailedCustomTool = publicationTools.detailedCustomTool
        }
        const deliveryData: ChatMessage | undefined = Object.keys(deliveryContext).length
          ? { role: 'user', content: JSON.stringify({ delivery_context: deliveryContext }) } : undefined
        let planningTools: string[] | undefined
        if (planning) {
          // A small context can still choose the next stage without the cost of
          // every evidence schema. The successor dialogue keeps these tools.
          let offered = tools.map(tool => tool.definition)
          if (planning && !context!.fitsProtected(offered, deliveryData)) {
            const index = tools.findIndex(tool => tool.definition.function.name === learningDirectReply)
            if (index >= 0) {
              const tool = tools[index]!, { function: fn } = tool.definition, schema = fn.parameters as { properties: Record<string, unknown> }
              const { blocks, ...properties } = schema.properties
              const keepPractice = blocks && input.learning_workspace?.delivery === 'material'
              tools[index] = { ...tool, definition: { ...tool.definition, function: { ...fn, parameters: { ...schema,
                properties: { ...properties, ...(keepPractice ? { blocks: compactLearningPresentationSchema } : {}) } } } } }
              offered = tools.map(tool => tool.definition)
            }
          }
          for (const optional of ['replace_learning_block', 'inspect_learning_fragment', 'read_request_material', 'content_read', 'list_request_materials', 'recall_learning_history']) {
            if (context!.fitsProtected(offered, deliveryData)) break
            offered = offered.filter(tool => tool.function.name !== optional)
          }
          if (offered.length !== tools.length) planningTools = offered.map(tool => tool.function.name)
        }
        return { context, work, tools, savedCheckpoint, publication, feedback, materialFeedback, planning, workspaceAgent, delegated, registration, deliveryData, deliveryContext, instructions, edit, units, publishReply, planningTools, detailedCustomTool, evidence, evidenceExcerpts, terminalReply, validateReplySources, unresolvedMainReply,
          currentDeliveryData, attemptData, workspaceDialogue, typedDialogue: workspaceDialogue && saved.learning_workspace?.delivery === 'material' && !!(focus || clarification),
          selectSource: (item?: GuidanceEvidence) => { selectedSource = item } }
      }).immediate()
      if (!execution) { lease.release(); return run.id }
      const { context, work, tools: activeTools, savedCheckpoint, publication, feedback, materialFeedback, planning, workspaceAgent, delegated, registration, deliveryData, currentDeliveryData, attemptData, deliveryContext, instructions, edit, units, publishReply, planningTools, detailedCustomTool, evidence, evidenceExcerpts, workspaceDialogue, typedDialogue, selectSource, terminalReply, validateReplySources, unresolvedMainReply } = execution
      let resultAttempt: Awaited<ReturnType<SegmentLedger['acquire']>> | undefined
      const guard = () => { controller.signal.throwIfAborted(); this.kernel.guard(run, work); if (prep) this.guidance.target(run.taskId, prep); if (materialBinding) this.practice.read(run.taskId, materialBinding.material_question) }
      const pagesConfirmed = () => !!publication && publication.pages.every(page => !!this.kernel.delivery(run, page.slot))
      const account = (model: ModelLease, valid: () => void) => {
        model.lane = work.lane
        model.parallelChannel = workspaceAgent
        model.accounting = event => {
          if (['reserved', 'dispatched'].includes(event.phase)) valid()
          if (this.db.open && this.kernel.byRequest(run.taskId, run.requestId)) this.record(run.taskId, 'model.request.accounting', { ...event, run_id: run.id })
        }
      }
      account(lease, guard)
      const modelWork = async () => {
      if (terminalReply && this.kernel.terminalDelivery(run, work)?.pending)
        return { outcome: { state: 'completed' as const, text: undefined }, sharedEvidence: [] }
      let boundData: ChatMessage | undefined
      let sharedEvidence: GuidanceEvidence[] = []
      if (target && !delegated) {
        sharedEvidence = prep && !target.restricted ? this.guidance.evidence(run.taskId, prep.object_id) : []
        const cached = sharedEvidence.find(item => item.ref.key === target.source?.key)
        const source = cached ?? (target.source && (!target.restricted || !prep) && await this.guidance.openPosition(run.taskId, target.source).then(source => ({ ref: target.source!, text: source.text })).catch(() => undefined))
        if (source && !cached) sharedEvidence.push(source)
        if (target.material && prep?.purpose === 'source') for (const ref of target.material.refs) {
          const value = await this.guidance.openPosition(run.taskId, ref).catch(() => undefined)
          if (value) sharedEvidence.push({ ref, text: value.text })
        }
        selectSource(source || undefined)
        boundData = { role: 'user', content: JSON.stringify(guidance?.attempt === 'transfer' ? { transfer_question: guidance.transfer_question, chosen_method: guidance.method,
          actual_help: this.continuity.attemptByRequest(run.taskId, run.requestId)?.help ?? [] } : { learning_target: target.target, original_goal: target.row.goal,
          ...(target.question && (!target.restricted || prep && prep.purpose !== 'hint') ? { question: target.question } : {}),
          ...(target.material ? { paragraph: target.material.text } : {}),
          ...(source ? { selected_evidence: source.text, citation: '[[S0.1]]' } : target.source ? { selected_evidence: null } : {}),
          ...(prep && sharedEvidence.some(item => item !== source) ? { shared_evidence: sharedEvidence.filter(item => item !== source).map(item => ({ text: item.text, citation: `[[${item.ref.key}]]` })) } : {}),
          ...(guidance?.attempt ? { chosen_method: guidance.method, actual_help: this.continuity.attemptByRequest(run.taskId, run.requestId)?.help ?? [] } : {}),
          ...(deliveryData ? { delivery_context: deliveryContext } : {}) }) }
      }
      return runModelWork([], activeTools, {
        deliveryComplete: workspaceAgent ? (round, needsAttention) => !needsAttention && (round === undefined
          ? this.kernel.binding<boolean>(run, `explicit-finish:${work.id}`) === true
          : this.kernel.binding<boolean>(run, `explicit-finish:${work.id}:${round}`) === true) : () => planning ? !!this.kernel.binding<LearningRoute>(run, learningRouteKey)
          : units ? !this.kernel.missing(run).length
          : feedbackBinding ? !!this.kernel.delivery(run, 'practice-feedback') : edit?.material || workspaceDialogue ? !!this.kernel.delivery(run, tutoringReplySlot) : !publication?.summary && pagesConfirmed(),
        retainToolPreamble: !planning && !publication && !edit,
        singletonTools: planning ? [learningPlanTool, learningDirectReply, materialPlanTool, 'use_learning_help', 'open_material_help', 'replace_learning_block']
          : edit?.material ? ['content_submit', learningDirectReply] : workspaceDialogue ? [learningDirectReply] : undefined,
        allowedToolNames: () => workspaceAgent ? undefined : planning ? planningTools : pagesConfirmed() ? publication?.summary ? [publishedPageReader] : []
          : publication ? activeTools.map(tool => tool.definition.function.name).filter(name =>
            name !== publishedPageReader || publication.pages.some(page => this.kernel.delivery(run, page.slot))) : undefined,
        unavailableToolCorrection: () => publication?.summary && pagesConfirmed()
          ? 'The publication stage has ended. Return the requested summary in text; do not publish again.'
          : publication?.custom_bundle !== undefined ? `Use ${learningPublicationTool(publication)} for the remaining pages.` : undefined,
        acceptText: text => {
          if (workspaceAgent) return { text }
          if (planning) return { code: 'LEARNING_DELIVERY_PLAN_REQUIRED', correction: `Call ${learningDirectReply} for a standalone answer, or ${learningPlanTool} to choose the delivery. Never draft pages here.` }
          if (typedDialogue) return { code: 'LEARNING_DELIVERY_PLAN_REQUIRED', correction: 'Use deliver_learning_reply and specify sidebar, clarification, or new_material.' }
          if (units && this.kernel.missing(run).length) return { code: 'LEARNING_PUBLICATION_TOOL_REQUIRED', correction: `Publish the remaining units with ${materialUnitTool}; do not return draft material as text.` }
          const edits = contentOutcomes(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [])
          if (edits.some(({ state }) => ['registered', 'awaiting_approval', 'committing', 'unknown'].includes(state))) return { blocked: 'HARNESS_OPERATION_UNKNOWN' }
          if (edit && !edits.some(({ state }) => state === 'committed')) {
            const rejection = edits.find(({ code }) => code && ['APPROVAL_INVALID', 'APPROVAL_DENIED', 'APPROVAL_EXPIRED', 'CONTENT_EDIT_CONFLICT', 'CONTENT_ACCESS_DENIED'].includes(code))
            if (rejection) return { blocked: edit.material ? rejection.code! : 'LEARNING_EDIT_RECEIPT_REQUIRED' }
            return { code: 'LEARNING_EDIT_RECEIPT_REQUIRED', correction: edit.material
              ? 'No edit was committed. Use content_submit to make the change, or deliver_learning_reply with clarification if a decision is needed.'
              : 'No edit was committed. Use the authorized edit tool, or check the previous operation if it is pending.' }
          }
          if (publication && !pagesConfirmed()) return { code: 'LEARNING_PUBLICATION_TOOL_REQUIRED',
            correction: `Some required pages still lack a publication receipt. Submit their body through ${learningPublicationTool(publication)} using the required slots; do not send the page body as chat text.` }
          return { text }
        },
        acceptEmptyFinish: hasToolCalls => workspaceAgent && (!terminalReply || hasToolCalls),
        stageTerminalText: terminalReply ? text => {
          if (unresolvedMainReply()) return
          const attempt = resultAttempt
          if (!attempt) throw new ContractError('HARNESS_LEASE_EXPIRED', 'The final reply has no completed model attempt')
          const history = authorizedTranscript(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [], activeTools)
          this.kernel.bindTerminalDelivery(run, work, tutoringReplySlot)
          this.kernel.stageTerminalDelivery(run, work, attempt.id, { ...declaredAnswerEvidence(text, evidence(history)), contentSources: structuredEvidence(history) },
            () => this.segments.authorizeResult(run, work, attempt))
        } : undefined,
        complete: async (messages, tools, signal) => {
          const history = authorizedTranscript(messages, activeTools)
          const inputContext = workspaceAgent && feedbackBinding && !delegated ? { role: 'user' as const, content: JSON.stringify(attemptData()) } : boundData ?? (workspaceAgent ? currentDeliveryData() : deliveryData)
          if (publication?.summary && pagesConfirmed()) {
            const sources = readEvidence(history, run.taskId, this.materials)
            const published = publishedLearningContext(this.db, this.kernel, run, publication, this.publicationHost, sources)!
            messages = publishedSummaryMessages(instructions, published, history, publication.summary.points, draft => capacityPlan(lease.config, draft, tools).fits)
          } else {
            const published = publication && publishedLearningContext(this.db, this.kernel, run, publication, this.publicationHost)
            messages = !workspaceAgent && materialFeedback ? materialPracticeMessages(materialFeedback, input.text, (materialFeedback.attempt.answer_id ? this.continuity.formalById(run.taskId, materialFeedback.attempt.answer_id) : this.continuity.attemptByRequest(run.taskId, run.requestId))?.help.map(item => item.purpose))
              : !workspaceAgent && feedback ? practiceMessages(feedback, this.publicationHost.read(feedback.bundle_resource_id), input.text, this.continuity.formalById(run.taskId, feedback.id)?.help)
              : context!.messages(publication ? projectPublicationTranscript(history) : history, tools, published ? { role: 'user', content: JSON.stringify(published) } : inputContext)
          }
          const detailedTool = detailedCustomTool
          if (detailedTool && tools?.some(tool => tool.function.name === detailedTool.function.name)) {
            const detailed = tools.map(tool => tool.function.name === detailedTool.function.name ? detailedTool : tool)
            if (!capacityPlan(lease.config, messages, detailed).needsCompaction) tools = detailed
          }
          const send = async (messages: ChatMessage[]) => {
            const capacity = capacityPlan(lease.config, messages, tools)
            if (!workspaceAgent && !capacity.fits) throw rejectedContext(lease.config, messages, tools, 'main-input')
            const attempt = await this.segments.acquire(run, work, { resource: 'model', leaseMs: modelLeaseMs,
              estimatedInput: capacity.estimated_input, maxOutput: lease.config.max_output_tokens }, signal)
            const live = this.segments.keepAlive(run, work, attempt, modelLeaseMs, signal)
            try {
              const result = await this.models.request(lease, run.taskId, messages, tools, live.signal, planning || workspaceAgent || publication || edit || prep || materialBinding || target?.restricted ? undefined : text => {
                if (!live.signal.aborted && this.db.open)
                  this.previews.set(run.id, { taskId: run.taskId, text: text.slice(0, 800) })
              }, attempt.outputLimit,
                () => this.segments.dispatched(run, work, attempt), 'main', undefined, 'individual-receipts')
              const usage = result.usage && { input: result.usage.prompt_tokens, output: result.usage.completion_tokens }
              try { this.segments.qualify(run, work, attempt) }
              finally { if (this.db.open) this.segments.settle(attempt, usage) }
              resultAttempt = attempt
              return result
            } catch (error) {
              const usage = error instanceof ModelError ? error.usage : undefined
              if (this.db.open) this.segments.settle(attempt, usage && { input: usage.prompt_tokens, output: usage.completion_tokens })
              throw error
            } finally { live.close(); this.previews.delete(run.id) }
          }
          try { return await send(messages) }
          catch (error) {
            if (!workspaceAgent || !(error instanceof ModelError) || error.code !== 'MODEL_CONTEXT_LENGTH_EXCEEDED') throw error
            const reduced = context!.messages(history, tools, inputContext, true)
            if (JSON.stringify(reduced).length >= JSON.stringify(messages).length) throw error
            return send(reduced)
          }
        },
        guard,
        checkpoint: state => this.kernel.checkpoint(run, work, state),
        park: workspaceAgent ? round => this.kernel.parkOnInputs(run, work, round, key => this.inputReady(run.taskId, key))
          || this.kernel.parkOnWork(run, work, round) : undefined,
        prepare: (state, operationKey, tool, input, version, effect) => this.db.transaction(() => {
          this.kernel.prepareOperation(run, work, operationKey, tool, input, version, effect)
          this.kernel.checkpoint(run, work, state)
        }).immediate(),
        settle: (receipt, round, ordinal, state) => this.kernel.settleCall(run, work, receipt, round, ordinal, state),
        reconcile: (operationKey, tool) => this.kernel.reconcileOperation(run, work, operationKey, key => {
          const original = this.kernel.operation(run, work, key)
          if (original?.state === 'prepared') return { confirmed: false, notDispatched: true }
          if (original?.state === 'confirmed' && original.result && original.evidence?.state !== 'pending')
            return { confirmed: true, result: original.result.data }
          const reconcileContent = activeTools.find(candidate => candidate.definition.function.name === tool)?.reconcile
          if (reconcileContent) return reconcileContent(key, work.id)
          const publication = reconcileLearningPublication(this.db, run, tool, key)
          if (publication) return publication
          if (!workspaceAgent) return { confirmed: false }
          throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'The original tool has no confirmation proof')
        }),
        execute: async (tool, input, signal, operationKey, independent) => {
          const claim = { resource: 'tool' as const, leaseMs: tool.leaseMs ?? 30_000, estimatedInput: 0, maxOutput: 0, independentRead: independent }
          let attempt = await this.segments.acquire(run, work, claim, signal), waiting: WaitKey | undefined
          const scope: ToolScope = {
            operationKey, workId: work.id,
            get attemptId() { return attempt.id },
            valid: () => { signal.throwIfAborted(); this.segments.qualify(run, work, attempt) },
            waitingValid: () => { signal.throwIfAborted(); this.kernel.guard(run, work, !!waiting && this.kernel.waiting(work, waiting)) },
            review: async (model, messages, reviewSignal, onText, valid, onRequest) => {
              if (!waiting) throw new ContractError('HARNESS_APPROVAL_UNAVAILABLE', 'Approval review must belong to a waiting tool')
              const capacity = capacityPlan(model.config, messages)
              if (!capacity.fits) throw rejectedContext(model.config, messages, undefined, 'approval-input')
              const current = await this.segments.acquire(run, work, { resource: 'model', reviewing: true, leaseMs: modelLeaseMs,
                estimatedInput: capacity.estimated_input, maxOutput: model.config.max_output_tokens }, reviewSignal)
              const live = this.segments.keepAlive(run, work, current, modelLeaseMs, reviewSignal)
              account(model, valid)
              try {
                const result = await this.models.request(model, run.taskId, messages, undefined, live.signal, onText, current.outputLimit,
                  () => { valid(); this.segments.dispatched(run, work, current) }, 'approval', onRequest)
                try { this.segments.qualify(run, work, current) }
                finally { if (this.db.open) this.segments.settle(current, result.usage && { input: result.usage.prompt_tokens, output: result.usage.completion_tokens }) }
                valid()
                return result
              } catch (error) {
                const usage = error instanceof ModelError ? error.usage : undefined
                if (this.db.open) this.segments.settle(current, usage && { input: usage.prompt_tokens, output: usage.completion_tokens })
                throw error
              } finally { live.close() }
            },
            wait: async <T>(key: WaitKey, pending: () => Promise<T>) => {
              if (independent) throw new ContractError('HARNESS_WAIT_INVALID', 'This tool declaration does not allow an approval wait')
              scope.valid()
              this.kernel.park(run, work, key, () => { this.segments.settle(attempt) }); waiting = key
              try { return await pending() }
              finally {
                signal.throwIfAborted()
                this.kernel.closeWait(run, work, key); waiting = undefined
                attempt = await this.segments.acquire(run, work, claim, signal)
                this.segments.dispatched(run, work, attempt)
              }
            },
          }
          try {
            this.db.transaction(() => {
              scope.valid()
              authorizeTool(tool.definition.function.name, registeredTool(tool), input, 'invoke')
              this.segments.dispatched(run, work, attempt)
              this.kernel.dispatchOperation(run, work, operationKey)
            }).immediate()
            const result = await tool.run(input, signal, scope)
            scope.valid()
            return result
          } finally { if (this.db.open) this.segments.settle(attempt) }
        },
      }, controller.signal, workspaceAgent || units ? {} : { repetitions: 2 }, savedCheckpoint).then(outcome => ({ outcome, sharedEvidence }))
      }
      const done = modelWork().then(({ outcome, sharedEvidence }) => {
        if (outcome.state === 'waiting') return
        guard()
        this.db.transaction(() => {
          if (terminalReply && outcome.state === 'completed' && this.kernel.terminalDelivery(run, work)?.pending)
            this.kernel.confirmTerminalDelivery<ReplyBody>(run, work, guard, value => {
              validateReplySources(value.sources, value.contentSources)
              return publishReply(value, undefined, undefined, 'sidebar')
            })
          if (delegated && outcome.state === 'completed' && outcome.text) this.kernel.bind(run, `work-result:${work.id}`, () => ({ text: outcome.text, grants: registration?.grants ?? [] }))
          if (planning && outcome.state === 'completed') {
            const route = this.kernel.binding<LearningRoute>(run, learningRouteKey)!
            if (route.mode === 'blocked') this.kernel.finish(run, work, { state: 'blocked', reason: route.reason })
            else if (this.kernel.delivery(run, tutoringReplySlot)) this.kernel.finish(run, work, outcome)
            else this.kernel.queueNextWork(run, work, { key: 'delivery', kind: route.mode, lane: route.mode === 'publication' || route.mode === 'material' ? 'background' : 'foreground' })
            return
          }
          if (prep && !workspaceAgent) {
            if (outcome.state === 'completed' && outcome.text) {
              if (!resultAttempt) throw new ContractError('HARNESS_LEASE_EXPIRED', 'No model attempt can confirm optional help')
              this.segments.authorizeResult(run, work, resultAttempt)
              this.guidance.complete(run.taskId, run.requestId, prep, outcome.text, sharedEvidence.map(item => item.ref))
            }
            this.kernel.finish(run, work, outcome)
            return
          }
          const pagesPending = publication?.pages.some(page => this.kernel.missing(run).includes(page.slot)) ?? false
          if (!workspaceAgent && !units && outcome.state === 'completed' && outcome.text && !pagesPending && !this.kernel.delivery(run, feedbackBinding ? 'practice-feedback' : publication?.summary ? 'summary' : tutoringReplySlot)) {
            const attempt = resultAttempt
            if (!attempt) throw new ContractError('HARNESS_LEASE_EXPIRED', 'No model attempt can confirm the result')
            const eligible = (attemptId: string) => {
              if (attemptId !== attempt.id) throw new ContractError('HARNESS_LEASE_EXPIRED', 'The original candidate belongs to another attempt')
              this.segments.authorizeResult(run, work, attempt)
            }
            const transcript = authorizedTranscript(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [], activeTools)
            if (guidance && !target?.restricted) this.guidance.rememberEvidence(run.taskId, guidance.object_id, [...evidenceExcerpts(transcript).values()])
            const value = { ...answerEvidence(outcome.text, evidence(transcript)), contentSources: structuredEvidence(transcript) }
            const published = publication?.pages.map(page => this.kernel.delivery(run, page.slot))
            const candidate = this.kernel.candidate(run, work, feedbackBinding ? 'practice-feedback' : publication?.summary ? 'summary' : tutoringReplySlot, attempt.id, value, eligible)
            this.kernel.confirm<typeof value>(run, work, candidate, eligible, value => {
              if (materialBinding) return { ref: this.practice.commit(run, materialBinding, value.text), version: 1 }
              if (input.learning_workspace && !feedback && !publication && !edit) {
                const delivered = publishReply(value)
                if (guidance?.attempt) this.continuity.feedback(run.taskId, `attempt:${run.requestId}`, delivered.ref)
                return delivered
              }
              const record = () => this.record(run.taskId, 'harness.answer', {
                text: value.text, ...(value.sources.length ? { sources: value.sources } : {}), ...(value.contentSources.length ? { content_sources: value.contentSources } : {}), ...(published ? { published_pages: published.map(page => ({ slot: page!.slot, history_id: page!.businessRef, view_revision: page!.businessVersion })) } : {}),
                ...(feedback ? { feedback_for: { answer_id: feedback.id, view_history_id: feedback.view_history_id, view_revision: feedback.view_revision, form_id: feedback.form_id } } : {}),
                delivery: feedback ? 'learning-feedback' : 'learning-text', request_id: run.requestId, run_id: run.id, reply_to: run.inputRecordId, model_config_id: config,
              })
              const ref = feedback ? confirmLearningFeedback(this.db, run, feedback, record) : record()
              if (feedback || guidance?.attempt) this.continuity.feedback(run.taskId, feedback ? `formal:${feedback.id}` : `attempt:${run.requestId}`, ref)
              return { ref, version: 1 }
            })
          }
          const reason = outcome.state === 'blocked' && pagesPending && outcome.cause &&
            ['LEARNING_PAGE_SOURCE_SELECTION', 'LEARNING_PAGE_SOURCE_MISSING', 'LEARNING_SOURCE_UNAVAILABLE'].includes(outcome.cause) ? outcome.cause : undefined
          this.kernel.finish(run, work, reason ? { state: 'blocked', reason } : outcome)
        }).immediate()
      }).catch(error => {
        if (!this.db.open || controller.signal.aborted) return
        const current = this.kernel.byRequest(run.taskId, run.requestId)
        if (current?.state !== 'running') return
        const reason = error instanceof ContractError || error instanceof ModelError ? error.code : 'HARNESS_EXECUTION_FAILED'
        const message = error instanceof ContractError || error instanceof ModelError ? error.message : 'An unexpected host error ended this work.'
        this.kernel.finish(run, work, { state: 'failed', reason, message }, workspaceAgent && ['MODEL_CONTEXT_LENGTH_EXCEEDED', 'MODEL_OUTPUT_TOKEN_LIMIT'].includes(reason))
      }).finally(() => {
        this.active.delete(work.id); lease.release()
        if (this.db.open && this.kernel.work(run.taskId, run.id).some(item => item.id === work.id && ['completed', 'blocked', 'failed', 'cancelled'].includes(item.state)))
          this.workEnded?.(run, work.id)
        this.pump()
      }).then(() => run.id)
      this.active.set(work.id, { runId: run.id, taskId: run.taskId, lane: work.lane, controller, done })
      return done
    } catch (error) { lease.release(); throw error }
  }

  private materialTitle(task: string): string {
    return (this.db.prepare('SELECT title FROM tasks WHERE id=?').pluck().get(task) as string | undefined) ?? ''
  }

  private capturePublicationBaseline(run: HarnessRun): number {
    return this.kernel.bind(run, 'learning-publication-layout', () => (this.db.prepare('SELECT revision FROM surfaces WHERE task_id=?').get(run.taskId) as { revision: number }).revision)
  }

  private publicationInstructions(plan: LearningPublication, keyFor: (resourceId: string) => string | undefined): string {
    const practice = plan.pages.some(page => page.kind === 'exercise') ? ' Give each exercise a complete question and a blank answer form. If the learner wants to try first, withhold its specific solution across the whole delivery. Keep private submissions out of the export.' : ''
    const contract = { pages: plan.pages.map(({ resourceIds, ...page }) => ({ ...page, material_keys: resourceIds.map(id => {
      const key = keyFor(id)
      if (!key) throw new ContractError('HARNESS_INPUT_INVALID', 'A planned page refers to an unbound material')
      return key
    }) })), atomic: plan.atomic, ...(plan.summary ? { summary: plan.summary } : {}) }
    const materials = plan.pages.some(page => page.resourceIds.length) ? ' Read the relevant passages of each assigned source; cite them with the returned source keys.' : ''
    return `Bound publication plan: ${JSON.stringify(contract)}. Use ${learningPublicationTool(plan)}; keep each page’s chapters together.${materials}${practice}`
  }

  cancel(taskId: string, runId: string, reason: string): void {
    if (this.kernel.cancel(taskId, runId, reason)) {
      this.previews.delete(runId)
      for (const active of this.active.values()) if (active.runId === runId) active.controller.abort()
      this.workEnded?.(this.kernel.run(taskId, runId))
    }
  }

  pause(taskId: string, runId: string): void {
    this.kernel.pause(taskId, runId)
    this.previews.delete(runId)
    for (const active of this.active.values()) if (active.runId === runId) active.controller.abort()
  }

  approvalEvent(taskId: string, runId: string, actionId: string, outcome: string): void {
    const run = this.kernel.run(taskId, runId)
    const work = this.kernel.work(taskId, runId).find(current => current.state === 'waiting' && this.kernel.waiting(current, { kind: 'approval', subject: actionId }))
    if (work) this.kernel.receive(run, work, { kind: 'approval', subject: actionId }, { outcome })
  }

  cancelTask(taskId: string): void {
    const runs = this.db.prepare("SELECT id FROM harness_runs WHERE task_id=? AND engine='harness' AND state IN ('queued','running','waiting')").all(taskId) as { id: string }[]
    for (const run of runs) this.cancel(taskId, run.id, 'TASK_STOPPED')
  }

  close(): void {
    this.previews.clear()
    this.scheduledRuns.clear()
    for (const value of this.active.values()) value.controller.abort(new ContractError('HARNESS_HOST_INTERRUPTED', 'The host closed; continue the original work when it is reopened'))
  }

  openSource(task: string, ref: SourceRef) { return this.materials.open(task, ref) }

  pagePosition(task: string, id: string, version: string, page: number) { return this.materials.positionForPage(task, id, version, page) }

  exportCitation(task: string, ref: SourceRef) {
    const { source } = this.materials.source(task, ref, true)
    return { key: ref.key, label: source.display_name, page: ref.pdf?.page, start: ref.start_offset, end: ref.end_offset }
  }

}

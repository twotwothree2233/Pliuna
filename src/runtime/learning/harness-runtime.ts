import type Database from 'better-sqlite3'
import { ContractError } from '../../shared/validation'
import { HarnessKernel, type HarnessRun, type Lane, type WaitKey } from '../harness/kernel'
import { runModelWork, type HarnessTool, type ModelCheckpoint, type ToolScope } from '../harness/model-turn'
import { SegmentLedger } from '../harness/segments'
import { ModelError, type ChatMessage, type ToolCall } from '../model/adapter'
import { capacityPlan, rejectedContext } from '../model/capacity'
import type { ModelLease, ModelService } from '../model/service'
import { deliveryPlanningWork, learningContext, learningVariant, tutoringReplySlot } from './harness-variant'
import type { LearningMaterials } from './materials'
import type { SourceRef } from '../../shared/types'
import { learningDelivery, learningDirectReply, learningDirectReplyDefinition, learningPlanDefinition, learningPlanTool, learningPublication, learningRouteKey, previousLearningPublication, retryLearningPublication, validatePlanMode, type LearningEdit, type LearningEditTarget, type LearningPublication, type LearningRoute } from './publication-plan'
import { learningPublicationTool, learningPageTools, projectPublicationTranscript, publishedLearningContext, publishedPageReader, publishedSummaryMessages, reconcileLearningPublication, type LearningPublicationHost } from './publication'
import { confirmLearningFeedback, formalLearningAnswer, parkLearningFeedback, practiceMessages, type LearningFeedback } from './practice'
import type { BlockRef } from '../harness/structured-content'
import type { ConversationBinding } from '../runner/conversation'

type RecordEvent = (taskId: string, kind: string, payload: Record<string, unknown>) => string
type ExtraTools = (run: HarnessRun, attachments: readonly { id: string }[], stage: 'planning' | 'delivery', edit?: LearningEdit) => HarnessTool[]
const planRules = 'Choose delivery from the request and its conversation. Use deliver_learning_reply for chat or clarification. For a new artifact or a requested change, bind a plan first. Keep sections in one handout unless separate documents are wanted. If the learner requests a chat recap after publication, include summary in the plan; otherwise omit it. Artifact bodies belong in the publication tools.'
const editRules = 'Change only the bound blocks. Read their baselines and submit HTML via the edit tool. Report the outcome without repeating the edited body. Check content_status when uncertain.'
type PluginResult = { execution: string; delivery: string; error?: { code: string } }
type LearningConversationInput = { text: string; conversation: ConversationBinding }
type SavedLearningInput = LearningConversationInput & { learning_publication_retry?: LearningConversationInput; learning_feedback?: LearningFeedback }
const residentWork = { app: 32, task: 8, appForegroundReserve: 4, taskForegroundReserve: 2 }
const modelLeaseMs = 30_000 // Renewable liveness window, independent of the configured request deadline.
// Models sometimes copy only the inner citation key. Avoid consuming Markdown links or path segments.
const citation = /\[\[(S\d+\.\d+)\]\]|(?<!\[)\[(S\d+\.\d+)\](?![\]([:])|(?<![\w.[`/])(S\d+\.\d+)(?![\w\]`/:]|\.\w)/g

function authorizedTranscript(messages: readonly ChatMessage[], tools: readonly HarnessTool[]): ChatMessage[] {
  const definitions = new Map(tools.map(tool => [tool.definition.function.name, tool]))
  let callGroup = new Map<string, ToolCall>()
  return messages.map(message => {
    if (message.role === 'assistant') callGroup = new Map(message.tool_calls?.map(call => [call.id, call]))
    if (message.role !== 'tool') return message
    const call = callGroup.get(message.tool_call_id ?? ''), tool = call && definitions.get(call.function.name)
    if (!call) return message
    if (!tool && call.function.name.startsWith('content_')) return { ...message, content: JSON.stringify({ status: 'failed', code: 'CONTENT_ACCESS_DENIED' }) }
    if (!tool?.validateReplay) return message
    try {
      const result = JSON.parse(message.content ?? 'null')
      if (result?.status === 'ok') tool.validateReplay(JSON.parse(call.function.arguments), result.data)
      return message
    } catch {
      return { ...message, content: JSON.stringify({ status: 'failed', code: 'LEARNING_SOURCE_UNAVAILABLE', fields: [{ path: '/arguments', fix: 'Choose a currently available material or evidence.' }] }) }
    }
  })
}

function readEvidence(transcript: readonly ChatMessage[], task: string, materials: LearningMaterials) {
  const available = new Map<string, SourceRef>()
  let reads = new Set<string>()
  for (const item of transcript) {
    if (item.role === 'assistant') reads = new Set(item.tool_calls?.filter(call => call.function.name === 'read_request_material').map(call => call.id))
    if (item.role !== 'tool' || !item.content || !reads.has(item.tool_call_id ?? '')) continue
    const data = JSON.parse(item.content).data
    const ref = data?.source_ref as SourceRef | undefined
    if (!ref || !/^S\d+\.\d+$/.test(ref.key) || data.citation !== `[[${ref.key}]]`) continue
    try { materials.source(task, ref, false); available.set(ref.key, ref) } catch { /* A revoked reference cannot become part of a new reply. */ }
  }
  return available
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
export function usablePluginResult(result: PluginResult): PluginResult {
  if (result.execution === 'unknown') throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'The original plugin operation may have applied; await reconciliation')
  if (result.execution !== 'success' || result.delivery !== 'delivered') throw new ContractError(result.error?.code ?? 'HARNESS_PLUGIN_FAILED', 'The plugin returned no usable result')
  return result
}

export class LearningHarnessRuntime {
  readonly kernel: HarnessKernel
  readonly segments: SegmentLedger
  private readonly active = new Map<string, { taskId: string; lane: Lane; controller: AbortController; done: Promise<string> }>()
  private readonly previews = new Map<string, { taskId: string; text: string }>()

  constructor(private readonly db: Database.Database, private readonly models: ModelService, private readonly record: RecordEvent, private readonly extraTools: ExtraTools, private readonly bindEdit: (run: HarnessRun, target: LearningEditTarget) => LearningEdit, private readonly materials: LearningMaterials, private readonly publicationHost: LearningPublicationHost) {
    this.kernel = new HarnessKernel(db, [learningVariant])
    // Historical pilot budgets stay in the database for audit, not enforcement.
    this.segments = new SegmentLedger(db, this.kernel, Date.now, { enforceTokenBudget: false })
  }

  busy(task?: string): boolean {
    return task === undefined ? this.active.size > 0 : [...this.active.values()].some(value => value.taskId === task)
  }

  preview(runId: string): string | undefined { return this.previews.get(runId)?.text }
  previewVersion(taskId: string): unknown {
    return [...this.previews].filter(([, preview]) => preview.taskId === taskId).map(([id, preview]) => [id, preview.text])
  }

  canStart(taskId: string, runId: string): boolean {
    if (this.active.has(runId) || this.active.size >= residentWork.app) return false
    const active = [...this.active.values()], local = active.filter(run => run.taskId === taskId)
    if (local.length >= residentWork.task) return false
    const lane = this.kernel.work(taskId, runId).find(work => work.state === 'ready')?.lane
    if (lane === 'background' && (active.filter(run => run.lane === 'background').length >= residentWork.app - residentWork.appForegroundReserve
      || local.filter(run => run.lane === 'background').length >= residentWork.task - residentWork.taskForegroundReserve)) return false
    return !this.db.prepare(`SELECT 1 FROM runs WHERE task_id=@task AND state IN ('running','waiting')
      UNION ALL SELECT 1 FROM actions WHERE task_id=@task AND result='unknown' AND json_extract(source_json,'$.harness.run_id') IS NOT @run
        AND json_extract(source_json,'$.type') IS NOT 'learning.content'
      UNION ALL SELECT 1 FROM calls WHERE task_id=@task AND execution='unknown' AND json_extract(limits_json,'$.harness.run_id') IS NOT @run
      UNION ALL SELECT 1 FROM cleanup_jobs WHERE task_id=@task AND necessary=1 AND state!='done' LIMIT 1`).get({ task: taskId, run: runId })
  }

  start(run: HarnessRun, config: string, attachments: readonly { id: string }[]): Promise<string> | string {
    if (!this.canStart(run.taskId, run.id) || this.active.has(run.id)) return ''
    const lease = this.models.acquire(config, 'main'), controller = new AbortController()
    try {
      const row = this.db.prepare(`SELECT q.input_json AS input,r.payload_json AS message FROM requests q
        JOIN records r ON r.task_id=q.task_id AND r.id=? AND r.kind='message.user' WHERE q.task_id=? AND q.id=?`).get(run.inputRecordId, run.taskId, run.requestId) as { input: string; message: string } | undefined
      if (!row) throw new ContractError('HARNESS_INPUT_INVALID', 'Original request binding is unavailable')
      const input = JSON.parse(row.input) as SavedLearningInput, message = JSON.parse(row.message)
      if (message.request_id !== run.requestId || message.text !== input.text) throw new ContractError('HARNESS_INPUT_INVALID', 'Original request binding changed')
      const feedbackBinding: LearningFeedback | undefined = input.learning_feedback
      const execution = this.db.transaction(() => {
        const selection = this.kernel.bind(run, 'execution-configuration', () => ({ config: lease.config, revision: lease.revision, attachments: attachments.map(item => item.id) }))
        if (JSON.stringify(selection) !== JSON.stringify({ config: lease.config, revision: lease.revision, attachments: attachments.map(item => item.id) }))
          throw new ContractError('HARNESS_INPUT_INVALID', 'The accepted model configuration or material selection changed during recovery')
        const work = this.kernel.activate(run)
        const route = this.kernel.binding<LearningRoute>(run, learningRouteKey)
        const oldPublication = this.kernel.binding<LearningPublication | null>(run, 'learning-publication')
        const planning = !feedbackBinding && (work.key === deliveryPlanningWork || !route && oldPublication === undefined)
        const publication = planning ? undefined : route?.mode === 'publication' ? route.plan : oldPublication ?? undefined
        const previous = planning && previousLearningPublication(this.db, run, input.conversation)
        const original = !planning && route?.mode === 'publication' && route.originalRequestId ? this.db.prepare(`SELECT q.input_json, b.body_json
          FROM requests q JOIN harness_runs h ON h.task_id=q.task_id AND h.request_id=q.id
          JOIN harness_bindings b ON b.run_id=h.id AND b.binding_key='execution-configuration' WHERE q.task_id=? AND q.id=?`)
          .get(run.taskId, route.originalRequestId) as { input_json: string; body_json: string } | undefined : undefined
        if (!planning && route?.mode === 'publication' && route.originalRequestId && !original)
          throw new ContractError('HARNESS_INPUT_INVALID', 'The original publication inputs are unavailable')
        const saved = original ? JSON.parse(original.input_json) as SavedLearningInput : input
        const { text: instructions, conversation } = saved.learning_publication_retry ?? saved
        const selected = original ? (JSON.parse(original.body_json) as { attachments: string[] }).attachments : selection.attachments
        const authorized = [...selected, ...(conversation?.resource_ids ?? []), ...(publication?.pages.flatMap(page => page.resourceIds) ?? [])]
        const materials = this.materials.forRequest(run.taskId, authorized)
        const edit = route?.mode === 'edit' ? route.edit : undefined
        const extra = feedbackBinding ? [] : this.extraTools(run, selected.map(id => ({ id })), planning ? 'planning' : 'delivery', edit)
        const hasContent = extra.some(tool => tool.definition.function.name === 'content_read')
        const contentRules = hasContent
          ? planning ? 'When asked to change an existing handout, use content_find to locate its target blocks and choose edit. The edit stage reads the baselines and has the write tool. Ask only if the intended change or target is unclear.'
            : 'Use the relevant blocks of existing handouts and cite the heading and version read.' : ''
        const stageRules = planning ? planRules : publication ? this.publicationInstructions(publication, materials.keyFor)
          : edit ? `${editRules} Planned targets: ${JSON.stringify({ documentId: edit.documentId, version: edit.version, blockIds: edit.targets })}.` : ''
        const context = feedbackBinding ? undefined : learningContext(this.db, run.taskId, { text: planning ? input.text : instructions, conversation }, lease.config, [stageRules, contentRules].filter(Boolean).join('\n') || undefined)
        const tools = context ? [...materials.tools, ...context.tools, ...extra] : []
        let planningData: ChatMessage | undefined
        if (planning) {
          if (selection.attachments.length || previous) planningData = { role: 'user', content: JSON.stringify({ delivery_context: {
            attachments: materials.inventory(selection.attachments),
            ...(previous ? { previous_publication: { state: previous.state, is_immediate: previous.requestId === input.conversation.reply_to_request_id, page_count: previous.plan.pages.length, page_kinds: [...new Set(previous.plan.pages.map(page => page.kind))], atomic: previous.plan.atomic, summary: previous.plan.summary } } : {}),
          } }) }
          // Reads can resolve a question in this work. Effects and artifact bodies
          // still belong to separately bound delivery work.
          tools.push({
            definition: learningDirectReplyDefinition,
            reconcile: key => {
              const saved = this.kernel.binding<LearningRoute>(run, learningRouteKey)
              return saved?.operation === key && this.kernel.delivery(run, tutoringReplySlot) ? { confirmed: true, result: { mode: 'dialogue' } } : { confirmed: false }
            },
            run: (args, _signal, scope) => this.db.transaction(() => {
              scope.valid()
              if (this.kernel.binding<LearningRoute>(run, learningRouteKey) || !scope.attemptId)
                throw new ContractError('LEARNING_DELIVERY_PLAN_ALREADY_BOUND', 'Only a new, eligible request can deliver a direct reply.')
              this.kernel.bind<LearningRoute>(run, learningRouteKey, () => ({ operation: scope.operationKey, mode: 'dialogue' }))
              this.kernel.declareDelivery(run, work, learningDelivery())
              const transcript = authorizedTranscript(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [], tools)
              const reply = { ...answerEvidence(String(args.text), readEvidence(transcript, run.taskId, this.materials)), contentSources: structuredEvidence(transcript) }
              const candidate = this.kernel.candidate(run, work, tutoringReplySlot, scope.attemptId, reply, () => scope.valid())
              this.kernel.confirm<typeof reply>(run, work, candidate, () => scope.valid(), value => ({ version: 1, ref: this.record(run.taskId, 'harness.answer', {
                text: value.text, ...(value.sources.length ? { sources: value.sources } : {}), ...(value.contentSources.length ? { content_sources: value.contentSources } : {}),
                request_id: run.requestId, run_id: run.id, reply_to: run.inputRecordId, model_config_id: config,
              }) }))
              return { mode: 'dialogue' }
            }).immediate(),
          }, {
            definition: learningPlanDefinition(hasContent),
            reconcile: key => {
              const saved = this.kernel.binding<LearningRoute>(run, learningRouteKey)
              return saved?.operation === key ? { confirmed: true, result: { mode: saved.mode } } : { confirmed: false }
            },
            run: (args, _signal, scope) => this.db.transaction(() => {
              scope.valid()
              if (this.kernel.binding<LearningRoute>(run, learningRouteKey)) throw new ContractError('LEARNING_DELIVERY_PLAN_ALREADY_BOUND', 'The run already holds its validated delivery plan.')
              validatePlanMode(args)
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
                : args.mode === 'edit' ? { operation: scope.operationKey, mode: 'edit', edit: this.bindEdit(run, args.edit_target as LearningEditTarget) }
                : { operation: scope.operationKey, mode: 'dialogue' }
              this.kernel.bind(run, learningRouteKey, () => result)
              this.kernel.declareDelivery(run, work, learningDelivery(plan))
              if (plan) this.capturePublicationBaseline(run)
              return { mode: result.mode }
            }).immediate(),
          })
        } else this.kernel.declareDelivery(run, work, feedbackBinding ? [{ key: 'practice-feedback', required: true }] : learningDelivery(publication))
        const feedback = feedbackBinding && formalLearningAnswer(this.db, run.taskId, feedbackBinding)
        if (feedbackBinding && !feedback) { parkLearningFeedback(this.kernel, run, work, feedbackBinding); return null }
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
                request_id: run.requestId, run_id: run.id, reply_to: run.inputRecordId, model_config_id: config,
              }) }))
            } })
          tools.push(...publicationTools.tools)
          detailedCustomTool = publicationTools.detailedCustomTool
        }
        const savedCheckpoint = this.kernel.readCheckpoint<ModelCheckpoint>(run, work)
        let planningTools: string[] | undefined
        if (planning) {
          // A small context can still choose the next stage without the cost of
          // every evidence schema. The successor dialogue keeps these tools.
          let offered = tools.map(tool => tool.definition)
          for (const optional of ['read_request_material', 'content_read', 'list_request_materials', 'recall_learning_history']) {
            if (context!.fitsProtected(offered, planningData)) break
            offered = offered.filter(tool => tool.function.name !== optional)
          }
          if (offered.length !== tools.length) planningTools = offered.map(tool => tool.function.name)
        }
        return { context, work, tools, savedCheckpoint, publication, feedback, planning, planningData, instructions, edit, planningTools, detailedCustomTool }
      }).immediate()
      if (!execution) { lease.release(); return run.id }
      const { context, work, tools: activeTools, savedCheckpoint, publication, feedback, planning, planningData, instructions, edit, planningTools, detailedCustomTool } = execution
      let resultAttempt: Awaited<ReturnType<SegmentLedger['acquire']>> | undefined
      const guard = () => { controller.signal.throwIfAborted(); this.kernel.guard(run, work) }
      const pagesConfirmed = () => !!publication && publication.pages.every(page => !!this.kernel.delivery(run, page.slot))
      const account = (model: ModelLease, valid: () => void) => {
        model.lane = work.lane
        model.accounting = event => {
          if (['reserved', 'dispatched'].includes(event.phase)) valid()
          if (this.db.open && this.kernel.byRequest(run.taskId, run.requestId)) this.record(run.taskId, 'model.request.accounting', { ...event, run_id: run.id })
        }
      }
      account(lease, guard)
      const done = runModelWork([], activeTools, {
        deliveryComplete: () => planning ? !!this.kernel.binding<LearningRoute>(run, learningRouteKey) : !publication?.summary && pagesConfirmed(),
        retainToolPreamble: !planning && !publication && !edit,
        singletonTools: planning ? [learningPlanTool, learningDirectReply] : undefined,
        allowedToolNames: () => planning ? planningTools : pagesConfirmed() ? publication?.summary ? [publishedPageReader] : []
          : publication ? activeTools.map(tool => tool.definition.function.name).filter(name =>
            name !== publishedPageReader || publication.pages.some(page => this.kernel.delivery(run, page.slot))) : undefined,
        unavailableToolCorrection: () => publication?.summary && pagesConfirmed()
          ? 'The publication stage has ended. Return the requested summary in text; do not publish again.'
          : publication?.custom_bundle !== undefined ? `Use ${learningPublicationTool(publication)} for the remaining pages.` : undefined,
        acceptText: text => {
          if (planning) return { code: 'LEARNING_DELIVERY_PLAN_REQUIRED', correction: `Call ${learningDirectReply} for a standalone answer, or ${learningPlanTool} to choose the delivery. Never draft pages here.` }
          const edits = contentOutcomes(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [])
          if (edits.some(({ state }) => ['registered', 'awaiting_approval', 'committing', 'unknown'].includes(state))) return { blocked: 'HARNESS_OPERATION_UNKNOWN' }
          if (edit && !edits.some(({ state }) => state === 'committed')) {
            if (edits.some(({ code }) => code && ['APPROVAL_INVALID', 'APPROVAL_DENIED', 'APPROVAL_EXPIRED'].includes(code))) return { blocked: 'LEARNING_EDIT_RECEIPT_REQUIRED' }
            return { code: 'LEARNING_EDIT_RECEIPT_REQUIRED', correction: 'No edit was committed. Use the authorized edit tool, or check the previous operation if it is pending.' }
          }
          if (publication && !pagesConfirmed()) return { code: 'LEARNING_PUBLICATION_TOOL_REQUIRED',
            correction: `Some required pages still lack a publication receipt. Submit their body through ${learningPublicationTool(publication)} using the required slots; do not send the page body as chat text.` }
          return { text }
        },
        complete: async (messages, tools, signal) => {
          const history = authorizedTranscript(messages, activeTools)
          if (publication?.summary && pagesConfirmed()) {
            const sources = readEvidence(history, run.taskId, this.materials)
            const published = publishedLearningContext(this.db, this.kernel, run, publication, this.publicationHost, sources)!
            messages = publishedSummaryMessages(instructions, published, history, publication.summary.points, draft => capacityPlan(lease.config, draft, tools).fits)
          } else {
            const published = publication && publishedLearningContext(this.db, this.kernel, run, publication, this.publicationHost)
            messages = feedback ? practiceMessages(feedback, this.publicationHost.read(feedback.bundle_resource_id), input.text)
              : context!.messages(publication ? projectPublicationTranscript(history) : history, tools, published ? { role: 'user', content: JSON.stringify(published) } : planningData)
          }
          if (detailedCustomTool && tools?.some(tool => tool.function.name === detailedCustomTool.function.name)) {
            const detailed = tools.map(tool => tool.function.name === detailedCustomTool.function.name ? detailedCustomTool : tool)
            if (!capacityPlan(lease.config, messages, detailed).needsCompaction) tools = detailed
          }
          const capacity = capacityPlan(lease.config, messages, tools)
          if (!capacity.fits) throw rejectedContext(lease.config, messages, tools, 'main-input')
          const attempt = await this.segments.acquire(run, work, { resource: 'model', leaseMs: modelLeaseMs,
            estimatedInput: capacity.estimated_input, maxOutput: lease.config.max_output_tokens }, signal)
          const live = this.segments.keepAlive(run, work, attempt, modelLeaseMs, signal)
          try {
            const result = await this.models.request(lease, run.taskId, messages, tools, live.signal, planning || publication || edit ? undefined : text => {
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
        },
        guard,
        checkpoint: state => this.kernel.checkpoint(run, work, state),
        prepare: (state, operationKey, tool) => this.db.transaction(() => {
          this.kernel.prepareOperation(run, work, operationKey, tool)
          this.kernel.checkpoint(run, work, state)
        }).immediate(),
        settle: (receipt, round, ordinal, state) => this.kernel.settleCall(run, work, receipt, round, ordinal, state),
        reconcile: (operationKey, tool) => this.kernel.reconcileOperation(run, work, operationKey, key => {
          const reconcileContent = activeTools.find(candidate => candidate.definition.function.name === tool)?.reconcile
          if (reconcileContent) return reconcileContent(key)
          const publication = reconcileLearningPublication(this.db, run, tool, key)
          if (publication) return publication
          const row = this.db.prepare(`SELECT execution,dispatch,result_json FROM calls WHERE task_id=?
            AND json_extract(limits_json,'$.harness.run_id')=? AND json_extract(limits_json,'$.harness.operation_key')=?`).get(run.taskId, run.id, key) as { execution: string; dispatch: string; result_json: string | null } | undefined
          if (!row) return { confirmed: false }
          if (row.result_json) return { confirmed: true, result: usablePluginResult(JSON.parse(row.result_json)) }
          if (row.dispatch === 'not_sent') throw new ContractError('HARNESS_APPROVAL_INTERRUPTED', 'The previous invocation was never sent. No previous approval can be reused.')
          throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'The original plugin operation may have applied; await reconciliation')
        }),
        execute: async (tool, input, signal, operationKey) => {
          const claim = { resource: 'tool' as const, leaseMs: tool.leaseMs ?? 30_000, estimatedInput: 0, maxOutput: 0 }
          let attempt = await this.segments.acquire(run, work, claim, signal), waiting: WaitKey | undefined
          const scope: ToolScope = {
            operationKey,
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
            this.segments.dispatched(run, work, attempt)
            const result = await tool.run(input, signal, scope)
            scope.valid()
            return result
          } finally { if (this.db.open) this.segments.settle(attempt) }
        },
      }, controller.signal, { repetitions: 2 }, savedCheckpoint).then(outcome => {
        guard()
        this.db.transaction(() => {
          if (planning && outcome.state === 'completed') {
            const route = this.kernel.binding<LearningRoute>(run, learningRouteKey)!
            if (route.mode === 'blocked') this.kernel.finish(run, work, { state: 'blocked', reason: route.reason })
            else if (this.kernel.delivery(run, tutoringReplySlot)) this.kernel.finish(run, work, outcome)
            else this.kernel.queueNextWork(run, work, { key: 'delivery', kind: route.mode, lane: route.mode === 'publication' ? 'background' : 'foreground' })
            return
          }
          const pagesPending = publication?.pages.some(page => this.kernel.missing(run).includes(page.slot)) ?? false
          if (outcome.state === 'completed' && outcome.text && !pagesPending && !this.kernel.delivery(run, feedback ? 'practice-feedback' : publication?.summary ? 'summary' : tutoringReplySlot)) {
            const attempt = resultAttempt
            if (!attempt) throw new ContractError('HARNESS_LEASE_EXPIRED', 'No model attempt can confirm the result')
            const eligible = (attemptId: string) => {
              if (attemptId !== attempt.id) throw new ContractError('HARNESS_LEASE_EXPIRED', 'The original candidate belongs to another attempt')
              this.segments.authorizeResult(run, work, attempt)
            }
            const transcript = authorizedTranscript(this.kernel.readCheckpoint<ModelCheckpoint>(run, work)?.history ?? [], activeTools)
            const value = { ...answerEvidence(outcome.text, readEvidence(transcript, run.taskId, this.materials)), contentSources: structuredEvidence(transcript) }
            const published = publication?.pages.map(page => this.kernel.delivery(run, page.slot))
            const candidate = this.kernel.candidate(run, work, feedback ? 'practice-feedback' : publication?.summary ? 'summary' : tutoringReplySlot, attempt.id, value, eligible)
            this.kernel.confirm<typeof value>(run, work, candidate, eligible, value => {
              const record = () => this.record(run.taskId, 'harness.answer', {
                text: value.text, ...(value.sources.length ? { sources: value.sources } : {}), ...(value.contentSources.length ? { content_sources: value.contentSources } : {}), ...(published ? { published_pages: published.map(page => ({ slot: page!.slot, history_id: page!.businessRef, view_revision: page!.businessVersion })) } : {}),
                ...(feedback ? { feedback_for: { answer_id: feedback.id, view_history_id: feedback.view_history_id, view_revision: feedback.view_revision, form_id: feedback.form_id } } : {}),
                request_id: run.requestId, run_id: run.id, reply_to: run.inputRecordId, model_config_id: config,
              })
              return { ref: feedback ? confirmLearningFeedback(this.db, run, feedback, record) : record(), version: 1 }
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
        this.kernel.finish(run, work, { state: 'failed', reason })
      }).finally(() => { this.active.delete(run.id); lease.release() }).then(() => run.id)
      this.active.set(run.id, { taskId: run.taskId, lane: work.lane, controller, done })
      return done
    } catch (error) { lease.release(); throw error }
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
    if (this.kernel.cancel(taskId, runId, reason)) { this.previews.delete(runId); this.active.get(runId)?.controller.abort() }
  }

  pause(taskId: string, runId: string): void {
    this.kernel.pause(taskId, runId)
    this.previews.delete(runId)
    this.active.get(runId)?.controller.abort()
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
    for (const value of this.active.values()) value.controller.abort(new ContractError('HARNESS_HOST_INTERRUPTED', 'The host closed; continue the original work when it is reopened'))
  }

  openSource(task: string, ref: SourceRef) { return this.materials.open(task, ref) }

  exportCitation(task: string, ref: SourceRef) {
    const { source } = this.materials.source(task, ref, true)
    return { key: ref.key, label: source.display_name, page: ref.pdf?.page, start: ref.start_offset, end: ref.end_offset }
  }

}

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Bundle } from '../../shared/contracts.generated'
import { ContractError } from '../../shared/validation'
import { checkPersonalBindings } from '../views/bundle-source'
import { ExportChecks, captureCheck, type CheckRunner } from './check'
import type { ExportControl, ExportAnswerBinding, ExportJob, ExportSelectionBindings } from './control'
import { generateExport, type ExportGeneration, type ExportInput, type ExportRunner } from './generation'
import { currentLearningRunSql, currentWorkspacePageSql, learningPageReceiptBindingSql } from '../learning/harness-identity'
import type { ExportMaterialBinding } from '../learning/material-export'
import { exportLearningFeedback, listFormFeedback } from '../learning/practice'
import type { ObjectQueries } from '../workspace/queries'
import type { ExportIssue } from './static-document'
import { json, fail, type RuntimeSession, type Row } from '../session'
import type { ResourceDescriptor } from '../storage/resources'

type SelectedExportAnswer = { binding: ExportAnswerBinding; input: ExportInput['answers'][number]; originalView?: { id: string; revision: number; history_id: string } }

interface ExportHost {
  bundle(resourceId: string): Bundle
  visibleViewOrder(task: string, surface: string, stored: string[]): string[]
  exportAnswers: ObjectQueries['exportAnswers']
}

function checkedResources(resources: Map<string, ResourceDescriptor>): ResourceDescriptor[] {
  const entries = [...resources.values()]
  if (entries.reduce((bytes, resource) => bytes + resource.byte_length, 0) > 8 * 1024 * 1024) fail('EXPORT_RESOURCE_SIZE_LIMIT', 'Selected immutable resources exceed the enabled 8 MiB source limit; reduce the selection')
  return entries
}

export class ExportDispatcher {
  private exportReaders = new Map<string, { generation: ExportGeneration; cancelling: boolean }>()
  private exportChecks: ExportChecks

  constructor(
    private readonly session: Pick<RuntimeSession, 'db' | 'epoch' | 'closed' | 'root' | 'journal' | 'recovery' | 'learningHarness' | 'one' | 'task'>,
    private readonly host: ExportHost,
    private readonly control: ExportControl,
    checkRunner: CheckRunner,
    private readonly exportRunner?: ExportRunner
  ) {
    this.exportChecks = new ExportChecks(checkRunner)
  }

  stopChecks(task?: string): void {
    void this.exportChecks.stop(task).catch(() => {})
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.exportReaders.keys()].map(id => this.cancelExport(id)))
    await this.exportChecks.stop()
  }

  assertReadersClosed(): void {
    if (this.exportReaders.size) fail('EXPORT_GENERATION_ACTIVE', 'Wait for shutdown before closing an active export reader')
  }

  cancelTask(task: string): Promise<void> | undefined {
    const active = [...this.exportReaders.keys()].filter(id => this.control.get(id).task_id === task)
    if (active.length) return Promise.all(active.map(id => this.cancelExport(id))).then(() => {})
    this.control.cancelTask(task)
  }

  private cancelExport(id: string): void | Promise<void> {
    const reader = this.exportReaders.get(id)
    if (reader) { reader.cancelling = true; return reader.generation.stop().then(() => { this.exportReaders.delete(id); this.control.cancel(id) }) }
    this.control.cancel(id)
  }
  private collectExportResources(task: string, history: string, bundleId: string, resources: Map<string, ResourceDescriptor>): string[] {
    const frozen = JSON.parse(this.session.one('SELECT evidence_snapshot_json FROM view_history WHERE id=? AND task_id=?', history, task).evidence_snapshot_json)
    if (frozen.resources !== undefined && !Array.isArray(frozen.resources)) fail('EXPORT_HISTORY_INVALID', 'Historical resource facts are invalid')
    for (const resource of [this.session.one('SELECT * FROM resources WHERE id=?', bundleId), ...(frozen.resources ?? [])]) {
      const current = this.session.one('SELECT r.* FROM resources r JOIN task_resources t ON t.resource_id=r.id WHERE t.task_id=? AND r.id=?', task, resource.id)
      if (json(current) !== json(resource)) fail('EXPORT_RESOURCE_CHANGED', 'Historical resource metadata changed')
      this.session.journal.assertResource(resource); resources.set(resource.id, resource)
    }
    return (frozen.resources ?? []).map((r: Row) => r.id)
  }
  private exportCitations(task: string, history: string): NonNullable<ExportInput['views'][number]['citations']> {
    const saved = JSON.parse(this.session.one('SELECT evidence_snapshot_json FROM view_history WHERE id=? AND task_id=?', history, task).evidence_snapshot_json)
    return (saved.learning_sources ?? []).map((ref: import('../../shared/types').SourceRef) => this.session.learningHarness.exportCitation(task, ref))
  }
  private learningPublicationPending(task: string, history: string): boolean {
    return !!this.session.db.prepare(`SELECT 1 FROM view_history h
      JOIN harness_delivery_receipts published ON ${learningPageReceiptBindingSql('published', 'h')}
      JOIN harness_runs r ON r.id=published.run_id AND r.task_id=h.task_id AND ${currentLearningRunSql('r')}
      JOIN harness_slots s ON s.run_id=r.id AND s.required=1
      LEFT JOIN harness_delivery_receipts confirmed ON confirmed.run_id=s.run_id AND confirmed.slot_key=s.slot_key
      WHERE h.task_id=? AND h.id=? AND confirmed.run_id IS NULL LIMIT 1`).get(task, history)
  }
  checkViewExport(task: string, view: Row): Row {
    const historical = view.view_id !== undefined
    const history = historical ? view : this.session.one('SELECT id FROM view_history WHERE task_id=? AND view_id=? AND view_revision=?', task, view.id, view.revision)
    const revision = historical ? view.view_revision : view.revision
    const resources = new Map<string, ResourceDescriptor>(), resourceIds = this.collectExportResources(task, history.id, view.bundle_resource_id, resources)
    const sources = checkedResources(resources)
    const bundle = this.host.bundle(view.bundle_resource_id)
    checkPersonalBindings(this.session.db, task, bundle)
    const diagnostics: ExportIssue[] = []
    const generated = generateExport({ root: this.session.root, title: this.session.task(task).title, resources: sources, views: [{ bundle_id: view.bundle_resource_id, resource_ids: resourceIds, fragment_ids: bundle.export.filter(f => f.category === 'learning').map(f => f.id), citations: this.exportCitations(task, history.id), publication_pending: this.learningPublicationPending(task, history.id) }], answers: [] }, issue => diagnostics.push(issue))
    return { id: view.id, revision, view_id: historical ? view.view_id : view.id, history_id: history.id, selection: 'default-learning-only', complete: generated.issues.length === 0, issues: diagnostics, issue_codes: generated.issues, excluded_personal_fragments: bundle.export.filter(f => ['answer', 'feedback', 'mixed_personal'].includes(f.category)).map(f => f.id), notice: 'Checks this View revision only, not a saved file or semantic classification. No export job was created.' }
  }
  private resolveExportSelection(r: Row): { rows: Row[]; selected: SelectedExportAnswer[]; materials: ExportMaterialBinding[]; input: ExportInput } {
    const hasMaterials = Object.hasOwn(r, 'material_selection'), uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
    const fields = Object.keys(r).filter(key => !['offset', 'feedback_ids', 'material_selection'].includes(key)).sort().join(',')
    if (!['answer_ids,task_id,type', 'answer_ids,task_id,type,view_ids', 'answer_ids,expected_revision,task_id,type,view_ids', 'answer_ids,expected_revision,fragment_selection,task_id,type,view_ids'].includes(fields) || (r.view_ids !== undefined && (!Array.isArray(r.view_ids) || !hasMaterials && !r.view_ids.length || r.view_ids.length > 50 || new Set(r.view_ids).size !== r.view_ids.length || r.view_ids.some((value: unknown) => typeof value !== 'string'))) || !Array.isArray(r.answer_ids) || r.answer_ids.length > 50 || new Set(r.answer_ids).size !== r.answer_ids.length || r.answer_ids.some((x: unknown) => typeof x !== 'string')) fail('INVALID_REQUEST', 'Invalid export selection')
    if (hasMaterials && (!Array.isArray(r.material_selection) || !r.material_selection.length || r.material_selection.length + (r.view_ids?.length ?? 0) > 50 || new Set(r.material_selection.map((ref: Row) => ref?.document_id)).size !== r.material_selection.length || r.material_selection.some((ref: Row) =>
      !ref || typeof ref !== 'object' || Object.keys(ref).sort().join(',') !== 'document_id,version' || typeof ref.document_id !== 'string' || !uuid.test(ref.document_id) || typeof ref.version !== 'string' || !uuid.test(ref.version)))) fail('INVALID_REQUEST', 'Select published materials by document and version')
    if (r.feedback_ids !== undefined && (!Array.isArray(r.feedback_ids) || r.feedback_ids.length > r.answer_ids.length || new Set(r.feedback_ids).size !== r.feedback_ids.length || r.feedback_ids.some((value: unknown) => typeof value !== 'string' || value.length > 200))) fail('INVALID_REQUEST', 'Invalid explicit feedback selection')
    if (r.fragment_selection !== undefined && (!Array.isArray(r.view_ids) || !Array.isArray(r.fragment_selection) || r.fragment_selection.length !== r.view_ids.length || new Set(r.fragment_selection.map((s: Row) => s?.view_id)).size !== r.view_ids.length || r.fragment_selection.some((s: Row) => !s || Object.keys(s).sort().join(',') !== 'fragment_ids,view_id' || !r.view_ids.includes(s.view_id) || !Array.isArray(s.fragment_ids) || new Set(s.fragment_ids).size !== s.fragment_ids.length || s.fragment_ids.some((id: unknown) => typeof id !== 'string')))) fail('INVALID_REQUEST', 'Fragment selection must cover each explicitly selected View exactly once')
    if (r.expected_revision !== undefined && (!Number.isSafeInteger(r.expected_revision) || this.session.one('SELECT revision FROM surfaces WHERE task_id=?', r.task_id).revision !== r.expected_revision)) fail('VERSION_CONFLICT', 'Surface changed; reopen the export selection')
    const availableViews = `SELECT v.*,h.id history_id FROM views v JOIN surfaces s ON s.id=v.surface_id JOIN view_history h ON h.view_id=v.id AND h.task_id=s.task_id AND h.view_revision=v.revision WHERE s.task_id=? AND ${currentWorkspacePageSql('s.task_id', 'v.id', 'v.revision')}`
    const rows: Row[] = r.view_ids ? r.view_ids.map((view: string) => this.session.one(`${availableViews} AND v.id=?`, r.task_id, view)) : hasMaterials ? [] : this.session.db.prepare(`${availableViews} ORDER BY v.rowid LIMIT 51`).all(r.task_id) as Row[]
    if ((!rows.length && !hasMaterials) || rows.length > 50) fail('EXPORT_VIEW_LIMIT', 'Select 1–50 published materials or Views')
    const resources = new Map<string, ResourceDescriptor>()
    const documents = (r.material_selection as import('../../shared/learning-presentation').LearningFragmentRef[] | undefined ?? []).map(ref => this.session.learningHarness.materialForExport(r.task_id, ref, true))
    for (const document of documents) for (const resource of document.resources) resources.set(resource.id, resource)
    const collect = (history: string, bundleId: string): string[] => {
      return this.collectExportResources(r.task_id, history, bundleId, resources)
    }
    rows.forEach(v => {
      v.resource_ids = collect(v.history_id, v.bundle_resource_id)
      const bundle = this.host.bundle(v.bundle_resource_id)
      checkPersonalBindings(this.session.db, r.task_id, bundle)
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
    const practice = this.session.learningHarness.practice
    const feedback = new Map<string, { answer_id: string; message_id: string; text: string }>()
    for (const id of r.feedback_ids ?? []) {
      const item = practice.exportFeedback(r.task_id, { feedbackId: id }) ?? exportLearningFeedback(this.session.db, r.task_id, id, r.answer_ids)
      if (!r.answer_ids.includes(item.answer_id) || feedback.has(item.answer_id)) fail('EXPORT_FEEDBACK_UNAVAILABLE', 'Select at most one confirmed feedback for each selected answer.')
      countAnswerBytes(Buffer.byteLength(item.text))
      feedback.set(item.answer_id, item)
    }
    const selected: SelectedExportAnswer[] = r.answer_ids.map((answer: string): SelectedExportAnswer => {
      const item = feedback.get(answer), base = { answer_id: answer, ...(item ? { feedback_id: item.message_id } : {}) }
      const attempt = practice.exportAttempt(r.task_id, answer)
      if (attempt) {
        const { question, response } = attempt, snapshot = this.session.learningHarness.questionForExport(r.task_id, question)
        countAnswerBytes(Buffer.byteLength(json(response)))
        return { binding: { ...base, question }, input: { practice_question: snapshot,
          value: 'text' in response ? response.text : snapshot.body.choices?.[response.choice] ?? response,
          label: `正式作答 · 原题版本 ${question.question_revision}`, feedback: item?.text } }
      }
      countAnswerBytes(this.session.one('SELECT length(CAST(value_json AS BLOB)) n FROM answers WHERE id=? AND task_id=?', answer, r.task_id).n)
      const row = this.session.one(`SELECT a.id,a.value_json,h.id history_id,h.view_id,h.view_revision,h.bundle_resource_id FROM answers a
        JOIN view_history h ON h.id=a.view_history_id AND h.task_id=a.task_id JOIN records m ON m.id=a.event_id AND m.task_id=a.task_id AND m.kind='answer.submitted'
        WHERE a.id=? AND a.task_id=? AND ${currentWorkspacePageSql('h.task_id', 'h.view_id', 'h.view_revision')}`, answer, r.task_id)
      return { binding: { ...base, history_id: row.history_id }, originalView: { id: row.view_id, revision: row.view_revision, history_id: row.history_id },
        input: { bundle_id: row.bundle_resource_id, resource_ids: collect(row.history_id, row.bundle_resource_id), value: JSON.parse(row.value_json),
          label: `正式作答 · 原题版本 ${row.view_revision}`, feedback: item?.text, citations: this.exportCitations(r.task_id, row.history_id) } }
    })
    const sources = checkedResources(resources)
    const task = this.session.task(r.task_id)
    const input: ExportInput = {
      root: this.session.root, title: task.title, resources: sources, ...(documents.length ? { materials: documents.map(document => document.material) } : {}),
      views: rows.map(v => ({ bundle_id: v.bundle_resource_id, resource_ids: v.resource_ids, fragment_ids: v.fragments.map((f: Row) => f.id),
        citations: v.fragments.length ? this.exportCitations(r.task_id, v.history_id) : [], publication_pending: this.learningPublicationPending(r.task_id, v.history_id) })),
      answers: selected.map(answer => answer.input)
    }
    return { rows, selected, materials: documents.map(document => document.binding), input }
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
        const current = this.session.learningHarness.materialForExport(job.task_id, { document_id, version }, true)
        if (!isDeepStrictEqual(material, current.binding)) fail('EXPORT_SOURCE_CHANGED', 'A material dependency changed')
        for (const resource of current.resources) if (!isDeepStrictEqual(job.resources.find(item => item.id === resource.id), resource)) fail('EXPORT_SOURCE_CHANGED', 'A material image changed')
      }
      for (const view of fixed.views) verify(this.session.one('SELECT id,bundle_resource_id FROM view_history WHERE id=? AND task_id=? AND view_id=? AND view_revision=?', view.history_id, job.task_id, view.view_id, view.view_revision), view.fragments.length > 0)
      for (const answer of fixed.answers) {
        if ('question' in answer) {
          const practice = this.session.learningHarness.practice
          const attempt = practice.exportAttempt(job.task_id, answer.answer_id)
          if (!isDeepStrictEqual(attempt?.question, answer.question)) fail('EXPORT_SOURCE_CHANGED', 'A submitted answer no longer matches its original question')
          this.session.learningHarness.questionForExport(job.task_id, answer.question)
          if (answer.feedback_id && practice.exportFeedback(job.task_id, { feedbackId: answer.feedback_id })?.answer_id !== answer.answer_id)
            fail('EXPORT_SOURCE_CHANGED', 'Feedback no longer matches the selected answer')
          continue
        }
        const history = this.session.one(`SELECT h.id,h.bundle_resource_id FROM answers a JOIN records m ON m.id=a.event_id AND m.task_id=a.task_id AND m.kind='answer.submitted'
          JOIN view_history h ON h.id=a.view_history_id AND h.task_id=a.task_id
          WHERE a.id=? AND a.task_id=? AND a.view_history_id=?`, answer.answer_id, job.task_id, answer.history_id)
        verify(history, true)
        if (answer.feedback_id) exportLearningFeedback(this.session.db, job.task_id, answer.feedback_id, [answer.answer_id])
      }
    } catch (error) {
      if (error instanceof ContractError) fail('EXPORT_SOURCE_CHANGED', 'An original selection is no longer available. Cancel this preview and confirm a new selection.')
      throw error
    }
  }
  private exportDiagnostic(issue: ExportIssue, { rows, selected, input }: ReturnType<ExportDispatcher['resolveExportSelection']>): ExportIssue & Row {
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
  exportRequest(r: Row): unknown {
    if (typeof r.task_id !== 'string') fail('INVALID_REQUEST', 'Export requires a task')
    this.session.task(r.task_id)
    if (r.type === 'export.list' && Object.keys(r).sort().join(',') === 'task_id,type') return this.control.list(r.task_id)
    if (r.type === 'export.answers') {
      if (Object.keys(r).some(key => !['type', 'task_id', 'cursor'].includes(key)) || r.cursor !== undefined && (typeof r.cursor !== 'string' || !r.cursor || r.cursor.length > 4096)) fail('INVALID_REQUEST', 'Invalid export answer directory')
      return this.host.exportAnswers(r.task_id, r.cursor)
    }
    if (r.type === 'export.feedback') {
      const ident = (value: unknown) => typeof value === 'string' && !!value && value.length <= 200
      if (Object.keys(r).some(key => !['type','task_id','answer_id','before','feedback_id'].includes(key)) || !ident(r.answer_id)
        || r.feedback_id !== undefined && (!ident(r.feedback_id) || r.before !== undefined)
        || r.before !== undefined && (!Number.isSafeInteger(r.before) || r.before < 1)) fail('INVALID_REQUEST', 'Invalid export feedback directory')
      const practice = this.session.learningHarness.practice
      const attempt = practice.exportAttempt(r.task_id, r.answer_id), before = r.before ?? Number.MAX_SAFE_INTEGER
      try {
        if (attempt) this.session.learningHarness.questionForExport(r.task_id, attempt.question)
        else {
          const row = this.session.one(`SELECT h.id,h.bundle_resource_id FROM answers a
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
        : listFormFeedback(this.session.db, r.task_id, r.answer_id, before, r.feedback_id)
      if (r.feedback_id && !rows.length) return fail('EXPORT_FEEDBACK_UNAVAILABLE', 'The selected feedback is no longer readable for this answer.')
      const items = rows.slice(0, 20)
      return { items, next_before: rows.length > items.length ? items.at(-1)!.ordinal : null }
    }
    if (r.type === 'export.catalog') {
      if (Object.keys(r).sort().join(',') !== 'expected_revision,offset,task_id,type' || !Number.isSafeInteger(r.offset) || r.offset < 0 || !Number.isSafeInteger(r.expected_revision)) fail('INVALID_REQUEST', 'Invalid export directory')
      const surface = this.session.one('SELECT id,revision,layout_json FROM surfaces WHERE task_id=?', r.task_id)
      if (surface.revision !== r.expected_revision) fail('VERSION_CONFLICT', 'Surface changed; reopen the export selection')
      const ids = this.host.visibleViewOrder(r.task_id, surface.id, JSON.parse(surface.layout_json).slots.flatMap((slot: Row) => slot.groups.flatMap((group: Row) => group.views)))
      return { items: ids.slice(r.offset, r.offset + 20).map(id => {
        const row = this.session.one('SELECT v.id,v.revision,v.bundle_resource_id,h.id history_id FROM views v JOIN surfaces s ON s.id=v.surface_id JOIN view_history h ON h.view_id=v.id AND h.view_revision=v.revision WHERE s.task_id=? AND v.id=?', r.task_id, id)
        const bundle = this.host.bundle(row.bundle_resource_id)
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
      const source = identity(resolved), captured = captureCheck(resolved.input), fingerprint = captured.fingerprint, epoch = this.session.epoch
      return this.exportChecks.start(r.task_id, captured, () => {
        if (this.session.closed || this.session.epoch !== epoch) fail('EXPORT_SOURCE_CHANGED', 'Runtime generation changed')
        this.session.task(request.task_id)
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
      this.session.recovery.assertWrite()
      const { rows, selected, materials, input } = this.resolveExportSelection(r)
      const answers = selected.map(answer => answer.binding), task = this.session.task(r.task_id)
      const version = answers.some(answer => 'question' in answer) ? { version: 5, materials } : materials.length ? { version: 4, materials } : { version: 3 }
      const job = this.control.create(task.id, this.session.epoch, this.session.journal.selected(), input.resources, { ...version, title: task.title, views: rows.map(v => ({ view_id: v.id, history_id: v.history_id, view_revision: v.revision, fragments: v.fragments })), answer_ids: r.answer_ids, answers })
      if (!this.exportRunner) {
        try { const result = generateExport(input), preview = this.control.preview(job.id, result.html, result.issues); return { ...this.control.public(job.id), html: preview.html } }
        catch (error) { this.control.generationFailed(job.id, error instanceof ContractError ? error.code : 'EXPORT_GENERATION_FAILED'); throw error }
      }
      try {
        const reader = { generation: this.exportRunner(input), cancelling: false }
        this.exportReaders.set(job.id, reader)
        void reader.generation.result.then(result => {
          if (!this.session.closed && !reader.cancelling && this.control.get(job.id).phase === 'preparing') {
            this.assertExportSelectionReadable(job)
            this.control.preview(job.id, result.html, result.issues)
          }
        }).catch(error => {
          if (!this.session.closed && !reader.cancelling) this.control.generationFailed(job.id, error instanceof ContractError ? error.code : 'EXPORT_GENERATION_FAILED')
        }).finally(() => { if (!reader.cancelling) this.exportReaders.delete(job.id) }).catch(() => {})
        return this.control.public(job.id)
      } catch (error) { this.control.generationFailed(job.id, 'EXPORT_GENERATION_FAILED'); throw error }
    }
    if (typeof r.operation_id !== 'string') fail('INVALID_REQUEST', 'Export requires its original operation ID')
    const job = this.control.get(r.operation_id)
    if (job.task_id !== r.task_id) fail('EXPORT_NOT_FOUND', 'Export is not in this task')
    if (r.type === 'export.status' && Object.keys(r).sort().join(',') === 'operation_id,task_id,type') {
      if (job.phase === 'preview') this.assertExportSelectionReadable(job)
      return this.control.public(job)
    }
    if (r.type === 'export.cancel' && Object.keys(r).sort().join(',') === 'operation_id,task_id,type') { const stopped = this.cancelExport(job.id); return stopped ? stopped.then(() => this.control.public(job.id)) : this.control.public(job.id) }
    if (r.type === 'export.preview' && Object.keys(r).sort().join(',') === 'operation_id,task_id,type' && job.phase === 'preview') {
      this.assertExportSelectionReadable(job); return { ...this.control.public(job), html: job.html }
    }
    if (r.type === 'export.internal.inspect' && Object.keys(r).sort().join(',') === 'operation_id,task_id,type' && job.phase === 'unknown' && job.destination) return { html: job.html, destination: job.destination }
    if (r.type === 'export.internal.resolve' && Object.keys(r).sort().join(',') === 'operation_id,phase,task_id,type' && ['saved', 'failed'].includes(r.phase)) { this.control.resolve(job.id, r.phase); return this.control.public(job.id) }
    if (job.epoch !== this.session.epoch || job.selected !== this.session.journal.selected()) fail('EXPORT_SOURCE_INVALID', 'Old export cannot resume after restart or generation change')
    if (r.type === 'export.internal.valid' && Object.keys(r).sort().join(',') === 'operation_id,task_id,type' && job.phase === 'saving') {
      this.session.recovery.assertWrite()
      this.assertExportSelectionReadable(job)
      return { valid: true }
    }
    if (r.type === 'export.internal.begin' && Object.keys(r).sort().join(',') === 'operation_id,partial,target,task_id,temporary,type' && typeof r.partial === 'boolean' && typeof r.target === 'string' && typeof r.temporary === 'string') {
      this.session.recovery.assertWrite()
      this.assertExportSelectionReadable(job)
      for (const resource of job.resources) { this.session.journal.assertResource(resource); const current = this.session.one('SELECT * FROM resources WHERE id=?', resource.id); if (json(current) !== json(resource)) fail('EXPORT_RESOURCE_CHANGED', 'Export resource metadata changed') }
      const next = this.control.beginSave(job.id, r.target, r.temporary, r.partial)
      return { html: next.html, ...this.control.public(job.id) }
    }
    if (r.type === 'export.internal.finish' && Object.keys(r).sort().join(',') === 'operation_id,phase,reason,task_id,type' && ['saved', 'failed', 'unknown'].includes(r.phase) && (r.reason === null || typeof r.reason === 'string' && /^[A-Z_]+$/.test(r.reason))) {
      this.control.finish(job.id, r.phase, r.reason); return this.control.public(job.id)
    }
    if (r.type === 'export.internal.created' && Object.keys(r).sort().join(',') === 'identity,operation_id,task_id,type') { this.control.created(job.id, r.identity); return this.control.public(job.id) }
    fail('INVALID_REQUEST', 'Invalid export operation')
  }
}

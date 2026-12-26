import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import type { Bundle } from '../../shared/contracts.generated'
import { helpPurposes, materialHelpPurposes, type CandidatePurpose, type HelpPurpose, type GuidanceSelection, type GuidanceState, type HelpMode, type HelpStatus } from '../../shared/learning-guidance'
import type { LearningMaterialFocus, MaterialQuestion } from '../../shared/learning-presentation'
import type { SourceRef } from '../../shared/types'
import { ContractError } from '../../shared/validation'
import { ContentService } from '../harness/content-service'
import type { ContentAuthority } from '../harness/structured-content'
import { confirmedHarnessAnswerSql } from '../runner/conversation'
import { currentWorkspacePageSql } from './harness-identity'
import type { LearningResume } from '../../shared/learning-continuity'
import type { LearningMaterials } from './materials'

type Question = NonNullable<Extract<GuidanceSelection, { kind: 'new' }>['question']>
type ObjectRow = { id: string; task_id: string; origin_request_id: string; generation: number; mode: HelpMode; goal: string; source: string | null; question: string | null; state: string }
type MaterialTarget = { text: string; refs: SourceRef[]; exercise?: { canReveal: boolean; solution?: string; transfer?: boolean } }
type Candidate = { id: string; object_id: string; purpose: CandidatePurpose; request_id: string; opened: number; provided_at: number | null; opened_at: number | null; ready_at: number | null; run_state: string | null; request_state: string | null }
export type BoundGuidance = { object_id: string; mode: HelpMode; material_scope?: 'target'; attempt?: 'chat' | 'transfer'; method?: string; transfer_question?: string }
export type Preparation = { object_id: string; purpose: CandidatePurpose; candidate_id: string; explicit?: true }
export type GuidanceEvidence = { ref: SourceRef; text: string }
const adapter = 'learning-snippet'
const root = 'root', body = 'body', version = '1'
const unavailable = (code = 'LEARNING_OBJECT_UNAVAILABLE'): never => { throw new ContractError(code, 'The original learning target or help is no longer available.') }
const helpKind = (purpose: HelpPurpose) => purpose !== 'hint'

/** Product state. Model work, cancellation and recovery remain in the shared Harness. */
export class LearningGuidance {
  private readonly content: ContentService
  constructor(private readonly db: Database.Database, private readonly materials: LearningMaterials, private readonly readBundle: (ref: string) => Bundle,
    private readonly cancel: (task: string, request: string) => void,
    private readonly readMaterial?: (task: string, focus: LearningMaterialFocus, blockRevision: number) => MaterialTarget) {
    db.exec(`CREATE TABLE IF NOT EXISTS learning_objects (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, origin_request_id TEXT NOT NULL,
      generation INTEGER NOT NULL, mode TEXT NOT NULL, goal TEXT NOT NULL, source TEXT, question TEXT, state TEXT NOT NULL,
      UNIQUE(task_id,generation));
      CREATE UNIQUE INDEX IF NOT EXISTS learning_objects_active ON learning_objects(task_id) WHERE state='active';
      CREATE TABLE IF NOT EXISTS learning_help (
        id TEXT PRIMARY KEY, object_id TEXT NOT NULL REFERENCES learning_objects(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL, request_id TEXT NOT NULL, opened INTEGER NOT NULL DEFAULT 0,
        provided_at INTEGER, opened_at INTEGER, ready_at INTEGER);
      CREATE TABLE IF NOT EXISTS learning_snippet_blocks (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, document_id TEXT NOT NULL, version TEXT NOT NULL,
        block_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(task_id,document_id,version,block_id));
      CREATE TABLE IF NOT EXISTS learning_material_help_targets (
        object_id TEXT PRIMARY KEY REFERENCES learning_objects(id) ON DELETE CASCADE, task_id TEXT NOT NULL,
        document_id TEXT NOT NULL, block_id TEXT NOT NULL, block_revision INTEGER NOT NULL, version TEXT NOT NULL,
        UNIQUE(task_id,document_id,block_id,block_revision));
      CREATE TABLE IF NOT EXISTS learning_passage_help_targets (
        object_id TEXT PRIMARY KEY REFERENCES learning_objects(id) ON DELETE CASCADE, task_id TEXT NOT NULL,
        focus_json TEXT NOT NULL, block_revision INTEGER NOT NULL, UNIQUE(task_id,focus_json));
      CREATE TABLE IF NOT EXISTS learning_object_evidence (
        object_id TEXT PRIMARY KEY REFERENCES learning_objects(id) ON DELETE CASCADE, body TEXT NOT NULL);`)
    db.transaction(() => {
      const old = db.prepare("SELECT 1 FROM pragma_index_list('learning_help') WHERE origin='u'").get()
      if (old) db.exec(`ALTER TABLE learning_help RENAME TO learning_help_v1;
        CREATE TABLE learning_help (id TEXT PRIMARY KEY, object_id TEXT NOT NULL REFERENCES learning_objects(id) ON DELETE CASCADE,
          purpose TEXT NOT NULL, request_id TEXT NOT NULL, opened INTEGER NOT NULL DEFAULT 0,
          provided_at INTEGER, opened_at INTEGER, ready_at INTEGER);
        INSERT INTO learning_help SELECT * FROM learning_help_v1;
        DROP TABLE learning_help_v1;`)
      db.exec('CREATE INDEX IF NOT EXISTS learning_help_object_purpose ON learning_help(object_id,purpose)')
    }).immediate()
    this.content = new ContentService(db, [{ id: adapter, read: (snapshot, block) => {
      const saved = db.prepare('SELECT body FROM learning_snippet_blocks WHERE task_id=? AND document_id=? AND version=? AND block_id=?')
        .pluck().get(snapshot.taskId, snapshot.documentId, snapshot.version, block.id) as string | undefined
      return { body: saved ?? unavailable(), format: 'text/plain' }
    } }])
  }

  materialObject(task: string, focus: LearningMaterialFocus, revision: number, origin: string, create: boolean): string | undefined {
    const { document_id, version, block_id, selection } = focus
    const passage = selection && JSON.stringify({ document_id, version, block_id, selection: {
      start: { block_id: selection.start.block_id, offset: selection.start.offset },
      end: { block_id: selection.end.block_id, offset: selection.end.offset }
    } })
    const id = (passage ? this.db.prepare('SELECT object_id FROM learning_passage_help_targets WHERE task_id=? AND focus_json=?').pluck().get(task, passage)
      : this.db.prepare('SELECT object_id FROM learning_material_help_targets WHERE task_id=? AND document_id=? AND block_id=? AND block_revision=?')
        .pluck().get(task, document_id, block_id, revision)) as string | undefined
    if (id || !create) return id
    const object = randomUUID()
    this.db.prepare(`INSERT INTO learning_objects VALUES (?,?,?,(SELECT COALESCE(max(generation),0)+1 FROM learning_objects WHERE task_id=?), 'explain','',NULL,NULL,'material')`)
      .run(object, task, origin, task)
    if (passage) this.db.prepare('INSERT INTO learning_passage_help_targets VALUES (?,?,?,?)').run(object, task, passage, revision)
    else this.db.prepare('INSERT INTO learning_material_help_targets VALUES (?,?,?,?,?,?)').run(object, task, document_id, block_id, revision, version)
    return object
  }

  private materialTarget(row: ObjectRow) {
    const focus = this.db.prepare('SELECT document_id,block_id,version,block_revision FROM learning_material_help_targets WHERE object_id=? AND task_id=?')
      .get(row.id, row.task_id) as (LearningMaterialFocus & { block_revision: number }) | undefined
    if (focus) return this.readMaterial?.(row.task_id, focus, focus.block_revision) ?? unavailable()
    const passage = this.db.prepare('SELECT focus_json,block_revision FROM learning_passage_help_targets WHERE object_id=? AND task_id=?')
      .get(row.id, row.task_id) as { focus_json: string; block_revision: number } | undefined
    return passage && (this.readMaterial?.(row.task_id, JSON.parse(passage.focus_json), passage.block_revision) ?? unavailable())
  }

  private object(task: string, id?: string): ObjectRow | undefined {
    return (id === undefined ? this.db.prepare("SELECT * FROM learning_objects WHERE task_id=? AND state='active'").get(task)
      : this.db.prepare('SELECT * FROM learning_objects WHERE task_id=? AND id=?').get(task, id)) as ObjectRow | undefined
  }

  private question(task: string, question: Question) {
    const saved = this.db.prepare(`SELECT v.bundle_resource_id FROM views v JOIN surfaces s ON s.id=v.surface_id
      WHERE s.task_id=? AND v.id=? AND v.revision=?
      AND ${currentWorkspacePageSql('s.task_id', 'v.id', 'v.revision')}`).pluck().get(task, question.view_id, question.revision) as string | undefined
    const bundle = saved ? this.readBundle(saved) : unavailable('LEARNING_QUESTION_CHANGED')
    if (!bundle.forms.some(form => form.id === question.form_id)) return unavailable('LEARNING_QUESTION_CHANGED')
    return { html: bundle.html, form: question.form_id }
  }

  private valid(task: string, row: ObjectRow, active: boolean) {
    if (!this.db.prepare("SELECT 1 FROM tasks WHERE id=? AND state='active'").get(task) || active && !['active', 'previous', 'material'].includes(row.state)) unavailable()
    const material = row.state === 'material' ? this.materialTarget(row) ?? unavailable() : undefined
    const source = row.source ? JSON.parse(row.source) as SourceRef : undefined
    if (source) this.materials.source(task, source, false)
    const question = row.question ? this.question(task, JSON.parse(row.question)) : undefined
    return { source, material, question }
  }

  private permitted(row: ObjectRow, purpose: CandidatePurpose, material: MaterialTarget | undefined) {
    if (row.state === 'material') {
      const exercise = material?.exercise
      return exercise ? purpose === 'hint' || purpose === 'transfer' || purpose === 'solution' && exercise.canReveal : materialHelpPurposes.some(item => item === purpose)
    }
    if (purpose === 'source' || purpose === 'explanation') return false
    if (!row.question && row.mode === 'hint' && (purpose === 'representation' || purpose === 'example')) {
      const solution = this.candidate(row.id, 'solution')
      return !!solution?.opened && solution.ready_at !== null
    }
    if (!row.question || !helpKind(purpose)) return true
    const question = JSON.parse(row.question) as Question
    return !!this.db.prepare(`SELECT 1 FROM answers a JOIN records r ON r.id=a.event_id AND r.task_id=a.task_id AND r.kind='answer.submitted'
      JOIN view_history h ON h.id=a.view_history_id AND h.task_id=a.task_id
      WHERE a.task_id=? AND h.view_id=? AND h.view_revision=? AND a.form_id=?`).get(row.task_id, question.view_id, question.revision, question.form_id)
  }

  bind(task: string, request: string, text: string, selected?: GuidanceSelection, preference?: HelpMode, independent = false): BoundGuidance | undefined {
    if (selected?.kind === 'new') {
      const { source: chosen, question } = selected
      const source: SourceRef | undefined = chosen && { key: 'S0.1', task_id: task, resource_id: chosen.resource_id, version: chosen.version,
        start_offset: chosen.start, end_offset: chosen.end, ...(chosen.pdf ? { pdf: chosen.pdf } : {}) }
      if (source) { if (source.end_offset - source.start_offset > 2048) unavailable('LEARNING_SELECTION_RANGE'); this.materials.source(task, source, false) }
      if (question) this.question(task, question)
      const old = this.object(task)
      if (old && independent) this.db.prepare("UPDATE learning_objects SET state='previous' WHERE id=?").run(old.id)
      else if (old) this.stop(task, old.id)
      const id = randomUUID()
      this.db.prepare(`INSERT INTO learning_objects VALUES (?,?,?,(SELECT COALESCE(max(generation),0)+1 FROM learning_objects WHERE task_id=?),?,?,?,?,'active')`)
        .run(id, task, request, task, selected.mode, text, source ? JSON.stringify(source) : null, question ? JSON.stringify(question) : null)
      return { object_id: id, mode: selected.mode, ...(source || question ? { material_scope: 'target' } : {}) }
    }
    const row = this.object(task, selected?.object_id)
    if (!row) return selected ? unavailable() : undefined
    if (row.state === 'material') return unavailable()
    try { this.valid(task, row, true) }
    catch (error) { if (selected) throw error; this.stop(task, row.id); return undefined }
    // An explicit choice changes this request only. Ordinary continuation uses the object's agreement.
    const transfer = selected?.attempt === 'transfer' ? this.transferQuestion(task, row.id) : undefined
    return { object_id: row.id, mode: selected?.mode ?? row.mode ?? preference ?? 'explain', ...(row.source || row.question ? { material_scope: 'target' } : {}),
      ...(selected?.attempt ? { attempt: selected.attempt, ...(selected.method ? { method: selected.method } : {}), ...(transfer ? { transfer_question: transfer } : {}) } : {}) }
  }

  resumePoint(task: string, object: string): Omit<LearningResume, 'note'> {
    const row = this.object(task, object)
    if (!row) return { object_id: object, available: false }
    try {
      const { source, material } = this.valid(task, row, false)
      const selection: GuidanceSelection = { kind: 'new', mode: row.mode, ...(source ? { source: { resource_id: source.resource_id, version: source.version,
        start: source.start_offset, end: source.end_offset, ...(source.pdf ? { pdf: source.pdf } : {}) } } : {}), ...(row.question ? { question: JSON.parse(row.question) as Question } : {}) }
      const origin = this.db.prepare("SELECT json_extract(input_json,'$.user_record_id') FROM requests WHERE task_id=? AND id=?").pluck().get(task, row.origin_request_id) as string | undefined
      const exercise = material?.exercise
      const question = exercise
        ? this.db.prepare('SELECT document_id,block_id,block_revision AS question_revision FROM learning_material_help_targets WHERE object_id=?').get(object) as MaterialQuestion | undefined : undefined
      const target = !question ? {} : exercise?.transfer ? { transfer_question: question } : { material_question: question }
      return { object_id: object, available: true, ...target, origin_request_id: row.origin_request_id, ...(origin ? { origin_message_id: origin } : {}), selection }
    } catch { return { object_id: object, available: false } }
  }

  resume(task: string, object: string) {
    const row = this.object(task, object) ?? unavailable()
    this.valid(task, row, false)
    if (row.state === 'material') return
    const active = this.object(task)
    if (active && active.id !== object) this.stop(task, active.id)
    this.db.prepare("UPDATE learning_objects SET state='active' WHERE task_id=? AND id=?").run(task, object)
  }

  resumeSource(task: string, object: string) {
    const row = this.object(task, object) ?? unavailable()
    const source = this.valid(task, row, false).source ?? unavailable()
    return this.openPosition(task, source)
  }

  reviewQuestion(task: string, object: string): string | undefined {
    const row = this.object(task, object) ?? unavailable()
    const { material } = this.valid(task, row, false)
    return material?.exercise ? material.text : undefined
  }

  reviewExplanation(task: string, object: string): string | undefined {
    const row = this.object(task, object) ?? unavailable()
    const { material } = this.valid(task, row, false)
    if (!this.permitted(row, 'solution', material)) return undefined
    if (row.state === 'material') return this.view(task, object)?.help.solution?.text
    // Do not turn a prepared answer into a visible review answer. Only confirmed text is eligible.
    return this.db.prepare(`SELECT json_extract(r.payload_json,'$.text') FROM records r WHERE r.task_id=? AND ${confirmedHarnessAnswerSql('r')} AND
      json_extract(r.payload_json,'$.request_id')=? AND json_extract(r.payload_json,'$.delivery') IN ('learning-text','learning-sidebar') ORDER BY r.sequence DESC LIMIT 1`)
      .pluck().get(task, row.origin_request_id) as string | undefined
  }

  transferQuestion(task: string, object: string, candidateId?: string) {
    const row = this.object(task, object) ?? unavailable(), candidate = this.candidate(object, 'transfer', candidateId) ?? unavailable()
    const authority = this.authority(row, candidate)
    if (candidate.ready_at === null) { authority.valid(); return unavailable() }
    const result = this.content.read(authority, { documentId: candidate.id, version, blockId: body, bytes: 160_000 }, `${candidate.id}:open`)
    if (!result.complete) return unavailable()
    const data = JSON.parse(result.body) as { text: string; evidence?: SourceRef[] }
    for (const ref of data.evidence ?? []) this.materials.source(task, ref, false)
    return data.text
  }

  transferSnapshot(task: string, candidateId: string) {
    const selected = this.db.prepare(`SELECT c.object_id,c.request_id FROM learning_help c JOIN learning_objects o ON o.id=c.object_id
      WHERE o.task_id=? AND c.id=? AND c.purpose='transfer' AND o.state='material'`).get(task, candidateId) as { object_id: string; request_id: string } | undefined
    if (!selected) return undefined
    return { text: this.transferQuestion(task, selected.object_id, candidateId), origin: selected.request_id }
  }

  stop(task: string, object: string): void {
    this.db.transaction(() => {
      const owned = this.object(task, object) ?? unavailable()
      if (!['active', 'previous'].includes(owned.state)) return
      this.db.prepare("UPDATE learning_objects SET state='stopped' WHERE task_id=? AND id=?").run(task, object)
      for (const row of this.db.prepare('SELECT request_id FROM learning_help WHERE object_id=? AND ready_at IS NULL').all(object) as { request_id: string }[])
        this.cancel(task, row.request_id)
    }).immediate()
  }

  stopMaterial(task: string, object: string): void {
    const row = this.object(task, object) ?? unavailable()
    if (row.state !== 'material') return unavailable()
    const pending = this.db.prepare('SELECT request_id FROM learning_help WHERE object_id=? AND ready_at IS NULL').pluck().all(object) as string[]
    for (const request of pending) this.cancel(task, request)
    this.db.prepare('DELETE FROM learning_help WHERE object_id=? AND ready_at IS NULL').run(object)
  }

  invalidate(task: string): void {
    const row = this.object(task)
    if (!row) return
    try { this.valid(task, row, true) } catch { this.stop(task, row.id) }
  }

  rememberEvidence(task: string, object: string, evidence: readonly GuidanceEvidence[]): void {
    if (!evidence.length || this.object(task, object)?.state !== 'active') return
    this.db.prepare(`INSERT INTO learning_object_evidence VALUES (?,?) ON CONFLICT(object_id) DO UPDATE SET body=excluded.body`)
      .run(object, JSON.stringify(evidence.slice(0, 8)))
  }

  evidence(task: string, object: string): GuidanceEvidence[] {
    this.valid(task, this.object(task, object) ?? unavailable(), true)
    const saved = this.db.prepare('SELECT body FROM learning_object_evidence WHERE object_id=?').pluck().get(object) as string | undefined
    return (JSON.parse(saved ?? '[]') as GuidanceEvidence[]).filter(({ ref }) => {
      try { this.materials.source(task, ref, false); return true } catch { return false }
    })
  }

  private candidate(object: string, purpose: CandidatePurpose, id?: string) {
    return this.db.prepare(`SELECT c.*,h.state AS run_state,q.state AS request_state FROM learning_help c LEFT JOIN harness_runs h ON c.request_id=h.request_id
      LEFT JOIN requests q ON q.id=c.request_id
      WHERE c.object_id=? AND c.purpose=? AND (? IS NULL OR c.id=?) ORDER BY c.rowid DESC LIMIT 1`).get(object, purpose, id ?? null, id ?? null) as Candidate | undefined
  }

  request(task: string, object: string, purpose: CandidatePurpose, open: boolean, accept: (value: Preparation, key: string) => string,
    selection?: { candidateId?: string; operationKey?: string }) {
    return this.db.transaction(() => {
      const row = this.object(task, object) ?? unavailable()
      const { material } = this.valid(task, row, true)
      if ((open || row.state === 'material') && !this.permitted(row, purpose, material)) return { state: 'locked' as const }
      const authored = purpose === 'solution' ? material?.exercise?.solution : undefined
      const selected = selection?.candidateId ?? selection?.operationKey
      let saved = selection ? selected ? this.candidate(object, purpose, selected) : undefined : this.candidate(object, purpose)
      if (selection?.candidateId && !saved) return { state: 'missing' as const }
      if (!saved) {
        const id = selection?.operationKey ?? randomUUID()
        if (this.db.prepare('SELECT 1 FROM learning_help WHERE id=?').get(id)) return unavailable()
        const prep = { object_id: object, purpose, candidate_id: id, ...(selection ? { explicit: true as const } : {}) }
        const request = authored ? row.origin_request_id : accept(prep, id)
        this.db.prepare('INSERT INTO learning_help (id,object_id,purpose,request_id) VALUES (?,?,?,?)').run(id, object, purpose, request)
        if (authored) this.complete(task, request, prep, authored)
        saved = this.candidate(object, purpose, id)!
      }
      if (open && !saved.opened) {
        const at = Date.now()
        this.db.prepare('UPDATE learning_help SET opened=1,opened_at=? WHERE id=?').run(at, saved.id)
        saved = this.candidate(object, purpose, saved.id)!
      }
      return { state: this.state(saved, row, purpose, material), request_id: saved.request_id, candidate_id: saved.id }
    }).immediate()
  }

  private state(saved: Candidate | undefined, row: ObjectRow, purpose: CandidatePurpose, material: MaterialTarget | undefined): HelpStatus {
    if (!this.permitted(row, purpose, material)) return 'locked'
    if (!saved) return 'missing'
    if (saved.ready_at !== null) return saved.opened ? 'opened' : 'ready'
    if (saved.run_state === 'cancelled') return 'unavailable'
    if (saved.request_state === 'confirmation_required') return 'failed'
    if (saved.run_state && !['queued', 'running', 'waiting'].includes(saved.run_state)) return 'failed'
    return 'preparing'
  }

  private authority(row: ObjectRow, candidate: Candidate): ContentAuthority {
    return { taskId: row.task_id, principal: `learning-help:${row.id}`, valid: () => {
      const current = this.object(row.task_id, row.id) ?? unavailable()
      const { material } = this.valid(row.task_id, current, true)
      if (!candidate.opened || !this.permitted(current, candidate.purpose, material)) unavailable('LEARNING_HELP_LOCKED')
    }, allows: (operation, address) => operation !== 'write' && address.documentId === candidate.id }
  }

  representation(task: string, object: string, candidateId?: string): string {
    const row = this.object(task, object) ?? unavailable()
    const saved = this.candidate(object, 'representation', candidateId) ?? unavailable()
    this.authority(row, saved).valid()
    if (saved.ready_at === null) return unavailable()
    const raw = this.db.prepare('SELECT body FROM learning_snippet_blocks WHERE task_id=? AND document_id=? AND version=? AND block_id=?').pluck().get(task, saved.id, version, body) as string | undefined
    for (const ref of (JSON.parse(raw ?? '{}') as { evidence?: SourceRef[] }).evidence ?? []) this.materials.source(task, ref, false)
    return `${saved.id}:presentation`
  }

  assertCurrent(task: string, object: string): void {
    this.valid(task, this.object(task, object) ?? unavailable(), true)
  }

  view(task: string, id?: string, showCandidateIds = false, selection?: { purpose: CandidatePurpose; id: string }, preview?: (id: string) => string | undefined): GuidanceState | null {
    const row = this.object(task, id)
    if (!row) return null
    let validated
    try { validated = this.valid(task, row, true) } catch { if (row.state === 'active') this.stop(task, row.id) }
    const help: GuidanceState['help'] = {}
    const exercise = validated?.material?.exercise
    for (const purpose of row.state === 'material' ? exercise ? (['hint', 'solution', 'transfer'] as const) : materialHelpPurposes : helpPurposes) {
      const saved = validated ? this.candidate(row.id, purpose, selection?.purpose === purpose ? selection.id : undefined) : undefined
      const state = validated ? this.state(saved, row, purpose, validated.material) : 'unavailable'
      if (state === 'opened' && saved) {
        const read = this.content.read(this.authority(row, saved), { documentId: saved.id, version, blockId: body, bytes: 160_000 }, `${saved.id}:open`)
        if (!read.complete) unavailable('LEARNING_HELP_TOO_LARGE')
        const data = JSON.parse(read.body) as { text: string; evidence?: SourceRef[] }
        try { for (const ref of data.evidence ?? []) this.materials.source(task, ref, false) }
        catch { help[purpose] = { state: 'unavailable' }; continue }
        if (saved.provided_at === null) this.db.prepare('UPDATE learning_help SET provided_at=? WHERE id=? AND provided_at IS NULL').run(Date.now(), saved.id)
        help[purpose] = { state, text: data.text, ...(showCandidateIds ? { candidate_id: saved.id } : {}) }
      } else {
        const text = state === 'preparing' && saved?.opened && purpose === 'representation' ? preview?.(saved.id) : undefined
        help[purpose] = { state, ...(showCandidateIds && saved ? { candidate_id: saved.id } : {}), ...(text ? { preview: text } : {}) }
      }
    }
    const source = validated?.source
    const reply = source && this.db.prepare(`SELECT r.id,r.payload_json FROM records r WHERE r.task_id=? AND ${confirmedHarnessAnswerSql('r')}
      AND json_extract(r.payload_json,'$.request_id')=? AND json_extract(r.payload_json,'$.delivery') IN ('learning-text','learning-sidebar') ORDER BY r.sequence DESC LIMIT 1`)
      .get(task, row.origin_request_id) as { id: string; payload_json: string } | undefined
    const data = reply && JSON.parse(reply.payload_json) as { text: string; fragment_id?: string; sources?: SourceRef[] } | undefined
    return { id: row.id, mode: row.mode, origin_request_id: row.origin_request_id, generation: row.generation, help,
      ...(source ? { source: { resource_id: source.resource_id, version: source.version, start: source.start_offset, end: source.end_offset, ...(source.pdf ? { pdf: source.pdf } : {}) } } : {}),
      ...(reply && data ? { reply: { message_id: reply.id, text: data.text, fragment: !!data.fragment_id, sources: (data.sources ?? []).flatMap(ref => {
        try { return [{ key: ref.key, label: this.materials.source(task, ref, false).source.display_name, ...(ref.pdf ? { page: ref.pdf.page } : {}) }] } catch { return [] }
      }) } } : {}) }
  }

  target(task: string, binding: BoundGuidance | Preparation) {
    const row = this.object(task, binding.object_id) ?? unavailable()
    const preparing = 'purpose' in binding
    const { source, question, material } = this.valid(task, row, preparing)
    return { row, source, question, material, restricted: (!!question || !!material?.exercise) && !this.permitted(row, 'solution', material), target: preparing ? binding.purpose : binding.mode }
  }

  openPosition(task: string, ref: SourceRef) { return this.materials.open(task, ref, false) }

  complete(task: string, request: string, prep: Preparation, text: string, evidence: readonly SourceRef[] = []) {
    const { row, material } = this.target(task, prep)
    for (const ref of evidence) this.materials.source(task, ref, false)
    const candidate = this.candidate(row.id, prep.purpose, prep.candidate_id)
    // An unopened candidate may be prepared in private before a formal answer.
    // Public reads still check the answer for this exact question.
    if (!candidate || candidate.request_id !== request || candidate.opened && !this.permitted(row, prep.purpose, material)) return unavailable()
    if (candidate.ready_at !== null) return candidate.id
    const address = { taskId: task, documentId: candidate.id }
    this.content.index.install({ ...address, adapter, version, rootId: root, title: '', operations: [], blocks: [
      { id: root, parentId: null, kind: 'snippet', revision: 1, positionRevision: 1 },
      { id: body, parentId: root, kind: 'markdown', revision: 1, positionRevision: 1 },
    ] }, null)
    this.db.prepare('INSERT INTO learning_snippet_blocks VALUES (?,?,?,?,?)').run(task, candidate.id, version, body, JSON.stringify({ text, evidence }))
    const at = Date.now()
    this.db.prepare('UPDATE learning_help SET ready_at=? WHERE id=?').run(at, candidate.id)
    return candidate.id
  }
}

import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { ContractError } from '../../shared/validation'
import defaults from '../../shared/contracts/development-defaults.json'
import { contentBlocks, ContentIndex } from './content-index'
import type { HarnessTool, ToolScope } from './model-turn'
import { checkDependencies, ContentConflict, dependenciesOverlap, editDependencies, type ContentDependencies } from './content-dependencies'
import { blockRef, documentRef, type BlockMetadata, type ContentAdapter, type ContentAuthority, type ContentCommit, type ContentIntent, type ContentOutcome, type ContentSnapshot, type ContentSubmission } from './structured-content'

export const contentError = (code: string, message: string): never => { throw new ContractError(code, message) }
const denied = (): never => contentError('CONTENT_ACCESS_DENIED', 'The requested content is not accessible to this work')
const changed = (): never => contentError('CONTENT_VERSION_UNAVAILABLE', 'The requested version is unavailable; reopen the document')
const invalidCursor = (): never => contentError('CONTENT_CURSOR_INVALID', 'Use the continuation from this work and the same selection')
type Cursor = { kind: 'list'; offset: number; refs: ReturnType<typeof documentRef>[]; limit: number }
  | { kind: 'find'; offset: number; limit: number; documentId: string; version: string; parentId: string; query?: string }
  | { kind: 'read'; offset: number; documentId: string; version: string; blockId: string; bytes: number; operationKey?: string }
export type ReadEvidence = { documentId: string; version: string; block: BlockMetadata }
type Operation = { principal: string; input: ContentSubmission; dependencies: ContentDependencies; outcome: ContentOutcome }
type ContentExecution = { operationKey: string; signal: AbortSignal; attemptId?: string; valid(): void; wait?: NonNullable<ContentIntent['wait']>; review?: ContentIntent['review'] }
type ContentWriteOptions = { operations: readonly ContentSubmission['edits'][number]['type'][]; bodySchema: object; encodeBody(value: unknown): string }
const recompile = () => new ContractError('CONTENT_RECOMPILE', 'Content candidate needs the latest version')
const unknownOutcome = (operationId: string, reason?: string) => ({ operationId, state: 'unknown' as const, code: 'HARNESS_OPERATION_UNKNOWN',
  message: `${reason ?? 'The host could not confirm whether this edit applied.'} Check this operationId with content_status before deciding whether to submit another edit.` })
const key = { type: 'string', minLength: 1, maxLength: 200 }
const positive = (maximum: number) => ({ type: 'integer', minimum: 1, maximum })
const query = { type: 'string' }
export function contentTool(name: string, description: string, parameters: unknown): HarnessTool['definition'] {
  return { type: 'function', function: { name, description, parameters } }
}
export const contentArgs = (properties: object, required: readonly string[] = []) => ({ type: 'object', additionalProperties: false, properties, required })

export class ContentService {
  readonly index: ContentIndex
  private readonly adapters: Map<string, ContentAdapter>
  constructor(protected readonly db: Database.Database, adapters: readonly ContentAdapter[]) {
    this.index = new ContentIndex(db)
    this.adapters = new Map(adapters.map(adapter => [adapter.id, adapter]))
    db.exec(`CREATE TABLE IF NOT EXISTS harness_content_cursors (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, principal TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_content_reads (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, principal TEXT NOT NULL, body TEXT NOT NULL,
      operation_key TEXT, UNIQUE(task_id,principal,operation_key));
      CREATE TABLE IF NOT EXISTS harness_content_operations (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, document_id TEXT NOT NULL, principal TEXT NOT NULL, operation_key TEXT NOT NULL,
      input TEXT NOT NULL, dependencies TEXT NOT NULL, outcome TEXT NOT NULL, state TEXT NOT NULL,
      UNIQUE(task_id,principal,operation_key));
      CREATE INDEX IF NOT EXISTS harness_content_pending ON harness_content_operations(task_id,document_id,state);`)
  }

  addAdapter(adapter: ContentAdapter): void {
    if (this.adapters.has(adapter.id)) contentError('CONTENT_REGISTRATION_INVALID', 'The content adapter is already registered')
    this.adapters.set(adapter.id, adapter)
  }

  protected adapter(snapshot: ContentSnapshot): ContentAdapter {
    return this.adapters.get(snapshot.adapter) ?? changed()
  }

  private capabilities(snapshot: ContentSnapshot): ContentSnapshot {
    const operations = this.adapters.get(snapshot.adapter)?.operations?.(snapshot)
    return operations ? { ...snapshot, operations } : snapshot
  }

  protected snapshot(authority: ContentAuthority, documentId: string, version?: string): ContentSnapshot {
    authority.valid()
    const address = { taskId: authority.taskId, documentId }
    if (!authority.allows('discover', address) || !this.index.get(address)) return denied()
    if (version !== undefined && !this.index.get(address, version)) authority.retainVersion?.(address, version)
    return this.capabilities(this.index.get(address, version) ?? changed())
  }

  private cursor<T extends Cursor['kind']>(authority: ContentAuthority, id: string, kind: T): Extract<Cursor, { kind: T }> {
    const row = this.db.prepare('SELECT body FROM harness_content_cursors WHERE id=? AND task_id=? AND principal=?').get(id, authority.taskId, authority.principal) as { body: string } | undefined
    const cursor = row && JSON.parse(row.body) as Cursor
    if (!cursor || cursor.kind !== kind) return invalidCursor()
    return cursor as Extract<Cursor, { kind: T }>
  }

  private continuation(authority: ContentAuthority, cursor: Cursor | null): string | null {
    if (!cursor) return null
    const id = randomUUID()
    this.db.prepare('INSERT INTO harness_content_cursors VALUES (?,?,?,?)').run(id, authority.taskId, authority.principal, JSON.stringify(cursor))
    return id
  }

  list(authority: ContentAuthority, input: { cursor?: string; limit?: number } = {}) {
    authority.valid()
    const from = input.cursor ? this.cursor(authority, input.cursor, 'list') : {
      kind: 'list' as const, offset: 0, limit: input.limit ?? defaults.list.default_items,
      refs: [...this.index.current(authority.taskId)].filter(value => authority.allows('discover', value)).map(documentRef)
    }
    if (input.cursor && input.limit !== undefined && input.limit !== from.limit) return invalidCursor()
    const items: (ReturnType<typeof documentRef> & { title: string; rootId: string; operations: readonly string[]; planEditOperations?: readonly string[] })[] = []
    let offset = from.offset
    while (offset < from.refs.length && items.length < from.limit) {
      const ref = from.refs[offset++]!, address = { taskId: authority.taskId, documentId: ref.documentId }
      if (!authority.allows('discover', address) || !this.index.get(address)) continue
      const saved = this.index.get(address, ref.version), snapshot = saved && this.capabilities(saved)
      if (snapshot) items.push({ ...ref, title: clip(snapshot.title), rootId: snapshot.rootId,
        operations: authority.allows('write', address) ? snapshot.operations : [],
        ...(snapshot.operations.length && authority.canPlanEdit?.(snapshot) ? { planEditOperations: snapshot.operations } : {}) })
    }
    return { items, nextCursor: this.continuation(authority, offset < from.refs.length ? { ...from, offset } : null) }
  }

  find(authority: ContentAuthority, input: { documentId?: string; version?: string; parentId?: string; query?: string; cursor?: string; limit?: number }) {
    const saved = input.cursor ? this.cursor(authority, input.cursor, 'find') : undefined
    if (saved && !matches(input, saved, ['documentId', 'version', 'parentId', 'query', 'limit'])) return invalidCursor()
    const documentId = saved?.documentId ?? input.documentId ?? invalidCursor()
    const snapshot = this.snapshot(authority, documentId, saved?.version ?? input.version), graph = contentBlocks(snapshot)
    const parentId = saved?.parentId ?? input.parentId ?? snapshot.rootId, parent = graph.byId.get(parentId)
    if (!parent || !this.canReadPath(authority, snapshot, graph, parent)) return denied()
    const q = saved?.query ?? input.query, limit = saved?.limit ?? input.limit ?? defaults.list.default_items, offset = saved?.offset ?? 0
    const visible = (block: BlockMetadata) => {
      for (let current: BlockMetadata | undefined = block; current && current.id !== parentId; current = graph.byId.get(current.parentId ?? ''))
        if (!authority.allows('read', snapshot, current)) return false
      return true
    }
    const candidates = (q !== undefined ? graph.subtree(parentId).filter(block => `${block.title ?? ''} ${block.locator ?? ''}`.toLocaleLowerCase().includes(q.toLocaleLowerCase())) : graph.children.get(parentId) ?? []).filter(visible)
    const items = candidates.slice(offset, offset + limit).map(block => ({
      ...blockRef(snapshot, block), parentId: block.parentId, kind: clip(block.kind),
      ...(block.title !== undefined ? { title: clip(block.title) } : {}), ...(block.locator !== undefined ? { locator: clip(block.locator) } : {}),
      hasChildren: (graph.children.get(block.id) ?? []).some(visible)
    }))
    return { document: documentRef(snapshot), items, nextCursor: this.continuation(authority, offset + limit < candidates.length
      ? { kind: 'find', documentId, version: snapshot.version, parentId, query: q, offset: offset + limit, limit } : null) }
  }

  private canReadPath(authority: ContentAuthority, snapshot: ContentSnapshot, graph: ReturnType<typeof contentBlocks>, block: BlockMetadata): boolean {
    for (let node: BlockMetadata | undefined = block; node; node = node.parentId === null ? undefined : graph.byId.get(node.parentId))
      if (!authority.allows('read', snapshot, node)) return false
    return true
  }

  protected readable(authority: ContentAuthority, snapshot: ContentSnapshot, blockId: string): BlockMetadata {
    const graph = contentBlocks(snapshot), nodes = graph.subtree(blockId)
    if (!nodes.length || !this.canReadPath(authority, snapshot, graph, nodes[0]!) || nodes.some(node => !authority.allows('read', snapshot, node))) return denied()
    return nodes[0]!
  }

  read(authority: ContentAuthority, input: { documentId?: string; version?: string; blockId?: string; bytes?: number; cursor?: string }, operationKey?: string) {
    const saved = input.cursor ? this.cursor(authority, input.cursor, 'read') : undefined
    if (saved && !matches(input, saved, ['documentId', 'version', 'blockId', 'bytes'])) return invalidCursor()
    const documentId = saved?.documentId ?? input.documentId ?? invalidCursor(), blockId = saved?.blockId ?? input.blockId ?? invalidCursor()
    const snapshot = this.snapshot(authority, documentId, saved?.version ?? input.version), block = this.readable(authority, snapshot, blockId)
    const { body, format } = this.adapter(snapshot).read(snapshot, block)
    const bytes = saved?.bytes ?? input.bytes ?? defaults.read.content_default_chars, offset = saved?.offset ?? 0
    let end = offset, size = 0
    for (const char of body.slice(offset)) {
      const step = Buffer.byteLength(JSON.stringify(char)) - 2
      if (size + step > bytes) break
      end += char.length; size += step
    }
    const complete = end === body.length, ownerKey = saved?.operationKey ?? operationKey
    const ref = complete ? this.recordRead(authority, { documentId, version: snapshot.version, block }, ownerKey) : undefined
    return { source: blockRef(snapshot, block), format, body: body.slice(offset, end), complete,
      ...(ref ? { readRef: ref } : {}), nextCursor: this.continuation(authority, complete ? null : {
        kind: 'read', documentId, version: snapshot.version, blockId, bytes, offset: end, operationKey: ownerKey
      }) }
  }

  private recordRead(authority: ContentAuthority, evidence: ReadEvidence, operationKey?: string): string {
    if (operationKey) {
      const old = this.db.prepare('SELECT id,body FROM harness_content_reads WHERE task_id=? AND principal=? AND operation_key=?').get(authority.taskId, authority.principal, operationKey) as { id: string; body: string } | undefined
      if (old) { if (old.body !== JSON.stringify(evidence)) return changed(); return old.id }
    }
    const id = randomUUID()
    this.db.prepare('INSERT INTO harness_content_reads (id,task_id,principal,body,operation_key) VALUES (?,?,?,?,?)').run(id, authority.taskId, authority.principal, JSON.stringify(evidence), operationKey ?? null)
    return id
  }

  protected evidence(authority: ContentAuthority, id: string): ReadEvidence {
    const row = this.db.prepare('SELECT body FROM harness_content_reads WHERE id=? AND task_id=? AND principal=?').get(id, authority.taskId, authority.principal) as { body: string } | undefined
    if (!row) return contentError('CONTENT_READ_REQUIRED', 'Read the entire affected block in this work before submitting')
    const evidence = JSON.parse(row.body) as ReadEvidence
    this.readable(authority, this.snapshot(authority, evidence.documentId, evidence.version), evidence.block.id)
    return evidence
  }

  private decode(row: { principal: string; input: string; dependencies: string; outcome: string } | undefined): Operation | null {
    return row ? { principal: row.principal, input: JSON.parse(row.input), dependencies: JSON.parse(row.dependencies), outcome: JSON.parse(row.outcome) } : null
  }

  private operation(taskId: string, operationId: string): Operation | null {
    return this.decode(this.db.prepare('SELECT principal,input,dependencies,outcome FROM harness_content_operations WHERE task_id=? AND id=?').get(taskId, operationId) as Parameters<ContentService['decode']>[0])
  }

  private byKey(authority: ContentAuthority, key: string): Operation | null {
    return this.decode(this.db.prepare('SELECT principal,input,dependencies,outcome FROM harness_content_operations WHERE task_id=? AND principal=? AND operation_key=?').get(authority.taskId, authority.principal, key) as Parameters<ContentService['decode']>[0])
  }

  private setOutcome(taskId: string, outcome: ContentOutcome): ContentOutcome {
    this.db.prepare('UPDATE harness_content_operations SET outcome=?,state=? WHERE task_id=? AND id=?').run(JSON.stringify(outcome), outcome.state, taskId, outcome.operationId)
    return outcome
  }

  private writable(authority: ContentAuthority, snapshot: ContentSnapshot, input: ContentSubmission): void {
    if (!authority.allows('write', snapshot)) return denied()
    const graph = contentBlocks(snapshot)
    const allows = (block: BlockMetadata) => authority.allows('write', snapshot, block)
    for (const edit of input.edits) {
      if ('blockId' in edit && (!graph.byId.has(edit.blockId) || !graph.subtree(edit.blockId).every(allows))) return denied()
      if ('parentId' in edit) {
        const parent = graph.byId.get(edit.parentId), anchor = edit.anchorId && graph.byId.get(edit.anchorId)
        if (!parent || !allows(parent) || (anchor && !authority.allows('read', snapshot, anchor))) return denied()
      }
    }
  }

  private authorizeOperation(authority: ContentAuthority, operation: Operation | null): Operation {
    authority.valid()
    if (!operation || operation.principal !== authority.principal) return denied()
    const snapshot = this.snapshot(authority, operation.input.documentId, operation.input.version)
    this.writable(authority, snapshot, operation.input)
    if (operation.dependencies.reads.some(block => !authority.allows('read', snapshot, block))) return denied()
    if (operation.outcome.state === 'committed') {
      const result = this.snapshot(authority, operation.outcome.document.documentId, operation.outcome.document.version)
      const updated = new Set(operation.input.edits.flatMap(edit => 'blockId' in edit ? [edit.blockId] : []))
      if (result.blocks.some(block => (updated.has(block.id) || block.id.startsWith(`revision-${operation.outcome.operationId}-`)) &&
        !authority.allows('read', result, block))) return denied()
    }
    return operation
  }

  status(authority: ContentAuthority, operationId: string): ContentOutcome {
    return this.reconcile(this.authorizeOperation(authority, this.operation(authority.taskId, operationId)), authority.taskId)
  }

  /** Called after the kernel establishes that this is the original tool call. */
  reconcileKey(authority: ContentAuthority, key: string): { confirmed: false } | { confirmed: true; result: ContentOutcome } {
    authority.valid()
    const found = this.byKey(authority, key)
    if (!found) return { confirmed: false }
    const result = this.reconcile(this.authorizeOperation(authority, found), authority.taskId)
    return ['registered', 'awaiting_approval'].includes(result.state) ? { confirmed: false } : { confirmed: true, result }
  }

  reconcileInterrupted(taskId?: string, documentId?: string): void {
    const rows = this.db.prepare(`SELECT task_id,principal,input,dependencies,outcome FROM harness_content_operations
      WHERE state IN ('committing','unknown') AND (? IS NULL OR task_id=?) AND (? IS NULL OR document_id=?)`)
      .all(taskId ?? null, taskId ?? null, documentId ?? null, documentId ?? null) as (NonNullable<Parameters<ContentService['decode']>[0]> & { task_id: string })[]
    for (const row of rows) this.reconcile(this.decode(row)!, row.task_id)
  }

  private reconcile(operation: Operation, taskId: string): ContentOutcome {
    const { outcome, input } = operation
    if (this.inFlight.has(outcome.operationId) || !['unknown', 'committing'].includes(outcome.state)) return outcome
    const address = { taskId, documentId: input.documentId }, base = this.index.get(address, input.version) ?? changed()
    let proof
    try { proof = this.adapter(base).confirm?.({ address, operationId: outcome.operationId }) ?? 'unknown' }
    catch (error) { if (!(error instanceof ContractError)) throw error; proof = 'unknown' as const }
    if (proof === 'not_applied') return this.setOutcome(taskId, { operationId: outcome.operationId, state: 'not_applied', code: 'CONTENT_NOT_APPLIED', message: 'The original operation did not apply' })
    if (proof !== 'unknown' && this.index.get(address, proof.version) && proof.businessRef)
      return this.setOutcome(taskId, { operationId: outcome.operationId, state: 'committed', document: { documentId: input.documentId, version: proof.version }, businessRef: proof.businessRef })
    return outcome.state === 'unknown' && outcome.code ? outcome : this.setOutcome(taskId, unknownOutcome(outcome.operationId))
  }

  private checkPending(current: ContentSnapshot, own: string, dependencies: ContentDependencies): void {
    this.reconcileInterrupted(current.taskId, current.documentId)
    const rows = this.db.prepare(`SELECT dependencies FROM harness_content_operations
      WHERE task_id=? AND document_id=? AND state IN ('committing','unknown') AND id!=?`).all(current.taskId, current.documentId, own) as { dependencies: string }[]
    if (rows.some(row => dependenciesOverlap(current, dependencies, JSON.parse(row.dependencies))))
      contentError('CONTENT_OPERATION_PENDING', 'An overlapping operation must be reconciled before this edit')
  }

  /** Other trusted publishers bring their already-qualified business reads. */
  checkHostEdits(baseline: ContentSnapshot, edits: readonly ContentSubmission['edits'][number][], readIds: readonly string[]): void {
    const graph = contentBlocks(baseline), current = this.index.get(baseline) ?? changed()
    const reads = readIds.map(id => ({ ...documentRef(baseline), block: graph.byId.get(id) ?? changed() }))
    const dependencies = editDependencies(baseline, edits, reads)
    checkDependencies(current, dependencies)
    this.checkPending(current, '', dependencies)
  }

  assertWholeDocumentAvailable(taskId: string, documentId: string): void {
    this.reconcileInterrupted(taskId, documentId)
    if (this.db.prepare(`SELECT 1 FROM harness_content_operations WHERE task_id=? AND document_id=? AND state IN ('committing','unknown')`).get(taskId, documentId))
      contentError('CONTENT_OPERATION_PENDING', 'The original content operation must be reconciled before replacing the document')
  }

  async submit(authority: ContentAuthority, input: ContentSubmission, execution: ContentExecution, replayId?: string, inferTargets = false): Promise<ContentOutcome> {
    let qualify = execution.valid
    const guard = () => { execution.signal.throwIfAborted(); qualify(); authority.valid() }
    guard()
    if (!input.edits.length || !inferTargets && !input.readRefs.length) contentError('CONTENT_READ_REQUIRED', 'Supply edits and complete baseline reads')
    const baseline = this.snapshot(authority, input.documentId, input.version)
    if (!authority.allows('write', baseline)) return denied()
    if (!inferTargets) this.writable(authority, baseline, input)
    const adapter = this.adapter(baseline)
    if (!adapter.commit && !adapter.publish) return denied()
    const original = replayId ? this.operation(authority.taskId, replayId) : this.byKey(authority, execution.operationKey)
    const saved = replayId || original ? this.authorizeOperation(authority, original) : null
    if (saved && !isDeepStrictEqual(saved.input, input)) contentError('CONTENT_OPERATION_REUSED', 'The original operation retains its exact input')
    if (replayId && saved) return this.reconcile(saved, authority.taskId)
    if (saved && !['registered', 'awaiting_approval'].includes(saved.outcome.state)) return this.reconcile(saved, authority.taskId)
    const operationId = saved?.outcome.operationId ?? randomUUID()
    const evidence = input.readRefs.map(ref => this.evidence(authority, ref))
    const dependencies = saved?.dependencies ?? editDependencies(baseline, input.edits, evidence, inferTargets)
    if (inferTargets) this.writable(authority, baseline, input)
    if (dependencies.reads.some(block => !authority.allows('read', baseline, block))) return denied()
    if (!saved) this.db.prepare('INSERT INTO harness_content_operations VALUES (?,?,?,?,?,?,?,?,?)').run(operationId,
      authority.taskId, input.documentId, authority.principal, execution.operationKey, JSON.stringify(input), JSON.stringify(dependencies), JSON.stringify({ operationId, state: 'registered' }), 'registered')
    if (this.inFlight.has(operationId)) return this.status(authority, operationId)
    this.inFlight.add(operationId)
    const currentVersion = () => {
      guard()
      const current = this.snapshot(authority, input.documentId)
      checkDependencies(current, dependencies)
      this.writable(authority, current, input)
      const graph = contentBlocks(current)
      if (dependencies.reads.some(read => !authority.allows('read', current, graph.byId.get(read.id)))) return denied()
      this.checkPending(current, operationId, dependencies)
      return current
    }
    try {
      let current = currentVersion()
      const wait: ContentIntent['wait'] = async (subject, pending) => {
        this.setOutcome(authority.taskId, { operationId, state: 'awaiting_approval' })
        let answer
        try {
          answer = await (execution.wait ? execution.wait(subject, valid => { qualify = valid; return pending(guard) }) : pending(guard))
        } finally { qualify = execution.valid }
        currentVersion()
        return answer
      }
      for (;;) {
        const intent: ContentIntent = { operationId, principal: authority.principal, submission: input, baseline, current, signal: execution.signal, attemptId: execution.attemptId, dependencies: dependencies.reads, valid: guard, wait, review: execution.review }
        if (adapter.publish) {
          const ready = () => {
            if (currentVersion().version !== intent.current.version) throw recompile()
          }
          try {
            await adapter.publish(intent, { check: ready,
              committing: () => {
                if (!this.db.inTransaction) contentError('CONTENT_COMMIT_INVALID', 'Content publication requires a shared transaction')
                ready(); this.setOutcome(authority.taskId, { operationId, state: 'committing' })
              },
              committed: result => {
                if (!this.db.inTransaction || this.operation(authority.taskId, operationId)?.outcome.state !== 'committing')
                  contentError('CONTENT_COMMIT_INVALID', 'The business commit must follow its final check in the same transaction')
                this.finishCommit(current, operationId, result)
              }
            })
          } catch (error) {
            if (!(error instanceof ContractError) || error.code !== 'CONTENT_RECOMPILE') throw error
            current = currentVersion(); continue
          }
          const outcome = this.operation(authority.taskId, operationId)?.outcome
          if (outcome?.state === 'committed') return outcome
          return this.setOutcome(authority.taskId, unknownOutcome(operationId))
        }
        const candidate = await adapter.prepare?.(intent)
        const result = this.db.transaction(() => {
          const live = currentVersion()
          if (live.version !== current.version) { current = live; return null }
          this.setOutcome(authority.taskId, { operationId, state: 'committing' })
          return this.finishCommit(current, operationId, adapter.commit!(intent, candidate))
        }).immediate()
        if (result) return result
      }
    } catch (error) {
      if (!this.db.open) throw error
      const saved = this.operation(authority.taskId, operationId)?.outcome
      if (saved?.state === 'committed' || saved?.state === 'unknown') return saved
      if (execution.signal.reason instanceof ContractError && execution.signal.reason.code === 'HARNESS_HOST_INTERRUPTED') throw execution.signal.reason
      if (error instanceof ContractError && error.code === 'HARNESS_OPERATION_UNKNOWN') return this.setOutcome(authority.taskId, unknownOutcome(operationId, error.message))
      if (execution.signal.aborted || error instanceof ContractError && ['HARNESS_LEASE_EXPIRED', 'HARNESS_LEASE_INVALID', 'HARNESS_RUN_FENCED'].includes(error.code))
        return this.setOutcome(authority.taskId, { operationId, state: 'cancelled',
          ...(error instanceof ContractError ? { code: error.code, message: error.message } : { code: 'CONTENT_EDIT_CANCELLED', message: 'The content operation was cancelled.' }) })
      return this.setOutcome(authority.taskId, { operationId, state: 'not_applied', code: error instanceof ContractError ? error.code : 'CONTENT_COMMIT_FAILED',
        message: error instanceof ContractError ? error.message : 'The content change was not committed', ...(error instanceof ContentConflict ? { locations: error.locations }
          : error instanceof ContractError && error.diagnostic?.issues.length ? { locations: error.diagnostic.issues.map(issue => issue.path) } : {}),
        ...(error instanceof ContractError && error.diagnostic ? { diagnostic: error.diagnostic } : {}),
        ...(error instanceof ContractError && error.suggestion ? { suggestion: error.suggestion } : {}) })
    } finally { this.inFlight.delete(operationId) }
  }

  private readonly inFlight = new Set<string>()

  private finishCommit(current: ContentSnapshot, operationId: string, result: ContentCommit): ContentOutcome {
    const snapshot = result.snapshot
    if (snapshot.taskId !== current.taskId || snapshot.documentId !== current.documentId || snapshot.version === current.version || snapshot.adapter !== current.adapter || !result.businessRef)
      contentError('CONTENT_COMMIT_INVALID', 'A commit must identify the new confirmed version of the registered document')
    this.index.install(snapshot, current.version)
    if (this.index.get(snapshot)?.version !== snapshot.version) return changed()
    return this.setOutcome(current.taskId, { operationId, state: 'committed', document: documentRef(snapshot), businessRef: result.businessRef })
  }

  writeTools(authority: ContentAuthority, bodyDescription?: string, options?: ContentWriteOptions): HarnessTool[] {
    const edit = (type: string, fields: object, required: string[]) => contentArgs({ type: { const: type }, ...fields }, ['type', ...required])
    const body = { ...(options?.bodySchema ?? { type: 'string' }), ...(bodyDescription ? { description: bodyDescription } : {}) }, placement = { parentId: key, position: { enum: ['before','after','start','end'] }, anchorId: key }
    const variants = { replace: edit('replace', { blockId: key, body }, ['blockId', 'body']), remove: edit('remove', { blockId: key }, ['blockId']),
      insert: edit('insert', { body, ...placement }, ['body', 'parentId', 'position']), move: edit('move', { blockId: key, ...placement }, ['blockId', 'parentId', 'position']) }
    const target = (value: Readonly<Record<string, unknown>>) => typeof value.documentId === 'string' && !value.cursor ? `document:${value.documentId}` : undefined
    return [{
      definition: contentTool('content_submit', options ? 'Edit one document at the given version and return its new version on success. For before/after, use an anchor and its parent; for start/end, use the parent alone. Optional readRefs track additional dependencies. Only committed means applied.'
        : 'Submit a new authorized single-document edit. Read the target blocks completely first and include their readRef values. The host assigns the operation ID. Only committed means applied.',
        contentArgs({ documentId: key, version: key, readRefs: { type: 'array', items: key, minItems: 1, uniqueItems: true },
          edits: { type: 'array', minItems: 1, items: { oneOf: options ? options.operations.map(type => variants[type]) : Object.values(variants) } },
        }, ['documentId', 'version', ...(!options ? ['readRefs'] : []), 'edits'])),
      ...(options ? { parallelTarget: target, refreshResult: true } : {}),
      run: (value, signal, scope) => {
        const input = value as ContentSubmission
        const normalized = options ? { ...input, readRefs: input.readRefs ?? [], edits: input.edits.map(item => 'body' in item ? { ...item, body: options.encodeBody(item.body) } : item) } : input
        return this.submit(authority, normalized, this.toolExecution(scope, signal), undefined, !!options)
      },
      validateReplay: (_input, previous) => { if (previous) this.status(authority, (previous as ContentOutcome).operationId); else authority.valid() },
      refreshReplay: (_input, previous) => this.status(authority, (previous as ContentOutcome).operationId),
      reconcile: key => this.reconcileKey(authority, key)
    }, {
      definition: contentTool('content_status', 'Check an existing edit using the operationId returned by the host. Never submit another edit for an unknown outcome.', contentArgs({ operationId: key }, ['operationId'])),
      interruptibleRead: true, refreshResult: true, run: (value, _signal, scope) => { scope.valid(); return this.status(authority, value.operationId as string) },
      validateReplay: value => { this.status(authority, value.operationId as string) }
    }]
  }

  private toolExecution(scope: ToolScope, signal: AbortSignal): ContentExecution {
    return { operationKey: scope.operationKey, signal, attemptId: scope.attemptId, valid: scope.valid, review: scope.review,
      wait: (subject, pending) => scope.wait({ kind: 'approval', subject }, () => pending(scope.waitingValid)) }
  }

  readTools(authority: ContentAuthority): HarnessTool[] {
    const target = (value: Readonly<Record<string, unknown>>) => typeof value.documentId === 'string' && !value.cursor ? `document:${value.documentId}` : undefined
    return [{
      definition: contentTool('content_list', `List accessible structured documents, without body text.${authority.canPlanEdit ? ' planEditOperations lists changes that can be planned for later approval.' : ''}`, contentArgs({ cursor: key, limit: positive(defaults.list.max_items) })),
      interruptibleRead: true, run: (input, _signal, scope) => { scope.valid(); return this.list(authority, input) },
      validateReplay: (input, previous) => { authority.valid(); if (input.cursor) this.cursor(authority, input.cursor as string, 'list')
        for (const item of (previous as ReturnType<ContentService['list']> | undefined)?.items ?? []) {
          const snapshot = this.snapshot(authority, item.documentId, item.version)
          if (item.operations.length && !authority.allows('write', snapshot)) return denied()
          if (item.planEditOperations?.length && !authority.canPlanEdit?.(snapshot)) return denied()
        } }
    }, {
      definition: contentTool('content_find', 'Find exact block IDs by heading or locator. Omit query to list children. Start with a documentId from content_list, or continue with nextCursor.',
        { ...contentArgs({ documentId: key, version: key, parentId: key, query, cursor: key, limit: positive(defaults.list.max_items) }), anyOf: [{ required: ['documentId'] }, { required: ['cursor'] }] }),
      interruptibleRead: true, parallelTarget: target, run: (input, _signal, scope) => { scope.valid(); return this.find(authority, input) },
      validateReplay: (input, previous) => {
        authority.valid(); if (input.cursor) this.cursor(authority, input.cursor as string, 'find')
        const result = previous as ReturnType<ContentService['find']> | undefined
        if (!result) return
        const snapshot = this.snapshot(authority, result.document.documentId, result.document.version), graph = contentBlocks(snapshot)
        for (const item of result.items) {
          const node = graph.byId.get(item.blockId)
          if (!node || !this.canReadPath(authority, snapshot, graph, node)) return denied()
          if (item.hasChildren && !(graph.children.get(node.id) ?? []).some(child => authority.allows('read', snapshot, child))) return denied()
        }
      }
    }, {
      definition: contentTool('content_read', 'Read one block or subtree. Start with documentId and a blockId from content_find, or continue with nextCursor. A complete read returns the edit baseline.',
        { ...contentArgs({ documentId: key, version: key, blockId: key, bytes: { type: 'integer', minimum: 6, maximum: defaults.read.content_max_chars }, cursor: key }), anyOf: [{ required: ['documentId', 'blockId'] }, { required: ['cursor'] }] }),
      interruptibleRead: true, parallelTarget: target, run: (input, _signal, scope) => { scope.valid(); return this.read(authority, input, scope.operationKey) },
      validateReplay: (input, previous) => {
        authority.valid(); if (input.cursor) this.cursor(authority, input.cursor as string, 'read')
        const result = previous as ReturnType<ContentService['read']> | undefined
        if (result) this.readable(authority, this.snapshot(authority, result.source.documentId, result.source.version), result.source.blockId)
      }
    }]
  }
}

const clip = (value: string) => value.slice(0, 90)
function matches(input: object, saved: object, keys: readonly string[]) {
  return keys.every(key => !(key in input) || (input as Record<string, unknown>)[key] === (saved as Record<string, unknown>)[key])
}

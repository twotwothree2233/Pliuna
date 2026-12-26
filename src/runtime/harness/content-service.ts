import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { ContractError } from '../../shared/validation'
import defaults from '../../shared/contracts/development-defaults.json'
import { contentBlocks, ContentIndex } from './content-index'
import type { HarnessTool, ToolScope } from './model-turn'
import type { ToolResultRef } from './tool-contract'
import { checkDependencies, ContentConflict, dependenciesOverlap, editDependencies, gapAt, type ContentDependencies } from './content-dependencies'
import { gapContext, inlineContext, insertionReceipt, moveReceipt, unavailableSide } from './content-position'
import { blockRef, documentRef, type BlockMetadata, type BoundaryPlacement, type ContentAdapter, type ContentAuthority, type ContentCommit, type ContentIntent, type ContentOutcome, type ContentPhase, type ContentPosition, type ContentPositionContext, type ContentPositionSide, type ContentSnapshot, type ContentSubmission, type Placement, type PositionedSubmission } from './structured-content'

export const contentError = (code: string, message: string): never => { throw new ContractError(code, message) }
const denied = (): never => contentError('CONTENT_ACCESS_DENIED', 'The requested content is not accessible to this work')
const changed = (): never => contentError('CONTENT_VERSION_UNAVAILABLE', 'The requested version is unavailable; reopen the document')
const invalidCursor = (): never => contentError('CONTENT_CURSOR_INVALID', 'Use the continuation from this work and the same selection')
type Cursor = { kind: 'list'; offset: number; refs: ReturnType<typeof documentRef>[]; limit: number }
  | { kind: 'find'; offset: number; limit: number; documentId: string; version: string; parentId: string; query?: string; fragments?: boolean; positions?: boolean }
  | { kind: 'read'; offset: number; documentId: string; version: string; blockId: string; fragmentId?: string; bytes: number; operationKey?: string }
export type ReadEvidence = { documentId: string; version: string; block: BlockMetadata; fragment?: import('./structured-content').ContentFragment }
type Operation = { principal: string; input: PositionedSubmission; dependencies: ContentDependencies; outcome: ContentOutcome }
type ContentExecution = ContentPhase & { operationKey: string; signal: AbortSignal }
type ContentWriteOptions = { operations: readonly ContentSubmission['edits'][number]['type'][]; bodySchema: object; encodeBody(value: unknown): string; positionRefOnly?: boolean;
  delivery?: { location: string; result: (outcome: Extract<ContentOutcome, { state: 'committed' }>) => ToolResultRef } }
const recompile = () => new ContractError('CONTENT_RECOMPILE', 'Content candidate needs the latest version')
const editReceipt = (input: ContentSubmission | PositionedSubmission) => input.edits.some(edit => edit.type === 'insert' || edit.type === 'move') ? { edits: input.edits.map(edit => edit.type) } : {}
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
      CREATE TABLE IF NOT EXISTS harness_content_positions (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL, principal TEXT NOT NULL, document_id TEXT NOT NULL, version TEXT NOT NULL, placement TEXT NOT NULL,
        UNIQUE(task_id,principal,document_id,version,placement));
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
    const snapshot = this.index.get(address, version) ?? changed()
    if (!authority.allows('discover', snapshot)) return denied()
    return this.capabilities(snapshot)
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

  private positionChoices(snapshot: ContentSnapshot, block: BlockMetadata, inline: boolean): ContentPosition[] {
    const canInsert = snapshot.operations.includes('insert')
    if (!canInsert && !snapshot.operations.includes('move')) return []
    const describe = (side: 'before' | 'after') => `${side === 'before' ? 'Before' : 'After'} ${clip(block.title ?? block.locator ?? block.kind)}`
    const choices: ContentPosition[] = block.parentId ? (['before', 'after'] as const).map(side => ({
      label: describe(side), placement: { parentId: block.parentId!, anchorId: block.id, position: side },
    })) : (['start', 'end'] as const).map(position => ({ label: position === 'start' ? 'Start of document' : 'End of document', placement: { parentId: block.id, position } }))
    if (inline && canInsert) choices.push(...(this.adapter(snapshot).positions?.(snapshot, block) ?? []))
    return choices
  }

  private positions(authority: ContentAuthority, snapshot: ContentSnapshot, graph: ReturnType<typeof contentBlocks>, block: BlockMetadata, choices: ContentPosition[]) {
    const lookup = this.db.prepare(`SELECT id FROM harness_content_positions WHERE task_id=? AND principal=? AND document_id=? AND version=? AND placement=?`).pluck()
    const insert = this.db.prepare(`INSERT INTO harness_content_positions VALUES (?,?,?,?,?,?) ON CONFLICT(task_id,principal,document_id,version,placement) DO NOTHING`)
    const visible = (node: BlockMetadata) => this.canReadPath(authority, snapshot, graph, node)
    return choices.map(({ label, placement, inline: location }) => {
      const binding = [snapshot.taskId, authority.principal, snapshot.documentId, snapshot.version, JSON.stringify(placement)] as const
      let id = lookup.get(...binding) as string | undefined
      if (id === undefined) { insert.run(randomUUID(), ...binding); id = lookup.get(...binding) as string }
      const gap = 'boundaryId' in placement ? null : gapAt(graph, placement)
      const context = gap ? gapContext(graph, gap, visible) : inlineContext(block, location, visible)
      return { positionRef: id, label: clip(label), side: placement.position, scope: context.kind, document: documentRef(snapshot),
        context: this.previewPosition(authority, snapshot, graph, context, 120, true) }
    })
  }

  private position(authority: Pick<ContentAuthority, 'taskId' | 'principal'>, ref: string) {
    return this.db.prepare(`SELECT document_id,version,placement FROM harness_content_positions WHERE id=? AND task_id=? AND principal=?`)
      .get(ref, authority.taskId, authority.principal) as { document_id: string; version: string; placement: string } | undefined
  }

  private resolvePositions(authority: Pick<ContentAuthority, 'taskId' | 'principal'>, input: PositionedSubmission): ContentSubmission {
    return { ...input, edits: input.edits.map((edit, ordinal) => {
      if (!('positionRef' in edit)) return edit
      const position = this.position(authority, edit.positionRef)
      if (!position || position.document_id !== input.documentId || position.version !== input.version)
        throw new ContentConflict([`edits/${ordinal}/positionRef`], [{ location: `edits/${ordinal}/positionRef`, reason: 'position' }])
      const placement = JSON.parse(position.placement) as Placement | BoundaryPlacement
      if (edit.type === 'insert') return { type: 'insert', body: edit.body, ...placement }
      if ('boundaryId' in placement) throw new ContractError('CONTENT_EDIT_INVALID', 'Moving a block requires a between-blocks positionRef. Choose one from content_find or content_read.')
      return { type: 'move', blockId: edit.blockId, ...placement }
    }) }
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
      if (snapshot && authority.allows('discover', snapshot)) items.push({ ...ref, title: clip(snapshot.title), rootId: snapshot.rootId,
        operations: authority.allows('write', address) ? snapshot.operations : [],
        ...(snapshot.operations.length && authority.canPlanEdit?.(snapshot) ? { planEditOperations: snapshot.operations } : {}) })
    }
    return { items, nextCursor: this.continuation(authority, offset < from.refs.length ? { ...from, offset } : null) }
  }

  find(authority: ContentAuthority, input: { documentId?: string; version?: string; parentId?: string; query?: string; cursor?: string; limit?: number; fragments?: boolean; positions?: boolean }, includePositions = true) {
    const saved = input.cursor ? this.cursor(authority, input.cursor, 'find') : undefined
    if (saved && !matches(input, saved, ['documentId', 'version', 'parentId', 'query', 'limit', 'fragments', 'positions'])) return invalidCursor()
    const documentId = saved?.documentId ?? input.documentId ?? invalidCursor()
    const snapshot = this.snapshot(authority, documentId, saved?.version ?? input.version), graph = contentBlocks(snapshot)
    const parentId = saved?.parentId ?? input.parentId ?? snapshot.rootId, parent = graph.byId.get(parentId)
    if (!parent || !this.canReadPath(authority, snapshot, graph, parent)) return denied()
    const q = saved?.query ?? input.query, limit = saved?.limit ?? input.limit ?? defaults.list.default_items, offset = saved?.offset ?? 0
    if (saved?.fragments ?? input.fragments) {
      const block = this.readable(authority, snapshot, parentId)
      const parts = this.adapter(snapshot).fragments?.(snapshot, block)
      const matches = parts?.fragments.filter(({ range }) => q === undefined || parts.body.slice(range.start, range.end).toLocaleLowerCase().includes(q.toLocaleLowerCase())) ?? []
      return { document: documentRef(snapshot), parentId, items: [], positions: undefined, fragments: matches.slice(offset, offset + limit), nextCursor: this.continuation(authority, offset + limit < matches.length
        ? { kind: 'find', documentId, version: snapshot.version, parentId, query: q, offset: offset + limit, limit, fragments: true } : null) }
    }
    const visible = (block: BlockMetadata) => {
      for (let current: BlockMetadata | undefined = block; current && current.id !== parentId; current = graph.byId.get(current.parentId ?? ''))
        if (!authority.allows('read', snapshot, current)) return false
      return true
    }
    if (includePositions && (saved?.positions ?? input.positions)) {
      const term = q?.trim().toLocaleLowerCase()
      const candidates = [parent, ...graph.subtree(parentId).filter(block => block.id !== parentId && visible(block))]
        .flatMap(block => this.positionChoices(snapshot, block, true).filter(choice => !term || choice.label.toLocaleLowerCase().includes(term))
          .map(choice => ({ block, choice })))
      const positions = candidates.slice(offset, offset + limit).flatMap(({ block, choice }) => this.positions(authority, snapshot, graph, block, [choice]))
      return { document: documentRef(snapshot), parentId, items: [], positions, nextCursor: this.continuation(authority, offset + limit < candidates.length
        ? { kind: 'find', documentId, version: snapshot.version, parentId, query: q, offset: offset + limit, limit, positions: true } : null) }
    }
    const candidates = (q !== undefined ? graph.subtree(parentId).filter(block => `${block.title ?? ''} ${block.locator ?? ''}`.toLocaleLowerCase().includes(q.toLocaleLowerCase())) : graph.children.get(parentId) ?? []).filter(visible)
    const items = candidates.slice(offset, offset + limit).map(block => ({
      ...blockRef(snapshot, block), parentId: block.parentId, kind: clip(block.kind),
      ...(block.title !== undefined ? { title: clip(block.title) } : {}), ...(block.locator !== undefined ? { locator: clip(block.locator) } : {}),
      hasChildren: (graph.children.get(block.id) ?? []).some(visible), ...(includePositions ? { positions: this.positions(authority, snapshot, graph, block, this.positionChoices(snapshot, block, false)) } : {}),
    }))
    return { document: documentRef(snapshot), ...(includePositions ? { parentId, positions: this.positions(authority, snapshot, graph, parent, this.positionChoices(snapshot, parent, false)) } : {}), items, nextCursor: this.continuation(authority, offset + limit < candidates.length
      ? { kind: 'find', documentId, version: snapshot.version, parentId, query: q, offset: offset + limit, limit } : null) }
  }

  private canReadPath(authority: ContentAuthority, snapshot: ContentSnapshot, graph: ReturnType<typeof contentBlocks>, block: BlockMetadata): boolean {
    for (let node: BlockMetadata | undefined = block; node; node = node.parentId === null ? undefined : graph.byId.get(node.parentId))
      if (!authority.allows('read', snapshot, node)) return false
    return true
  }

  private canReadSubtree(authority: ContentAuthority, snapshot: ContentSnapshot, graph: ReturnType<typeof contentBlocks>, block: BlockMetadata) {
    return this.canReadPath(authority, snapshot, graph, block) && graph.subtree(block.id).every(node => authority.allows('read', snapshot, node))
  }

  readPosition(authority: ContentAuthority, positionRef: string) {
    authority.valid()
    const saved = this.position(authority, positionRef)
    if (!saved) return denied()
    const snapshot = this.snapshot(authority, saved.document_id, saved.version)
    const graph = contentBlocks(snapshot), placement = JSON.parse(saved.placement) as Placement | BoundaryPlacement
    const visible = (node: BlockMetadata) => this.canReadPath(authority, snapshot, graph, node)
    const anchorId = 'boundaryId' in placement ? placement.blockId : placement.anchorId ?? placement.parentId
    const anchor = graph.byId.get(anchorId)
    if (!anchor || !visible(anchor)) return denied()
    const adapter = this.adapter(snapshot)
    let context: ContentPositionContext
    if ('boundaryId' in placement) {
      const option = adapter.positions?.(snapshot, anchor).find(option => isDeepStrictEqual(option.placement, placement))
      if (!option) return changed()
      context = inlineContext(anchor, option.inline, visible)
    } else {
      const gap = gapAt(graph, placement)
      if (!gap) return changed()
      context = gapContext(graph, gap, visible)
    }
    return { document: documentRef(snapshot), positionRef,
      context: this.previewPosition(authority, snapshot, graph, context, Math.floor(defaults.read.content_default_chars / 2)) }
  }

  private previewPosition(authority: ContentAuthority, snapshot: ContentSnapshot, graph: ReturnType<typeof contentBlocks>, context: ContentPositionContext, budget: number, previewOnly = false): ContentPositionContext {
    const adapter = this.adapter(snapshot)
    if (previewOnly && !adapter.previewText) return context
    const preview = (side: ContentPositionSide, preceding: boolean): ContentPositionSide => {
      if (side.kind !== 'content') return side
      const block = graph.byId.get(side.node.blockId)!
      if (!this.canReadSubtree(authority, snapshot, graph, block)) return side
      let text
      try { text = adapter.previewText ? adapter.previewText(snapshot, block) : adapter.read(snapshot, block) }
      catch (error) { if (error instanceof ContractError) return side; throw error }
      const boundary = context.kind === 'within-block' ? context.boundary?.offset : preceding ? text.body.length : 0
      if (boundary === undefined || boundary < 0 || boundary > text.body.length) return unavailableSide
      let start = preceding ? Math.max(0, boundary - budget) : boundary
      let end = preceding ? boundary : Math.min(text.body.length, boundary + budget)
      // Do not split a surrogate pair at an excerpt edge.
      if (start < end && /[\uDC00-\uDFFF]/u.test(text.body[start]!)) start++
      if (end > start && /[\uD800-\uDBFF]/u.test(text.body[end - 1]!)) end--
      return { ...side, excerpt: { text: text.body.slice(start, end), format: text.format, range: { start, end, unit: 'utf16' },
        truncated: preceding ? start > 0 : end < text.body.length } }
    }
    return { ...context, previous: preview(context.previous, true), next: preview(context.next, false) }
  }

  private validatePositionReplay(authority: ContentAuthority, snapshot: ContentSnapshot, contexts: readonly ContentPositionContext[]) {
    const graph = contentBlocks(snapshot)
    for (const context of contexts) {
      if (context.container) {
        const block = graph.byId.get(context.container.blockId)
        if (!block || !this.canReadPath(authority, snapshot, graph, block)) return denied()
      }
      for (const side of [context.previous, context.next]) if (side.kind === 'content') {
        const block = graph.byId.get(side.node.blockId)
        if (!block || !(side.excerpt ? this.canReadSubtree(authority, snapshot, graph, block) : this.canReadPath(authority, snapshot, graph, block))) return denied()
      }
    }
  }

  protected readable(authority: ContentAuthority, snapshot: ContentSnapshot, blockId: string): BlockMetadata {
    const graph = contentBlocks(snapshot), nodes = graph.subtree(blockId)
    if (!nodes.length || !this.canReadPath(authority, snapshot, graph, nodes[0]!) || nodes.some(node => !authority.allows('read', snapshot, node))) return denied()
    return nodes[0]!
  }

  read(authority: ContentAuthority, input: { documentId?: string; version?: string; blockId?: string; fragmentId?: string; bytes?: number; cursor?: string }, operationKey?: string, includePositions = true) {
    const saved = input.cursor ? this.cursor(authority, input.cursor, 'read') : undefined
    if (saved && !matches(input, saved, ['documentId', 'version', 'blockId', 'fragmentId', 'bytes'])) return invalidCursor()
    const documentId = saved?.documentId ?? input.documentId ?? invalidCursor(), blockId = saved?.blockId ?? input.blockId ?? invalidCursor()
    const snapshot = this.snapshot(authority, documentId, saved?.version ?? input.version), block = this.readable(authority, snapshot, blockId)
    const fragmentId = saved?.fragmentId ?? input.fragmentId, adapter = this.adapter(snapshot)
    if (fragmentId && !saved && input.version === undefined) return contentError('CONTENT_FRAGMENT_UNAVAILABLE', 'Use the exact version from content_find with the fragmentId.')
    const parts = fragmentId ? adapter.fragments?.(snapshot, block) : undefined
    const fragment = parts?.fragments.find(part => part.id === fragmentId)
    if (fragmentId && !fragment) return contentError('CONTENT_FRAGMENT_UNAVAILABLE', 'Use content_find with fragments enabled at the requested block and version.')
    const { body, format } = fragment && parts ? { body: parts.body.slice(fragment.range.start, fragment.range.end), format: parts.format } : adapter.read(snapshot, block)
    const bytes = saved?.bytes ?? input.bytes ?? defaults.read.content_default_chars, offset = saved?.offset ?? 0
    let end = offset, size = 0
    for (const char of body.slice(offset)) {
      const step = Buffer.byteLength(JSON.stringify(char)) - 2
      if (size + step > bytes) break
      end += char.length; size += step
    }
    const complete = end === body.length, ownerKey = saved?.operationKey ?? operationKey
    const ref = complete ? this.recordRead(authority, { documentId, version: snapshot.version, block, ...(fragment ? { fragment } : {}) }, ownerKey) : undefined
    const choices = ref && includePositions && !fragment ? this.positionChoices(snapshot, block, true) : undefined
    const positionLimit = defaults.list.default_items
    return { source: blockRef(snapshot, block), format, body: body.slice(offset, end), complete,
      ...(fragment ? { fragment } : {}), ...(ref ? { readRef: ref } : {}), ...(choices ? {
        positions: this.positions(authority, snapshot, contentBlocks(snapshot), block, choices.slice(0, positionLimit)),
        ...(choices.length > positionLimit ? { positionCursor: this.continuation(authority, { kind: 'find', documentId, version: snapshot.version, parentId: block.id,
          offset: positionLimit, limit: positionLimit, positions: true }) } : {}) } : {}), nextCursor: this.continuation(authority, complete ? null : {
        kind: 'read', documentId, version: snapshot.version, blockId, fragmentId, bytes, offset: end, operationKey: ownerKey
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

  private mapFragment(current: ContentSnapshot, dependency: NonNullable<ContentDependencies['fragments']>[number]) {
    const baseline = this.index.get(current, dependency.version), now = current.blocks.find(block => block.id === dependency.block.id)
    if (!baseline || !now || now.parentId !== dependency.block.parentId || now.positionRevision !== dependency.block.positionRevision) return
    if (now.revision === dependency.block.revision) return dependency.fragment
    return this.adapter(current).remapFragment?.(baseline, current, dependency.block, now, dependency.fragment)
  }

  private authorizeOperation(authority: ContentAuthority, operation: Operation | null): Operation {
    authority.valid()
    if (!operation || operation.principal !== authority.principal) return denied()
    const snapshot = this.snapshot(authority, operation.input.documentId, operation.input.version)
    const input = this.resolvePositions(authority, operation.input)
    if (operation.outcome.state === 'committed' && input.edits.some(edit => edit.type === 'insert')) {
      // The owner may still inspect a completed insert after losing access to
      // an anchor or inserted block. Recheck visibility on the returned facts.
      this.writable(authority, snapshot, { ...input, edits: input.edits.filter(edit => edit.type !== 'insert') })
      return operation
    }
    this.writable(authority, snapshot, input)
    if ([...operation.dependencies.reads, ...(operation.dependencies.fragments ?? []).map(item => item.block)].some(block => !authority.allows('read', snapshot, block))) return denied()
    if (operation.outcome.state === 'committed') {
      const result = this.snapshot(authority, operation.outcome.document.documentId, operation.outcome.document.version)
      const updated = new Set([...input.edits.flatMap(edit => 'blockId' in edit ? [edit.blockId] : []), ...(operation.outcome.landings ?? []).map(landing => landing.blockId)])
      if (result.blocks.some(block => (updated.has(block.id) || block.id.startsWith(`revision-${operation.outcome.operationId}-`)) &&
        !authority.allows('read', result, block))) return denied()
    }
    return operation
  }

  private authorizeReceipt(authority: ContentAuthority, operationId: string, previous: unknown) {
    this.authorizeOperation(authority, this.operation(authority.taskId, operationId))
    const receipt = previous as ContentOutcome | undefined
    if (receipt?.state !== 'committed') return
    if (receipt.operationId !== operationId) return denied()
    const snapshot = this.snapshot(authority, receipt.document.documentId, receipt.document.version)
    const graph = contentBlocks(snapshot)
    const check = (id: string) => {
      const block = graph.byId.get(id)
      if (!block || !this.canReadPath(authority, snapshot, graph, block)) return denied()
    }
    for (const landing of receipt.landings ?? []) check(landing.blockId)
    const contexts: ContentPositionContext[] = []
    for (const entry of [...(receipt.insertions ?? []), ...(receipt.moves ?? [])]) {
      if (entry.state !== 'available') continue
      for (const node of 'inserted' in entry ? entry.inserted : [entry.moved]) check(node.blockId)
      contexts.push(entry.context)
    }
    this.validatePositionReplay(authority, snapshot, contexts)
  }

  private visibleOutcome(authority: ContentAuthority, input: PositionedSubmission, outcome: ContentOutcome): ContentOutcome {
    if (outcome.state !== 'committed' || !input.edits.some(edit => edit.type === 'insert' || edit.type === 'move')) return outcome
    const resolved = this.resolvePositions(authority, input)
    const address = { ...outcome.document, taskId: authority.taskId }
    const snapshot = this.index.get(address, address.version)
    const graph = snapshot && contentBlocks(snapshot)
    const visible = (block: BlockMetadata) => !!(snapshot && graph && this.canReadPath(authority, snapshot, graph, block))
    const { landings, ...receipt } = outcome
    const safeLandings = landings?.filter(({ blockId }) => {
      const node = graph?.byId.get(blockId)
      return node && visible(node)
    })
    const insertions = resolved.edits.flatMap((edit, ordinal) => {
      if (edit.type !== 'insert') return []
      const unavailable = { edit: ordinal, state: 'unavailable' } as const
      if (!snapshot || !graph) return [unavailable]
      try { return [insertionReceipt(snapshot, graph, this.adapters.get(snapshot.adapter), ordinal,
        (landings ?? []).filter(landing => landing.edit === ordinal), 'boundaryId' in edit, visible)] }
      catch (error) {
        if (!(error instanceof ContractError)) throw error
        return [unavailable]
      }
    })
    const moves = resolved.edits.flatMap((edit, ordinal) => edit.type === 'move'
      ? [moveReceipt(graph, ordinal, edit.blockId, landings ?? [], visible)] : [])
    return { ...receipt, ...(safeLandings?.length ? { landings: safeLandings } : {}),
      ...(insertions.length ? { insertions } : {}), ...(moves.length ? { moves } : {}) }
  }

  status(authority: ContentAuthority, operationId: string): ContentOutcome {
    const operation = this.authorizeOperation(authority, this.operation(authority.taskId, operationId))
    const outcome = this.reconcile(operation, authority.taskId)
    if (outcome !== operation.outcome) this.authorizeOperation(authority, { ...operation, outcome })
    return this.visibleOutcome(authority, operation.input, outcome)
  }

  /** Called after the kernel establishes that this is the original tool call. */
  reconcileKey(authority: ContentAuthority, key: string): { confirmed: false; notDispatched: true } | { confirmed: true; result: ContentOutcome } {
    authority.valid()
    const found = this.byKey(authority, key)
    if (!found) return { confirmed: false, notDispatched: true }
    const result = this.status(authority, found.outcome.operationId)
    return ['registered', 'awaiting_approval'].includes(result.state) ? { confirmed: false, notDispatched: true } : { confirmed: true, result }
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
    const address = { taskId, documentId: input.documentId }, base = this.index.get(address, input.version) ?? changed(), current = this.index.get(address) ?? changed()
    let proof
    try { proof = this.adapter(base).confirm?.({ address, operationId: outcome.operationId, current }) ?? 'unknown' }
    catch (error) { if (!(error instanceof ContractError)) throw error; proof = 'unknown' as const }
    if (proof === 'not_applied') return this.setOutcome(taskId, { operationId: outcome.operationId, state: 'not_applied', code: 'CONTENT_NOT_APPLIED', message: 'The original operation did not apply' })
    if (proof !== 'unknown' && proof.snapshot?.version === proof.version && !this.index.get(address, proof.version)) {
      const confirmed = proof
      try {
        return this.db.transaction(() => {
          checkDependencies(this.index.get(address) ?? changed(), operation.dependencies)
          return this.finishCommit(current, outcome.operationId, { snapshot: confirmed.snapshot!, businessRef: confirmed.businessRef, landings: confirmed.landings },
            this.resolvePositions({ taskId, principal: operation.principal }, input))
        }).immediate()
      } catch (error) { if (!(error instanceof ContractError)) throw error }
    }
    if (proof !== 'unknown' && proof.businessRef && proof.version && (this.index.get(address, proof.version) || input.edits.some(edit => edit.type === 'insert')))
      return this.setOutcome(taskId, { operationId: outcome.operationId, state: 'committed', document: { documentId: input.documentId, version: proof.version }, businessRef: proof.businessRef,
        ...(proof.landings?.length ? { landings: proof.landings } : {}), ...editReceipt(input) })
    return outcome.state === 'unknown' && outcome.code ? outcome : this.setOutcome(taskId, unknownOutcome(outcome.operationId))
  }

  private checkPending(current: ContentSnapshot, own: string, dependencies: ContentDependencies): void {
    this.reconcileInterrupted(current.taskId, current.documentId)
    const rows = this.db.prepare(`SELECT dependencies FROM harness_content_operations
      WHERE task_id=? AND document_id=? AND state IN ('committing','unknown') AND id!=?`).all(current.taskId, current.documentId, own) as { dependencies: string }[]
    if (rows.some(row => dependenciesOverlap(current, dependencies, JSON.parse(row.dependencies), part => this.mapFragment(current, part))))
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

  async submit(authority: ContentAuthority, supplied: PositionedSubmission, execution: ContentExecution, replayId?: string, inferTargets = false): Promise<ContentOutcome> {
    const guard = (phase: ContentPhase, candidateAttemptId?: string) => { execution.signal.throwIfAborted(); phase.valid(candidateAttemptId); authority.valid() }
    guard(execution)
    const input = this.resolvePositions(authority, supplied)
    if (!input.edits.length) contentError('CONTENT_EDIT_INVALID', 'Supply at least one edit')
    const baseline = this.snapshot(authority, input.documentId, input.version)
    if (!authority.allows('write', baseline)) return denied()
    const adapter = this.adapter(baseline)
    if (!adapter.commit && !adapter.publish) return denied()
    const original = replayId ? this.operation(authority.taskId, replayId) : this.byKey(authority, execution.operationKey)
    const saved = replayId || original ? this.authorizeOperation(authority, original) : null
    if (saved && !isDeepStrictEqual(saved.input, supplied)) contentError('CONTENT_OPERATION_REUSED', 'The original operation retains its exact input')
    if (saved && (replayId || !['registered', 'awaiting_approval'].includes(saved.outcome.state))) return this.status(authority, saved.outcome.operationId)
    if (!inferTargets) this.writable(authority, baseline, input)
    const operationId = saved?.outcome.operationId ?? randomUUID()
    const evidence = input.readRefs.map(ref => this.evidence(authority, ref))
    const baselineGraph = contentBlocks(baseline)
    const dependencies = saved?.dependencies ?? editDependencies(baseline, input.edits, evidence, inferTargets, id => {
      const block = baselineGraph.byId.get(id)
      return !!block && this.canReadSubtree(authority, baseline, baselineGraph, block)
    })
    if (inferTargets) this.writable(authority, baseline, input)
    if ([...dependencies.reads, ...(dependencies.fragments ?? []).map(item => item.block)].some(block => !authority.allows('read', baseline, block))) return denied()
    if (!saved) this.db.prepare('INSERT INTO harness_content_operations VALUES (?,?,?,?,?,?,?,?,?)').run(operationId,
      authority.taskId, input.documentId, authority.principal, execution.operationKey, JSON.stringify(supplied), JSON.stringify(dependencies), JSON.stringify({ operationId, state: 'registered' }), 'registered')
    if (this.inFlight.has(operationId)) return this.status(authority, operationId)
    this.inFlight.add(operationId)
    let active: ContentPhase
    const currentVersion = (phase: ContentPhase) => {
      guard(phase)
      const current = this.snapshot(authority, input.documentId)
      checkDependencies(current, dependencies)
      this.writable(authority, current, input)
      const graph = contentBlocks(current)
      if ([...dependencies.reads, ...(dependencies.fragments ?? []).map(item => item.block)].some(read => {
        const live = graph.byId.get(read.id)
        return live && !this.canReadPath(authority, current, graph, live)
      })) return denied()
      for (const part of dependencies.fragments ?? []) if (!this.mapFragment(current, part)) {
        const location = `${part.block.id}/${part.fragment.id}`
        throw new ContentConflict([location], [{ location, reason: part.write ? 'target' : 'dependency' }])
      }
      this.checkPending(current, operationId, dependencies)
      return current
    }
    const bind = (phase: ContentPhase): ContentPhase => {
      const bound: ContentPhase = { attemptId: phase.attemptId, valid: id => guard(phase, id), wait: async (subject, pending) => {
        guard(phase)
        this.setOutcome(authority.taskId, { operationId, state: 'awaiting_approval' })
        if (!phase.wait) {
          const value = await pending({ valid: bound.valid, review: () => contentError('HARNESS_APPROVAL_UNAVAILABLE', 'Approval review requires a host approval segment') })
          currentVersion(bound)
          return { value, phase: bound }
        }
        const { value, phase: resumed } = await phase.wait(subject, waiting => pending({ ...waiting, valid: () => guard(waiting) }))
        currentVersion(resumed)
        return { value, phase: active = bind(resumed) }
      } }
      return bound
    }
    try {
      active = bind(execution)
      let current = currentVersion(active)
      for (;;) {
        const liveInput = { ...input, edits: input.edits.map(edit => {
          if (edit.type !== 'replace_fragment') return edit
          const part = dependencies.fragments?.find(part => part.block.id === edit.blockId && part.fragment.id === edit.fragmentId && part.write)
          const live = part && this.mapFragment(current, part)
          if (!live) throw new ContentConflict([edit.blockId], [{ location: edit.blockId, reason: 'target' }])
          return { ...edit, fragmentId: live.id }
        }) }
        const makeIntent = (phase: ContentPhase): ContentIntent => ({ ...phase, operationId, principal: authority.principal, submission: liveInput,
          baseline, current, signal: execution.signal, dependencies: dependencies.reads })
        const initial = active, intent = makeIntent(initial)
        if (adapter.publish) {
          const ready = (phase = initial) => {
            if (phase !== active) contentError('HARNESS_LEASE_EXPIRED', 'The publication no longer owns the current content attempt')
            if (currentVersion(phase).version !== intent.current.version) throw recompile()
          }
          try {
            await adapter.publish(intent, { check: ready,
              committing: phase => {
                if (!this.db.inTransaction) contentError('CONTENT_COMMIT_INVALID', 'Content publication requires a shared transaction')
                ready(phase); this.setOutcome(authority.taskId, { operationId, state: 'committing' })
              },
              committed: (result, phase) => {
                if (!this.db.inTransaction || this.operation(authority.taskId, operationId)?.outcome.state !== 'committing')
                  contentError('CONTENT_COMMIT_INVALID', 'The business commit must follow its final check in the same transaction')
                const eligible = phase ?? initial
                if (eligible !== active) contentError('HARNESS_LEASE_EXPIRED', 'The publication no longer owns the current content attempt')
                guard(eligible)
                this.finishCommit(current, operationId, result, input)
              }
            })
          } catch (error) {
            if (!(error instanceof ContractError) || error.code !== 'CONTENT_RECOMPILE') throw error
            current = currentVersion(active); continue
          }
          const outcome = this.operation(authority.taskId, operationId)?.outcome
          if (outcome?.state === 'committed') return this.visibleOutcome(authority, supplied, outcome)
          return this.setOutcome(authority.taskId, unknownOutcome(operationId))
        }
        const candidate = await adapter.prepare?.(intent)
        const result = this.db.transaction(() => {
          const live = currentVersion(active)
          if (live.version !== current.version) { current = live; return null }
          this.setOutcome(authority.taskId, { operationId, state: 'committing' })
          return this.finishCommit(current, operationId, adapter.commit!(makeIntent(active), candidate), input)
        }).immediate()
        if (result) return this.visibleOutcome(authority, supplied, result)
      }
    } catch (error) {
      if (!this.db.open) throw error
      const saved = this.operation(authority.taskId, operationId)?.outcome
      if (saved?.state === 'committed' || saved?.state === 'unknown') return this.visibleOutcome(authority, supplied, saved)
      if (execution.signal.reason instanceof ContractError && execution.signal.reason.code === 'HARNESS_HOST_INTERRUPTED') throw execution.signal.reason
      if (saved?.state === 'committing' || error instanceof ContractError && error.code === 'HARNESS_OPERATION_UNKNOWN')
        return this.setOutcome(authority.taskId, unknownOutcome(operationId, error instanceof ContractError ? error.message : undefined))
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

  private finishCommit(current: ContentSnapshot, operationId: string, result: ContentCommit, input: ContentSubmission): ContentOutcome {
    const snapshot = result.snapshot
    if (snapshot.taskId !== current.taskId || snapshot.documentId !== current.documentId || snapshot.version === current.version || snapshot.adapter !== current.adapter || !result.businessRef)
      contentError('CONTENT_COMMIT_INVALID', 'A commit must identify the new confirmed version of the registered document')
    this.index.install(snapshot, current.version)
    if (this.index.get(snapshot)?.version !== snapshot.version) return changed()
    return this.setOutcome(current.taskId, { operationId, state: 'committed', document: documentRef(snapshot), businessRef: result.businessRef, ...editReceipt(input),
      ...(result.landings?.length ? { landings: result.landings } : {}) })
  }

  writeTools(authority: ContentAuthority, bodyDescription?: string, options?: ContentWriteOptions, includePositions = true): HarnessTool[] {
    const edit = (type: string, fields: object, required: string[]) => contentArgs({ type: { const: type }, ...fields }, ['type', ...required])
    const body = { ...(options?.bodySchema ?? { type: 'string' }), ...(bodyDescription ? { description: bodyDescription } : {}) }, placement = { parentId: key, position: { enum: ['before','after','start','end'] }, anchorId: key }
    const variants = { replace: edit('replace', { blockId: key, body }, ['blockId', 'body']), remove: edit('remove', { blockId: key }, ['blockId']),
      replace_fragment: edit('replace_fragment', { blockId: key, fragmentId: key, body: { type: 'string', description: 'Replacement Markdown for just this fragment, including its list marker if any.' } }, ['blockId', 'fragmentId', 'body']),
      insert: edit('insert', { body, ...placement }, ['body', 'parentId', 'position']), move: edit('move', { blockId: key, ...placement }, ['blockId', 'parentId', 'position']) }
    const section = edit('insert', { blockId: key, boundaryId: key, position: { enum: ['start', 'end'] }, body: { type: 'string', description: 'Markdown to add at the section boundary.' } }, ['blockId', 'boundaryId', 'position', 'body'])
    const positioned = edit('insert', { positionRef: { ...key, description: 'Use the exact reference from content_find with positions:true or content_read. For an insertion within Markdown, use a Markdown string as the body.' }, body }, ['positionRef', 'body'])
    const positionedMove = edit('move', { blockId: key, positionRef: { ...key, description: 'A between-blocks destination from content_find or content_read.' } }, ['blockId', 'positionRef'])
    const target = (value: Readonly<Record<string, unknown>>) => typeof value.documentId === 'string' && !value.cursor ? `document:${value.documentId}` : undefined
    const shape = (referencesOnly = false) => contentArgs({ documentId: key, version: key, readRefs: { type: 'array', items: key, uniqueItems: true },
      edits: { type: 'array', minItems: 1, items: { oneOf: [
        ...(options ? options.operations.filter(type => !referencesOnly || type !== 'insert').map(type => variants[type]) : Object.entries(variants).filter(([type]) => type !== 'replace_fragment').map(([, schema]) => schema)),
        ...(options?.positionRefOnly && !referencesOnly ? [section] : []), ...(includePositions && (!options || options.operations.includes('insert')) ? [positioned] : []),
        ...(includePositions && (!options || options.operations.includes('move')) ? [positionedMove] : []),
      ] } },
    }, ['documentId', 'version', 'edits'])
    return [{
      definition: contentTool('content_submit', (options ? 'Commit edits to one document as one version. readRefs identify complete baseline reads.'
        : 'Submit a new authorized single-document edit. Include any required complete baseline readRefs.') +
        (options?.operations.includes('replace_fragment') ? ' Use replace_fragment to change only one paragraph or list item, with the readRef from reading that exact fragment. Use replace to replace an entire block.' : '') +
        (includePositions ? ' For insertion use a positionRef from content_find or content_read. A move can use a between-blocks positionRef. Compare both sides and the position type; a longer preview is optional.' : '') + ' Only committed means applied.', shape()),
      ...(options?.positionRefOnly ? { offerParameters: shape(true), enforceOfferParameters: true,
        argumentHint: (value: Readonly<Record<string, unknown>>) => {
          const edits = value.edits as PositionedSubmission['edits'] | undefined
          const index = Array.isArray(edits) ? edits.findIndex(item => item?.type === 'insert' &&
            (!('positionRef' in item) || !item.positionRef || ['parentId', 'anchorId', 'position', 'boundaryId', 'blockId'].some(field => field in item))) : -1
          return index < 0 ? undefined : { path: `/arguments/edits/${index}/positionRef`,
            expected: 'A positionRef issued by the current document query',
            fix: 'Use content_find with positions:true or content_read to get a positionRef at this version. For this insert supply only type, positionRef and body.' }
        } } : {}),
      contract: { version: 1, effect: 'content-write', ...(options?.delivery ? { delivery: { location: options.delivery.location, receiptOnly: true as const } } : {}), evidence: value => {
        const outcome = value as ContentOutcome
        const { operationId } = outcome
        if (outcome.state === 'committed') return { state: 'confirmed', operationId, results: [
          options?.delivery?.result(outcome) ?? { kind: 'document', id: outcome.document.documentId, version: outcome.document.version, locator: outcome.businessRef },
        ] }
        return { state: outcome.state === 'unknown' ? 'unknown' : outcome.state === 'not_applied' || outcome.state === 'cancelled' ? 'not_applied' : 'pending', operationId }
      }, authorize: (value, phase) => {
        // The content service checks the current position and authorization at
        // its transaction boundary. Its lease guard can also run after DML.
        if (phase === 'commit') return
        const input = this.resolvePositions(authority, value as PositionedSubmission)
        authority.valid()
        this.writable(authority, this.snapshot(authority, input.documentId, input.version), input)
      } },
      ...(options ? { parallelTarget: target, refreshResult: true } : {}),
      run: (value, signal, scope) => {
        const input = value as PositionedSubmission
        const normalized = { ...input, readRefs: input.readRefs ?? [], edits: options ? input.edits.map(item => 'body' in item ? { ...item, body: options.encodeBody(item.body) } : item) : input.edits }
        return this.submit(authority, normalized, this.toolExecution(scope, signal), undefined, !!options)
      },
      validateReplay: (_input, previous) => {
        if (previous) this.authorizeReceipt(authority, (previous as ContentOutcome).operationId, previous)
        else authority.valid()
      },
      refreshReplay: (_input, previous) => this.status(authority, (previous as ContentOutcome).operationId),
      inspectOperation: key => {
        const original = this.byKey(authority, key)
        return original && this.status(authority, original.outcome.operationId)
      },
      reconcile: key => this.reconcileKey(authority, key)
    }, {
      definition: contentTool('content_status', 'Check an existing edit using the operationId returned by the host. Never submit another edit for an unknown outcome.', contentArgs({ operationId: key }, ['operationId'])),
      interruptibleRead: true, refreshResult: true, run: (value, _signal, scope) => { scope.valid(); return this.status(authority, value.operationId as string) },
      validateReplay: (value, previous) => this.authorizeReceipt(authority, value.operationId as string, previous)
    }]
  }

  private toolExecution(scope: ToolScope, signal: AbortSignal): ContentExecution {
    return { operationKey: scope.operationKey, signal, attemptId: scope.attemptId, valid: scope.valid,
      wait: async (subject, pending) => {
        const next = await scope.wait({ kind: 'approval', subject }, pending)
        return { value: next.value, phase: this.toolExecution(next.scope, signal) }
      } }
  }

  readTools(authority: ContentAuthority, includePositions = true): HarnessTool[] {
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
      definition: contentTool('content_find', 'Find exact block IDs by heading or locator. Omit query to list children. Set fragments:true and parentId to a block ID to list its editable fragments or search their text. Use a documentId from content_list, or continue with nextCursor.' +
        (includePositions ? ' Set positions:true to find exact insertion locations, including within Markdown sections; query can match their heading or label. Each position shows its immediate previous and next sides. Continue using nextCursor.' : ''),
        { ...contentArgs({ documentId: key, version: key, parentId: key, query, cursor: key, fragments: { type: 'boolean' }, ...(includePositions ? { positions: { type: 'boolean' } } : {}), limit: positive(defaults.list.max_items) }), anyOf: [{ required: ['documentId'] }, { required: ['cursor'] }] }),
      interruptibleRead: true, parallelTarget: target, run: (input, _signal, scope) => { scope.valid(); return this.find(authority, input, includePositions) },
      validateReplay: (input, previous) => {
        authority.valid(); if (input.cursor) this.cursor(authority, input.cursor as string, 'find')
        const result = previous as ReturnType<ContentService['find']> | undefined
        if (!result) return
        const snapshot = this.snapshot(authority, result.document.documentId, result.document.version), graph = contentBlocks(snapshot)
        const parent = graph.byId.get(result.parentId ?? snapshot.rootId)
        if (!parent || !this.canReadPath(authority, snapshot, graph, parent)) return denied()
        if (result.fragments) this.readable(authority, snapshot, parent.id)
        for (const item of result.items) {
          const node = graph.byId.get(item.blockId)
          if (!node || !this.canReadPath(authority, snapshot, graph, node)) return denied()
          if (item.hasChildren && !(graph.children.get(node.id) ?? []).some(child => authority.allows('read', snapshot, child))) return denied()
        }
        this.validatePositionReplay(authority, snapshot, [...(result.positions ?? []), ...result.items.flatMap(item => item.positions ?? [])].map(position => position.context).filter(Boolean))
      }
    }, {
      definition: contentTool('content_read', 'Read one block or subtree. Add fragmentId and its exact version to read only a listed fragment. Use a documentId and blockId from content_find, or continue with nextCursor. A complete read returns the edit baseline for that exact scope.' +
        (includePositions ? ' Optionally give only positionRef for a longer preview on both sides. Continue more positions with content_find using positionCursor.' : ''),
        { ...contentArgs({ documentId: key, version: key, blockId: key, fragmentId: key, bytes: { type: 'integer', minimum: 6, maximum: defaults.read.content_max_chars }, cursor: key,
          ...(includePositions ? { positionRef: key } : {}) }), anyOf: [
            { required: ['documentId', 'blockId'], not: { required: ['positionRef'] } }, { required: ['cursor'], not: { required: ['positionRef'] } },
            ...(includePositions ? [{ required: ['positionRef'], maxProperties: 1 }] : []),
          ] }),
      interruptibleRead: true, parallelTarget: target, run: (input, _signal, scope) => {
        scope.valid()
        return includePositions && typeof input.positionRef === 'string' ? this.readPosition(authority, input.positionRef) : this.read(authority, input, scope.operationKey, includePositions)
      },
      validateReplay: (input, previous) => {
        authority.valid(); if (input.cursor) this.cursor(authority, input.cursor as string, 'read')
        const result = previous as ReturnType<ContentService['read']> | ReturnType<ContentService['readPosition']> | undefined
        if (!result) return
        if ('positionRef' in result) {
          const saved = this.position(authority,result.positionRef)
          if (!saved) return denied()
          this.validatePositionReplay(authority,this.snapshot(authority,saved.document_id,saved.version),[result.context])
        } else {
          const snapshot = this.snapshot(authority, result.source.documentId, result.source.version)
          this.readable(authority, snapshot, result.source.blockId)
          this.validatePositionReplay(authority, snapshot, (result.positions ?? []).map(position => position.context).filter(Boolean))
        }
      }
    }]
  }
}

const clip = (value: string) => value.slice(0, 90)
function matches(input: object, saved: object, keys: readonly string[]) {
  return keys.every(key => !(key in input) || (input as Record<string, unknown>)[key] === (saved as Record<string, unknown>)[key])
}

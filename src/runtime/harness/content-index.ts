import type Database from 'better-sqlite3'
import { isDeepStrictEqual } from 'node:util'
import { ContractError } from '../../shared/validation'
import type { BlockMetadata, ContentAddress, ContentSnapshot } from './structured-content'

const invalid = (message: string): never => { throw new ContractError('CONTENT_REGISTRATION_INVALID', message) }
const changed = (): never => { throw new ContractError('CONTENT_VERSION_CHANGED', 'The current content version changed') }
type Row = { body: string }

export function contentBlocks(snapshot: ContentSnapshot) {
  const byId = new Map(snapshot.blocks.map(block => [block.id, block]))
  const children = new Map<string, BlockMetadata[]>()
  for (const block of snapshot.blocks) if (block.parentId !== null) {
    const childList = children.get(block.parentId) ?? []
    childList.push(block); children.set(block.parentId, childList)
  }
  const subtree = (id: string) => {
    const root = byId.get(id)
    if (!root) return []
    const pending = [root], found: BlockMetadata[] = [], visited = new Set<string>()
    while (pending.length) {
      const block = pending.pop()!
      if (visited.has(block.id)) invalid('The content hierarchy contains a cycle')
      found.push(block); visited.add(block.id)
      const next = children.get(block.id) ?? []
      for (let i = next.length - 1; i >= 0; i--) pending.push(next[i]!)
    }
    return found
  }
  return { byId, children, subtree }
}

export class ContentIndex {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS harness_content_versions (
      task_id TEXT NOT NULL, document_id TEXT NOT NULL, version TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(task_id,document_id,version));
      CREATE TABLE IF NOT EXISTS harness_content_heads (
      task_id TEXT NOT NULL, document_id TEXT NOT NULL, version TEXT NOT NULL,
      PRIMARY KEY(task_id,document_id));`)
  }

  get(address: ContentAddress, version?: string): ContentSnapshot | null {
    const row = (version === undefined
      ? this.db.prepare(`SELECT v.body FROM harness_content_heads h JOIN harness_content_versions v USING(task_id,document_id,version)
          WHERE h.task_id=? AND h.document_id=?`).get(address.taskId, address.documentId)
      : this.db.prepare('SELECT body FROM harness_content_versions WHERE task_id=? AND document_id=? AND version=?').get(address.taskId, address.documentId, version)) as Row | undefined
    return row ? JSON.parse(row.body) as ContentSnapshot : null
  }

  *current(taskId: string): Iterable<ContentSnapshot> {
    const rows = this.db.prepare(`SELECT v.body FROM harness_content_heads h JOIN harness_content_versions v USING(task_id,document_id,version)
      WHERE h.task_id=? ORDER BY h.document_id`).iterate(taskId) as Iterable<Row>
    for (const row of rows) yield JSON.parse(row.body) as ContentSnapshot
  }

  /** Retain an immutable historical index without promoting it. */
  retain(snapshot: ContentSnapshot): ContentSnapshot {
    const clean: ContentSnapshot = {
      taskId: snapshot.taskId, documentId: snapshot.documentId, version: snapshot.version, adapter: snapshot.adapter,
      title: snapshot.title, rootId: snapshot.rootId, operations: [...snapshot.operations],
      blocks: snapshot.blocks.map(({ id, parentId, kind, title, locator, revision, positionRevision }) => ({
        id, parentId, kind, ...(title !== undefined ? { title } : {}), ...(locator !== undefined ? { locator } : {}), revision, positionRevision
      }))
    }
    if (![clean.taskId, clean.documentId, clean.version, clean.adapter, clean.rootId].every(value => typeof value === 'string' && value.length)) invalid('Content registration requires stable identities')
    if (clean.blocks.some(block => !block.id || !block.kind || !Number.isSafeInteger(block.revision) || block.revision < 1 || !Number.isSafeInteger(block.positionRevision) || block.positionRevision < 1)) invalid('Invalid block metadata or revision')
    const graph = contentBlocks(clean)
    if (graph.byId.size !== clean.blocks.length || graph.byId.get(clean.rootId)?.parentId !== null || graph.subtree(clean.rootId).length !== clean.blocks.length) invalid('Content registration requires one connected tree')
    return this.db.transaction(() => {
      const saved = this.get(clean, clean.version)
      if (saved) {
        if (!isDeepStrictEqual(saved, clean)) invalid('A registered version retains its original structure')
        return saved
      }
      this.db.prepare('INSERT INTO harness_content_versions VALUES (?,?,?,?)').run(clean.taskId, clean.documentId, clean.version, JSON.stringify(clean))
      return clean
    }).immediate()
  }

  install(snapshot: ContentSnapshot, expected: string | null): ContentSnapshot {
    return this.db.transaction(() => {
      const current = this.get(snapshot), saved = this.get(snapshot, snapshot.version)
      const next = this.retain(snapshot)
      if (saved && current?.version === next.version) return next
      if ((current?.version ?? null) !== expected) {
        if (saved) return saved // A repeated historical registration cannot move the head.
        return changed()
      }
      if (saved && current) return saved
      if (current && (current.adapter !== next.adapter || current.rootId !== next.rootId)) invalid('A document retains its adapter and root identity')
      this.db.prepare(`INSERT INTO harness_content_heads VALUES (?,?,?) ON CONFLICT(task_id,document_id)
        DO UPDATE SET version=excluded.version`).run(next.taskId, next.documentId, next.version)
      return next
    }).immediate()
  }
}

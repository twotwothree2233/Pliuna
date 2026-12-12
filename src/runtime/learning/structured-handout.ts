import type Database from 'better-sqlite3'
import { performance } from 'node:perf_hooks'
import type { Bundle, ContentOperation, ContentTree } from '../../shared/contracts.generated'
import { ContractError } from '../../shared/validation'
import { ContentService } from '../harness/content-service'
import type { ContentAdapter, ContentAddress, ContentEdit, ContentSnapshot } from '../harness/structured-content'
import { buildContentTree } from '../runner/content-tree'

interface ViewVersion { id: string; task_id: string; view_id: string; view_revision: number; bundle_resource_id: string }
const adapterId = 'learning-handout'
const unavailable = (): never => { throw new ContractError('CONTENT_VERSION_UNAVAILABLE', 'This published handout version is unavailable') }

export class StructuredHandouts {
  readonly service: ContentService
  constructor(private readonly db: Database.Database, private readonly load: (resource: string) => Bundle,
    publish: NonNullable<ContentAdapter['publish']>, private readonly metric: (task: string, data: Record<string, unknown>) => void) {
    db.exec(`CREATE TABLE IF NOT EXISTS learning_content_history (
      task_id TEXT NOT NULL, history_id TEXT NOT NULL, tree TEXT NOT NULL, PRIMARY KEY(task_id,history_id));`)
    this.service = new ContentService(db, [{ id: adapterId, publish,
      read: (snapshot, block) => {
        const start = performance.now(), before = process.memoryUsage().heapUsed, history = this.history(snapshot, snapshot.version)
        const tree = this.tree(history) ?? unavailable(), node = tree.nodes.find(node => node.node_id === block.id) ?? unavailable()
        const bundle = this.load(history.bundle_resource_id), body = bundle.html.slice(node.span.start, node.span.end)
        const bytes = this.db.prepare('SELECT byte_length FROM resources WHERE id=?').pluck().get(history.bundle_resource_id)
        this.metric(snapshot.taskId, { document_id: snapshot.documentId, version: snapshot.version, block_id: block.id,
          host_read_bytes: bytes, fragment_bytes: Buffer.byteLength(body), read_ms: performance.now() - start, heap_delta_bytes: process.memoryUsage().heapUsed - before })
        return { body, format: 'text/html' }
      },
      confirm: ({ address, operationId }) => {
        const row = this.db.prepare(`SELECT result, result_json FROM actions WHERE task_id=? AND json_extract(source_json,'$.content_operation_id')=?
          ORDER BY CASE result WHEN 'success' THEN 0 ELSE 1 END,rowid DESC LIMIT 1`).get(address.taskId, operationId) as { result: string | null; result_json: string | null } | undefined
        if (!row || row.result === 'not_executed') return 'not_applied'
        if (row.result !== 'success' || !row.result_json) return 'unknown'
        const info = JSON.parse(row.result_json), revision = info.views?.find((view: { view_id: string }) => view.view_id === address.documentId)?.revision
        return revision ? { version: this.atRevision(address, revision).id, businessRef: info.action_id } : 'unknown'
      }
    }])
  }

  atRevision(address: ContentAddress, revision: number): ViewVersion {
    return (this.db.prepare('SELECT id,task_id,view_id,view_revision,bundle_resource_id FROM view_history WHERE task_id=? AND view_id=? AND view_revision=?')
      .get(address.taskId, address.documentId, revision) as ViewVersion | undefined) ?? unavailable()
  }

  history(address: ContentAddress, id: string): ViewVersion {
    return (this.db.prepare('SELECT id,task_id,view_id,view_revision,bundle_resource_id FROM view_history WHERE task_id=? AND view_id=? AND id=?')
      .get(address.taskId, address.documentId, id) as ViewVersion | undefined) ?? unavailable()
  }

  tree(history: ViewVersion, build = false, rootId?: string): ContentTree | null {
    const mapped = this.db.prepare(`SELECT json_extract(payload_json,'$.tree') FROM runner_content_trees
      WHERE task_id=? AND view_id=? AND view_revision=? AND bundle_resource_id=? ORDER BY tree_revision DESC LIMIT 1`)
      .pluck().get(history.task_id, history.view_id, history.view_revision, history.bundle_resource_id) as string | undefined
    const retained = this.db.prepare('SELECT tree FROM learning_content_history WHERE task_id=? AND history_id=?').pluck().get(history.task_id, history.id) as string | undefined
    if (retained || mapped) return JSON.parse(retained ?? mapped!) as ContentTree
    if (!build) return null
    const tree = buildContentTree(this.load(history.bundle_resource_id).html, { root_id: rootId })
    this.saveTree(history, tree)
    return tree
  }

  saveTree(history: ViewVersion, tree: ContentTree): void {
    this.db.prepare('INSERT INTO learning_content_history VALUES (?,?,?)').run(history.task_id, history.id, JSON.stringify(tree))
  }

  project(history: ViewVersion, tree: ContentTree): ContentSnapshot {
    const title = tree.nodes.find(node => node.kind === 'section' && node.title)?.title || '学习内容'
    const nodes = new Map(tree.nodes.map(node => [node.node_id, node])), positioned = new Map(tree.nodes.flatMap(parent => parent.children.map((child, i) => [child, i + 1] as const)))
    return { taskId: history.task_id, documentId: history.view_id, adapter: adapterId, version: history.id, title, rootId: tree.root_id,
      operations: ['replace', 'insert', 'remove', 'move'], blocks: tree.nodes.map(node => ({ id: node.node_id, parentId: node.parent_id,
        kind: node.kind, title: node.title || undefined,
        locator: node.parent_id ? [nodes.get(node.parent_id)?.title, `${node.kind} ${positioned.get(node.node_id)}`].filter(Boolean).join(' / ') : undefined,
        revision: node.revision, positionRevision: node.position_revision })) }
  }

  register(address: ContentAddress, revision: number, tree?: ContentTree): ContentSnapshot {
    const current = this.service.index.get(address), history = this.atRevision(address, revision), saved = this.service.index.get(address, history.id)
    if (saved && current?.version === saved.version) return saved
    const next = saved ?? this.project(history, tree ?? this.tree(history, true, current?.rootId) ?? unavailable())
    return this.service.index.install(next, current?.version ?? null)
  }

  retainVersion(history: ViewVersion): void {
    const address = { taskId: history.task_id, documentId: history.view_id }, current = this.service.index.get(address)
    if (this.service.index.get(address, history.id)) return
    this.service.index.retain(this.project(history, this.tree(history, true, current?.rootId) ?? unavailable()))
  }
}

export function handoutOperation(edit: ContentEdit): ContentOperation {
  if ('boundaryId' in edit) throw new ContractError('CONTENT_EDIT_INVALID', 'Section boundaries are only available in Markdown learning blocks.')
  if (edit.type === 'replace_fragment') throw new ContractError('CONTENT_EDIT_INVALID', 'This adapter does not provide editable fragment references.')
  if (edit.type === 'replace') return { type: 'replace', node_ids: [edit.blockId], html: edit.body }
  if (edit.type === 'remove') return { type: 'delete', node_ids: [edit.blockId] }
  const placement = edit.position === 'before' || edit.position === 'after' ? { position: edit.position, anchor_id: edit.anchorId! } : { position: edit.position }
  return edit.type === 'insert' ? { type: 'insert', parent_id: edit.parentId, html: edit.body, ...placement }
    : { type: 'move', parent_id: edit.parentId, node_ids: [edit.blockId], ...placement }
}

export function contentEdits(operations: readonly ContentOperation[]): ContentEdit[] {
  return operations.flatMap<ContentEdit>(op => {
    if (op.type === 'replace') return op.node_ids.map(blockId => ({ type: 'replace', blockId, body: op.html }))
    if (op.type === 'delete') return op.node_ids.map(blockId => ({ type: 'remove', blockId }))
    const placement = { parentId: op.parent_id, position: op.position, ...('anchor_id' in op ? { anchorId: op.anchor_id } : {}) }
    return op.type === 'insert' ? [{ type: 'insert', body: op.html, ...placement }] : [{ type: 'move', blockId: op.node_ids[0]!, ...placement }]
  })
}

import type Database from 'better-sqlite3'
import { ContractError } from '../../src/shared/validation'
import type { BlockMetadata, ContentAdapter, ContentIntent, ContentSnapshot } from '../../src/runtime/harness/structured-content'

/** Minimal non-page adapter: original data stays in a versioned record store. */
export function recordReader(bodies: ReadonlyMap<string, Readonly<Record<string, string>>>): ContentAdapter {
  return {
    id: 'structured-record',
    read(snapshot, block) {
      const body = bodies.get(snapshot.version)?.[block.id]
      if (body === undefined) throw new Error('Record block is unavailable')
      return { format: 'text/plain', body }
    }
  }
}

export function recordSnapshot(version = '1', blocks = ['first', 'second']): ContentSnapshot {
  return {
    taskId: 'task', documentId: 'notes', adapter: 'structured-record', version, title: 'Observation notes', rootId: 'root',
    blocks: [{ id: 'root', parentId: null, kind: 'record', revision: 1, positionRevision: 1 },
      ...blocks.map(id => ({ id, parentId: 'root', kind: 'entry', title: id, revision: 1, positionRevision: 1 }))],
    operations: ['replace', 'insert', 'remove', 'move']
  }
}

export function storedRecord(db: Database.Database, options: { prepare?(intent: ContentIntent): void | Promise<void>; committed?(intent: ContentIntent): void } = {}) {
  db.exec('CREATE TABLE IF NOT EXISTS test_content_notes (document TEXT, version TEXT, body TEXT, PRIMARY KEY(document,version))')
  const readBody = (snapshot: ContentSnapshot): Record<string, string> => {
    const row = db.prepare('SELECT body FROM test_content_notes WHERE document=? AND version=?').get(snapshot.documentId, snapshot.version) as { body: string } | undefined
    if (!row) throw new ContractError('CONTENT_VERSION_UNAVAILABLE', 'Record version is unavailable')
    return JSON.parse(row.body)
  }
  const seed = (snapshot: ContentSnapshot, body: Record<string, string>) => db.prepare('INSERT INTO test_content_notes VALUES (?,?,?)').run(snapshot.documentId, snapshot.version, JSON.stringify(body))
  const adapter: ContentAdapter = {
    id: 'structured-record',
    read(snapshot, block) {
      const raw = readBody(snapshot), pending = [block.id], values: string[] = []
      while (pending.length) {
        const id = pending.shift()!, value = raw[id]
        if (value !== undefined) values.push(value)
        pending.unshift(...snapshot.blocks.filter(node => node.parentId === id).map(node => node.id))
      }
      return { format: 'text/plain', body: values.join('\n') }
    },
    async prepare(intent) { await options.prepare?.(intent) },
    commit(intent) {
      const snapshot = intent.current, blocks: BlockMetadata[] = snapshot.blocks.map(block => ({ ...block })), bodies = readBody(snapshot)
      const landings: { edit: number; blockId: string }[] = []
      const subtree = (id: string): string[] => [id, ...blocks.flatMap(block => block.parentId === id ? subtree(block.id) : [])]
      for (const [ordinal, edit] of intent.submission.edits.entries()) {
        if ('boundaryId' in edit) throw new ContractError('BODY_INVALID', 'Plain text records have no section boundaries')
        if ('body' in edit && (!edit.body.trim() || edit.body.includes('\0'))) throw new ContractError('BODY_INVALID', 'Each record entry requires nonempty plain text')
        const index = 'blockId' in edit ? blocks.findIndex(block => block.id === edit.blockId) : -1
        const target = blocks[index]
        if (edit.type === 'replace' && target && target.id !== snapshot.rootId) {
          bodies[target.id] = edit.body; blocks[index] = { ...target, revision: target.revision + 1 }
        } else if (edit.type === 'remove' && target) {
          for (const id of subtree(target.id)) { blocks.splice(blocks.findIndex(block => block.id === id), 1); delete bodies[id] }
        } else if (edit.type === 'insert' || edit.type === 'move' && target) {
          let item: BlockMetadata
          if (edit.type === 'insert') {
            const id = `${intent.operationId}:${ordinal}`
            item = { id, parentId: edit.parentId, kind: 'entry', revision: 1, positionRevision: 1 }; bodies[id] = edit.body
            landings.push({ edit: ordinal, blockId: id })
          } else {
            item = { ...target!, parentId: edit.parentId, positionRevision: target!.positionRevision + 1 }
            blocks.splice(index, 1)
          }
          const siblings = blocks.filter(block => block.parentId === edit.parentId)
          const anchor = edit.anchorId ?? (edit.position === 'start' ? siblings[0]?.id : siblings.at(-1)?.id)
          const at = anchor ? blocks.findIndex(block => block.id === anchor) + (edit.position === 'before' || edit.position === 'start' ? 0 : 1) : blocks.length
          if (at < 0) throw new ContractError('BODY_INVALID', 'Entry position no longer exists')
          blocks.splice(at, 0, item)
        } else throw new ContractError('BODY_INVALID', 'Unsupported record target')
      }
      const version = String(Number(snapshot.version) + 1), next = { ...snapshot, version, blocks }
      seed(next, bodies); options.committed?.(intent)
      return { snapshot: next, businessRef: `${next.documentId}:${version}`, landings }
    }
  }
  return { adapter, seed, readBody }
}

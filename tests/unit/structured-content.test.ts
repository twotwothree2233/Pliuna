import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { ContentIndex } from '../../src/runtime/harness/content-index'
import { ContentService } from '../../src/runtime/harness/content-service'
import type { ContentAuthority } from '../../src/runtime/harness/structured-content'
import { blockRef, documentRef } from '../../src/runtime/harness/structured-content'
import { recordReader, recordSnapshot, storedRecord } from '../helpers/structured-record'
import { parseContentMarkup } from '../../src/shared/formatted-content'

it('reads a versioned fragment without returning neighboring text, including duplicate paragraphs', () => {
  const db = new Database(':memory:')
  try {
    const body = 'Repeat this phrase.\r\n\r\nRepeat this phrase.\r\n\r\n- Separate item\r\n- Secret neighbor'
    const adapter = recordReader(new Map([['1', { first: body }]])), snapshot = recordSnapshot()
    const service = new ContentService(db, [{ ...adapter, fragments: () => ({ body, format: 'text/markdown', fragments: parseContentMarkup(body).fragments.map(part => ({
      id: part.id, kind: part.kind, label: String(part.line), range: { start: part.start, end: part.end, unit: 'utf16' },
    })) }) }])
    service.index.install(snapshot, null)
    const input = { documentId: 'notes', version: '1', blockId: 'first' }
    let allowed = true
    const authority: ContentAuthority = { taskId: 'task', principal: 'owner', valid() {}, allows: () => allowed }
    const found = service.find(authority, { ...input, parentId: 'first', fragments: true }).fragments!
    expect(found.map(part => part.kind)).toEqual(['paragraph', 'paragraph', 'list-item', 'list-item'])
    expect(found[0]!.id).not.toBe(found[1]!.id)
    const read = service.read(authority, { ...input, fragmentId: found[1]!.id, bytes: 8 })
    expect(read.readRef).toBeUndefined()
    let page = read, text = page.body
    while (page.nextCursor) { page = service.read(authority, { cursor: page.nextCursor }); text += page.body }
    expect(text).toBe('Repeat this phrase.')
    expect(page).toMatchObject({ fragment: found[1], complete: true, readRef: expect.any(String) })
    expect(() => service.read(authority, { ...input, fragmentId: 'forged' })).toThrow(expect.objectContaining({ code: 'CONTENT_FRAGMENT_UNAVAILABLE' }))
    allowed = false
    expect(() => service.read(authority, { cursor: read.nextCursor! })).toThrow(expect.objectContaining({ code: 'CONTENT_ACCESS_DENIED' }))
    expect(() => service.find(authority, { ...input, parentId: 'first', fragments: true })).toThrow(expect.objectContaining({ code: 'CONTENT_ACCESS_DENIED' }))
  } finally { db.close() }
})

describe('structured content', () => {
  it('uses the same versioned contract for non-page records', () => {
    const snapshot = recordSnapshot(), block = snapshot.blocks[2]!
    const adapter = recordReader(new Map([['1', { second: 'Observed a higher reading.' }]]))
    expect(documentRef(snapshot)).toEqual({ documentId: 'notes', version: '1' })
    expect(blockRef(snapshot, block)).toMatchObject({ blockId: 'second', revision: 1, positionRevision: 1 })
    expect(adapter.read(snapshot, block)).toEqual({ format: 'text/plain', body: 'Observed a higher reading.' })
  })

  it('retains immutable historical versions and never re-promotes a duplicate', () => {
    const db = new Database(':memory:')
    try {
      const index = new ContentIndex(db), old = recordSnapshot(), next = recordSnapshot('2', ['second', 'third'])
      expect(index.install(old, null)).toEqual(old)
      expect(index.install(old, null)).toEqual(old)
      expect(() => index.install({ ...old, title: 'Other' }, null)).toThrow('original structure')
      expect(index.install(next, '1')).toEqual(next)
      expect(index.install(old, '2')).toEqual(old)
      expect(index.get(old)?.blocks.map(block => block.id)).toEqual(['root', 'second', 'third'])
      expect(index.get(old, '1')?.blocks.map(block => block.id)).toEqual(['root', 'first', 'second'])
      expect(() => index.install(recordSnapshot('3'), '1')).toThrow('version changed')
      expect(index.get(old, '3')).toBeNull()
    } finally { db.close() }
  })

  it('reads only authorized record data, and pins a continuation across publication', () => {
    const db = new Database(':memory:')
    try {
      const body = '第一部分😀  second part', reads: string[] = [], adapter = recordReader(new Map([['1', { first: body }], ['2', { first: 'replacement' }]]))
      const service = new ContentService(db, [{ ...adapter, read(snapshot, block) { reads.push(block.id); return adapter.read(snapshot, block) } }])
      const old = recordSnapshot(), next = recordSnapshot('2')
      service.index.install(old, null)
      service.index.install({ ...old, taskId: 'other', documentId: 'hidden' }, null)
      let allowed = true
      const authority: ContentAuthority = { taskId: 'task', principal: 'reader', valid() {}, allows: action => allowed && action !== 'write' }
      expect(service.list(authority).items).toEqual([{ documentId: 'notes', version: '1', rootId: 'root', title: 'Observation notes', operations: [] }])
      expect(service.find(authority, { documentId: 'notes', query: 'first' }).items).toHaveLength(1)
      expect(reads).toEqual([])
      expect(() => service.read(authority, { documentId: 'hidden', blockId: 'first' })).toThrow('not accessible')
      const first = service.read(authority, { documentId: 'notes', blockId: 'first', bytes: 16 })
      expect(first.readRef).toBeUndefined()
      service.index.install(next, '1')
      const last = service.read(authority, { cursor: first.nextCursor! })
      expect(first.body + last.body).toBe(body)
      expect(last.source.version).toBe('1')
      expect(last.readRef).toBeTruthy()
      expect(reads).toEqual(['first', 'first'])
      expect(() => service.read({ ...authority, principal: 'stranger' }, { cursor: first.nextCursor! })).toThrow('continuation')
      allowed = false
      expect(() => service.read(authority, { cursor: first.nextCursor! })).toThrow('not accessible')
      expect(service.list(authority).items).toEqual([])
    } finally { db.close() }
  })

  it('rejects forged, foreign, partial and read-only writes and keeps a failed batch atomic', async () => {
    const db = new Database(':memory:')
    try {
      const record = storedRecord(db), service = new ContentService(db, [record.adapter]), snapshot = recordSnapshot()
      service.index.install(snapshot, null); record.seed(snapshot, { first: 'first observation '.repeat(3), second: 'second observation' })
      const authority: ContentAuthority = { taskId: 'task', principal: 'writer', valid() {}, allows: () => true }
      const execution = (operationKey: string) => ({ operationKey, valid() {}, signal: new AbortController().signal })
      const input = { documentId: 'notes', version: '1', readRefs: ['forged'], edits: [{ type: 'replace' as const, blockId: 'first', body: 'fixed' }] }
      const preview = service.read(authority, { documentId: 'notes', blockId: 'first', bytes: 16 })
      expect(preview.readRef).toBeUndefined()
      await expect(service.submit(authority, input, execution('forged'))).rejects.toThrow('affected block')
      const first = service.read(authority, { documentId: 'notes', blockId: 'first' }).readRef!
      const second = service.read(authority, { documentId: 'notes', blockId: 'second' }).readRef!
      await expect(service.submit({ ...authority, principal: 'other' }, { ...input, readRefs: [first] }, execution('foreign'))).rejects.toThrow('affected block')
      await expect(service.submit({ ...authority, allows: action => action !== 'write' }, { ...input, readRefs: [first] }, execution('readonly'))).rejects.toThrow('not accessible')
      const failed = await service.submit(authority, { ...input, readRefs: [first, second], edits: [...input.edits, { type: 'replace', blockId: 'second', body: '' }] }, execution('bad'))
      expect(failed).toMatchObject({ state: 'not_applied', code: 'BODY_INVALID' })
      expect(service.index.get(snapshot)?.version).toBe('1')
      expect(record.readBody(snapshot).first).toBe('first observation '.repeat(3))
      const applied = await service.submit(authority, { ...input, readRefs: [first], edits: [...input.edits, { type: 'insert', body: 'added', parentId: 'root', position: 'after', anchorId: 'first' }] }, execution('good'))
      expect(applied).toMatchObject({ state: 'committed', document: { version: '2' } })
      expect(Object.values(record.readBody(service.index.get(snapshot)!))).toContain('added')
      expect(service.status(authority, applied.operationId)).toEqual(applied)
    } finally { db.close() }
  })
})

const deferred = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve }); return { promise, release } }
const writer = (principal: string): ContentAuthority => ({ taskId: 'task', principal, valid() {}, allows: () => true })
const execution = (operationKey: string, signal = new AbortController().signal) => ({ operationKey, signal, valid() {} })
function change(service: ContentService, authority: ContentAuthority, blockId: string, edit: import('../../src/runtime/harness/structured-content').ContentEdit) {
  const read = service.read(authority, { documentId: 'notes', blockId })
  return { documentId: 'notes', version: read.source.version, readRefs: [read.readRef!], edits: [edit] }
}
const replace = (blockId: string, body: string) => ({ type: 'replace' as const, blockId, body })

it('shows both physical neighbors through filters, pagination and permission changes', () => {
  const db = new Database(':memory:')
  try {
    const record = storedRecord(db), service = new ContentService(db, [record.adapter]), old = recordSnapshot('1', ['first', 'secret', 'last'])
    record.seed(old, { first: 'x'.repeat(2200) + ' end of first', secret: 'start of second', last: 'last' }); service.index.install(old, null)
    const find = (authority: ContentAuthority, query?: string) => service.find(authority, { documentId: 'notes', query, limit: 1 })
    const owner = writer('owner'), result = find(owner, 'first'), afterFirst = result.items[0]!.positions!.find(position => position.side === 'after')!
    const nextPage = service.find(owner, { cursor: find(owner).nextCursor! })
    expect(nextPage.items[0]!.positions!.find(position => position.side === 'before')!.context).toEqual(afterFirst.context)
    expect(afterFirst).toMatchObject({ document: { documentId: 'notes', version: '1' }, context: { kind: 'between-blocks', container: { blockId: 'root' },
      previous: { kind: 'content', node: { blockId: 'first' } }, next: { kind: 'content', node: { blockId: 'secret' } } } })
    const preview = service.readPosition(owner, afterFirst.positionRef)
    expect(preview).not.toHaveProperty('readRef')
    expect(preview.context).toMatchObject({ previous: { excerpt: { text: expect.stringMatching(/ end of first$/u), truncated: true } }, next: { excerpt: { text: 'start of second', truncated: false } } })
    expect(() => service.readPosition(writer('stranger'), afterFirst.positionRef)).toThrow('not accessible')
    const restricted: ContentAuthority = { ...owner, allows: (action, _, block) => action !== 'read' || block?.id !== 'secret' }
    expect(service.readPosition(restricted, afterFirst.positionRef).context.next).toEqual({ kind: 'unavailable' })
    const previous = find(restricted, 'first').items[0]!.positions!.find(position => position.side === 'before')!
    expect(previous.context.previous).toEqual({ kind: 'start' })
    expect(find(restricted, 'last').items[0]!.positions!.find(position => position.side === 'after')!.context.next).toEqual({ kind: 'end' })
    const replay = service.readTools(restricted).find(tool => tool.definition.function.name === 'content_find')!
    expect(() => replay.validateReplay?.({ documentId: 'notes', query: 'first' }, result)).toThrow('not accessible')
    const newer = recordSnapshot('2', ['first', 'last'])
    record.seed(newer, { first: 'changed', last: 'last' }); service.index.install(newer, '1')
    expect(service.readPosition(owner, afterFirst.positionRef)).toEqual(preview)
    db.prepare('DELETE FROM harness_content_versions WHERE document_id=? AND version=?').run('notes', '1')
    expect(() => service.readPosition(owner, afterFirst.positionRef)).toThrow(expect.objectContaining({ code: 'CONTENT_VERSION_UNAVAILABLE' }))
  } finally { db.close() }
})

it('reports the full read still required after a position preview, then accepts a direct insert elsewhere', async () => {
  const db = new Database(':memory:')
  try {
    const record = storedRecord(db), service = new ContentService(db, [record.adapter]), snapshot = recordSnapshot(), owner = writer('owner')
    record.seed(snapshot, { first: 'A', second: 'B' }); service.index.install(snapshot, null)
    const choices = service.find(owner, { documentId: 'notes' }).items[1]!.positions!
    const positionRef = choices.find(choice => choice.side === 'before')!.positionRef
    service.readPosition(owner, positionRef)
    const input = { documentId: 'notes', version: '1', readRefs: [], edits: [{ type: 'insert' as const, positionRef, body: 'C' }] }
    await expect(service.submit(owner, input, execution('preview-only'))).rejects.toMatchObject({ code: 'CONTENT_READ_REQUIRED',
      diagnostic: { issues: [{ path: '/readRefs', fix: expect.stringContaining('content_read({"documentId":"notes","version":"1","blockId":"second"})') }] } })
    const baseline = service.read(owner, { documentId: 'notes', blockId: 'second' }).readRef!
    const direct = await service.submit(owner, { ...input, readRefs: [baseline], edits: [{ ...input.edits[0]!, positionRef: choices.find(choice => choice.side === 'after')!.positionRef }] }, execution('direct'))
    expect(direct).toMatchObject({ state: 'committed', insertions: [{ state: 'available', context: { previous: { node: { blockId: 'second' } }, next: { kind: 'end' } } }] })
    if (direct.state !== 'committed') throw Error('Missing receipt')
    for (const hidden of [direct.landings![0]!.blockId, 'second']) {
      const restricted: ContentAuthority = { ...owner, allows: (action, _, block) => action !== 'read' || block?.id !== hidden }
      for (const tool of service.writeTools(restricted)) {
        const args = tool.definition.function.name === 'content_status' ? { operationId:direct.operationId } : input
        expect(() => tool.validateReplay?.(args,direct)).toThrow('not accessible')
      }
    }
    expect(service.read(owner, { documentId: 'notes', blockId: 'root' }).body).toBe('A\nB\nC')
  } finally { db.close() }
})

it('binds plain record positions to their owner and makes aliases compete at the same gap', async () => {
  const db = new Database(':memory:')
  try {
    const record = storedRecord(db), service = new ContentService(db, [record.adapter]), snapshot = recordSnapshot('1', ['first', 'second', 'third'])
    service.index.install(snapshot, null); record.seed(snapshot, { first: 'A', second: 'B', third: 'C' })
    const at = (owner: ContentAuthority, blockId: string, side: string, body: string) => {
      const read = service.read(owner, { documentId: 'notes', blockId, version: '1' })
      const position = read.positions?.find(value => value.side === side)
      expect(position?.label).toContain(blockId)
      return { documentId: 'notes', version: '1', readRefs: [read.readRef!], edits: [{ type: 'insert' as const, positionRef: position!.positionRef!, body }] }
    }
    const a = writer('a'), b = writer('b'), c = writer('c')
    const first = at(a, 'first', 'after', 'A/B'), alias = at(b, 'second', 'before', 'must not appear'), independent = at(c, 'third', 'after', 'C/end')
    expect(first.edits[0]!.positionRef).not.toBe(alias.edits[0]!.positionRef)
    await expect(service.submit(writer('foreign'), first, execution('foreign'))).rejects.toMatchObject({ code: 'CONTENT_EDIT_CONFLICT' })
    const [applied, conflict, other] = await Promise.all([service.submit(a, first, execution('one')), service.submit(b, alias, execution('two')), service.submit(c, independent, execution('three'))])
    expect(applied).toMatchObject({ state: 'committed', landings: [{ edit: 0, blockId: expect.any(String) }] })
    expect(conflict).toMatchObject({ state: 'not_applied', code: 'CONTENT_EDIT_CONFLICT' })
    expect(other).toMatchObject({ state: 'committed', landings: [{ edit: 0, blockId: expect.any(String) }] })
    expect(service.read(a, { documentId: 'notes', blockId: 'root' }).body).toBe('A\nA/B\nB\nC\nC/end')
    expect(await service.submit(a, first, execution('one'))).toEqual(applied)
    expect(service.index.get(snapshot)?.version).toBe('3')
  } finally { db.close() }
})

it('does not relocate an insert after another writer removes its anchor', async () => {
  const db = new Database(':memory:')
  try {
    const record = storedRecord(db), service = new ContentService(db, [record.adapter]), snapshot = recordSnapshot()
    service.index.install(snapshot, null); record.seed(snapshot, { first: 'A', second: 'B' })
    const writerA = writer('writer-A'), writerB = writer('writer-B')
    const read = service.read(writerA, { documentId: 'notes', blockId: 'first' })
    const positionRef = read.positions!.find(position => position.side === 'after')!.positionRef
    const remove = change(service, writerB, 'first', { type: 'remove', blockId: 'first' })
    expect(await service.submit(writerB, remove, execution('remove'))).toMatchObject({ state: 'committed', document: { version: '2' } })
    const insert = await service.submit(writerA, { documentId: 'notes', version: '1', readRefs: [read.readRef!], edits: [{ type: 'insert', positionRef, body: 'C' }] }, execution('insert'))
    expect(insert).toMatchObject({ state: 'not_applied', code: 'CONTENT_EDIT_CONFLICT', suggestion: expect.stringContaining('content_find'), locations: ['first'] })
    expect(service.read(writerA, { documentId: 'notes', blockId: 'root' }).body).toBe('B')
  } finally { db.close() }
})

it.each([false, true])('rechecks stale baselines and overlapping edits in both commit orders (reverse=%s)', async reverse => {
  const db = new Database(':memory:')
  try {
    let gates = new Map<string, { entered: ReturnType<typeof deferred>; leave: ReturnType<typeof deferred> }>()
    const record = storedRecord(db, { async prepare(intent) {
      if (intent.current.version !== intent.baseline.version) return
      const gate = gates.get(JSON.stringify(intent.submission.edits))!
      gate.entered.release(); await gate.leave.promise
    } })
    const service = new ContentService(db, [record.adapter]), base = recordSnapshot('1', ['first', 'second', 'child'])
    const snapshot = { ...base, blocks: base.blocks.map(block => block.id === 'child' ? { ...block, parentId: 'first' } : block) }
    service.index.install(snapshot, null); record.seed(snapshot, { first: 'first', second: 'second', child: 'child' })
    const pair = async (a: [string, import('../../src/runtime/harness/structured-content').ContentEdit], b: typeof a, independent: boolean, group: string) => {
      gates = new Map()
      const pending = [a,b].map(([block, edit], i) => {
        const authority = writer(`agent-${i}`), input = change(service, authority, block, edit)
        const gate = { entered: deferred(), leave: deferred() }; gates.set(JSON.stringify(input.edits), gate)
        return { gate, result: service.submit(authority, input, execution(`${group}:${i}`)) }
      })
      await Promise.all(pending.map(p => p.gate.entered.promise))
      const [first, second] = reverse ? pending.reverse() : pending
      first!.gate.leave.release(); expect(await first!.result).toMatchObject({ state: 'committed' })
      second!.gate.leave.release()
      if (independent) expect(await second!.result).toMatchObject({ state: 'committed' })
      else expect(await second!.result).toMatchObject({ state: 'not_applied', code: 'CONTENT_EDIT_CONFLICT', locations: expect.arrayContaining([expect.any(String)]) })
    }
    await pair(['child', replace('child', 'new child')], ['second', replace('second', 'new second')], true, 'independent')
    expect(record.readBody(service.index.get(snapshot)!)).toMatchObject({ child: 'new child', second: 'new second' })
    await pair(['second', replace('second', 'A')], ['second', replace('second', 'B')], false, 'same')
    await pair(['second', { type: 'insert', parentId: 'root', position: 'after', anchorId: 'second', body: 'A' }], ['second', { type: 'insert', parentId: 'root', position: 'after', anchorId: 'second', body: 'B' }], false, 'gap')
    await pair(['first', { type: 'remove', blockId: 'first' }], ['child', replace('child', 'nested')], false, 'ancestor')
    expect(service.index.get(snapshot)?.version).toBe('6')
  } finally { db.close() }
})

it.each(['permission', 'lease', 'related', 'unrelated'])('revalidates %s after releasing an approval wait', async invalidation => {
  const db = new Database(':memory:')
  try {
    const entered = deferred(), release = deferred(), controller = new AbortController()
    let allowed = true, prepared = 0, decisions = 0
    const record = storedRecord(db, { async prepare(intent) {
      if (intent.submission.edits[0]?.type !== 'replace' || intent.submission.edits[0].body !== 'approved') return
      prepared++
      await intent.wait!('original decision', async () => { entered.release(); await release.promise; decisions++ })
    } })
    const service = new ContentService(db, [record.adapter]), snapshot = recordSnapshot()
    service.index.install(snapshot, null); record.seed(snapshot, { first: 'first', second: 'second' })
    const owner = { ...writer('approval'), allows: (action: string) => action !== 'write' || allowed }, parallel = writer('parallel')
    const input = change(service, owner, 'first', replace('first', 'approved'))
    const pending = service.submit(owner, input, execution('approval', controller.signal))
    await entered.promise
    const current = await service.submit(owner, input, execution('approval'))
    expect(current.state).toBe('awaiting_approval')
    if (invalidation === 'permission') allowed = false
    if (invalidation === 'lease') controller.abort()
    const target = invalidation === 'related' ? 'first' : 'second'
    expect(await service.submit(parallel, change(service, parallel, target, replace(target, 'parallel')), execution('parallel'))).toMatchObject({ state: 'committed' })
    release.release()
    expect(await pending).toMatchObject({ state: invalidation === 'lease' ? 'cancelled' : invalidation === 'unrelated' ? 'committed' : 'not_applied' })
    expect(prepared).toBe(invalidation === 'unrelated' ? 2 : 1)
    expect(decisions).toBe(prepared)
    expect(service.index.get(snapshot)?.version).toBe(invalidation === 'unrelated' ? '3' : '2')
  } finally { db.close() }
})

it('preserves the original result and atomically rolls back a failed formal receipt', async () => {
  const db = new Database(':memory:')
  try {
    const snapshot = recordSnapshot(), record = storedRecord(db), service = new ContentService(db, [record.adapter]), authority = writer('owner')
    service.index.install(snapshot, null); record.seed(snapshot, { first: 'first', second: 'second' })
    const input = change(service, authority, 'first', replace('first', 'new'))
    db.exec(`CREATE TRIGGER reject_receipt BEFORE UPDATE ON harness_content_operations WHEN NEW.state='committed' BEGIN SELECT RAISE(ABORT,'receipt failure'); END`)
    expect(await service.submit(authority, input, execution('bad receipt'))).toMatchObject({ state: 'not_applied', code: 'CONTENT_COMMIT_FAILED' })
    expect(service.index.get(snapshot)?.version).toBe('1')
    expect(db.prepare('SELECT COUNT(*) AS n FROM test_content_notes').get()).toEqual({ n: 1 })
    db.exec('DROP TRIGGER reject_receipt')
    const applied = await service.submit(authority, input, execution('original'))
    expect(applied.state).toBe('committed')
    expect(await service.submit(authority, input, execution('original'))).toEqual(applied)
    expect(await service.submit(authority, input, execution('new call'), applied.operationId)).toEqual(applied)
    await expect(service.submit(authority, { ...input, edits: [replace('first', 'changed payload')] }, execution('original'))).rejects.toMatchObject({ code: 'CONTENT_OPERATION_REUSED' })
    expect(service.index.get(snapshot)?.version).toBe('2')
    expect(db.prepare('SELECT COUNT(*) AS n FROM test_content_notes').get()).toEqual({ n: 2 })
  } finally { db.close() }
})

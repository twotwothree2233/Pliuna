import Ajv from 'ajv'
import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { anchorFor, annotationColors, resolveAnchor, type Annotation, type AnnotationRequest, type Projection } from '../../shared/annotations'
import { annotationProjection } from './annotation-projection'
import type { StudyWrite } from '../../shared/study-home'
import type { NoteRequest, StandaloneNote } from '../../shared/annotations'
import { ContractError } from '../../shared/validation'
import type { LearningHarnessRuntime } from './harness-runtime'

const linkedCards = `SELECT card.id FROM study_cards card
  LEFT JOIN study_card_origins origin ON origin.card_id=card.id
  LEFT JOIN study_card_drafts draft ON draft.id=origin.draft_id
  WHERE card.removed=0 AND coalesce(card.annotation_id,json_extract(draft.source,'$.annotation_id'))=`
const ident = { type: 'string', minLength: 1, maxLength: 256 }
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required, minProperties: 1 })
const point = object({ block_id: ident, offset: integer }), context = { type: 'string', maxLength: 40 }
const anchor = object({ document_id: ident, version: ident, start: point, end: point, quote: { ...ident, maxLength: 16384 }, prefix: context, suffix: context })
const color = { enum: Object.keys(annotationColors) }, note = { type: 'string' }
const write = { workspace_generation: ident, expected_epoch: ident, operation_key: ident }, edit = { ...write, id: ident, expected_revision: integer }
function command(action: string, fields: Record<string, unknown>, required = Object.keys(fields)) {
  return object({ type: { const: 'host.learning.annotation' }, action: { const: action }, task_id: ident, ...fields }, ['type', 'action', 'task_id', ...required])
}
const valid = new Ajv().compile<AnnotationRequest>({ oneOf: [
  command('list', { document_id: ident, version: ident, color, has_note: { type: 'boolean' }, has_card: { type: 'boolean' }, cursor: ident, limit: { ...integer, minimum: 1, maximum: 100 } }, []),
  command('get', { id: ident }), command('resolve', { id: ident, target_version: ident }),
  command('create', { ...write, anchor, color, note }, [...Object.keys(write), 'anchor', 'color']),
  command('update', { ...edit, patch: object({ color, note }, []) }), command('reanchor', { ...edit, anchor }),
  command('remove', edit), command('restore', edit)
] })

const noteType = { const: 'host.learning.note' }
const noteTask = { anyOf: [ident, { type: 'null' }] }
const validNote = new Ajv().compile<NoteRequest>({ oneOf: [
  object({ type: noteType, action: { const: 'image_get' }, task_id: ident, image_id: ident, part: integer }),
  object({ type: noteType, action: { const: 'image_put' }, ...write, task_id: ident, image_id: ident, part: integer,
    mime: { enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'] }, data: { type: 'string', minLength: 1, maxLength: 786432 }, final: { type: 'boolean' } },
    ['type', 'action', ...Object.keys(write), 'task_id', 'part', 'mime', 'data', 'final']),
  object({ type: noteType, action: { const: 'list' }, task_id: ident, cursor: integer }, ['type', 'action']),
  object({ type: noteType, action: { const: 'create' }, ...write, note, color, task_id: noteTask, message_id: ident }, ['type','action',...Object.keys(write),'note','color']),
  object({ type: noteType, action: { const: 'update' }, ...edit, note, color, task_id: noteTask }, ['type','action',...Object.keys(edit),'note','color']),
  object({ type: noteType, action: { const: 'remove' }, ...edit })
] })

export function standaloneNotes(db: Database.Database, raw: unknown, commit: (input: StudyWrite, apply: () => { task: string | null; receipt: object }) => unknown) {
  if (!validNote(raw) || ('note' in raw && !raw.note.trim())) throw new ContractError('INVALID_REQUEST', '请检查笔记内容')
  if (raw.action === 'image_get') {
    const row = db.prepare('SELECT mime,data,final FROM study_note_images WHERE task_id=? AND image_id=? AND part=?')
      .get(raw.task_id, raw.image_id, raw.part) as { mime: string; data: Buffer; final: number } | undefined
    if (!row) throw new ContractError('NOT_FOUND', '笔记图片不存在')
    return { mime: row.mime, data: row.data.toString('base64'), final: !!row.final }
  }
  if (raw.action === 'image_put') return commit(raw, () => {
    const { task_id, part, mime, final } = raw
    if (!db.prepare(`SELECT 1 FROM tasks LEFT JOIN task_organization org ON org.task_id=tasks.id
      WHERE tasks.id=? AND tasks.state='active' AND coalesce(org.archived,0)=0`).get(task_id)) throw new ContractError('READ_ONLY', '当前任务不可编辑')
    const data = Buffer.from(raw.data, 'base64')
    if (data.toString('base64') !== raw.data || (!final && data.length % 3) || (!!raw.image_id !== (part > 0)))
      throw new ContractError('INVALID_REQUEST', '笔记图片数据无效')
    const image_id = raw.image_id ?? randomUUID()
    if (part === 0) {
      const signatures: Record<string, string> = { 'image/png': '89504e470d0a1a0a', 'image/jpeg': 'ffd8ff', 'image/gif': '47494638', 'image/webp': '52494646', 'image/avif': '66747970617669' }
      if (!data.subarray(mime === 'image/avif' ? 4 : 0, 12).toString('hex').startsWith(signatures[mime]!) ||
        mime === 'image/webp' && data.toString('ascii', 8, 12) !== 'WEBP') throw new ContractError('INVALID_REQUEST', '笔记图片数据无效')
      db.prepare(`DELETE FROM study_note_images AS image WHERE task_id=? AND created_at < ?
        AND NOT EXISTS (SELECT 1 FROM study_notes n JOIN study_note_links l ON l.note_id=n.id WHERE l.task_id=image.task_id AND instr(n.note,image.image_id))
        AND NOT EXISTS (SELECT 1 FROM study_annotations a WHERE a.task_id=image.task_id AND instr(a.note,image.image_id))`)
        .run(task_id, Date.now() - 7 * 86400000)
    } else if (!db.prepare('SELECT 1 FROM study_note_images WHERE task_id=? AND image_id=? AND mime=? AND part=? AND final=0').get(task_id, image_id, mime, part - 1)) {
      throw new ContractError('INVALID_REQUEST', '笔记图片数据无效')
    }
    db.prepare('INSERT INTO study_note_images(task_id,image_id,part,mime,data,final,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(task_id, image_id, part, mime, data, Number(final), Date.now())
    return { task: task_id, receipt: { image_id } }
  })
  if (raw.action === 'list') {
    const rows = db.prepare(`SELECT notes.rowid,notes.*,links.task_id,links.message_id,card.id AS card_id FROM study_notes notes
      LEFT JOIN study_note_links links ON links.note_id=notes.id LEFT JOIN study_cards card ON card.id=links.card_id AND card.removed=0
      WHERE notes.rowid < @cursor AND (@task IS NULL OR links.task_id = @task) ORDER BY notes.rowid DESC LIMIT 41`)
      .all({ cursor: raw.cursor ?? Number.MAX_SAFE_INTEGER, task: raw.task_id ?? null }) as (StandaloneNote & { rowid: number })[]
    return { items: rows.slice(0, 40).map(({ rowid, ...item }) => item), next_cursor: rows.length > 40 ? rows[39]!.rowid : null }
  }
  return commit(raw, () => {
    const updated_at = Date.now()
    const id = raw.action === 'create' ? randomUUID() : raw.id
    const revision = raw.action === 'create' ? 1 : raw.expected_revision + 1
    if (raw.action === 'create') {
      db.prepare('INSERT INTO study_notes(id,note,color,revision,updated_at) VALUES (?,?,?,?,?)').run(id, raw.note, raw.color, revision, updated_at)
    } else {
      const result = raw.action === 'remove'
        ? db.prepare('DELETE FROM study_notes WHERE id=? AND revision=?').run(id, raw.expected_revision)
        : db.prepare('UPDATE study_notes SET note=?,color=?,revision=?,updated_at=? WHERE id=? AND revision=?').run(raw.note, raw.color, revision, updated_at, id, raw.expected_revision)
      if (!result.changes) throw new ContractError('REVISION_CONFLICT', '笔记已更改或删除，请重新打开任务笔记')
    }
    if (raw.action !== 'remove' && raw.task_id !== undefined) {
      if (!raw.task_id) db.prepare('DELETE FROM study_note_links WHERE note_id=?').run(id)
      else {
        if (!db.prepare(`SELECT 1 FROM tasks LEFT JOIN task_organization org ON org.task_id=tasks.id
          WHERE tasks.id=? AND tasks.state='active' AND coalesce(org.archived,0)=0`).get(raw.task_id)) throw new ContractError('READ_ONLY', '当前任务不可编辑')
        const message = raw.action === 'create' ? raw.message_id : undefined
        if (message && !db.prepare('SELECT 1 FROM records WHERE id=? AND task_id=?').get(message, raw.task_id)) throw new ContractError('NOT_FOUND', '原消息不可用')
        db.prepare(`INSERT INTO study_note_links(note_id,task_id,message_id) VALUES (?,?,?) ON CONFLICT(note_id)
          DO UPDATE SET task_id=excluded.task_id,card_id=NULL,message_id=NULL WHERE task_id<>excluded.task_id`).run(id, raw.task_id, message ?? null)
      }
    }
    return { task: null, receipt: { id, revision, updated_at } }
  })
}

type Row = Pick<Annotation, 'id' | 'revision' | 'color' | 'note' | 'created_at' | 'updated_at' | 'undo_until'> & { anchor: string }
function stale(): never { throw new ContractError('SOURCE_STALE', '讲义或选区已变化，请重新选择正文') }
const columns = 'id,revision,color,note,created_at,updated_at,undo_until,anchor'

export class Annotations {
  constructor(private db: Database.Database, private harness: LearningHarnessRuntime) {}

  handle(raw: unknown, commit: (input: StudyWrite, apply: () => { task: string; receipt: object }) => unknown) {
    if (!valid(raw)) throw new ContractError('INVALID_REQUEST', '请检查标注参数')
    const task = raw.task_id
    const projections = new Map<string, Projection>()
    const current = (document: string) => {
      let doc = projections.get(document)
      if (!doc) {
        const fragment = this.harness.present({ type: 'host.learning.fragment', material_id: document, task_id: task })
        if (!('blocks' in fragment) || fragment.document_id !== document) stale()
        doc = annotationProjection(fragment)
        projections.set(document, doc)
      }
      return doc
    }
    const value = (row: Row): Annotation => {
      const anchor: Annotation['anchor'] = JSON.parse(row.anchor)
      let anchor_state: Annotation['anchor_state'] = 'missing'
      try { anchor_state = resolveAnchor(current(anchor.document_id), anchor).state }
      catch (error) { if (!(error instanceof ContractError)) throw error }
      const card_ids = this.db.prepare(`${linkedCards}?`).pluck().all(row.id) as string[]
      return { ...row, anchor, card_ids, anchor_state }
    }
    const get = (id: string, removed = false) => {
      const row = this.db.prepare(`SELECT ${columns} FROM study_annotations WHERE task_id=? AND id=?`).get(task, id) as Row | undefined
      if (!row || (!removed && row.undo_until !== null)) throw new ContractError('NOT_FOUND', '标注不存在或已删除')
      return value(row)
    }
    if (raw.action === 'list') return this.list(raw, value)
    if (raw.action === 'get') return get(raw.id)
    if (raw.action === 'resolve') {
      const item = get(raw.id), doc = current(item.anchor.document_id)
      if (doc.version !== raw.target_version) stale()
      return resolveAnchor(doc, item.anchor)
    }
    return commit(raw, () => {
      if (!this.db.prepare(`SELECT 1 FROM tasks LEFT JOIN task_organization org ON org.task_id=tasks.id
        WHERE tasks.id=? AND tasks.state='active' AND coalesce(org.archived,0)=0`).get(task)) throw new ContractError('READ_ONLY', '当前任务不可编辑')
      const now = Date.now()
      const item: Annotation = raw.action === 'create' ? { id: randomUUID(), revision: 0, color: raw.color, note: raw.note ?? '', anchor: raw.anchor,
        created_at: now, updated_at: now, undo_until: null, card_ids: [], anchor_state: 'exact' } : get(raw.id, true)
      if (raw.action !== 'create' && (item.revision !== raw.expected_revision || (item.undo_until !== null) !== (raw.action === 'restore')))
        throw new ContractError('REVISION_CONFLICT', '标注已在其他窗口更改，请核对后保存')
      if (raw.action === 'create' || raw.action === 'reanchor') {
        const target = raw.anchor, doc = current(item.anchor.document_id)
        const checked = anchorFor(doc, target.start, target.end)
        if (!checked || checked.version !== target.version || checked.document_id !== target.document_id || checked.quote !== target.quote || checked.prefix !== target.prefix || checked.suffix !== target.suffix) stale()
        item.anchor = checked; item.anchor_state = 'exact'
      } else if (raw.action === 'update') Object.assign(item, raw.patch)
      else if (raw.action === 'remove') item.undo_until = now + 30000
      else {
        if (!item.undo_until || item.undo_until <= now) throw new ContractError('UNDO_EXPIRED', '已超过 30 秒，无法撤销')
        item.undo_until = null
      }
      item.revision++; item.updated_at = now
      this.db.prepare(`INSERT INTO study_annotations(id,task_id,document_id,version,anchor,color,note,revision,created_at,updated_at,undo_until)
        VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,anchor=excluded.anchor,color=excluded.color,
        note=excluded.note,revision=excluded.revision,updated_at=excluded.updated_at,undo_until=excluded.undo_until`)
        .run(item.id, task, item.anchor.document_id, item.anchor.version, JSON.stringify(item.anchor), item.color, item.note, item.revision, now, now, item.undo_until)
      return { task, receipt: { id: item.id, revision: item.revision, annotation: item, undo_until: item.undo_until } }
    })
  }

  private list(input: Extract<AnnotationRequest, { action: 'list' }>, value: (row: Row) => Annotation) {
    const { task_id, document_id, version, color, has_note, has_card, limit = 40, cursor } = input
    const token = (row: number) => `${row}.${createHash('sha256').update(JSON.stringify([task_id, document_id, version, color, has_note, has_card, limit, row])).digest('base64url')}`
    const before = cursor ? Number(cursor.split('.')[0]) : Number.MAX_SAFE_INTEGER
    if (cursor && (!Number.isSafeInteger(before) || cursor !== token(before))) throw new ContractError('INVALID_CURSOR', '请刷新标注列表')
    const rows = this.db.prepare(`SELECT rowid,${columns} FROM study_annotations WHERE task_id=? AND undo_until IS NULL AND rowid<?
      AND (? IS NULL OR EXISTS(${linkedCards}study_annotations.id)=?)
      AND document_id=coalesce(?,document_id) AND version=coalesce(?,version) AND color=coalesce(?,color)
      AND (? IS NULL OR (length(trim(note))>0)=?) ORDER BY rowid DESC LIMIT ?`)
      .all(task_id, before, has_card === undefined ? null : Number(has_card), Number(!!has_card), document_id ?? null, version ?? null, color ?? null, has_note === undefined ? null : Number(has_note), Number(!!has_note), limit + 1) as (Row & { rowid: number })[]
    return { items: rows.slice(0, limit).map(({ rowid, ...row }) => value(row)), next_cursor: rows.length > limit ? token(rows[limit - 1]!.rowid) : null }
  }
}

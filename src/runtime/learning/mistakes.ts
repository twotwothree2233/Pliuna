import Ajv from 'ajv'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { Mistake, MistakeEvent, MistakeRequest } from '../../shared/mistakes'
import type { StudyWrite } from '../../shared/study-home'
import type { MaterialQuestion } from '../../shared/learning-presentation'
import { ContractError } from '../../shared/validation'

const ident = { type: 'string', minLength: 1, maxLength: 256 }
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
const page = { cursor: integer, limit: { ...integer, minimum: 1, maximum: 100 } }
const target = { task_id: ident, id: ident }
function request(actions: string[], fields: object, optional = {}) {
  return { type: 'object', additionalProperties: false, required: ['type','action',...Object.keys(fields)], properties: {
    type: { const: 'host.learning.mistake' }, action: { enum: actions }, ...fields, ...optional } }
}
const valid = new Ajv().compile<MistakeRequest>({ oneOf: [
  request(['list'], { scope: ident }, { ...page, kind: { enum: ['card','quiz'] }, state: { enum: ['open','mastered','dismissed'] }, order: { enum: ['recent','frequent'] } }),
  request(['get'], target), request(['history'], target, page),
  request(['master','dismiss','reopen','retry'], { ...target, workspace_generation: ident, expected_epoch: ident, operation_key: ident, expected_revision: integer })
] })

export function recordMistake(db: Database.Database, task: string, source: Mistake['source_ref'], event: MistakeEvent) {
  if (db.prepare('SELECT 1 FROM study_mistake_events WHERE attempt_id=?').get(event.attempt_id)) return
  const id = db.prepare(`INSERT INTO study_mistakes(id,task_id,kind,source_ref,revision,state,count,last_at,last_attempt_ref)
    VALUES (?,?,?,?,1,'open',1,?,?) ON CONFLICT(task_id,kind,source_ref) DO UPDATE SET revision=revision+1,state='open',count=count+1,
    last_at=excluded.last_at,last_attempt_ref=excluded.last_attempt_ref RETURNING id`).pluck().get(randomUUID(), task, source.card_id ? 'card' : 'quiz', JSON.stringify(source), event.at, event.attempt_id)
  db.prepare('INSERT INTO study_mistake_events VALUES (?,?,?,?,?,?,?,?)').run(event.attempt_id, id, event.at, event.prompt, event.response,
    event.correct ?? null, event.explanation ?? null, event.feedback_ref ?? null)
}

const select = `SELECT book.*,owner.title AS task_title,event.attempt_id,event.at,event.prompt,event.response,event.correct,event.explanation,event.feedback_ref,
  coalesce(mark.document_id,json_extract(draft.source,'$.document_id')) AS document_id,
  coalesce(json_extract(mark.anchor,'$.start.block_id'),json_extract(draft.source,'$.block_id'),json_extract(draft.source,'$.start.block_id')) AS block_id
 FROM study_mistakes book JOIN tasks owner ON owner.id=book.task_id JOIN study_mistake_events event ON event.attempt_id=book.last_attempt_ref
 LEFT JOIN study_cards card ON card.id=json_extract(book.source_ref,'$.card_id')
 LEFT JOIN study_card_origins origin ON origin.card_id=card.id LEFT JOIN study_card_drafts draft ON draft.id=origin.draft_id
 LEFT JOIN study_annotations mark ON mark.id=coalesce(card.annotation_id,json_extract(draft.source,'$.annotation_id'))`
type Row = Omit<Mistake, 'source_ref'> & { source_ref: string; document_id: string | null; block_id: string | null }
function value({ document_id, block_id, ...row }: Row): Mistake {
  return { ...row, source_ref: { ...JSON.parse(row.source_ref), ...(document_id && block_id ? { document_id, block_id } : {}) } }
}
export function canReadMistake(db: Database.Database, task: string, id: string, canRead: (task: string, question: MaterialQuestion) => boolean) {
  const row = db.prepare('SELECT kind,source_ref FROM study_mistakes WHERE task_id=? AND id=?').get(task,id) as Pick<Row,'kind'|'source_ref'> | undefined
  return !!row && (row.kind === 'card' || canRead(task, JSON.parse(row.source_ref).question))
}
export function readMistake(db: Database.Database, task: string, id: string, canRead: (task: string, question: MaterialQuestion) => boolean) {
  const row = db.prepare(`${select} WHERE book.task_id=? AND book.id=?`).get(task, id) as Row | undefined
  if (!row || row.kind === 'quiz' && !canRead(task, JSON.parse(row.source_ref).question)) throw new ContractError('NOT_FOUND', '未找到该错题')
  return value(row)
}
export function mistakeStateCounts(entries: Pick<Mistake, 'state'>[]) {
  const counts = { open: 0, mastered: 0, dismissed: 0 }
  for (const entry of entries) counts[entry.state]++
  return counts
}
function visibleMistakes(db: Database.Database, task: string | null, canRead: (task: string, question: MaterialQuestion) => boolean,
  state?: Mistake['state'], order?: 'recent' | 'frequent') {
  const sort = order ? `ORDER BY ${order === 'frequent' ? 'book.count DESC,' : ''} book.last_at DESC,book.rowid DESC` : ''
  const candidates = db.prepare(`SELECT book.id,book.task_id,book.kind,book.source_ref,book.state FROM study_mistakes book
    JOIN tasks ON tasks.id=book.task_id LEFT JOIN task_organization org ON org.task_id=book.task_id
    WHERE tasks.state='active' AND coalesce(org.archived,0)=0 ${task === null ? '' : 'AND book.task_id=?'} ${state ? 'AND book.state=?' : ''} ${sort}`)
    .all(...(task === null ? [] : [task]), ...(state ? [state] : [])) as Pick<Row, 'id' | 'task_id' | 'kind' | 'source_ref' | 'state'>[]
  return candidates.filter(item => item.kind === 'card' || canRead(item.task_id, JSON.parse(item.source_ref).question))
}
export function visibleMistakeCounts(db: Database.Database, task: string, canRead: (task: string, question: MaterialQuestion) => boolean, selected: string[]) {
  const rows = selected.length ? Array.from(new Set(selected), id => readMistake(db, task, id, canRead)) : visibleMistakes(db, task, canRead)
  return { scope: selected.length ? 'selection' : 'task', total: rows.length, ...mistakeStateCounts(rows) }
}
export function mistakes(db: Database.Database, raw: unknown, canRead: (task: string, question: MaterialQuestion) => boolean,
  commit: (input: StudyWrite, apply: () => { task: string; receipt: object }) => unknown, includeStateCounts = false) {
  if (!valid(raw)) throw new ContractError('INVALID_REQUEST', '请检查错题本参数')
  if (raw.action === 'list') {
    const { cursor = 0, limit = 40, kind, state = 'open', scope } = raw
    const authorized = visibleMistakes(db, scope === 'global' ? null : scope, canRead, includeStateCounts ? undefined : state, raw.order ?? 'recent')
    const visible = includeStateCounts ? authorized.filter(item => item.state === state) : authorized
    const total = visible.length, quiz = visible.filter(item => item.kind === 'quiz').length
    const filtered = kind ? visible.filter(item => item.kind === kind) : visible
    const read = db.prepare(`${select} WHERE book.id=?`)
    const items = filtered.slice(cursor, cursor + limit).map(item => value(read.get(item.id) as Row))
    const summary = includeStateCounts ? { state_counts: mistakeStateCounts(kind ? authorized.filter(item => item.kind === kind) : authorized) } : {}
    return { ...summary, counts: { total, quiz, card: total - quiz }, items, next_cursor: filtered.length > cursor + limit ? cursor + limit : null }
  }
  const task = raw.task_id
  const get = () => readMistake(db, task, raw.id, canRead)
  if (raw.action === 'get') return get()
  if (raw.action === 'history') {
    const { cursor = 0, limit = 40 } = raw
    const items = db.prepare('SELECT * FROM study_mistake_events WHERE mistake_id=? ORDER BY at DESC,rowid DESC LIMIT ? OFFSET ?').all(get().id, limit + 1, cursor)
    return { items: items.slice(0, limit), next_cursor: items.length > limit ? cursor + limit : null }
  }
  return commit(raw, () => {
    if (!db.prepare(`SELECT 1 FROM tasks LEFT JOIN task_organization org ON org.task_id=tasks.id WHERE tasks.id=? AND tasks.state='active' AND coalesce(org.archived,0)=0`).get(task))
      throw new ContractError('READ_ONLY', '当前任务不可编辑')
    const entry = get()
    if (entry.revision !== raw.expected_revision) throw new ContractError('REVISION_CONFLICT', '错题已更新，请刷新后核对')
    if (raw.action === 'retry') {
      const { card_id, question } = entry.source_ref
      if (card_id && !db.prepare('SELECT 1 FROM study_cards WHERE id=? AND task_id=? AND removed=0').get(card_id, task)) throw new ContractError('NOT_FOUND', '卡片已删除，请先恢复')
      return { task, receipt: card_id ? { card_id } : { question_ref: question } }
    }
    const state = raw.action === 'master' ? 'mastered' : raw.action === 'dismiss' ? 'dismissed' : 'open'
    db.prepare('UPDATE study_mistakes SET state=?,revision=revision+1 WHERE id=?').run(state, raw.id)
    return { task, receipt: { mistake: get() } }
  })
}

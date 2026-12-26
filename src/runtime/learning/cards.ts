import Ajv from 'ajv'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { ratings, type CardRequest, type CardChange, type Flashcard, type Mode, type Rating, type Round } from '../../shared/cards'
import { localDate, type StudyPreferences, type StudyWrite } from '../../shared/study-home'
import { ContractError } from '../../shared/validation'
import { describe, initial, scheduleNext } from './scheduler'

const ident = { type: 'string', minLength: 1, maxLength: 256 }
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
const limit = { ...integer, minimum: 1, maximum: 100 }, page = { cursor: { ...ident, pattern: '^[0-9]{1,9}$' }, limit }
const mode = { enum: ['due', 'new', 'weak'] }, task = { task_id: ident }
const write = { workspace_generation: ident, expected_epoch: ident, operation_key: ident }
const edit = { ...write, ...task, id: ident, expected_revision: integer }
const face = { ...ident, maxLength: 24580, pattern: '\\S' }, faces = { front: face, back: face }
const shape = (properties: object, optional = {}) => ({ type: 'object', properties: { ...properties, ...optional }, required: Object.keys(properties), additionalProperties: false })
const command = (kind: string, action: string, fields: object, optional = {}) => shape({ type: { const: `host.learning.${kind}` }, action: { const: action }, ...fields }, optional)
const valid = new Ajv().compile<CardRequest>({ oneOf: [
  command('card', 'list', task, { ...page, removed: { type: 'boolean' } }), command('card', 'get', { ...task, id: ident }),
  command('card', 'create', { ...task, ...write, ...faces }, { note: shape({ id: ident, revision: integer }) }), command('card', 'update', { ...edit, patch: shape(faces) }),
  command('card', 'remove', edit), command('card', 'restore', edit),
  command('card', 'commit', { ...task, ...write, items: { type: 'array', minItems: 1, maxItems: 100, items: shape({ ...faces, annotation_id: ident, revision: integer }) } }),
  command('review', 'queue', { scope: ident, mode }, { ...page, as_of: { ...integer, maximum: 8640000000000000 } }),
  command('review', 'history', { ...task, card_id: ident }, page),
  command('review', 'rate', { ...task, ...write, card_id: ident, round_id: ident, item_id: ident, rating: { enum: ratings }, elapsed_ms: { ...integer, maximum: 120000 }, expected_revision: integer }),
  command('round', 'start', { ...write, scope: ident, mode, limit }, { from_round: ident, retry_card_id: ident }), command('round', 'get', { round_id: ident }), command('round', 'finish', { ...write, round_id: ident })
] })

type Row = Pick<Flashcard, 'id' | 'task_id' | 'revision' | 'front' | 'back'> & { annotation_id: string | null; annotation_revision: number; schedule: string; rating: Rating | null; removed: number; origin: string | null }
const selectCard = `SELECT *, (SELECT source FROM study_card_origins JOIN study_card_drafts ON draft_id=study_card_drafts.id WHERE card_id=study_cards.id) AS origin FROM study_cards`
type Session = { id: string; scope: string; pending: string; revision: number; finished: number; updated_at: number }
type Answer = { card_id: string; front: string; rating: Rating; elapsed_ms: number; mastered: number; weak: number; due_at: number; at: number }
const active = `SELECT tasks.id FROM tasks LEFT JOIN task_organization org ON org.task_id=tasks.id WHERE tasks.state='active' AND coalesce(org.archived,0)=0`
function conflict(): never { throw new ContractError('REVISION_CONFLICT', '卡片或复习队列已变化，请刷新后核对') }
function value({ annotation_id, annotation_revision, removed, schedule, rating, origin, ...fields }: Row): Flashcard {
  return { ...fields, ...describe(schedule, rating), removed: !!removed, source_refs: annotation_id ? [{ annotation_id, revision: annotation_revision }] : origin ? [JSON.parse(origin)] : [] }
}
function paginate<Result>(items: Result[], { cursor = '0', limit = 40 }: { cursor?: string; limit?: number }) {
  const end = Number(cursor) + limit
  return { items: items.slice(Number(cursor), end), next_cursor: end < items.length ? String(end) : null }
}

function allowance(db: Database.Database, prefs: StudyPreferences, now: number) {
  const dateOf = localDate(prefs.timezone), date = dateOf(now)
  const times = db.prepare('SELECT at,first_seen FROM study_effective_ratings WHERE at BETWEEN ? AND ?').all(now - 48 * 3600000, now) as { at: number; first_seen: number }[]
  const today = times.filter(item => dateOf(item.at) === date)
  const available = prefs.new_cards_policy === 'unlimited' || prefs.new_cards_policy === 'target' ? Infinity : Math.max(0, prefs.new_cards_limit - today.filter(item => item.first_seen).length)
  return { available, today: today.length }
}

export function reviewQueue(db: Database.Database, prefs: StudyPreferences, scope: string, mode: Mode, now: number) {
  const { available, today } = allowance(db, prefs, now)
  const rows = db.prepare(`SELECT id,schedule,rating FROM study_cards WHERE removed=0 AND task_id IN (${active}) AND (?='global' OR task_id=?) ORDER BY rowid`).all(scope, scope) as Pick<Row, 'id' | 'schedule' | 'rating'>[]
  const cards = rows.map(row => ({ id: row.id, ...describe(row.schedule, row.rating) })).sort((left, right) => left.due_at - right.due_at)
  const unseen = cards.filter(card => card.state === 'new')
  const fresh = unseen.slice(0, available)
  const due = cards.filter(card => card.state !== 'new' && card.due_at <= now)
  const weak = cards.filter(card => card.weak)
  return { items: mode === 'weak' ? weak : mode === 'new' ? fresh : [...due, ...fresh], counts: { due: due.length, new: fresh.length, weak: weak.length },
    deferred_new: unseen.length - fresh.length,
    next_due: cards.find(card => card.state !== 'new' && card.due_at > now)?.due_at ?? null, today,
    round_id: null }
}

export class Cards {
  constructor(private db: Database.Database, private preferences: () => StudyPreferences, private readOnly = false) {}

  handle(raw: unknown, commit: (input: StudyWrite, apply: () => { task: string | null; receipt: object }) => unknown) {
    if (!valid(raw)) throw new ContractError('INVALID_REQUEST', '请检查闪卡参数')
    if (raw.action === 'queue') {
      const queue = reviewQueue(this.db, this.preferences(), raw.scope, raw.mode, raw.as_of ?? Date.now())
      const page = paginate(queue.items, raw)
      const read = this.db.prepare(`${selectCard} WHERE id=?`)
      return { ...queue, ...page, items: page.items.map(item => value(read.get(item.id) as Row)) }
    }
    if (raw.action === 'history') {
      this.card(raw.task_id, raw.card_id)
      const size = raw.limit ?? 40, offset = Number(raw.cursor ?? 0)
      const items = this.db.prepare(`SELECT rated.*,old.round_id,coalesce(old.before,event.before) AS before,coalesce(old.after,event.after) AS after
        FROM study_effective_ratings rated LEFT JOIN study_ratings old ON rated.source='legacy' AND old.item_id=rated.item_id
        LEFT JOIN study_card_flow_events event ON rated.source='flow' AND event.event_id=rated.event_id
        WHERE rated.card_id=? ORDER BY rated.at DESC,rated.source,rated.sequence DESC LIMIT ? OFFSET ?`).all(raw.card_id, size + 1, offset)
      return { items: items.slice(0, size), next_cursor: items.length > size ? String(offset + size) : null }
    }
    if (raw.action === 'list') {
      const size = raw.limit ?? 40, offset = Number(raw.cursor ?? 0)
      const rows = this.db.prepare(`${selectCard} WHERE task_id=? AND removed=? ORDER BY rowid DESC LIMIT ? OFFSET ?`).all(raw.task_id, Number(!!raw.removed), size + 1, offset) as Row[]
      return { items: rows.slice(0, size).map(value), next_cursor: rows.length > size ? String(offset + size) : null }
    }
    if (raw.action === 'get') return raw.type === 'host.learning.card' ? value(this.card(raw.task_id, raw.id)) : this.view(this.session(raw.round_id))
    if (this.readOnly) throw new ContractError('READ_ONLY', '闪卡学习流维护中，暂时只读')
    if (raw.type !== 'host.learning.card') throw new ContractError('READ_ONLY', '已启用连续学习流，请刷新后继续')
    return commit(raw, () => {
      const task = raw.task_id
      if (!this.db.prepare(`SELECT 1 FROM (${active}) WHERE id=?`).get(task)) throw new ContractError('READ_ONLY', '当前任务不可编辑')
      return { task, receipt: this.change(task, raw, Date.now()) }
    })
  }

  private card(task: string, id: string) {
    const card = this.db.prepare(`${selectCard} WHERE task_id=? AND id=?`).get(task, id) as Row | undefined
    if (!card) throw new ContractError('NOT_FOUND', '卡片不存在')
    return card
  }

  preview(task: string, id: string, now: number, formal: boolean) {
    const row = this.card(task, id)
    return { card: value(row), intervals: formal ? ratings.map(rating => scheduleNext(row.schedule, rating, now).due_at - now) : null }
  }

  resumableCard(allowNew: boolean) {
    return this.db.prepare(`SELECT card.id FROM study_rounds session
      JOIN json_each(session.pending) item JOIN study_cards card ON card.id=json_extract(item.value,'$.id')
      WHERE session.finished=0 AND card.removed=0 AND card.task_id IN (${active})
        AND (session.scope='global' OR session.scope=card.task_id)
        AND json_extract(card.schedule,'$.reps')=json_extract(item.value,'$.reps')
        AND (? OR json_extract(item.value,'$.reps')>0)
      ORDER BY session.scope='global' DESC,session.updated_at DESC,session.id,item.key LIMIT 1`).pluck().get(Number(allowNew)) as string | undefined
  }

  private change(task: string, input: CardChange, now: number) {
    if (input.action === 'create' || input.action === 'commit') {
      const items = input.action === 'commit' ? input.items : [{ ...input, annotation_id: null, revision: null }]
      const card_ids = items.map(item => {
        if (item.annotation_id && !this.db.prepare(`SELECT 1 FROM study_annotations WHERE task_id=? AND id=? AND revision=? AND undo_until IS NULL`).get(task, item.annotation_id, item.revision)) conflict()
        const id = randomUUID()
        if (!this.db.prepare(`INSERT OR IGNORE INTO study_cards(id,task_id,revision,front,back,annotation_id,annotation_revision,schedule)
          VALUES (?,?,1,?,?,?,?,?)`).run(id, task, item.front, item.back, item.annotation_id, item.revision, initial(now)).changes) conflict()
        return id
      })
      if (input.action === 'create' && input.note) {
        if (!this.db.prepare(`UPDATE study_note_links SET card_id=? WHERE task_id=? AND note_id=?
          AND EXISTS(SELECT 1 FROM study_notes WHERE id=note_id AND revision=?)
          AND NOT EXISTS(SELECT 1 FROM study_cards WHERE id=study_note_links.card_id AND removed=0)`)
          .run(card_ids[0], task, input.note.id, input.note.revision).changes) conflict()
      }
      return input.action === 'commit' ? { card_ids } : { card: value(this.card(task, card_ids[0]!)) }
    }
    const card = this.card(task, input.id)
    if (card.revision !== input.expected_revision || !!card.removed !== (input.action === 'restore')) conflict()
    const faces = input.action === 'update' ? input.patch : card
    if (!this.db.prepare('UPDATE OR IGNORE study_cards SET front=?,back=?,revision=revision+1,removed=? WHERE id=?').run(faces.front, faces.back, Number(input.action === 'remove'), card.id).changes) conflict()
    return { card: value(this.card(task, card.id)) }
  }

  private session(id: string) {
    const session = this.db.prepare('SELECT * FROM study_rounds WHERE id=?').get(id) as Session | undefined
    if (!session) throw new ContractError('NOT_FOUND', '复习轮次不存在')
    return session
  }

  private view(session: Session): Round {
    const answers = this.db.prepare(`SELECT card_id,substr(front,1,32) AS front,study_ratings.rating,elapsed_ms,mastered,weak,due_at,at
      FROM study_ratings JOIN study_cards ON card_id=study_cards.id WHERE round_id=? ORDER BY study_ratings.rowid`).all(session.id) as Answer[]
    const summary: Round['summary'] = { rated: answers.length, mastered: 0, active_ms: 0, streak: 0, longest_streak: 0, distribution: [0,0,0,0], next_due_buckets: [0,0,0,0], weak_count: 0, timeline: [] }
    for (const answer of answers) {
      summary.distribution[answer.rating - 1]!++
      const days = (answer.due_at - answer.at) / 86400000
      summary.next_due_buckets[days < 1 ? 0 : days < 7 ? 1 : days < 21 ? 2 : 3]!++
      summary.streak = answer.rating >= 3 ? summary.streak + 1 : 0
      summary.longest_streak = Math.max(summary.streak, summary.longest_streak)
      summary.active_ms += answer.elapsed_ms; summary.mastered += answer.mastered; summary.weak_count += answer.weak
      summary.timeline.push({ card_id: answer.card_id, front: answer.front, due_at: answer.due_at, rating: answer.rating })
    }
    summary.timeline.sort((left, right) => left.due_at - right.due_at)
    return { round_id: session.id, revision: session.revision, state: 'finished', remaining: 0, summary }
  }
}

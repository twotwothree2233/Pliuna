import type Database from 'better-sqlite3'
import type { Annotation, Ink, NoteExcerpt, NoteLocation } from '../../shared/annotations'
import type { Flashcard, Queue } from '../../shared/cards'
import type { Mistake } from '../../shared/mistakes'
import type { StudyWrite } from '../../shared/study-home'
import { noteLink, noteLocation } from '../../shared/note-citations'
import { ContractError } from '../../shared/validation'
import type { HarnessTool, ToolScope } from '../harness/model-turn'
import type { ToolInput } from '../harness/tool-contract'
import type { LibraryJobs } from '../library-jobs'
import type { ChatMessage } from '../model/adapter'
import { standaloneNotes, type Annotations } from './annotations'
import type { Cards } from './cards'
import type { LearningHarnessRuntime } from './harness-runtime'
import { canReadMistake, mistakes, mistakeStateCounts, readMistake, visibleMistakeCounts } from './mistakes'
import { locate } from './note-assist'
import type { StudyHome } from './study-home'
import { studySkills } from './study-skills'
import { taskReviewMetrics } from './review-metrics'

type Ref = { id: string; revision: number }
type Note = Ref & { note: string; color: Ink; annotation: number }
type Effect = <Result>(scope: ToolScope, apply: () => Result) => Result
const text = { type: 'string', minLength: 1 }, positive = { type: 'integer', minimum: 1 }
const cursor = { type: 'integer', minimum: 0 }, ref = { id: text, revision: positive }
const shape = (required: object, optional = {}) => ({ type: 'object', properties: { ...required, ...optional }, required: Object.keys(required), additionalProperties: false })
const commit = (_input: StudyWrite, apply: () => { receipt: object }) => apply().receipt
const denied = (): never => { throw new ContractError('CONTENT_ACCESS_DENIED', 'This record is unavailable in the current task.') }
const stale = (): never => { throw new ContractError('REVISION_CONFLICT', 'The record changed. Do not overwrite it.') }
const identity = ({ id, revision }: Ref) => ({ id, revision })

function requireRead(history: ChatMessage[], name: string, target: Ref) {
  let calls = new Set<string>()
  for (const message of history) {
    if (message.role === 'assistant') calls = new Set(message.tool_calls?.filter(call => call.function.name === name).map(call => call.id))
    if (message.role !== 'tool' || !calls.has(message.tool_call_id!) || !message.content) continue
    const result = JSON.parse(message.content)
    if (result.status !== 'ok') continue
    const items = name === 'list_study_plans' ? result.data?.items : [result.data]
    if (items?.some((item: Ref) => item?.id === target.id && item.revision === target.revision)) return
  }
  throw new ContractError('STUDY_READ_REQUIRED', `Use ${name} for this revision first.`)
}

export class ReviewSkills {
  constructor(private db: Database.Database, private harness: LearningHarnessRuntime, private cards: Cards, private annotations: Annotations,
    private home: StudyHome, private library: () => LibraryJobs | undefined, private context: Omit<StudyWrite, 'operation_key'>, private assertAvailable: (write: boolean) => void) {}

  private active(task: string, write = false) {
    this.assertAvailable(write)
    if (!this.db.prepare(`SELECT 1 FROM tasks LEFT JOIN task_organization org ON org.task_id=tasks.id
      WHERE tasks.id=? AND tasks.state='active' AND coalesce(org.archived,0)=0`).get(task)) denied()
  }

  counts(task: string, selected: string[], domain: string) {
    this.active(task)
    if (domain === 'mistakes') return visibleMistakeCounts(this.db, task, this.harness.practice.canRead.bind(this.harness.practice), selected)
    if (domain === 'flashcards') return { scope: 'task', total: this.db.prepare('SELECT count(*) FROM study_cards WHERE task_id=? AND removed=0').pluck().get(task) }
    return denied()
  }

  tools(task: string, writable: boolean, effect: Effect, reconcile: NonNullable<HarnessTool['reconcile']>, authorize: () => void,
    materials: () => readonly string[], selected: string[], transcript: () => ChatMessage[]) {
    const tools: HarnessTool[] = []
    const active = (write = false) => this.active(task, write)
    const read = (name: string, description: string, parameters: object, get: (input: ToolInput) => unknown, access?: HarnessTool['validateReplay']) => {
      tools.push({ definition: { type: 'function', function: { name, description, parameters } }, interruptibleRead: true, refreshResult: true,
        run(input) { active(); return get(input) }, validateReplay(input, previous) {
          active()
          access?.(input, previous)
        } })
    }
    const items = (previous: unknown) => (previous as { items?: {id:string}[] } | undefined)?.items ?? []
    const write = (kind: string, name: string, description: string, parameters: object, change: (input: ToolInput, stamp: StudyWrite) => Ref) => {
      if (!writable) return
      tools.push({ definition: { type: 'function', function: { name, description, parameters } }, reconcile, refreshResult: true,
        contract: { version: 1, effect: 'content-write', authorize, evidence(value) {
          const { id, revision } = value as Ref
          return { state: 'confirmed', results: [{ kind, id, version: revision }] }
        } }, run: (input, _signal, scope) => effect(scope, () => {
          authorize(); active(true)
          return change(input, { ...this.context, operation_key: scope.operationKey })
        }) })
    }
    const canRead = this.harness.practice.canRead.bind(this.harness.practice)
    const checkMistake = (id: string) => {
      if ((selected.length && !selected.includes(id)) || !canReadMistake(this.db,task,id,canRead)) denied()
    }
    const mistake = (id: string) => {
      if (selected.length && !selected.includes(id)) denied()
      return readMistake(this.db, task, id, canRead)
    }
    const book = (fields: object) => mistakes(this.db, { type: 'host.learning.mistake', ...fields }, canRead, commit, true)
    read('list_mistakes', 'Call once for state_counts across all states. Items default to open, or all selected references. Filter only for details.', shape({}, { cursor, state: { enum: ['open', 'mastered', 'dismissed'] },
      kind: { enum: ['quiz', 'card'] }, order: { enum: ['recent', 'frequent'] } }), input => {
      const selection = selected.map(mistake).filter(item => !input.kind || input.kind === item.kind)
      const page = selected.length ? { state_counts: mistakeStateCounts(selection), items: selection.filter(item => !input.state || input.state === item.state), next_cursor: null }
        : book({ action: 'list', scope: task, limit: 10, cursor: input.cursor, kind: input.kind, state: input.state, order: input.order }) as { items: Mistake[]; next_cursor: number | null }
      return { ...page, scope: selected.length ? 'selection' : 'task', state: input.state ?? (selected.length ? 'all' : 'open'), kind: input.kind ?? 'all',
        items: page.items.map(({ id, revision, kind, state, count, prompt }) => ({ id, revision, kind, state, count, prompt })) }
    }, (_input, previous) => { for (const item of items(previous)) checkMistake(item.id) })
    read('read_mistake', 'Read one recorded mistake. Set history_cursor=0 for prior attempts.', shape({ id: text }, { history_cursor: cursor }), input => {
      const item = mistake(String(input.id))
      return input.history_cursor === undefined ? item : { ...item, history: book({ action: 'history', task_id: task, id: item.id, cursor: input.history_cursor, limit: 10 }) }
    }, input => { checkMistake(String(input.id)) })
    if (selected.length) write('mistake', 'change_mistake_state', 'Only for a selected mistake on explicit user request.', shape({ ...ref, action: { enum: ['dismiss', 'reopen'] } }), (input, stamp) => {
      if (!selected.includes(String(input.id))) denied()
      const item = mistake(String(input.id))
      if (item.revision !== input.revision) stale()
      requireRead(transcript(), 'read_mistake', item)
      const result = book({ ...stamp, action: input.action, task_id: task, id: item.id, expected_revision: item.revision }) as { mistake: Mistake }
      return { ...identity(result.mistake), state: result.mistake.state }
    })

    const card = (fields: object) => this.cards.handle({ type: 'host.learning.card', task_id: task, ...fields }, commit)
    const getCard = (id: unknown) => {
      const value = card({ action: 'get', id }) as Flashcard
      if (value.removed) denied()
      return value
    }
    const summary = ({ id, revision, front, state, due_at, weak, mastered }: Flashcard) => ({ id, revision, front, state, due_at, weak, mastered })
    const cardAccess = (input: ToolInput, previous?: unknown) => {
      const ids = input.id ? [input.id] : items(previous).map(item => item.id)
      if (ids.length && this.db.prepare('SELECT count(*) FROM study_cards WHERE task_id=? AND removed=0 AND id IN (SELECT value FROM json_each(?))')
        .pluck().get(task,JSON.stringify(ids)) !== new Set(ids).size) denied()
    }
    read('list_flashcards', 'List active card fronts.', shape({}, { cursor: text }), input => {
      const page = card({ action: 'list', cursor: input.cursor, limit: 10 }) as { items: Flashcard[]; next_cursor: string | null }
      return { ...page, items: page.items.map(summary) }
    }, cardAccess)
    read('read_flashcard', 'Read both faces and schedule.', shape({ id: text }), input => {
      const value = getCard(input.id)
      const origin = this.db.prepare('SELECT mistake_id AS id,revision FROM study_mistake_cards WHERE card_id=?').get(value.id)
      return { ...summary(value), back: value.back, mistake: origin }
    }, cardAccess)
    read('review_queue', 'Read FSRS queue without starting a round.', shape({}, { mode: { enum: ['due', 'new', 'weak'] }, cursor: text }), input => {
      const page = this.cards.handle({ type: 'host.learning.review', action: 'queue', scope: task, mode: input.mode ?? 'due', cursor: input.cursor, limit: 10 }, commit) as Queue
      return { ...page, items: page.items.map(summary) }
    }, cardAccess)
    read('review_history', 'Learner ratings for one card, newest first.', shape({ id: text }, { cursor: text }), input => {
      const page = this.cards.handle({ type: 'host.learning.review', task_id: task, action: 'history', card_id: getCard(input.id).id, cursor: input.cursor, limit: 10 }, commit) as { items: Record<string, unknown>[] }
      return { ...page, review: taskReviewMetrics(this.db, task, 0, Number.MAX_SAFE_INTEGER, String(input.id)),
        items: page.items.map(({ at, rating, elapsed_ms, due_at, algorithm, kind }) => ({ at, rating, elapsed_ms, due_at, algorithm, kind })) }
    }, cardAccess)
    const faces = { front: text, back: text }
    const origin = { mistake: shape(ref) }
    write('flashcard', 'create_flashcard', 'Create one card. Link the selected mistake when present.', selected.length ? shape({ ...faces, ...origin }) : shape(faces, origin), (input, stamp) => {
      const source = input.mistake as Ref | undefined
      if (source) {
        if (mistake(source.id).revision !== source.revision) stale()
        requireRead(transcript(), 'read_mistake', source)
      }
      const result = card({ ...stamp, action: 'create', front: input.front, back: input.back }) as { card: Flashcard }
      if (source) this.db.prepare('INSERT INTO study_mistake_cards VALUES (?,?,?)').run(result.card.id, source.id, source.revision)
      return { ...identity(result.card), mistake: source }
    })
    write('flashcard', 'update_flashcard', 'Edit both faces without rescheduling.', shape({ ...ref, ...faces }), (input, stamp) => {
      const target = getCard(input.id)
      if (target.revision !== input.revision) stale()
      requireRead(transcript(), 'read_flashcard', target)
      const result = card({ ...stamp, action: 'update', id: target.id, expected_revision: target.revision, patch: { front: input.front, back: input.back } }) as { card: Flashcard }
      return identity(result.card)
    })

    const lookup = `SELECT n.id,n.note,n.color,n.revision,n.updated_at,0 AS annotation FROM study_notes n JOIN study_note_links l ON l.note_id=n.id WHERE l.task_id=@task
      UNION ALL SELECT id,note,color,revision,updated_at,1 FROM study_annotations WHERE task_id=@task AND undo_until IS NULL AND trim(note)<>''`
    const note = (id: unknown) => {
      const row = this.db.prepare(`SELECT * FROM (${lookup}) WHERE id=@id`).get({ task, id }) as Note | undefined
      if (!row) return denied()
      if (!row.annotation) return row
      const mark = this.annotations.handle({ type: 'host.learning.annotation', action: 'get', task_id: task, id }, commit) as Annotation
      if (mark.anchor_state !== 'exact') denied()
      return { ...row, anchor: mark.anchor }
    }
    read('search_notes', 'Search task and annotation notes.', shape({}, { query: text, cursor }), input => {
      const start = Number(input.cursor ?? 0)
      const rows = this.db.prepare(`SELECT id,revision,annotation,substr(note,1,120) AS preview FROM (${lookup})
        WHERE instr(lower(note),lower(@query)) ORDER BY updated_at DESC,id LIMIT 11 OFFSET @start`).all({ task, start, query: input.query ?? '' }) as (Ref & { annotation: number })[]
      return { items: rows.slice(0, 10).filter(row => {
        if (!row.annotation) return true
        try { note(row.id); return true } catch (error) { if (error instanceof ContractError) return false; throw error }
      }), next_cursor: rows.length > 10 ? start + 10 : null }
    }, (_input, previous) => { for (const item of items(previous)) note(item.id) })
    read('read_note', 'Read saved Markdown and revision.', shape({ id: text }), input => note(input.id), input => { note(input.id) })
    const sourceAccess = (kind: unknown, id: string) => {
      if (kind === 'lesson' ? !this.harness.canReadMaterial(task,id) : !materials().includes(id)) denied()
    }
    read('list_note_sources', 'List lessons or authorized resources for citations.', shape({ kind: { enum: ['lesson', 'resource'] } }, { cursor }), input => {
      if (input.kind === 'lesson') {
        const page = this.harness.listMaterials(task, input.cursor as number | undefined)
        return { items: page.materials.map(({ document_id, version, title }) => ({ id: document_id, version, title })), next_cursor: page.next_before }
      }
      const start = Number(input.cursor ?? 0), ids = materials()
      const source = this.db.prepare('SELECT id,sha256 AS version,display_name AS title FROM resources WHERE id=?')
      return { items: ids.slice(start, start + 10).map(id => source.get(id)).filter(Boolean), next_cursor: start + 10 < ids.length ? start + 10 : null }
    }, (input, previous) => { for (const item of items(previous)) sourceAccess(input.kind,item.id) })
    const excerpt = (location: NoteLocation) => {
      if (location.kind === 'resource' && !materials().includes(location.id)) denied()
      if (location.kind === 'lesson' && (location.end_line || location.line && location.line !== 1)) denied()
      const result = locate(task, location, true, this.harness, this.library()) as NoteExcerpt
      return { ...result, cite: noteLink(`${result.title} · ${location.part}`, location) }
    }
    read('read_note_source', 'Preview a 1-based section or page and line range. Copy cite exactly.',
      shape({ kind: { enum: ['lesson', 'resource'] }, id: text, version: text, part: positive }, { line: positive, end_line: positive }), input => excerpt(input as NoteLocation),
      input => sourceAccess(input.kind,String(input.id)))
    for (const update of [false, true]) {
      write('note', update ? 'update_note' : 'create_note', 'Save complete Markdown with verified citations.', shape({ ...(update ? ref : {}), note: text }), (input, stamp) => {
        const previous = update ? note(input.id) : undefined
        if (previous) {
          if (previous.revision !== input.revision) stale()
          requireRead(transcript(), 'read_note', previous)
        }
        const body = String(input.note), original = previous?.note ?? ''
        const links = (value: string): string[] => value.match(/!?\[[^\]\n]*\]\((?:note-source:|note-image:)[^)]*\)/gi) ?? []
        const kept = links(body)
        if (kept.length !== (body.match(/note-(?:image|source):/gi) ?? []).length)
          throw new ContractError('NOTE_SOURCE_UNAVAILABLE', 'Use complete Markdown references.')
        for (const link of links(original)) {
          const index = kept.indexOf(link)
          if (index < 0) throw new ContractError('NOTE_SOURCE_UNAVAILABLE', 'Preserve existing citations and images.')
          kept.splice(index, 1)
        }
        for (const link of kept) {
          const location = noteLocation(link.slice(link.indexOf('](') + 2, -1))
          if (!location || excerpt(location).cite !== link) denied()
        }
        const edit = previous ? { id: previous.id, expected_revision: previous.revision } : {}
        const result = previous?.annotation ? this.annotations.handle({ type: 'host.learning.annotation', action: 'update', ...stamp, ...edit, task_id: task, patch: { note: body } }, commit)
          : standaloneNotes(this.db, { type: 'host.learning.note', action: update ? 'update' : 'create', ...stamp, ...edit, task_id: task, color: previous?.color ?? 'y', note: body }, commit)
        return identity(result as Ref)
      })
    }
    read('search_request_material', 'Search indexed text of one listed source. Read matching pages or offsets before citing. Empty results may mean indexing is incomplete.',
      shape({ resource_id: text, version: text, query: text }, { cursor: text }), input => {
        const id = String(input.resource_id)
        if (!materials().includes(id)) denied()
        const library = this.library() ?? denied()
        const page = library.handle({ type: 'host.library.process', action: 'search', task_id: task, id, version: input.version,
          query: input.query, cursor: input.cursor, limit: 5 }, denied) as { items: { text: string; page: number; start_offset: number }[]; next_cursor: string | null }
        return { items: page.items.map(({ page, start_offset, text }) => ({ page, start_offset, text })), next_cursor: page.next_cursor }
      }, input => sourceAccess('resource',String(input.resource_id)))
    studySkills(this.db, task, this.home, this.harness.studyProgress, read, write, (name, target) => requireRead(transcript(), name, target))
    return tools
  }
}

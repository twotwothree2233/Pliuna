import Ajv from 'ajv'
import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { CardFlowRequest, FlowPreview, FlowRate, FlowRateResult, FlowSnapshot, FlowStatus, FlowTicket, FlowTime, FlowUndo } from '../../shared/card-flow'
import { ratings } from '../../shared/cards'
import { localDate, type StudyPreferences, type StudyWrite } from '../../shared/study-home'
import { ContractError } from '../../shared/validation'
import type { Cards } from './cards'
import { advanceFlow, eligibleChoice, policyVersion, practicePlan, selectCard, type Candidate, type FlowMemory, type FlowPolicy, type PracticePlan } from './card-flow-policy'
import { algorithm, scheduleNext } from './scheduler'
import { recordMistake } from './mistakes'
import { studyDays, type Interval } from './study-calendar'
import { reviewMetrics } from './review-metrics'

const ident = { type: 'string', minLength: 1, maxLength: 256 }
const write = { workspace_generation: ident, expected_epoch: ident, operation_key: ident }
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
const explicit = { ...write, expected_flow_revision: integer }
function command(action: string, fields: object, optional = {}) {
  return { type: 'object', additionalProperties: false, required: ['type','action',...Object.keys(fields)],
    properties: { type: { const: 'host.learning.card_flow' }, action: { const: action }, ...fields, ...optional } }
}
const timing = { item_id: ident, elapsed_ms: { ...integer, maximum: 120000 }, active_ranges: { type: 'array', maxItems: 120000, items: {
  type: 'object', additionalProperties: false, required: ['start','end'], properties: { start: integer, end: integer }
} } }
const valid = new Ajv().compile<CardFlowRequest>({ oneOf: [
  command('status', {}, { scope: ident }), command('get', {}, { resolve_item_id: ident }),
  command('checkpoint', { ...write, ...timing }), command('undo', { ...explicit, event_id: ident }),
  command('rate', { ...explicit, ...timing, task_id: ident, card_id: ident, expected_revision: integer, rating: { enum: ratings } }),
  command('open', write, { intent: { const: 'auto' } }), command('open', { ...explicit, intent: { const: 'extra' } }),
  command('open', { ...explicit, intent: { const: 'retry' }, task_id: ident, card_id: ident })
] })
type Open = Extract<CardFlowRequest, { action: 'open' }>
type State = Omit<FlowMemory, 'waits'> & { waits: string; revision: number; policy_version: number; current: string | null; suspended: string | null; extra_id: string | null; undo_event_id: string | null }
type MistakeRow = { id: string; revision: number; state: string; count: number; last_at: number; last_attempt_ref: string }
type Delta = {
  before: { flow: State; schedule: string; rating: number | null; plan: (PracticePlan & { event_id: string }) | null; mistake: MistakeRow | null; extra_unseen: boolean }
  after: { revision: number; mistake: MistakeRow | null }
}
type CandidateRow = Omit<Candidate, 'fresh' | 'due' | 'extra' | 'plan'> & { state: number; due_at: string; unseen: number; title: string; practice_rating: 1 | 2 | null } & Omit<PracticePlan, 'rating'>
function conflict(): never { throw new ContractError('REVISION_CONFLICT', '学习流已变化，请刷新后重试') }

function previews(ticket: FlowTicket, card: Candidate, intervals: number[] | null, step: number, now: number): FlowPreview[] {
  return ratings.map((rating, index) => {
    const plan = practicePlan(rating, card.plan, step + 1, now)
    const hint = plan ? rating === 1 && plan.cooldown_until <= now ? 'soon' : 'later'
      : ticket.kind === 'formal' ? 'interval' : ticket.kind === 'extra' ? 'finish_extra' : 'end_reinforcement'
    return { rating, hint, interval_ms: intervals?.[index] ?? null }
  })
}

function activity(input: FlowTime, issued: number, now: number) {
  const ranges: { start: number; end: number }[] = []
  let elapsed = 0
  for (const range of input.active_ranges) {
    const start = issued + range.start, end = issued + range.end, last = ranges.at(-1)
    if (start >= end || end > now || last && start < last.end) throw new ContractError('INVALID_REQUEST', '学习时间段无效')
    elapsed += end - start
    if (last?.end === start) last.end = end
    else ranges.push({ start, end })
  }
  if (elapsed !== input.elapsed_ms) throw new ContractError('INVALID_REQUEST', '学习时长与时间段不一致')
  return ranges
}

export class CardFlow {
  constructor(private db: Database.Database, private cards: Cards, private preferences: () => StudyPreferences, private clock = () => Date.now()) {}

  handle(raw: unknown, commit: (input: StudyWrite, apply: () => { task: string | null; receipt: object }) => unknown) {
    if (!valid(raw)) throw new ContractError('INVALID_REQUEST', '请检查学习流参数')
    if (raw.action === 'rate') return commit(raw, () => ({ task: raw.task_id, receipt: this.rate(raw) }))
    if (raw.action === 'undo') return commit(raw, () => {
      const snapshot = this.undo(raw)
      return { task: snapshot.current!.card.task_id, receipt: snapshot }
    })
    if (raw.action === 'checkpoint') return commit(raw, () => {
      const { state, candidates, status } = this.context('global', this.clock(), true)
      const ticket: FlowTicket | null = state.current && JSON.parse(state.current)
      if (!ticket || ticket.item_id !== raw.item_id || ticket.issued_at > status.server_now) conflict()
      const card = candidates.find(item => item.id === ticket.card_id && item.revision === ticket.revision)
      if (!card || card.fresh && !status.counts.fresh) conflict()
      activity(raw, ticket.issued_at, status.server_now)
      if (raw.elapsed_ms > (ticket.checkpoint?.elapsed_ms ?? 0)) {
        ticket.checkpoint = { elapsed_ms: raw.elapsed_ms, active_ranges: raw.active_ranges }
        this.db.prepare('UPDATE study_card_flow SET current=? WHERE id=1').run(JSON.stringify(ticket))
      }
      return { task: card.task_id, receipt: { item_id: ticket.item_id, elapsed_ms: ticket.checkpoint?.elapsed_ms ?? 0 } }
    })
    if (raw.action === 'open') return commit(raw, () => {
      const result = this.snapshot(raw)
      return { task: result.current?.card.task_id ?? null, receipt: result }
    })
    if (raw.action === 'status') return this.status(raw.scope)
    const result = this.snapshot()
    if (raw.resolve_item_id) {
      const event = this.db.prepare('SELECT reverted_at FROM study_card_flow_events WHERE item_id=?').get(raw.resolve_item_id) as { reverted_at: number | null } | undefined
      result.resolved = !event ? 'unseen' : event.reverted_at === null ? 'accepted' : 'reverted'
    }
    return result
  }

  status(scope = 'global', now = this.clock()) { return this.context(scope, now).status }

  private context(scope = 'global', now = this.clock(), validatingTicket = false) {
    if (scope !== 'global' && !this.db.prepare(`SELECT tasks.id FROM tasks LEFT JOIN task_organization org ON org.task_id=tasks.id
      WHERE tasks.id=? AND tasks.state='active' AND coalesce(org.archived,0)=0`).get(scope)) throw new ContractError('NOT_FOUND', '任务不可用')
    const state = this.db.prepare('SELECT * FROM study_card_flow WHERE id=1').get() as State
    if (state.policy_version !== policyVersion) throw new ContractError('NOT_AVAILABLE', '学习流版本不兼容')
    const prefs = this.preferences(), dateOf = localDate(prefs.timezone), today = dateOf(now)
    const events = this.db.prepare(`SELECT rated.card_id,rated.task_id,rated.first_seen,rated.at,rated.rating,rated.kind,
      rated.elapsed_ms,event.active_ranges,owner.state='active' AND coalesce(org.archived,0)=0 AS visible FROM study_effective_ratings rated
      LEFT JOIN study_card_flow_events event ON rated.source='flow' AND event.event_id=rated.event_id
      JOIN tasks owner ON owner.id=rated.task_id LEFT JOIN task_organization org ON org.task_id=owner.id
      WHERE rated.at BETWEEN ? AND ? ORDER BY rated.at,rated.source DESC,rated.sequence`).all(now - 48 * 3600000, now) as {
        card_id: string; task_id: string; first_seen: number; at: number; rating: number; kind: FlowTicket['kind']; visible: number; elapsed_ms: number; active_ranges: string | null
      }[]
    const stats = { studied: 0, answers: 0, first_seen: 0, streak: 0, active_ms: 0 }, studied = new Set<string>()
    const intervals = this.db.prepare(`SELECT span.start,span.end FROM study_intervals span JOIN study_sessions session ON session.id=span.session_id
      JOIN tasks owner ON owner.id=session.task_id LEFT JOIN task_organization org ON org.task_id=owner.id
      WHERE span.start BETWEEN ? AND ? AND owner.state='active' AND coalesce(org.archived,0)=0 AND (?='global' OR owner.id=?)`)
      .all(now - 48 * 3600000, now, scope, scope) as Interval[]
    const visible: typeof events = []
    let learned = 0
    for (const event of events) {
      if (dateOf(event.at) !== today) continue
      learned += event.first_seen
      if (!event.visible || scope !== 'global' && event.task_id !== scope) continue
      visible.push(event)
      if (event.active_ranges) {
        for (const range of JSON.parse(event.active_ranges) as Interval[]) intervals.push(range)
      } else intervals.push({ start: event.at - event.elapsed_ms, end: event.at })
      studied.add(event.card_id); stats.answers++; stats.first_seen += event.first_seen
      stats.streak = event.rating >= 3 ? stats.streak + 1 : 0
    }
    stats.studied = studied.size
    stats.active_ms = studyDays(prefs.timezone, intervals, []).get(today)?.active_ms ?? 0
    const policy: FlowPolicy = { mode: prefs.new_cards_policy ?? 'limit', limit: prefs.new_cards_limit, learned, timezone: prefs.timezone }
    const ticket: FlowTicket | null = state.current && JSON.parse(state.current)
    const single = validatingTicket && ticket?.eligible
    const rows = this.db.prepare(`SELECT card.rowid AS created,card.id,card.revision,card.task_id,card.rating,owner.title,
      json_extract(card.schedule,'$.state') AS state,json_extract(card.schedule,'$.due') AS due_at,
      plan.rating AS practice_rating,plan.lapses,plan.base_step,plan.target_step,plan.fallback_at,plan.cooldown_until,extra.seen=0 AS unseen
      FROM study_cards card ${single ? '' : 'INDEXED BY flow_card_candidates'} JOIN tasks owner ON owner.id=card.task_id
      LEFT JOIN task_organization org ON org.task_id=owner.id LEFT JOIN study_card_reinforcement plan ON plan.card_id=card.id
      LEFT JOIN study_card_extra_seen extra ON extra.card_id=card.id AND extra.extra_id=?
      WHERE card.removed=0 AND owner.state='active' AND coalesce(org.archived,0)=0 AND (?='global' OR owner.id=?)
      ${single ? 'AND card.id=?' : ''}`).all(state.extra_id, scope, scope, ...(single ? [ticket.card_id] : [])) as CandidateRow[]
    const candidates = rows.map(row => ({ ...row, fresh: row.state === 0, due: Date.parse(row.due_at), extra: !!row.unseen,
      plan: row.practice_rating ? { rating: row.practice_rating, lapses: row.lapses, base_step: row.base_step, target_step: row.target_step,
        fallback_at: row.fallback_at, cooldown_until: row.cooldown_until } : undefined }))
    const memory: FlowMemory = { ...state, waits: JSON.parse(state.waits) }
    const current = ticket && candidates.find(card => card.id === ticket.card_id && card.revision === ticket.revision && (!card.fresh || policy.mode !== 'limit' || learned < policy.limit))
    const pool = selectCard(candidates, memory, policy, now, current?.id)
    const status: FlowStatus = { server_now: now, flow_revision: state.revision, stats: { ...stats, ...reviewMetrics(visible) }, learnable: pool.learnable,
      counts: pool.counts, deferred_new: pool.deferred_new, wake_at: pool.wake_at }
    return { state, memory, policy, candidates, pool, status }
  }

  private rate(input: FlowRate): FlowRateResult {
    const { state, memory, candidates, pool, status } = this.context('global', this.clock(), true)
    const now = status.server_now
    const ticket: FlowTicket | null = state.current && JSON.parse(state.current)
    if (!ticket || state.revision !== input.expected_flow_revision || ticket.item_id !== input.item_id || ticket.card_id !== input.card_id ||
      ticket.revision !== input.expected_revision || ticket.issued_at > now) conflict()
    const card = candidates.find(item => item.id === input.card_id && item.task_id === input.task_id)
    if (!card || card.revision !== ticket.revision || card.fresh && (!pool.counts.fresh || ticket.kind !== 'formal')) conflict()
    const submitted = activity(input, ticket.issued_at, now)
    const saved = ticket.checkpoint && ticket.checkpoint.elapsed_ms >= input.elapsed_ms ? ticket.checkpoint : undefined
    const ranges = saved ? activity(saved, ticket.issued_at, now) : submitted
    const source = this.db.prepare('SELECT schedule,front,back FROM study_cards WHERE id=?').get(card.id) as { schedule: string; front: string; back: string }
    const choice = { ...eligibleChoice(card, ticket.issued_at), kind: ticket.kind }
    const next = advanceFlow(memory, choice, ticket.eligible ?? pool.counts, input.rating, now, ticket.origin === 'auto')
    const scheduled = ticket.kind === 'formal' ? scheduleNext(source.schedule, input.rating, now) : null
    const event = randomUUID()
    const mistake = () => this.db.prepare(`SELECT * FROM study_mistakes WHERE task_id=? AND kind='card' AND source_ref=?`)
      .get(card.task_id, JSON.stringify({ card_id: card.id })) ?? null
    const before = {
      flow: state, schedule: source.schedule, rating: card.rating, revision: card.revision, extra_unseen: card.extra,
      plan: this.db.prepare('SELECT * FROM study_card_reinforcement WHERE card_id=?').get(card.id) ?? null,
      mistake: mistake()
    }
    this.db.prepare(`INSERT INTO study_card_flow_events(event_id,item_id,card_id,kind,origin,at,elapsed_ms,active_ranges,rating,first_seen,
      algorithm,before,after,mastered,weak,due_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(event, ticket.item_id, card.id, ticket.kind,
      ticket.origin, now, saved?.elapsed_ms ?? input.elapsed_ms, JSON.stringify(ranges), input.rating, Number(card.fresh), scheduled ? algorithm : null,
      scheduled ? source.schedule : null, scheduled?.after ?? null, scheduled ? Number(scheduled.mastered) : null,
      scheduled ? Number(scheduled.weak) : null, scheduled?.due_at ?? null)
    if (scheduled && !this.db.prepare('UPDATE study_cards SET schedule=?,rating=?,revision=revision+1 WHERE id=? AND revision=? AND removed=0')
      .run(scheduled.after, input.rating, card.id, card.revision).changes) conflict()
    if (input.rating === 1) recordMistake(this.db, card.task_id, { card_id: card.id }, { attempt_id: event, at: now,
      prompt: source.front, response: '评为「忘了」', correct: source.back })
    this.db.prepare('DELETE FROM study_card_reinforcement WHERE card_id=?').run(card.id)
    if (next.plan) this.db.prepare(`INSERT INTO study_card_reinforcement(card_id,event_id,rating,lapses,base_step,target_step,fallback_at,cooldown_until)
      VALUES(@card_id,@event_id,@rating,@lapses,@base_step,@target_step,@fallback_at,@cooldown_until)`).run({ ...next.plan, card_id: card.id, event_id: event })
    if (card.extra) this.db.prepare('UPDATE study_card_extra_seen SET seen=1 WHERE extra_id=? AND card_id=?').run(state.extra_id, card.id)
    this.db.prepare(`UPDATE study_card_flow SET step=?,last_at=?,last_card_id=?,waits=?,current=NULL,revision=revision+1,undo_event_id=? WHERE id=1`)
      .run(next.memory.step, now, card.id, JSON.stringify(next.memory.waits), event)
    const snapshot = this.snapshot({ intent: 'auto' }, now, true)
    const after = { flow_revision: snapshot.flow_revision, revision: card.revision + Number(!!scheduled), mistake: mistake() }
    this.db.prepare('INSERT OR REPLACE INTO study_card_flow_undo(id,event_id,delta) VALUES(1,?,?)').run(event, JSON.stringify({ before, after }))
    snapshot.undo_event_id = event
    const formal = scheduled && { due_at: scheduled.due_at, state: scheduled.state, mastered: scheduled.mastered, weak: scheduled.weak }
    return { event_id: event, kind: ticket.kind, formal, snapshot }
  }

  private reversible(event: string) {
    const row = this.db.prepare(`SELECT saved.delta,rated.kind,rated.rating,card.id,card.task_id,card.revision
      FROM study_card_flow_undo saved JOIN study_card_flow_events rated ON rated.event_id=saved.event_id
      JOIN study_cards card ON card.id=rated.card_id JOIN tasks owner ON owner.id=card.task_id
      LEFT JOIN task_organization org ON org.task_id=owner.id
      WHERE saved.event_id=? AND rated.reverted_at IS NULL AND card.removed=0 AND owner.state='active' AND coalesce(org.archived,0)=0`)
      .get(event) as { delta: string; kind: FlowTicket['kind']; rating: number; id: string; task_id: string; revision: number } | undefined
    if (!row) return
    const { before, after } = JSON.parse(row.delta) as Delta
    if (row.revision !== after.revision) return
    const mistake = this.db.prepare(`SELECT * FROM study_mistakes WHERE task_id=? AND kind='card' AND source_ref=?`)
      .get(row.task_id, JSON.stringify({ card_id: row.id })) as MistakeRow | undefined
    if (mistake?.id !== after.mistake?.id || mistake?.revision !== after.mistake?.revision) return
    if (row.rating === 1 && (!mistake || mistake.last_attempt_ref !== event ||
      this.db.prepare('SELECT 1 FROM study_mistake_cards WHERE mistake_id=? AND revision>=?').get(mistake.id, mistake.revision))) return
    return { row, before, mistake }
  }

  private undo(input: FlowUndo): FlowSnapshot {
    const now = this.clock()
    const state = this.db.prepare('SELECT * FROM study_card_flow WHERE id=1').get() as State
    if (state.revision !== input.expected_flow_revision || input.event_id !== state.undo_event_id) conflict()
    const saved = this.reversible(input.event_id)
    if (!saved) conflict()
    const { row, before, mistake } = saved
    const prior: FlowTicket = JSON.parse(before.flow.current!)
    if (row.rating === 1 && mistake) {
      if (!this.db.prepare('DELETE FROM study_mistake_events WHERE attempt_id=? AND mistake_id=?').run(input.event_id, mistake.id).changes) conflict()
      if (before.mistake) {
        const old = before.mistake
        this.db.prepare('UPDATE study_mistakes SET revision=revision+1,state=?,count=?,last_at=?,last_attempt_ref=? WHERE id=?')
          .run(old.state, old.count, old.last_at, old.last_attempt_ref, old.id)
      } else {
        if (this.db.prepare('SELECT 1 FROM study_mistake_events WHERE mistake_id=?').get(mistake.id)) conflict()
        this.db.prepare('DELETE FROM study_mistakes WHERE id=?').run(mistake.id)
      }
    }
    this.db.prepare('UPDATE study_card_flow_events SET reverted_at=? WHERE event_id=?').run(now, input.event_id)
    if (row.kind === 'formal') this.db.prepare('UPDATE study_cards SET schedule=?,rating=?,revision=revision+1 WHERE id=?')
      .run(before.schedule, before.rating, row.id)
    this.db.prepare('DELETE FROM study_card_reinforcement WHERE card_id=?').run(row.id)
    if (before.plan) this.db.prepare(`INSERT INTO study_card_reinforcement(card_id,event_id,rating,lapses,base_step,target_step,fallback_at,cooldown_until)
      VALUES(@card_id,@event_id,@rating,@lapses,@base_step,@target_step,@fallback_at,@cooldown_until)`).run(before.plan)
    const flow = before.flow
    const exists = this.db.prepare('SELECT 1 FROM study_cards WHERE id=?')
    if (flow.last_card_id && !exists.get(flow.last_card_id)) { flow.last_card_id = null; flow.last_at = null }
    if (flow.suspended && !exists.get(JSON.parse(flow.suspended).card_id)) flow.suspended = null
    if (flow.extra_id && before.extra_unseen) this.db.prepare('INSERT OR REPLACE INTO study_card_extra_seen(extra_id,card_id,seen) VALUES(?,?,0)').run(flow.extra_id, row.id)
    const ticket: FlowTicket = { ...prior, item_id: randomUUID(), revision: row.revision + Number(row.kind === 'formal'), issued_at: now, restored: true }
    delete ticket.checkpoint
    delete ticket.today_offset
    this.db.prepare(`UPDATE study_card_flow SET revision=revision+1,step=?,current=?,suspended=?,last_card_id=?,last_at=?,waits=?,extra_id=?,undo_event_id=NULL WHERE id=1`)
      .run(flow.step, JSON.stringify(ticket), flow.suspended, flow.last_card_id, flow.last_at, flow.waits, flow.extra_id)
    this.db.prepare('DELETE FROM study_card_flow_undo WHERE id=1').run()
    const result = this.snapshot(undefined, now)
    if (result.current?.item_id !== ticket.item_id) conflict()
    return result
  }

  private snapshot(request?: Open | { intent: 'auto' }, now = this.clock(), advancing = false): FlowSnapshot {
    const { state, memory, policy, candidates, pool, status } = this.context('global', now)
    if (request && 'expected_flow_revision' in request && request.expected_flow_revision !== state.revision) conflict()
    const prior: FlowTicket | null = state.current && JSON.parse(state.current)
    const find = (id: string) => candidates.find(card => card.id === id && (!card.fresh || pool.counts.fresh > 0))
    const existing = prior && find(prior.card_id)
    let current = existing && existing.revision === prior?.revision ? prior : null
    let suspended = state.suspended, extra = state.extra_id
    const issue = (card: Candidate, origin: FlowTicket['origin']): FlowTicket => {
      const kind = eligibleChoice(card, now).kind
      return { item_id: randomUUID(), card_id: card.id, revision: card.revision, origin, issued_at: now, eligible: pool.counts,
        kind: kind !== 'formal' && origin !== 'auto' ? 'extra' : kind }
    }
    const canPractice = (card: Candidate) => !card.fresh && card.due > now && !card.plan
    if (!request && prior && !current) return { ...status, state: 'stale' }
    if (request?.intent === 'retry') {
      const target = find(request.card_id)
      if (!target || target.fresh || target.task_id !== request.task_id || (target.plan?.cooldown_until ?? 0) > now ||
        !this.db.prepare(`SELECT 1 FROM study_mistakes WHERE task_id=? AND kind='card' AND json_extract(source_ref,'$.card_id')=?`).get(request.task_id, request.card_id))
        throw new ContractError('NOT_FOUND', '当前错题不可练习')
      if (current?.card_id !== target.id) {
        if (current?.origin === 'retry') conflict()
        if (current) suspended = JSON.stringify(current)
        current = issue(target, 'retry')
      }
    } else if (request?.intent === 'extra') {
      if (current || pool.selected || extra) conflict()
      extra = randomUUID()
      const add = this.db.prepare('INSERT INTO study_card_extra_seen(extra_id,card_id) VALUES(?,?)')
      for (const card of candidates) {
        if (!canPractice(card)) continue
        card.extra = true; add.run(extra, card.id)
      }
      const option = selectCard(candidates, memory, policy, now).selected
      if (!option) throw new ContractError('NOT_FOUND', '暂无可额外练习的卡片')
      current = issue(option.card, 'extra')
    }
    if (request && !current) {
      if (suspended) {
        const saved: FlowTicket = JSON.parse(suspended), card = find(saved.card_id)
        if (card && card.revision === saved.revision) current = { ...saved, item_id: randomUUID() }
        suspended = null
      }
      if (!current && !state.revision) {
        const id = this.cards.resumableCard(pool.counts.fresh > 0), resumed = id && find(id)
        if (resumed) current = issue(resumed, !resumed.fresh && resumed.due > now ? 'extra' : 'auto')
      }
      if (!current && pool.selected) current = issue(pool.selected.card, pool.selected.kind === 'extra' ? 'extra' : 'auto')
    }
    if (state.extra_id && !candidates.some(card => card.extra && canPractice(card))) {
      if (!request) return { ...status, state: 'stale' }
      this.db.prepare('DELETE FROM study_card_extra_seen WHERE extra_id=?').run(state.extra_id)
      extra = null
    }
    if (request && (current !== prior || suspended !== state.suspended || extra !== state.extra_id)) {
      if (request.intent === 'extra' || request.intent === 'retry') {
        state.undo_event_id = null
        this.db.prepare('DELETE FROM study_card_flow_undo WHERE id=1').run()
      }
      this.db.prepare('UPDATE study_card_flow SET revision=revision+?,current=?,suspended=?,extra_id=?,undo_event_id=? WHERE id=1')
        .run(Number(!advancing), current && JSON.stringify(current), suspended, extra, state.undo_event_id)
      if (!advancing) status.flow_revision++
    }
    const undo = !advancing && state.undo_event_id && this.reversible(state.undo_event_id) ? { undo_event_id: state.undo_event_id } : {}
    if (current) {
      const card = find(current.card_id)!
      const dateOf = localDate(policy.timezone), today = dateOf(now)
      let start = current.issued_at, end = now
      if (dateOf(start) !== today) {
        while (end - start > 1) {
          const middle = Math.floor((start + end) / 2)
          if (dateOf(middle) === today) end = middle
          else start = middle
        }
        current.today_offset = end - current.issued_at
      }
      const preview = this.cards.preview(card.task_id, card.id, now, current.kind === 'formal')
      return { ...status, ...undo, learnable: existing && prior === current ? status.learnable : selectCard(candidates, memory, policy, now, current.card_id).learnable,
        state: 'ready', current: { ...current, task_title: card.title, ...preview,
        previews: previews(current, card, preview.intervals, memory.step, now) } }
    }
    if (pool.selected) return { ...status, state: 'stale' }
    const reason = !candidates.length ? 'no_cards' : pool.deferred_new ? 'limit' : candidates.some(card => card.plan) ? 'cooldown' : 'caught_up'
    return { ...status, ...undo, state: pool.wake_at === null ? 'empty' : 'waiting', reason, extra_available: extra ? 0 : candidates.filter(canPractice).length }
  }
}

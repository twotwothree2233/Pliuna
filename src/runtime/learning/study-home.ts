import Ajv from 'ajv'
import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { ContractError } from '../../shared/validation'
import { localDate, shiftDay, type Dashboard, type Plan, type PlanChange, type StudyPreferences, type StudyRequest, type StudyWrite } from '../../shared/study-home'
import type { StudyProgress } from './study-progress'
import { calendarRange, clampInterval, mergeIntervals, studyDays, studyStreak, type Interval } from './study-calendar'

const ident = { type: 'string', minLength: 1, maxLength: 200 }, bool = { type: 'boolean' }
const integer = (minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => ({ type: 'integer', minimum, maximum })
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false, minProperties: 1 })
const nullable = (schema: unknown) => ({ anyOf: [schema, { type: 'null' }] })
const date = { type: 'string', pattern: '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$' }
const scope = { scope: ident, timezone: ident }, write = { operation_key: ident, workspace_generation: ident, expected_epoch: ident }
const edit = { ...write, id: ident, expected_revision: integer(1) }
const fields = { title: { ...ident, pattern: '\\S' }, minutes: nullable(integer(1, 1440)), date, timezone: ident, task_id: nullable(ident),
  ref: nullable(object({ document_id: ident, version: ident, block_id: ident, section_key: { ...ident, maxLength: 65536 } })) }
const command = (domain: string, action: string, properties: Record<string, unknown>, optional: string[] = []) => object({
  type: { const: `host.learning.${domain}` }, ...(action ? { action: { const: action } } : {}), ...properties
}, ['type', ...(action ? ['action'] : []), ...Object.keys(properties).filter(key => !optional.includes(key))])
const validate = new Ajv({ strict: false }).compile<StudyRequest>({ oneOf: [
  command('dashboard', '', { ...scope, date }), command('activity', '', { ...scope, from_date: date, to_date: date }),
  command('preferences', 'get', {}), command('preferences', 'save', { ...write, expected_revision: integer(), patch: object({
    daily_minutes: integer(1, 1440), new_cards_limit: integer(0, 1000), timezone: ident, reminder_time: nullable({ type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }),
    auto_cards: bool, verbosity: { enum: ['brief', 'normal', 'detailed'] }, new_cards_policy: { enum: ['unlimited', 'target', 'limit'] }
  }, []) }),
  command('plan', 'list', { ...scope, date, limit: integer(1, 100), cursor: ident }, ['cursor', 'limit']),
  command('plan', 'create', { ...write, ...fields }, ['task_id', 'ref', 'minutes']),
  command('plan', 'update', { ...edit, patch: object(fields, []) }), command('plan', 'set_done', { ...edit, done: bool }),
  command('plan', 'remove', edit), command('plan', 'restore', edit),
  command('session', 'start', { ...write, task_id: ident, activity: { enum: ['reading', 'practice', 'conversation'] } }),
  ...['heartbeat', 'end'].map(action => command('session', action, { ...write, session_id: ident, sequence: integer(1), active_interval: object({ start: integer(), end: integer() }) }))
] })
function checkDate(zone: string, ...dates: string[]) {
  try {
    localDate(zone)
    for (const value of dates) if (shiftDay(value, 0) !== value) throw Error()
  } catch { throw new ContractError('INVALID_REQUEST', '请检查日期和时区') }
}
function conflict(): never { throw new ContractError('REVISION_CONFLICT', '记录已改变，请刷新后核对') }
type StoredPlan = Omit<Plan, 'done' | 'removed' | 'ref'> & { done: number; removed: number; target: string | null }
function planValue({ done, removed, target, ...rest }: StoredPlan): Plan {
  return { ...rest, done: !!done, removed: !!removed, ref: target ? JSON.parse(target) : null }
}
const activeTasks = `SELECT t.id FROM tasks t LEFT JOIN task_organization org ON org.task_id=t.id WHERE t.state!='deleting' AND COALESCE(org.archived,0)=0 AND (?='global' OR t.id=?)`
export class StudyHome {
  constructor(private db: Database.Database, private progress: StudyProgress, private epoch: string, private generation: string,
    private learnable: (scope: string, now: number) => number) {}
  preferences(): StudyPreferences {
    const row = this.db.prepare('SELECT revision,preferences FROM study_settings WHERE id=1').get() as { revision: number; preferences: string }
    const stored = JSON.parse(row.preferences)
    const defaults = { new_cards_policy: stored.new_cards_limit !== undefined ? 'limit' : this.db.prepare('SELECT default_policy FROM study_card_flow WHERE id=1').pluck().get() }
    return { daily_minutes: 60, new_cards_limit: 20, ...defaults, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, reminder_time: null, auto_cards: false,
      verbosity: 'normal', ...stored, revision: row.revision }
  }
  private checkTask(task: string) {
    if (!this.db.prepare(`SELECT 1 FROM tasks WHERE id=? AND state='active' AND id IN (${activeTasks})`).get(task, task, task))
      throw new ContractError('READ_ONLY', '任务不存在、已归档或已停止')
  }
  handle(raw: unknown, commit: (input: StudyRequest & StudyWrite, apply: () => { task: string | null; receipt: object }) => unknown) {
    if (!validate(raw)) throw new ContractError('INVALID_REQUEST', '请检查学习设置、计划或计时参数')
    if ('scope' in raw) {
      if (raw.scope !== 'global' && !this.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(raw.scope)) throw new ContractError('NOT_FOUND', '任务不存在')
      checkDate(raw.timezone, ...('date' in raw ? [raw.date] : [raw.from_date, raw.to_date]))
      return raw.type === 'host.learning.plan' ? this.list(raw) : this.statistics(raw)
    }
    if (raw.action === 'get') return this.preferences()
    return commit(raw, () => {
      if (raw.type === 'host.learning.preferences') {
        const current = this.preferences()
        if (current.revision !== raw.expected_revision) conflict()
        const { revision, ...updated } = { ...current, ...raw.patch }
        if (updated.new_cards_policy === 'target' && !updated.new_cards_limit)
          throw new ContractError('INVALID_REQUEST', '请检查新卡学习策略与每日目标')
        checkDate(updated.timezone)
        this.db.prepare('UPDATE study_settings SET revision=revision+1,preferences=? WHERE id=1').run(JSON.stringify(updated))
        return { task: null, receipt: { id: 'preferences', ...updated, revision: revision + 1 } }
      }
      if (raw.type === 'host.learning.session') return this.session(raw)
      const plan = this.changePlan(raw)
      return { task: plan.task_id, receipt: { id: plan.id, revision: plan.revision, plan } }
    })
  }
  private list(input: Extract<StudyRequest, { action: 'list' }>) {
    const { date, timezone, scope, limit = 40, cursor } = input
    const token = (id: string) => createHash('sha256').update(JSON.stringify([this.generation, this.epoch, date, timezone, scope, limit, id])).digest('base64url')
    const filter = `date=? AND timezone=? AND removed=0 AND ((task_id IS NULL AND ?='global') OR task_id IN (${activeTasks}))`
    const args = [date, timezone, scope, scope, scope]
    let after = 0
    if (cursor) {
      const id = cursor.split('.')[0]!
      after = this.db.prepare(`SELECT rowid FROM study_plans WHERE ${filter} AND id=?`).pluck().get(...args, id) as number
      if (!after || cursor !== `${id}.${token(id)}`) throw new ContractError('INVALID_CURSOR', '计划列表已变化')
    }
    const rows = this.db.prepare(`SELECT * FROM study_plans WHERE ${filter} AND rowid>? ORDER BY rowid LIMIT ?`).all(...args, after, limit + 1) as StoredPlan[]
    const last = rows[limit - 1]
    return { items: rows.slice(0, limit).map(planValue), next_cursor: last && rows.length > limit ? `${last.id}.${token(last.id)}` : null }
  }
  private changePlan(input: PlanChange) {
    let plan: Plan
    if (input.action === 'create') {
      plan = { id: randomUUID(), date: input.date, timezone: input.timezone, title: input.title, task_id: input.task_id ?? null, ref: input.ref ?? null,
        minutes: input.minutes ?? null, revision: 1, done: false, removed: false }
    } else {
      const row = this.db.prepare('SELECT * FROM study_plans WHERE id=?').get(input.id) as StoredPlan | undefined
      if (!row || row.revision !== input.expected_revision || !!row.removed !== (input.action === 'restore')) conflict()
      if (row.task_id) this.checkTask(row.task_id)
      plan = { ...planValue(row), revision: row.revision + 1 }
      if (input.action === 'update') Object.assign(plan, input.patch)
      else if (input.action === 'set_done') plan.done = input.done
      else plan.removed = input.action === 'remove'
    }
    checkDate(plan.timezone, plan.date)
    plan.title = plan.title.trim()
    if (plan.task_id) this.checkTask(plan.task_id)
    if (plan.ref && !plan.removed && (input.action === 'create' || input.action === 'update')) {
      const ref = plan.ref
      if (!plan.task_id || !this.progress.hasSection(plan.task_id, ref)) throw new ContractError('SOURCE_STALE', '关联的小节已变化，请重新选择')
    }
    this.db.prepare(`INSERT INTO study_plans(id,task_id,date,timezone,title,minutes,done,removed,revision,target) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id,date=excluded.date,timezone=excluded.timezone,title=excluded.title,minutes=excluded.minutes,
      done=excluded.done,removed=excluded.removed,revision=excluded.revision,target=excluded.target`)
      .run(plan.id, plan.task_id, plan.date, plan.timezone, plan.title, plan.minutes, Number(plan.done), Number(plan.removed), plan.revision, plan.ref && JSON.stringify(plan.ref))
    return plan
  }
  private session(input: Extract<StudyRequest, { type: 'host.learning.session' }>) {
    const now = Date.now()
    if (input.action === 'start') {
      this.checkTask(input.task_id)
      const id = randomUUID()
      this.db.prepare('INSERT INTO study_sessions VALUES (?,?,?,?,0,?,0)').run(id, input.task_id, this.epoch, input.activity, now)
      return { task: input.task_id, receipt: { id, session_id: id, revision: 0, accepted_ms: 0 } }
    }
    const { session_id, sequence, active_interval } = input
    const session = this.db.prepare('SELECT task_id,sequence,boundary FROM study_sessions WHERE id=? AND epoch=? AND ended=0').get(session_id, this.epoch) as { task_id: string; sequence: number; boundary: number } | undefined
    if (!session || sequence !== session.sequence + 1) conflict()
    this.checkTask(session.task_id)
    if (active_interval.start > active_interval.end) throw new ContractError('INVALID_REQUEST', '无效的学习区间')
    const { start, end } = clampInterval(active_interval, session.boundary, now)
    let accepted_ms = end - start
    if (accepted_ms) {
      const overlaps = this.db.prepare(`SELECT max(start,?) AS start,min(end,?) AS end FROM study_intervals JOIN study_sessions ON session_id=id
        WHERE task_id=? AND start<? AND end>?`).all(start, end, session.task_id, end, start) as Interval[]
      for (const item of mergeIntervals(overlaps)) accepted_ms -= item.end - item.start
      if (accepted_ms) this.db.prepare('INSERT INTO study_intervals VALUES (?,?,?,?)').run(session_id, sequence, start, end)
    }
    this.db.prepare('UPDATE study_sessions SET sequence=?,boundary=?,ended=? WHERE id=?').run(sequence, Math.max(session.boundary, Math.min(now, end)), Number(input.action === 'end'), session_id)
    return { task: session.task_id, receipt: { id: session_id, revision: sequence, accepted_ms } }
  }
  private statistics(input: Extract<StudyRequest, { type: 'host.learning.dashboard' | 'host.learning.activity' }>) {
    const { scope, timezone } = input, dateOf = localDate(timezone), now = Date.now()
    const intervals = this.db.prepare(`SELECT start,end FROM study_intervals JOIN study_sessions ON session_id=id WHERE task_id IN (${activeTasks})`).all(scope, scope) as Interval[]
    const attempts = this.db.prepare(`SELECT at FROM learning_facts WHERE task_id IN (${activeTasks}) AND json_extract(body,'$.kind')='formal'`).pluck().all(scope, scope) as number[]
    const ratings = this.db.prepare(`SELECT rated.at,rated.elapsed_ms,rated.mastered,rated.card_id,rated.task_id,event.active_ranges
      FROM study_effective_ratings rated LEFT JOIN study_card_flow_events event ON rated.source='flow' AND event.event_id=rated.event_id
      WHERE rated.task_id IN (${activeTasks}) ORDER BY rated.at,rated.source DESC,rated.sequence`).all(scope, scope) as {
        at: number; elapsed_ms: number; mastered: number | null; card_id: string; task_id: string; active_ranges: string | null
      }[]
    for (const item of ratings) {
      if (item.active_ranges) {
        for (const range of JSON.parse(item.active_ranges) as Interval[]) intervals.push(range)
      } else intervals.push({ start: item.at - item.elapsed_ms, end: item.at })
    }
    const days = studyDays(timezone, intervals, attempts)
    const monday = input.type === 'host.learning.dashboard' ? shiftDay(input.date, -((new Date(input.date).getUTCDay() + 6) % 7)) : undefined
    const byTask = new Map<string, number>()
    const mastered = new Set<string>()
    for (const item of ratings) {
      const date = dateOf(item.at), day = days.get(date) ?? { date, attempts: 0, active_ms: 0, mastered: 0, ratings: 0 }
      day.ratings = (day.ratings ?? 0) + 1
      if (item.mastered && !mastered.has(item.card_id)) {
        day.mastered = (day.mastered ?? 0) + 1
        mastered.add(item.card_id)
        if (monday && date >= monday && input.type === 'host.learning.dashboard' && date <= input.date)
          byTask.set(item.task_id, (byTask.get(item.task_id) ?? 0) + 1)
      }
      days.set(date, day)
    }
    if (input.type === 'host.learning.activity') {
      const coverage = this.db.prepare('SELECT coverage FROM study_settings').pluck().get() as number
      return { coverage_start: dateOf(coverage), days: calendarRange(input.from_date, input.to_date, days).map(day => ({ ...day, ratings: day.ratings ?? 0, mastered: day.mastered ?? 0 })) }
    }
    const today = input.date
    const title = this.db.prepare('SELECT title FROM tasks WHERE id=?').pluck()
    const mastery_by_task = Array.from(byTask, ([task_id, count]) => ({ task_id, title: title.get(task_id) as string, count }))
    const previous = Array.from({ length: 7 }, (_, index) => days.get(shiftDay(monday!, index - 7))?.mastered ?? 0).reduce((total, count) => total + count, 0)
    const remaining = this.learnable(scope, now)
    const graded: Dashboard['graded'] = []
    const quizzes = this.db.prepare(`SELECT task_id,at,json_extract(body,'$.result') AS result,json_extract(body,'$.material_question') AS question
      FROM learning_facts WHERE task_id IN (${activeTasks}) AND json_extract(body,'$.kind')='formal' AND json_type(body,'$.material_question')='object'
      AND json_extract(body,'$.result') IN ('correct','partial','incorrect') ORDER BY at DESC,rowid DESC`).iterate(scope, scope)
    for (const row of quizzes as Iterable<Omit<Dashboard['graded'][number], 'title' | 'question'> & { question: string }>) {
      if (dateOf(row.at) > today) continue
      const { question: saved, ...attempt } = row
      const question = JSON.parse(saved)
      graded.push({ ...attempt, title: title.get(row.task_id) as string, ...(this.progress.canReadQuestion(row.task_id, question) ? { question } : {}) })
      if (graded.length === 30) break
    }
    const reviews = this.db.prepare(`SELECT task_id,title,count(*) AS count FROM learning_review_plans JOIN tasks ON tasks.id=task_id
      WHERE learning_review_plans.state='scheduled' AND due_at<=? AND task_id IN (${activeTasks}) GROUP BY task_id ORDER BY min(due_at)`).all(now, scope, scope) as Dashboard['reviews']
    const recent = this.db.prepare(`SELECT task_id,title,document_id,last_read_at FROM (SELECT task_id,title,document_id,last_read_at,
      row_number() OVER (PARTITION BY task_id ORDER BY last_read_at DESC) AS rank FROM study_documents JOIN tasks ON tasks.id=task_id
      WHERE last_read_at IS NOT NULL AND task_id IN (${activeTasks})) WHERE rank=1 ORDER BY last_read_at DESC LIMIT 6`).all(scope, scope) as Dashboard['recent']
    for (const item of recent) {
      item.progress = this.progress.summary(item.task_id).progress
      if (!item.progress || item.progress.completed >= item.progress.total) continue
      const since = shiftDay(today, -13)
      const events = this.db.prepare('SELECT occurred_at FROM study_section_events WHERE task_id=? AND completed=1').pluck().all(item.task_id) as number[]
      const dates = events.map(dateOf).filter(date => date >= since && date <= today)
      if (new Set(dates).size >= 3) item.estimated_finish = shiftDay(today, Math.ceil((item.progress.total - item.progress.completed) * 14 / dates.length))
    }
    return { minutes: Math.floor((days.get(today)?.active_ms ?? 0) / 60000), goal: this.preferences().daily_minutes, streak: studyStreak(today, days),
      weekly_mastered: mastery_by_task.reduce((sum, item) => sum + item.count, 0), previous_week_mastered: previous, mastery_by_task, graded,
      accuracy: graded.length ? { correct: graded.filter(item => item.result === 'correct').length, assessed: graded.length } : null,
      due: { cards: remaining, manual: reviews.reduce((sum, item) => sum + item.count, 0) }, reviews, recent, estimated_finish: scope === 'global' ? undefined : recent[0]?.estimated_finish, as_of: now } satisfies Dashboard
  }
}

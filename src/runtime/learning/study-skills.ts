import type Database from 'better-sqlite3'
import { localDate, type Dashboard, type StudyWrite } from '../../shared/study-home'
import { ContractError } from '../../shared/validation'
import type { ToolInput } from '../harness/tool-contract'
import type { StudyHome } from './study-home'
import type { StudyProgress } from './study-progress'

type Ref = { id: string; revision: number }
type Read = (name: string, description: string, parameters: object, get: (input: ToolInput) => unknown, access?: (input:ToolInput, previous?:unknown) => void) => void
type Write = (kind: string, name: string, description: string, parameters: object, change: (input: ToolInput, stamp: StudyWrite) => Ref) => void
const text = { type: 'string', pattern: '\\S' }
const date = { type: 'string', pattern: '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$' }
const minutes = { type: 'integer', minimum: 1, maximum: 1440 }
const shape = (properties: object, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const document = { document_id: text, version: text }
const fields = { title: text, date, minutes: { anyOf: [minutes, { type: 'null' }] },
  ref: { anyOf: [shape({ ...document, block_id: text, section_key: text }), { type: 'null' }] } }
const stale = (): never => { throw new ContractError('REVISION_CONFLICT', 'Read the current task plan or goal before editing.') }

export function studySkills(db: Database.Database, task: string, home: StudyHome, progress: StudyProgress, read: Read, write: Write,
  requireRead: (name: string, target: Ref) => void) {
  const clock = () => {
    const { timezone } = home.preferences()
    return { timezone, today: localDate(timezone)(Date.now()) }
  }
  const invoke = (input: object) => home.handle(input, (_request, apply) => apply().receipt)
  read('read_study_goal', 'Read the shared daily minutes target, local date and revision.', shape({}), () => {
    const { daily_minutes, revision } = home.preferences()
    return { id: 'preferences', revision, daily_minutes, ...clock() }
  })
  read('list_study_plans', 'List current task plans for one local date (default today).', shape({ date, cursor: text }, []), input => {
    const { timezone, today } = clock(), day = input.date ?? today
    const page = invoke({ type: 'host.learning.plan', action: 'list', scope: task, timezone, date: day, cursor: input.cursor, limit: 10 }) as object
    return { timezone, date: day, ...page }
  }, (_input,previous) => {
    for (const item of (previous as {items?:Ref[]} | undefined)?.items ?? []) {
      if (!db.prepare('SELECT 1 FROM study_plans WHERE task_id=? AND id=? AND removed=0').get(task,item.id))
        throw new ContractError('CONTENT_ACCESS_DENIED','The recorded plan is unavailable.')
    }
  })
  write('study-goal', 'update_study_goal', 'Change only the shared daily minutes target after an explicit request.',
    shape({ revision: { type: 'integer', minimum: 0 }, daily_minutes: minutes }), (input, stamp) => {
      const { revision } = home.preferences()
      if (revision !== input.revision) stale()
      requireRead('read_study_goal', { id: 'preferences', revision })
      const result = invoke({ type: 'host.learning.preferences', action: 'save', ...stamp, expected_revision: revision,
        patch: { daily_minutes: input.daily_minutes } }) as Ref
      return { id: result.id, revision: result.revision, daily_minutes: input.daily_minutes }
    })
  const calendar = clock()
  write('study-plan', 'create_study_plan', `Schedule a task plan. Today is ${calendar.today} in ${calendar.timezone}. Preserve the requested title and minutes. Optional ref comes from list_study_sections.`, shape(fields, ['title', 'date']), (input, stamp) =>
    invoke({ type: 'host.learning.plan', action: 'create', ...stamp, task_id: task, timezone: clock().timezone,
      title: input.title, date: input.date, minutes: input.minutes, ref: input.ref }) as Ref)
  write('study-plan', 'update_study_plan', 'Edit or reschedule a listed plan. Omitted fields stay unchanged.',
    shape({ id: text, revision: { type: 'integer', minimum: 1 }, patch: { ...shape(fields, []), minProperties: 1 } }), (input, stamp) => {
      const target = db.prepare('SELECT id,revision FROM study_plans WHERE task_id=? AND timezone=? AND id=? AND removed=0')
        .get(task, clock().timezone, input.id) as Ref | undefined
      if (!target || target.revision !== input.revision) return stale()
      requireRead('list_study_plans', target)
      return invoke({ type: 'host.learning.plan', action: 'update', ...stamp, id: target.id, expected_revision: target.revision, patch: input.patch }) as Ref
    })
  read('read_study_progress', 'Measured task progress today, streak, last 30 graded results aggregate and due reviews.', shape({}), () => {
    const { timezone, today } = clock()
    const { minutes, goal, streak, weekly_mastered, previous_week_mastered, accuracy, due, estimated_finish } =
      invoke({ type: 'host.learning.dashboard', scope: task, timezone, date: today }) as Dashboard
    return { source: 'measured', timezone, today, minutes, shared_daily_goal: goal, streak, weekly_mastered, previous_week_mastered,
      accuracy, due, estimated_finish, ...progress.summary(task) }
  })
  read('read_study_activity', 'Task calendar, inclusive local dates (up to 126 days); active_ms excludes idle time.',
    shape({ from_date: date, to_date: date }), input => invoke({ type: 'host.learning.activity', scope: task, timezone: clock().timezone,
      from_date: input.from_date, to_date: input.to_date }))
  read('list_study_sections', 'Section completion and plan targets at a confirmed lesson version.',
    shape({ ...document, cursor: { type: 'integer', minimum: 0 } }, Object.keys(document)), input =>
      progress.targets(task, String(input.document_id), String(input.version), Number(input.cursor ?? 0)),
    input => progress.authorizeLesson(task,String(input.document_id)))
}

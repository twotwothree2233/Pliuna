export type StudyPreferences = { revision: number; daily_minutes: number; new_cards_limit: number; new_cards_policy?: import('./card-flow').NewCardPolicy; timezone: string; reminder_time: string | null; auto_cards: boolean; verbosity: 'brief' | 'normal' | 'detailed' }
export type StudyTarget = { document_id: string; version: string; block_id: string; section_key: string }
export type Plan = { id: string; revision: number; task_id: string | null; date: string; timezone: string; title: string; minutes: number | null; done: boolean; removed: boolean; ref: StudyTarget | null }
export type StudyWrite = { workspace_generation: string; expected_epoch: string; operation_key: string }
type PlanFields = Pick<Plan, 'title' | 'minutes' | 'task_id' | 'ref' | 'date' | 'timezone'>
type Scope = { scope: string; timezone: string }
export type PlanChange = { action: 'create'; title: string; date: string; timezone: string } & Partial<PlanFields>
  | ({ id: string; expected_revision: number } & ({ action: 'update'; patch: Partial<PlanFields> } | { action: 'set_done'; done: boolean } | { action: 'remove' | 'restore' }))
export type Activity = 'reading' | 'practice' | 'conversation'
export const heartbeatMs = 30000, lateAfterMs = 35000, idleAfterMs = 120000

export function studyTick(start: number, last: number, now: number, stop: boolean) {
  const interrupted = now < start || now - start > lateAfterMs
  const end = interrupted ? start : Math.max(start, Math.min(now, last + idleAfterMs))
  const action = stop || interrupted || now - last >= idleAfterMs ? 'end' : 'heartbeat'
  return { action, active_interval: { start, end } } as const
}
export type StudyRequest =
  | ({ type: 'host.learning.plan' } & ((Scope & { action: 'list'; date: string; cursor?: string; limit?: number }) | (StudyWrite & PlanChange)))
  | ({ type: 'host.learning.preferences' } & ({ action: 'get' } | (StudyWrite & { action: 'save'; expected_revision: number; patch: Partial<Omit<StudyPreferences, 'revision'>> })))
  | ({ type: 'host.learning.session' } & StudyWrite & ({ action: 'start'; task_id: string; activity: Activity } | { action: 'heartbeat' | 'end'; session_id: string; sequence: number; active_interval: { start: number; end: number } }))
  | (Scope & { type: 'host.learning.dashboard'; date: string })
  | (Scope & { type: 'host.learning.activity'; from_date: string; to_date: string })
export type Day = { date: string; active_ms: number; attempts: number; mastered: number | null; ratings?: number }
export type StudyCalendar = { coverage_start: string; days: Day[] }
export type Dashboard = { minutes: number; goal: number; streak: number; weekly_mastered: number | null; previous_week_mastered: number | null;
  mastery_by_task: { task_id: string; title: string; count: number }[];
  graded: { task_id: string; title: string; at: number; result: 'correct' | 'partial' | 'incorrect'; question?: import('./learning-presentation').MaterialQuestion }[];
  accuracy: { correct: number; assessed: number } | null; due: { cards: number | null; manual: number }; as_of: number;
  reviews: { task_id: string; title: string; count: number }[];
  recent: { task_id: string; title: string; last_read_at: number; document_id: string; progress?: { completed: number; total: number }; estimated_finish?: string }[]; estimated_finish?: string }

export function localDate(timezone: string) {
  const format = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' })
  return (time: number) => format.format(time)
}
export function shiftDay(date: string, offset: number) {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + offset)
  return value.toISOString().slice(0, 10)
}

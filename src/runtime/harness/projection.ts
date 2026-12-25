import type Database from 'better-sqlite3'
import type { HarnessRunProjection, HarnessTaskProjection } from '../../shared/types'
import type { VariantIdentity } from './kernel'

const runFields = `id,request_id,input_record_id AS message_id,state,'harness' AS engine,strftime('%Y-%m-%dT%H:%M:%fZ',created_at / 1000.0,'unixepoch') created_at,
  CASE WHEN state='waiting' THEN reason END wait_reason,CASE WHEN state NOT IN ('waiting','running','queued') THEN reason END primary_reason`
type RunRow = Omit<HarnessRunProjection, 'missing_requirement_ids'>
const scope = `h.task_id=@task AND h.engine='harness' AND (@variant IS NULL OR (h.variant_id=@variant AND h.variant_version=@version))`
const bindings = (task: string, variant?: VariantIdentity) => ({ task, variant: variant?.id ?? null, version: variant?.version ?? null })

function project(db: Database.Database, run: RunRow): HarnessRunProjection {
  const slots = db.prepare(`SELECT s.slot_key FROM harness_slots s LEFT JOIN harness_delivery_receipts d USING(run_id,slot_key)
    WHERE s.run_id=? AND s.required=1 AND d.candidate_id IS NULL ORDER BY s.rowid`).all(run.id) as { slot_key: string }[]
  return { ...run, missing_requirement_ids: slots.map(slot => slot.slot_key) }
}

export function harnessEvents(db: Database.Database, task: string, epoch: string, after?: { runtime_epoch: string; cursor: number }, variant?: VariantIdentity) {
  return db.transaction(() => {
    const through = harnessCursor(db, task, variant)
    if (!after || after.runtime_epoch !== epoch || after.cursor > through) return { runtime_epoch: epoch, cursor: through, snapshot: harnessTaskProjection(db, task, () => undefined, variant) ?? { cursor: 0, runs: [] }, events: [], more: false }
    const events = db.prepare(`SELECT e.cursor,e.run_id,e.kind,e.ref_id,e.created_at FROM harness_runs h JOIN harness_events e ON e.run_id=h.id
      WHERE ${scope} AND e.cursor>@after AND e.cursor<=@through ORDER BY e.cursor LIMIT 129`).all({ ...bindings(task, variant), after: after.cursor, through }) as { cursor: number }[]
    const more = events.length > 128, page = events.slice(0, 128)
    return { runtime_epoch: epoch, cursor: more ? page.at(-1)!.cursor : through, events: page, more }
  })()
}

export function harnessRunProjection(db: Database.Database, task: string, run: string | null, message: string | null, variant?: VariantIdentity): HarnessRunProjection | undefined {
  const row = db.prepare(`SELECT ${runFields} FROM harness_runs h WHERE ${scope} AND (id=@run OR input_record_id=@message)`).get({ ...bindings(task, variant), run, message }) as RunRow | undefined
  return row ? project(db, row) : undefined
}

export function harnessCursor(db: Database.Database, task: string, variant?: VariantIdentity): number {
  return (db.prepare(`SELECT COALESCE(max(e.cursor),0) cursor FROM harness_runs h JOIN harness_events e ON e.run_id=h.id WHERE ${scope}`).get(bindings(task, variant)) as { cursor: number }).cursor
}

export function activeAttempts(db: Database.Database, task: string, variant?: VariantIdentity) {
  return db.prepare(`SELECT a.id,a.run_id,a.resource,a.dispatched FROM harness_runs h JOIN harness_attempts a ON a.run_id=h.id
    WHERE ${scope} AND h.state IN ('running','waiting') AND a.state='active' ORDER BY a.rowid`).all(bindings(task, variant)) as
    { id: string; run_id: string; resource: string; dispatched: number }[]
}

function recentTools(db: Database.Database, run: string) {
  return db.prepare(`SELECT * FROM (
    SELECT c.rowid AS id, c.tool AS name, CASE WHEN c.status IN ('ok','reused') THEN 'done' ELSE 'failed' END AS state
    FROM harness_work w JOIN harness_call_receipts c ON c.work_id=w.id WHERE w.run_id=?
    UNION ALL
    SELECT -o.rowid AS id, o.tool AS name, 'running' AS state FROM harness_work w JOIN harness_operations o ON o.work_id=w.id
    JOIN harness_operation_state s USING(work_id,operation_key)
    WHERE w.run_id=? AND w.state IN ('running','waiting') AND s.state IN ('prepared','dispatched')
  ) ORDER BY id<0 DESC, abs(id) DESC LIMIT 6`).all(run, run).reverse() as NonNullable<HarnessRunProjection['activity']>['tools']
}

export function harnessTaskProjection(db: Database.Database, task: string, preview: (run: string) => string | undefined, variant?: VariantIdentity): HarnessTaskProjection | undefined {
  return db.transaction(() => {
    const cursor = harnessCursor(db, task, variant)
    if (!cursor) return undefined
    const thinking = new Set(activeAttempts(db, task, variant).filter(attempt => attempt.resource === 'model' && attempt.dispatched).map(attempt => attempt.run_id))
    const rows = db.prepare(`SELECT ${runFields} FROM harness_runs h WHERE ${scope}
      ORDER BY state IN ('running','waiting') DESC,rowid DESC LIMIT 50`).all(bindings(task, variant)) as RunRow[]
    const { review, plan } = db.prepare(`SELECT max(c.rowid) FILTER (WHERE c.tool IN ('change_mistake_state','create_flashcard','update_flashcard','create_note','update_note')) review,
      max(c.rowid) FILTER (WHERE c.tool IN ('create_study_plan','update_study_plan','update_study_goal')) plan FROM harness_runs h JOIN harness_work w ON w.run_id=h.id
      JOIN harness_call_receipts c ON c.work_id=w.id WHERE ${scope} AND c.status IN ('ok','reused')
      `).get(bindings(task, variant)) as { review: number | null; plan: number | null }
    return { cursor, ...(review ? { review_revision: review } : {}), ...(plan ? { plan_revision: plan } : {}), runs: rows.map(row => {
      const text = row.state === 'running' ? preview(row.id) : undefined
      const activity = !text && (row.state === 'running' || row.state === 'waiting')
        ? { thinking: thinking.has(row.id), tools: recentTools(db, row.id) } : undefined
      return { ...project(db, row), ...(text ? { preview: { text } } : {}), ...(activity ? { activity } : {}) }
    }) }
  })()
}

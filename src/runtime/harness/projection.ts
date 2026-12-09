import { currentLearningRunSql } from '../learning/harness-identity'
import type Database from 'better-sqlite3'
import type { HarnessRunProjection, HarnessTaskProjection } from '../../shared/types'

const runFields = `id,request_id,input_record_id AS message_id,state,'harness' AS engine,strftime('%Y-%m-%dT%H:%M:%fZ',created_at / 1000.0,'unixepoch') created_at,
  CASE WHEN state='waiting' THEN reason END wait_reason,CASE WHEN state NOT IN ('waiting','running','queued') THEN reason END primary_reason`
type RunRow = Omit<HarnessRunProjection, 'missing_requirement_ids'>

function project(db: Database.Database, run: RunRow): HarnessRunProjection {
  const slots = db.prepare(`SELECT s.slot_key FROM harness_slots s LEFT JOIN harness_delivery_receipts d USING(run_id,slot_key)
    WHERE s.run_id=? AND s.required=1 AND d.candidate_id IS NULL ORDER BY s.rowid`).all(run.id) as { slot_key: string }[]
  return { ...run, missing_requirement_ids: slots.map(slot => slot.slot_key) }
}

export function harnessEvents(db: Database.Database, task: string, epoch: string, after?: { runtime_epoch: string; cursor: number }) {
  return db.transaction(() => {
    const through = harnessCursor(db, task)
    if (!after || after.runtime_epoch !== epoch || after.cursor > through) return { runtime_epoch: epoch, cursor: through, snapshot: harnessTaskProjection(db, task, () => undefined) ?? { cursor: 0, runs: [] }, events: [], more: false }
    const events = db.prepare(`SELECT e.cursor,e.run_id,e.kind,e.ref_id,e.created_at FROM harness_runs h JOIN harness_events e ON e.run_id=h.id
      WHERE h.task_id=? AND ${currentLearningRunSql('h')} AND e.cursor>? AND e.cursor<=? ORDER BY e.cursor LIMIT 129`).all(task, after.cursor, through) as { cursor: number }[]
    const more = events.length > 128, page = events.slice(0, 128)
    return { runtime_epoch: epoch, cursor: more ? page.at(-1)!.cursor : through, events: page, more }
  })()
}

export function harnessRunProjection(db: Database.Database, task: string, run: string | null, message: string | null): HarnessRunProjection | undefined {
  const row = db.prepare(`SELECT ${runFields} FROM harness_runs h WHERE task_id=? AND ${currentLearningRunSql('h')} AND (id=? OR input_record_id=?)`).get(task, run, message) as RunRow | undefined
  return row ? project(db, row) : undefined
}

export function harnessCursor(db: Database.Database, task: string): number {
  return (db.prepare(`SELECT COALESCE(max(e.cursor),0) cursor FROM harness_runs h JOIN harness_events e ON e.run_id=h.id WHERE h.task_id=? AND ${currentLearningRunSql('h')}`).get(task) as { cursor: number }).cursor
}

export function harnessTaskProjection(db: Database.Database, task: string, preview: (run: string) => string | undefined): HarnessTaskProjection | undefined {
  return db.transaction(() => {
    const cursor = harnessCursor(db, task)
    if (!cursor) return undefined
    const rows = db.prepare(`SELECT ${runFields} FROM harness_runs h WHERE task_id=? AND ${currentLearningRunSql('h')}
      ORDER BY state IN ('running','waiting') DESC,rowid DESC LIMIT 50`).all(task) as RunRow[]
    return { cursor, runs: rows.map(row => {
      const text = row.state === 'running' ? preview(row.id) : undefined
      return { ...project(db, row), ...(text ? { preview: { text } } : {}) }
    }) }
  })()
}

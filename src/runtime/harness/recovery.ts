import type Database from 'better-sqlite3'
import { ContractError } from '../../shared/validation'
import { HarnessKernel } from './kernel'
import { currentLearningRunSql } from '../learning/harness-identity'

export function assertHarnessRestoreReady(db: Database.Database): void {
  if (db.prepare(`SELECT 1 FROM actions a JOIN harness_runs h ON h.task_id=a.task_id AND h.id=json_extract(a.source_json,'$.harness.run_id')
    WHERE a.result='unknown' AND ${currentLearningRunSql('h')}
    UNION ALL SELECT 1 FROM calls c JOIN harness_runs h ON h.task_id=c.task_id AND h.id=json_extract(c.limits_json,'$.harness.run_id')
    WHERE c.execution='unknown' AND ${currentLearningRunSql('h')} AND json_extract(c.limits_json,'$.effect') IN ('task-write','external-write') LIMIT 1`).get())
    throw new ContractError('HARNESS_RESTORE_UNSETTLED', 'Resolve the original learning operation in this workspace before switching to an earlier recovery point.')
}

/** A restore is a new workspace generation; executable permissions from the snapshot expire. */
export function fenceRestoredHarness(db: Database.Database): void {
  const kernel = new HarnessKernel(db, [])
  const runs = db.prepare("SELECT id,task_id FROM harness_runs WHERE engine='harness' AND state IN ('queued','running','waiting')").all() as { id: string; task_id: string }[]
  for (const run of runs) kernel.cancel(run.task_id, run.id, 'WORKSPACE_RESTORED')
}

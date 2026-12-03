import type Database from 'better-sqlite3'
import { ContractError } from '../../shared/validation'
import { HarnessKernel } from './kernel'

export function assertHarnessRestoreReady(db: Database.Database): void {
  if (db.prepare(`SELECT 1 FROM actions WHERE result='unknown' AND json_extract(source_json,'$.harness.run_id') IS NOT NULL
    UNION ALL SELECT 1 FROM calls WHERE execution='unknown' AND json_extract(limits_json,'$.harness.run_id') IS NOT NULL
      AND json_extract(limits_json,'$.effect') IS NOT 'read' LIMIT 1`).get())
    throw new ContractError('HARNESS_RESTORE_UNSETTLED', 'Resolve the original learning operation in this workspace before switching to an earlier recovery point.')
}

/** A restore is a new workspace generation; executable permissions from the snapshot expire. */
export function fenceRestoredHarness(db: Database.Database): void {
  const kernel = new HarnessKernel(db, [])
  const runs = db.prepare("SELECT id,task_id FROM harness_runs WHERE engine='harness' AND state IN ('queued','running','waiting')").all() as { id: string; task_id: string }[]
  for (const run of runs) kernel.cancel(run.task_id, run.id, 'WORKSPACE_RESTORED')
}

import type Database from 'better-sqlite3'
import { ContractError } from '../../shared/validation'
import { HarnessKernel } from './kernel'

export type HarnessRestoreScope = { action: string; call: string }

export function assertHarnessRestoreReady(db: Database.Database, scope: HarnessRestoreScope): void {
  if (db.prepare(`SELECT 1 FROM actions a WHERE a.result='unknown' AND (${scope.action})
    UNION ALL SELECT 1 FROM calls c WHERE c.execution='unknown' AND (${scope.call}) LIMIT 1`).get())
    throw new ContractError('HARNESS_RESTORE_UNSETTLED', 'Resolve the original operation or plugin write in this workspace before switching to an earlier recovery point.')
}

/** A restore is a new workspace generation; executable permissions from the snapshot expire. */
export function fenceRestoredHarness(db: Database.Database): void {
  const kernel = new HarnessKernel(db, [])
  const runs = db.prepare("SELECT id,task_id FROM harness_runs WHERE engine='harness' AND state IN ('queued','running','waiting')").all() as { id: string; task_id: string }[]
  for (const run of runs) kernel.cancel(run.task_id, run.id, 'WORKSPACE_RESTORED')
}

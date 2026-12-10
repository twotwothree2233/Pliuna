import type { HarnessRun } from '../harness/kernel'

export const learningIdentity = { id: 'learning', version: 2 } as const

export function currentLearningRunSql(alias: string): string {
  return `${alias}.engine='harness' AND ${alias}.variant_id='${learningIdentity.id}' AND ${alias}.variant_version=${learningIdentity.version}`
}

export function isCurrentLearningRun(run: Pick<HarnessRun, 'engine' | 'variantId' | 'variantVersion'>): boolean {
  return run.engine === 'harness' && run.variantId === learningIdentity.id && run.variantVersion === learningIdentity.version
}

export function currentLearningPageSql(task: string, view: string, revision: string): string {
  return `EXISTS (SELECT 1 FROM view_history source
    JOIN harness_delivery_receipts receipt ON receipt.business_ref=source.id AND receipt.business_version=source.view_revision
      AND json_extract(receipt.result_ref,'$.kind')='content-page' AND json_extract(receipt.result_ref,'$.locator')=source.view_id
    JOIN harness_runs owner ON owner.id=receipt.run_id AND owner.task_id=source.task_id AND ${currentLearningRunSql('owner')}
    WHERE source.task_id=${task} AND source.view_id=${view} AND source.view_revision<=${revision})`
}

// Managed plugin pages remain outside the learning-material directory.
export function currentWorkspacePageSql(task: string, view: string, revision: string): string {
  return `(${currentLearningPageSql(task, view, revision)} OR EXISTS (
    SELECT 1 FROM records publication JOIN actions action ON action.id=json_extract(publication.payload_json,'$.action_id')
    JOIN json_each(publication.payload_json,'$.views') AS item
    WHERE publication.task_id=${task} AND publication.kind='surface.published' AND action.task_id=publication.task_id
    AND action.result='success' AND json_extract(action.source_json,'$.type')='plugin' AND json_extract(item.value,'$.view_id')=${view}
    AND COALESCE(json_extract(item.value,'$.revision'),1)<=${revision}))`
}

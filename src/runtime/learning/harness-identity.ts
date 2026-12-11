import type { HarnessRun } from '../harness/kernel'

export const learningIdentity = { id: 'learning', version: 2 } as const

export function currentLearningRunSql(alias: string): string {
  return `${alias}.engine='harness' AND ${alias}.variant_id='${learningIdentity.id}' AND ${alias}.variant_version=${learningIdentity.version}`
}

export function isCurrentLearningRun(run: Pick<HarnessRun, 'engine' | 'variantId' | 'variantVersion'>): boolean {
  return run.engine === 'harness' && run.variantId === learningIdentity.id && run.variantVersion === learningIdentity.version
}

function workspaceCallOwnerSql(call: string): string {
  const harness = `json_extract(${call}.limits_json,'$.harness.run_id')`
  return `(${call}.run_id IS NULL AND (EXISTS (SELECT 1 FROM harness_runs owner
      WHERE owner.task_id=${call}.task_id AND owner.id=${harness} AND ${currentLearningRunSql('owner')}
      AND owner.request_id=json_extract(${call}.limits_json,'$.harness.request_id'))
    OR (${harness} IS NULL AND ${call}.capability_id LIKE 'plugin:%'
      AND json_extract(${call}.limits_json,'$.owner.run_id') IS NULL)))`
}

export function workspaceCallSql(call: string): string {
  return `(${workspaceCallOwnerSql(call)} AND (${call}.parent_call_id IS NULL OR EXISTS (
    WITH RECURSIVE lineage(id,parent_call_id) AS (
      SELECT parent.id,parent.parent_call_id FROM calls parent
        WHERE parent.task_id=${call}.task_id AND parent.id=${call}.parent_call_id
      UNION
      SELECT parent.id,parent.parent_call_id FROM calls parent JOIN lineage child ON child.parent_call_id=parent.id
        WHERE parent.task_id=${call}.task_id
    ) SELECT 1 FROM lineage WHERE parent_call_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM lineage JOIN calls ancestor USING(id) WHERE NOT ${workspaceCallOwnerSql('ancestor')}
    ))))`
}

export function workspaceActionSql(action: string): string {
  const harness = `json_extract(${action}.source_json,'$.harness.run_id')`
  return `(${action}.run_id IS NULL AND (EXISTS (SELECT 1 FROM harness_runs owner
      WHERE owner.task_id=${action}.task_id AND owner.id=${harness} AND ${currentLearningRunSql('owner')}
      AND owner.request_id=json_extract(${action}.source_json,'$.harness.request_id'))
    OR (${harness} IS NULL AND json_extract(${action}.source_json,'$.type') IS NOT 'run'
      AND json_extract(${action}.source_json,'$.owner.run_id') IS NULL))
    AND (${action}.call_id IS NULL OR EXISTS (SELECT 1 FROM calls call_owner WHERE call_owner.id=${action}.call_id
      AND call_owner.task_id=${action}.task_id AND ${workspaceCallSql('call_owner')})))`
}

function learningPageReceiptSql(task: string, view: string, revision: string): string {
  return `EXISTS (SELECT 1 FROM view_history source
    JOIN harness_delivery_receipts receipt ON receipt.business_ref=source.id AND receipt.business_version=source.view_revision
      AND json_extract(receipt.result_ref,'$.kind')='content-page' AND json_extract(receipt.result_ref,'$.locator')=source.view_id
    JOIN harness_runs owner ON owner.id=receipt.run_id AND owner.task_id=source.task_id AND ${currentLearningRunSql('owner')}
    WHERE source.task_id=${task} AND source.view_id=${view} AND source.view_revision=${revision})`
}

function pagePublicationSql(task: string, view: string, revision: string, includePlugins: boolean): string {
  const source = "json_extract(action.source_json,'$.type')", publishedRevision = "json_extract(item.value,'$.revision')"
  // Create publications may omit the initial revision. Replacements always record it.
  const plugin = includePlugins ? `OR (${source}='plugin' AND COALESCE(${publishedRevision},1)=${revision})` : ''
  return `EXISTS (
    SELECT 1 FROM records publication JOIN actions action ON action.id=json_extract(publication.payload_json,'$.action_id')
    JOIN json_each(publication.payload_json,'$.views') AS item
    WHERE publication.task_id=${task} AND publication.kind='surface.published' AND action.task_id=publication.task_id
    AND action.result='success' AND ${workspaceActionSql('action')}
    AND json_extract(item.value,'$.view_id')=${view} AND json_extract(item.value,'$.removed') IS NOT 1
    AND ((${source}='learning.content' AND json_extract(action.source_json,'$.harness.run_id') IS NOT NULL
      AND ${publishedRevision}=${revision}) ${plugin}))`
}

export function currentLearningPageSql(task: string, view: string, revision: string): string {
  return `(${learningPageReceiptSql(task, view, revision)} OR ${pagePublicationSql(task, view, revision, false)})`
}

// Managed plugin pages remain outside the learning-material directory.
export function currentWorkspacePageSql(task: string, view: string, revision: string): string {
  return `(${learningPageReceiptSql(task, view, revision)} OR ${pagePublicationSql(task, view, revision, true)})`
}

export function workspaceResourceSql(task: string, resource: string): string {
  return `NOT EXISTS (SELECT 1 FROM view_history page_bundle
    WHERE page_bundle.task_id=${task} AND page_bundle.bundle_resource_id=${resource}
    AND NOT ${currentWorkspacePageSql('page_bundle.task_id', 'page_bundle.view_id', 'page_bundle.view_revision')})`
}

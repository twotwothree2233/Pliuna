import type { HarnessRun } from '../harness/kernel'
import type { HarnessRestoreScope } from '../harness/recovery'

export const learningIdentity = { id: 'learning', version: 2 } as const
export const practiceFeedbackSlot = 'practice-feedback'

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

export function workspacePluginWriteSql(call: string): string {
  return `(${workspaceCallSql(call)} AND json_extract(${call}.limits_json,'$.effect') IN ('task-write','external-write'))`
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

export const learningRestoreScope: HarnessRestoreScope = {
  action: `EXISTS (SELECT 1 FROM harness_runs h WHERE h.task_id=a.task_id AND h.id=json_extract(a.source_json,'$.harness.run_id') AND ${currentLearningRunSql('h')})`,
  call: workspacePluginWriteSql('c'),
}

// Bind confirmed feedback to its accepting request. Each reader keeps its own
// eligibility checks: historical feedback can outlive the active run protocol.
export function practiceFeedbackJoinsSql(reference: 'f.id' | 'm.id'): string {
  return `JOIN requests q ON q.task_id=f.task_id AND q.id=f.request_id
    JOIN harness_runs h ON h.task_id=q.task_id AND h.request_id=q.id
    JOIN harness_delivery_receipts d ON d.run_id=h.id AND d.slot_key='${practiceFeedbackSlot}' AND d.business_ref=${reference}`
}

export function learningPageReceiptBindingSql(receipt: string, history: string): string {
  return `${receipt}.business_ref=${history}.id AND ${receipt}.business_version=${history}.view_revision
    AND json_extract(${receipt}.result_ref,'$.kind')='content-page' AND json_extract(${receipt}.result_ref,'$.locator')=${history}.view_id`
}

function learningPageReceiptSql(task: string, view: string, revision: string): string {
  return `EXISTS (SELECT 1 FROM view_history source
    JOIN harness_delivery_receipts receipt ON ${learningPageReceiptBindingSql('receipt', 'source')}
    JOIN harness_runs owner ON owner.id=receipt.run_id AND owner.task_id=source.task_id AND ${currentLearningRunSql('owner')}
    WHERE source.task_id=${task} AND source.view_id=${view} AND source.view_revision=${revision})`
}

function pagePublicationSql(task: string, view: string, revision: string, includePlugins: boolean): string {
  const source = "json_extract(action.source_json,'$.type')"
  const plugin = includePlugins ? `OR ${source}='plugin'` : ''
  return `EXISTS (
    SELECT 1 FROM workspace_page_publications page JOIN records publication ON publication.id=page.publication_id
    JOIN actions action ON action.id=json_extract(publication.payload_json,'$.action_id')
    WHERE page.task_id=${task} AND page.view_id=${view} AND page.view_revision=${revision}
    AND publication.task_id=page.task_id AND publication.kind='surface.published' AND action.task_id=page.task_id
    AND action.result='success' AND ${workspaceActionSql('action')}
    AND ((${source}='learning.content' AND page.revision_explicit=1 AND json_extract(action.source_json,'$.harness.run_id') IS NOT NULL) ${plugin}))`
}

export function currentLearningPageSql(task: string, view: string, revision: string): string {
  return `(${learningPageReceiptSql(task, view, revision)} OR ${pagePublicationSql(task, view, revision, false)})`
}

// Managed plugin pages remain outside the learning-material directory.
export function currentWorkspacePageSql(task: string, view: string, revision: string): string {
  return `(${learningPageReceiptSql(task, view, revision)} OR ${pagePublicationSql(task, view, revision, true)})`
}

// Match the text affinity of resource IDs so SQLite can seek on both index keys.
export function derivationOutputIdSql(record: string): string {
  return `CAST(json_extract(${record}.payload_json,'$.output.id') AS TEXT)`
}

export function workspaceResourceSql(task: string, resource: string): string {
  return `(NOT EXISTS (SELECT 1 FROM view_history page_bundle
    WHERE page_bundle.task_id=${task} AND page_bundle.bundle_resource_id=${resource}
    AND NOT ${currentWorkspacePageSql('page_bundle.task_id', 'page_bundle.view_id', 'page_bundle.view_revision')})
    AND NOT EXISTS (SELECT 1 FROM runner_chapter_proposals proposal
      WHERE proposal.task_id=${task} AND proposal.bundle_resource_id=${resource})
    AND NOT EXISTS (SELECT 1 FROM records candidate WHERE candidate.task_id=${task}
      AND candidate.kind='content.operations.submitted' AND json_valid(candidate.payload_json)
      AND json_extract(candidate.payload_json,'$.bundle_resource_id')=${resource})
    AND NOT EXISTS (SELECT 1 FROM records derivation INDEXED BY records_derivation_output JOIN calls origin
      ON origin.id=json_extract(derivation.payload_json,'$.call_id') AND origin.task_id=derivation.task_id
      WHERE derivation.task_id=${task} AND derivation.kind='material.derived'
      AND json_valid(derivation.payload_json)
      AND ${derivationOutputIdSql('derivation')}=${resource} AND NOT ${workspaceCallSql('origin')})
    AND NOT EXISTS (SELECT 1 FROM records creation JOIN actions author
      ON author.id=json_extract(creation.payload_json,'$.action_id') AND author.task_id=creation.task_id
      WHERE creation.task_id=${task} AND creation.kind='resource.created' AND json_valid(creation.payload_json)
      AND json_extract(creation.payload_json,'$.resource_id')=${resource}
      AND json_extract(author.source_json,'$.type')='worker' AND NOT ${workspaceActionSql('author')}
      AND json_extract(author.request_json,'$.type')='resource.create'
      AND json_extract(author.request_json,'$.content.value.profile')='managed-v1'))`
}

export const workspaceResourceRowSql = `SELECT r.* FROM resources r JOIN task_resources t ON t.resource_id=r.id
  JOIN tasks task ON task.id=t.task_id WHERE t.task_id=? AND r.id=? AND task.state!='deleting'
  AND ${workspaceResourceSql('t.task_id', 'r.id')}`

export function workspaceAnswerPageSql(answer: string): string {
  return `EXISTS (SELECT 1 FROM view_history h WHERE h.task_id=${answer}.task_id AND h.id=${answer}.view_history_id
    AND ${currentWorkspacePageSql('h.task_id', 'h.view_id', 'h.view_revision')})`
}

export function workspaceAnswerEventSql(record: string): string {
  return `(${record}.kind!='answer.submitted' OR EXISTS (SELECT 1 FROM answers saved
    WHERE saved.task_id=${record}.task_id AND saved.event_id=${record}.id AND ${workspaceAnswerPageSql('saved')}))`
}

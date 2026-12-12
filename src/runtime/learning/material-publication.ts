import { currentLearningRunSql } from './harness-identity'

// The release index is only a locator. The formal receipt binds a version to
// its recorded publication, request, document and current learning protocol.
export function materialVersionSql(task: string, document: string, version: string, options: { receipt?: string; initialRequest?: string } = {}): string {
  return `EXISTS (${confirmedMaterialVersionsSql(task, document, version, options)})`
}

export function confirmedMaterialVersionsSql(task: string, document: string, version: string, options: { receipt?: string; initialRequest?: string } = {}): string {
  return `SELECT publication.sequence,delivery.slot_key FROM harness_content_versions material_version
    JOIN records publication ON publication.task_id=material_version.task_id AND publication.kind='harness.answer' AND json_valid(publication.payload_json)
      AND json_extract(publication.payload_json,'$.delivery')='learning-material'
      AND json_extract(publication.payload_json,'$.fragment_id')=material_version.document_id
      AND json_extract(publication.payload_json,'$.material_version')=material_version.version
    JOIN harness_delivery_receipts delivery ON delivery.business_ref=publication.id
      AND json_extract(delivery.result_ref,'$.kind')='learning-material'
      AND json_extract(delivery.result_ref,'$.id')=material_version.document_id
      AND json_extract(delivery.result_ref,'$.version')=material_version.version
    JOIN harness_runs owner ON owner.id=delivery.run_id AND owner.task_id=publication.task_id AND ${currentLearningRunSql('owner')}
      AND owner.id=json_extract(publication.payload_json,'$.run_id')
      AND owner.request_id=json_extract(publication.payload_json,'$.request_id')
      AND owner.input_record_id=json_extract(publication.payload_json,'$.reply_to')
    JOIN requests request ON request.id=owner.request_id AND request.task_id=owner.task_id
    WHERE material_version.task_id=${task} AND material_version.document_id=${document}
      AND json_extract(material_version.body,'$.adapter')='learning-fragment'
      ${version === '*' ? '' : `AND material_version.version=${version}`}
      ${options.receipt ? `AND publication.id=${options.receipt}` : ''}
      ${options.initialRequest ? `AND owner.request_id=${options.initialRequest} AND json_type(publication.payload_json,'$.revision_operation_id') IS NULL` : ''}
      AND (json_type(publication.payload_json,'$.revision_operation_id') IS NULL OR EXISTS (
        SELECT 1 FROM learning_material_revisions edit WHERE edit.task_id=publication.task_id AND edit.document_id=material_version.document_id
          AND edit.version=material_version.version AND edit.request_id=owner.request_id AND edit.receipt_id=publication.id
          AND edit.operation_id=json_extract(publication.payload_json,'$.revision_operation_id')))`
}

export function materialReleaseSql(alias: string): string {
  return materialVersionSql(`${alias}.task_id`, `${alias}.document_id`, '*', { receipt: `${alias}.receipt_id`, initialRequest: `${alias}.request_id` })
}

export function materialMessageSql(record: string): string {
  const body = `CASE WHEN json_valid(${record}.payload_json) THEN ${record}.payload_json ELSE '{}' END`
  return `(${record}.kind!='harness.answer' OR json_extract(${body},'$.delivery') IS NOT 'learning-material' OR EXISTS (
    SELECT 1 FROM learning_material_releases release WHERE release.task_id=${record}.task_id
      AND release.document_id=json_extract(${body},'$.fragment_id') AND ${materialReleaseSql('release')}
      AND ${materialVersionSql(`${record}.task_id`, 'release.document_id', `json_extract(${body},'$.material_version')`, { receipt: `${record}.id` })}))`
}

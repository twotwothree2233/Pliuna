import { createHmac, randomBytes } from 'node:crypto'
import type Database from 'better-sqlite3'
import { flowDetailPages, flowGroups, flowTargetKinds, type ExecutionFlowQuery, type FlowTarget, type FlowOverview, type FlowDetail, type FlowGroup, type FlowSummary, type FlowState, type FlowPage, type FlowWork, type FlowWait, type FlowTodo, type FlowDelivery, type FlowDependency, type FlowOperation, type FlowContentOperation, type FlowResult } from '../../shared/execution-flow'
import { ContractError } from '../../shared/validation'
import { terminalReplyFallbackPrefix, type VariantIdentity } from './kernel'
import { outcomeUndeclared } from './model-turn'
import type { ToolResultRef } from './tool-contract'

const invalid = (): never => { throw new ContractError('INVALID_REQUEST', 'Invalid execution flow query') }
const unavailable = (): never => { throw new ContractError('EXECUTION_FLOW_UNAVAILABLE', 'Execution is unavailable in this task') }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const fields = (value: object, names: readonly string[]) => Object.keys(value).every(key => names.includes(key))
const identity = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && value.length <= 256 && !/[\u0000-\u001f]/u.test(value)
const choices = (list: readonly string[], value: unknown): value is string => typeof value === 'string' && list.includes(value)

export function parseExecutionFlow(input: unknown): ExecutionFlowQuery {
  if (!object(input) || input.type !== 'host.execution.flow' || !identity(input.task_id) || !choices(['overview', 'detail', 'locate'], input.mode)) return invalid()
  const { mode, target, cursors } = input
  if (!fields(input, ['type', 'task_id', 'mode', ...(mode === 'overview' ? ['cursors'] : mode === 'detail' ? ['target', 'cursors'] : ['target'])])) return invalid()
  if (mode !== 'overview' && (!object(target) || !fields(target, ['kind', 'id']) || !choices(flowTargetKinds, target.kind) || !identity(target.id))) return invalid()
  if (cursors !== undefined && (!object(cursors) || !fields(cursors, mode === 'overview' ? flowGroups : flowDetailPages)
    || Object.values(cursors).some(value => typeof value !== 'string' || !value || value.length > 2048))) return invalid()
  return input as ExecutionFlowQuery
}

const admitted = `harness_runs h JOIN requests q ON q.id=h.request_id AND q.task_id=h.task_id
  JOIN records m ON m.id=h.input_record_id AND m.task_id=h.task_id JOIN tasks t ON t.id=h.task_id`
const matching = (alias: 'h' | 'n') => `${alias}.engine='harness' AND (@variant IS NULL OR (${alias}.variant_id=@variant AND ${alias}.variant_version=@version))`
const owned = `${matching('h')} AND h.task_id=@task`
const current = `t.state='active' AND h.state IN ('queued','running','waiting')
  AND NOT EXISTS (SELECT 1 FROM harness_runs n WHERE n.task_id=h.task_id AND ${matching('n')} AND n.target_id=h.target_id AND n.generation>h.generation)`
const ownsAction = `a.task_id=h.task_id AND json_extract(a.source_json,'$.harness.run_id')=h.id
  AND json_extract(a.source_json,'$.harness.request_id')=h.request_id AND json_extract(a.source_json,'$.harness.operation_key') IS NOT NULL`
const ownsCall = `c.task_id=h.task_id AND json_extract(c.limits_json,'$.harness.run_id')=h.id
  AND json_extract(c.limits_json,'$.harness.request_id')=h.request_id AND json_extract(c.limits_json,'$.harness.operation_key') IS NOT NULL`
const validApproval = `${ownsAction} AND a.state='waiting' AND a.wait_reason='approval' AND a.commit_valid=1
  AND p.decision='pending' AND p.validity='valid' AND p.expires_at>@now
  AND json_extract(p.binding_json,'$.runtime_epoch')=@epoch AND json_extract(p.binding_json,'$.task_id')=h.task_id
  AND json_extract(p.binding_json,'$.action_id')=a.id AND json_extract(p.binding_json,'$.harness.run_id')=h.id
  AND json_extract(p.binding_json,'$.harness.request_id')=h.request_id
  AND json_extract(p.binding_json,'$.harness.operation_key')=json_extract(a.source_json,'$.harness.operation_key')`
const openWaits = `harness_work w JOIN harness_waits x ON x.work_id=w.id AND x.state='open' AND w.state='waiting'`
const practiceFields = {
  view: `json_extract(q.input_json,'$.learning_feedback.view_id')`, revision: `json_extract(q.input_json,'$.learning_feedback.view_revision')`,
  form: `json_extract(q.input_json,'$.learning_feedback.form_id')`, intent: `json_extract(q.input_json,'$.learning_feedback.intent_key')`,
}
const practice = `${openWaits} JOIN learning_form_practice_owners po ON po.work_id=w.id AND po.task_id=h.task_id AND po.request_id=h.request_id
  AND po.intent_key=${practiceFields.intent} AND po.form_id=${practiceFields.form}
  JOIN surfaces ps ON ps.task_id=h.task_id JOIN views pv ON pv.surface_id=ps.id
  AND pv.id=${practiceFields.view} AND pv.revision=${practiceFields.revision}
  WHERE w.run_id=h.id AND x.kind='harness.input' AND h.reason IS NOT 'paused' AND po.view_id=pv.id AND po.view_revision=pv.revision
  AND EXISTS (SELECT 1 FROM harness_input_awaits i WHERE i.work_id=w.id AND i.kind='learning.form.answer'
    AND i.subject=h.request_id AND i.operation_key LIKE substr(x.subject,length(w.id)+2)||':%')
  AND json_type(q.input_json,'$.learning_feedback.form_id')='text'
  AND NOT EXISTS(SELECT 1 FROM learning_answer_intents i WHERE i.task_id=h.task_id AND i.intent_key=${practiceFields.intent})`
const clarification = `${openWaits} JOIN harness_input_awaits i ON i.work_id=w.id AND i.kind='learning.clarification'
  JOIN records question ON question.id=i.subject AND question.task_id=h.task_id AND question.kind='harness.answer'
  WHERE w.run_id=h.id AND x.kind='harness.input'
  AND json_extract(question.payload_json,'$.delivery')='learning-clarification'
  AND json_extract(question.payload_json,'$.request_id')=h.request_id AND h.reason IS NOT 'paused'
  AND EXISTS (SELECT 1 FROM harness_delivery_receipts d WHERE d.run_id=h.id AND d.business_ref=question.id)
  AND NOT EXISTS(SELECT 1 FROM records reply WHERE reply.task_id=h.task_id AND reply.kind='message.user'
    AND json_extract(reply.payload_json,'$.clarification_id')=question.id)`
const queueConfirmation = `q.state='confirmation_required' AND json_extract(q.input_json,'$.epoch')=@epoch`
const surfaceConfirmation = `${ownsAction} AND a.state='waiting' AND a.wait_reason='surface_host' AND a.commit_valid=1
  AND EXISTS (SELECT 1 FROM json_each(@surface) s WHERE s.value=a.id)`
const unknownAction = `${ownsAction} AND a.result='unknown' AND a.kind='mutation'
  AND json_extract(a.source_json,'$.content_operation_id') IS NULL`
const unknownCall = `${ownsCall} AND c.execution='unknown' AND json_extract(c.limits_json,'$.effect') IN ('task-write','external-write')`
const ownsContent = `o.task_id=h.task_id AND (o.principal=h.id OR EXISTS(SELECT 1 FROM harness_work cw WHERE cw.run_id=h.id AND cw.id=o.principal))`
const unknownContent = `${ownsContent} AND o.state='unknown'`
const unknownTool = `w.run_id=h.id AND (json_extract(s.evidence_json,'$.state')='unknown' OR s.state='unknown'
  OR (s.state='dispatched' AND s.effect IN ('communication','content-write','external') AND w.state IN ('completed','failed','blocked','cancelled')))
  AND (s.effect IN ('communication','content-write','external') OR NOT EXISTS(SELECT 1 FROM harness_work_inputs i WHERE i.work_id=w.id))
  AND NOT EXISTS(SELECT 1 FROM harness_content_operations o WHERE o.task_id=h.task_id AND o.id=json_extract(s.evidence_json,'$.operationId'))
  AND NOT EXISTS(SELECT 1 FROM calls c WHERE c.task_id=h.task_id AND c.id=json_extract(s.evidence_json,'$.operationId'))`
const classified = `
  WITH board AS MATERIALIZED (
    SELECT h.id,h.created_at, CASE
      WHEN (${current}) AND ((${queueConfirmation})
        OR EXISTS (SELECT 1 FROM actions a JOIN approvals p ON p.action_id=a.id WHERE ${validApproval} AND p.handling='awaiting_human')
        OR EXISTS (SELECT 1 FROM ${practice}) OR EXISTS (SELECT 1 FROM ${clarification}) OR EXISTS (SELECT 1 FROM actions a WHERE ${surfaceConfirmation})) THEN 'attention'
      WHEN h.state IN ('queued','running','waiting') AND q.state NOT IN ('cancelled','rejected')
        OR EXISTS (SELECT 1 FROM actions a WHERE ${unknownAction}) OR EXISTS (SELECT 1 FROM calls c WHERE ${unknownCall})
        OR EXISTS (SELECT 1 FROM harness_content_operations o WHERE ${unknownContent})
        OR EXISTS (SELECT 1 FROM harness_operation_state s JOIN harness_work w ON w.id=s.work_id WHERE ${unknownTool}) THEN 'active'
      ELSE 'ended' END AS bucket
    FROM ${admitted} WHERE ${owned} /*owner*/
  )`
const targets: Record<FlowTarget['kind'], string> = {
  request: 'h.request_id=@id', run: 'h.id=@id',
  message: `h.input_record_id=@id OR h.id IN (SELECT json_extract(payload_json,'$.run_id') FROM records WHERE task_id=@task AND id=@id AND kind='harness.answer')`,
  work: 'h.id=(SELECT run_id FROM harness_work WHERE id=@id)',
  wait: 'h.id=(SELECT w.run_id FROM harness_waits x JOIN harness_work w ON w.id=x.work_id WHERE x.id=@id)',
  approval: `(${current}) AND EXISTS (SELECT 1 FROM approvals p JOIN actions a ON a.id=p.action_id WHERE p.id=@id AND ${validApproval} AND p.handling='awaiting_human')`,
  operation: `EXISTS(SELECT 1 FROM actions a WHERE a.id=@id AND ((${unknownAction}) OR ((${current}) AND ${surfaceConfirmation})))
    OR EXISTS(SELECT 1 FROM calls c WHERE c.id=@id AND ${unknownCall}) OR EXISTS(SELECT 1 FROM harness_content_operations o WHERE o.id=@id AND ${ownsContent})
    OR EXISTS(SELECT 1 FROM harness_operation_state s JOIN harness_work w ON w.id=s.work_id WHERE ${unknownTool} AND w.id||':'||s.operation_key=@id)`,
  history: 'h.id IN (SELECT run_id FROM harness_delivery_receipts WHERE business_ref=@id)',
}

// UI metadata is optional; other variants still use the same ownership and receipt checks.
const phases = new Map(Object.entries({ publication: '准备学习内容', 'practice-feedback': '反馈练习' }))
const labels = new Map(Object.entries({ reply: '答复', summary: '总结', 'practice-feedback': '练习反馈' }))
const label = (slot: string) => labels.get(slot) ?? (slot.startsWith('artifact:') ? `内容 ${slot.slice(9)}` : /^(page|unit)\//.test(slot) ? `内容 ${slot.slice(5)}` : slot.startsWith('material/') ? `章节 ${slot.split('/').at(-1)}` : slot.startsWith('edit/') ? '正文更新' : undefined)
const safeCode = (value: string | null) => value && /^[a-z0-9_.-]{1,100}$/i.test(value) ? value : undefined
const workErrors = `LEFT JOIN harness_bindings err ON err.run_id=w.run_id AND err.binding_key='work-error:'||w.id`
const workReason = `CASE WHEN w.state IN ('failed','blocked') AND NOT EXISTS(SELECT 1 FROM harness_work_inputs i WHERE i.work_id=w.id)
  THEN json_extract(err.body_json,'$.code') END`

// The cursor stores immutable sort keys, never the status or rank of an item.
const cursorKey = randomBytes(32)
const sign = (value: string) => createHmac('sha256', cursorKey).update(value).digest('base64url')
function readCursor(cursor: string | undefined, scope: string): { at: number; id: string } | undefined {
  if (!cursor) return
  try {
    const [encoded, signature, extra] = cursor.split('.')
    if (extra || !encoded || sign(encoded) !== signature) return
    const [bound, at, id] = JSON.parse(Buffer.from(encoded, 'base64url').toString())
    if (bound === scope && Number.isSafeInteger(at) && at >= 0 && identity(id)) return { at, id }
  } catch { /* Re-read the first page when the cursor can't be used. */ }
}
function writeCursor(scope: string, at: number, id: string) {
  const encoded = Buffer.from(JSON.stringify([scope, at, id])).toString('base64url')
  return `${encoded}.${sign(encoded)}`
}
const overviewSize = 12, detailSize = 20
const count = <T extends { total: number }>(rows: T[]) => rows[0]?.total ?? 0
function page<R extends { at: number; id: string }, T>(rows: R[], total: number, size: number, scope: string, reset: boolean, project: (row: R) => T): FlowPage<T> {
  const last = rows[size - 1]
  return { items: rows.slice(0, size).map(project), total, next_cursor: last && rows.length > size ? writeCursor(scope, last.at, last.id) : null, reset }
}

const todos = `
  SELECT h.id owner,a.rowid at,p.id,'approval' kind,a.id action_id,p.expires_at,NULL view_id,NULL revision,NULL form_id,NULL intent_key
    FROM ${admitted} JOIN actions a ON (${ownsAction}) JOIN approvals p ON p.action_id=a.id
    WHERE ${owned} AND h.id IN (SELECT value FROM json_each(@ids)) AND (${current}) AND ${validApproval} AND p.handling='awaiting_human'
  UNION ALL SELECT h.id,0,h.request_id,'queue',NULL,NULL,NULL,NULL,NULL,NULL FROM ${admitted}
    WHERE ${owned} AND h.id IN (SELECT value FROM json_each(@ids)) AND (${current}) AND (${queueConfirmation})
  UNION ALL SELECT h.id,a.rowid,a.id,'surface',NULL,NULL,NULL,NULL,NULL,NULL FROM ${admitted} JOIN actions a ON (${surfaceConfirmation})
    WHERE ${owned} AND h.id IN (SELECT value FROM json_each(@ids)) AND (${current})
  UNION ALL SELECT h.id,x.rowid,x.id,'practice',NULL,NULL,${practiceFields.view},${practiceFields.revision},${practiceFields.form},${practiceFields.intent}
    FROM ${admitted} CROSS JOIN ${practice} AND ${owned} AND h.id IN (SELECT value FROM json_each(@ids)) AND (${current})
  UNION ALL SELECT DISTINCT h.id,question.sequence,question.id,'clarification',NULL,NULL,NULL,NULL,NULL,NULL
    FROM ${admitted} CROSS JOIN ${clarification} AND ${owned} AND h.id IN (SELECT value FROM json_each(@ids)) AND (${current})`
type TodoRow = FlowTodo & { owner: string; at: number; id: string }
function todo(row: TodoRow): FlowTodo {
  switch (row.kind) {
    case 'approval': return { kind: row.kind, id: row.id, action_id: row.action_id, expires_at: row.expires_at }
    case 'practice': return { kind: row.kind, id: row.id, view_id: row.view_id, form_id: row.form_id, intent_key: row.intent_key, revision: row.revision }
    default: return { kind: row.kind, id: row.id }
  }
}
const operations = `SELECT h.id owner,a.rowid at,a.id,'action' kind,json_extract(a.source_json,'$.harness.operation_key') operation_key
  FROM harness_runs h JOIN actions a ON (${unknownAction}) WHERE ${owned} AND h.id IN (SELECT value FROM json_each(@ids))
  UNION ALL SELECT h.id,c.rowid,c.id,'call',json_extract(c.limits_json,'$.harness.operation_key')
  FROM harness_runs h JOIN calls c ON (${unknownCall}) WHERE ${owned} AND h.id IN (SELECT value FROM json_each(@ids))
  UNION ALL SELECT h.id,o.rowid,o.id,'content',o.operation_key FROM harness_runs h JOIN harness_content_operations o ON (${unknownContent})
  WHERE ${owned} AND h.id IN (SELECT value FROM json_each(@ids))
  UNION ALL SELECT h.id,s.rowid,w.id||':'||s.operation_key,'tool',s.operation_key FROM harness_runs h JOIN harness_work w ON w.run_id=h.id
  JOIN harness_operation_state s ON s.work_id=w.id WHERE (${unknownTool}) AND ${owned} AND h.id IN (SELECT value FROM json_each(@ids))`

const deliveries = `SELECT s.run_id owner,s.rowid at,s.slot_key id,s.required,
  CASE WHEN candidate.id IS NOT NULL AND (d.result_ref IS NOT NULL OR h.variant_id!='learning' OR m.id IS NOT NULL OR v.id IS NOT NULL) THEN 1 ELSE 0 END confirmed,
  m.id message_id,v.id history_id,v.view_id,d.business_version version,d.business_ref,d.result_ref
  FROM harness_slots s JOIN harness_runs h ON h.id=s.run_id
  LEFT JOIN harness_delivery_receipts d ON d.run_id=s.run_id AND d.slot_key=s.slot_key
  LEFT JOIN harness_candidates candidate ON candidate.id=d.candidate_id AND candidate.run_id=h.id AND candidate.slot_key=s.slot_key
    AND EXISTS(SELECT 1 FROM harness_work w WHERE w.id=candidate.work_id AND w.run_id=h.id)
  LEFT JOIN records m ON candidate.id IS NOT NULL AND m.id=d.business_ref AND m.task_id=h.task_id AND m.kind='harness.answer'
    AND ((d.business_version=1 AND (json_extract(d.result_ref,'$.kind')='message' AND json_extract(d.result_ref,'$.id')=m.id
      OR s.slot_key IN ('reply','summary','practice-feedback') OR s.slot_key LIKE 'artifact:%' OR s.slot_key='edit/'||json_extract(m.payload_json,'$.revision_operation_id')
      OR (s.slot_key LIKE 'reply:%' AND d.candidate_id=candidate.id AND substr(s.slot_key,7,length(candidate.work_id)+1)=candidate.work_id||':')))
      OR (json_extract(m.payload_json,'$.delivery')='learning-material' AND (s.slot_key='unit/'||d.business_version
        OR s.slot_key='material/'||json_extract(m.payload_json,'$.fragment_id')||'/unit/'||d.business_version)))
    AND json_extract(m.payload_json,'$.request_id')=h.request_id AND json_extract(m.payload_json,'$.run_id')=h.id AND json_extract(m.payload_json,'$.reply_to')=h.input_record_id
  LEFT JOIN view_history v ON candidate.id IS NOT NULL AND (s.slot_key LIKE 'page/%' OR s.slot_key LIKE 'artifact:%') AND v.id=d.business_ref
    AND v.task_id=h.task_id AND v.view_revision=d.business_version
    AND EXISTS (SELECT 1 FROM actions a JOIN json_each(a.result_json,'$.learning.pages') j
      WHERE a.task_id=h.task_id AND json_extract(a.source_json,'$.type')='learning.publication'
        AND json_extract(a.source_json,'$.harness.run_id')=h.id AND json_extract(a.source_json,'$.harness.request_id')=h.request_id
        AND a.result='success' AND (json_extract(j.value,'$.slot')=s.slot_key OR 'artifact:'||json_extract(j.value,'$.slot')=s.slot_key) AND json_extract(j.value,'$.history_id')=v.id
        AND json_extract(j.value,'$.view_id')=v.view_id AND json_extract(j.value,'$.view_revision')=v.view_revision)
  WHERE s.run_id IN (SELECT value FROM json_each(@ids))`
type DeliveryRow = { id: string; at: number; required: number; confirmed: number; message_id: string | null; history_id: string | null; view_id: string | null;
  version: number; business_ref: string; result_ref: string | null }
function delivery(row: DeliveryRow, resolve?: (ref: ToolResultRef, receipt: string) => FlowResult | undefined): FlowDelivery {
  if (row.result_ref && row.confirmed) {
    const ref = JSON.parse(row.result_ref) as ToolResultRef
    const result = ref.kind === 'message' && ref.id !== row.message_id ? undefined : resolve?.(ref, row.business_ref)
    return { id: row.id, label: label(row.id), required: !!row.required, confirmed: true, ...(result ? { result } : {}) }
  }
  const message = row.message_id && (resolve ? resolve({ kind: 'message', id: row.message_id, version: row.version }, row.business_ref)
    : { kind: 'message' as const, id: row.message_id, version: row.version })
  const history = row.history_id && row.view_id && (resolve ? resolve({ kind: 'content-page', id: row.history_id, locator: row.view_id, version: row.version }, row.business_ref)
    : { kind: 'history' as const, id: row.history_id, view_id: row.view_id, version: row.version })
  const result = message || history
  return { id: row.id, label: label(row.id), required: !!row.required, confirmed: !!row.confirmed,
    ...(result ? { result } : {}) }
}

interface FlowOptions { checking?(id: string): boolean; surface?: readonly string[]; variant?: VariantIdentity; resolveResult?(ref: ToolResultRef, receipt: string): FlowResult | undefined }
type Params = { task: string; epoch: string; now: string; surface: string; variant: string | null; version: number | null }
function summaries(db: Database.Database, params: Params, ids: string[], groups: ReadonlyMap<string, FlowGroup>, options: FlowOptions): Map<string, FlowSummary> {
  if (!ids.length) return new Map()
  const bound = { ...params, ids: JSON.stringify(ids) }
  type Row = { run_id: string; request_id: string; message_id: string; created_at: string; excerpt: string | null; run_state: FlowState; queue_state: string; reason: string | null; queue_reason: string | null; evaluating: number; material_wait: number; running: number; waiting: number; can_pause: number; can_resume: number;
    terminal_slot: string | null; reply_work: string | null; task_state: string; pending_reply: number; reply_wait: number; reply_receipt: string | null; undeclared: number }
  const rows = db.prepare(`SELECT h.id run_id,h.request_id,h.input_record_id message_id,q.created_at,
    substr(ltrim(json_extract(q.input_json,'$.text')),1,140) excerpt,h.state run_state,q.state queue_state,h.reason,
    json_extract(q.input_json,'$.code') queue_reason,
    EXISTS(SELECT 1 FROM actions a JOIN approvals p ON p.action_id=a.id WHERE ${validApproval} AND p.handling='evaluating') evaluating,
    q.state='queued' AND EXISTS(SELECT 1 FROM json_each(COALESCE(json_extract(q.input_json,'$.effective_materials.import_ids'),json_extract(q.input_json,'$.import_ids'))) j JOIN actions a ON a.id=j.value AND a.task_id=q.task_id
      WHERE a.state!='ended' AND json_extract(a.request_json,'$.type')='material.import') material_wait,
    COALESCE(ws.running,0) running,COALESCE(ws.waiting,0) waiting,COALESCE(ws.undeclared,0) undeclared, (${current}) AND h.state='running' AND COALESCE(ws.waiting,0)=0 AND NOT EXISTS(
      SELECT 1 FROM harness_attempts a WHERE a.run_id=h.id AND a.state='active' AND a.resource='tool' AND a.dispatched=1) can_pause,
    (${current}) AND h.state='waiting' AND h.reason='paused' can_resume,
    td.slot_key terminal_slot,tw.state reply_work,t.state task_state,
    (td.pending_candidate_id IS NOT NULL OR EXISTS(SELECT 1 FROM harness_operation_state s WHERE s.work_id=td.work_id
      AND s.effect IN ('communication','content-write','external') AND (s.state IN ('dispatched','unknown')
        OR json_extract(s.evidence_json,'$.state') IN ('pending','unknown')))) pending_reply,
    EXISTS(SELECT 1 FROM harness_input_awaits i JOIN harness_waits x ON x.work_id=i.work_id AND x.kind='harness.input' AND x.state='open'
      WHERE i.work_id=td.work_id) reply_wait,
    CASE WHEN dr.business_ref IS NOT NULL THEN json_object('id',dr.id,'required',dr.required,'confirmed',dr.confirmed,
      'result_ref',dr.result_ref,'business_ref',dr.business_ref,'message_id',dr.message_id,'history_id',dr.history_id,'view_id',dr.view_id,'version',dr.version) END reply_receipt
    FROM ${admitted} LEFT JOIN (SELECT w.run_id,sum(w.state='running') running,sum(w.state='waiting') waiting,
      sum((${workReason})='${outcomeUndeclared}') undeclared FROM harness_work w ${workErrors}
      WHERE w.run_id IN (SELECT value FROM json_each(@ids)) GROUP BY w.run_id) ws ON ws.run_id=h.id
    LEFT JOIN harness_terminal_deliveries td ON td.run_id=h.id AND td.rowid=(SELECT min(x.rowid) FROM harness_terminal_deliveries x WHERE x.run_id=h.id
      HAVING count(*)=1)
    LEFT JOIN harness_work tw ON tw.id=td.work_id AND tw.run_id=h.id
    LEFT JOIN harness_bindings rf ON rf.run_id=td.run_id AND rf.binding_key='${terminalReplyFallbackPrefix}'||td.work_id
    LEFT JOIN (${deliveries}) dr ON dr.owner=td.run_id AND dr.id=CASE WHEN EXISTS(
      SELECT 1 FROM harness_delivery_receipts mr WHERE mr.run_id=td.run_id AND mr.slot_key=td.slot_key
    ) THEN td.slot_key ELSE json_extract(rf.body_json,'$') END
    WHERE ${owned} AND h.id IN (SELECT value FROM json_each(@ids))`).all(bound) as Row[]
  const visibleTodo = new Map((db.prepare(`SELECT * FROM (SELECT *,row_number() OVER (PARTITION BY owner ORDER BY at,id) rank,
    count(*) OVER (PARTITION BY owner) total FROM (${todos})) WHERE rank=1`).all(bound) as (TodoRow & { total: number })[]).map(row => [row.owner, row]))
  const progress = new Map((db.prepare(`SELECT owner,sum(confirmed) delivered,sum(required=1 AND confirmed=0) missing FROM (${deliveries}) GROUP BY owner`)
    .all(bound) as { owner: string; delivered: number; missing: number }[]).map(row => [row.owner, row]))
  const pending = new Map((db.prepare(`SELECT owner,count(*) total FROM (${operations}) GROUP BY owner`).all(bound) as { owner: string; total: number }[]).map(row => [row.owner, row.total]))
  return new Map(rows.map(row => {
    const step = visibleTodo.get(row.run_id), refs = progress.get(row.run_id), unknown = pending.get(row.run_id) ?? 0
    const queue = row.run_state === 'queued' && row.queue_state !== 'started'
    const state: FlowState = queue && row.queue_state === 'cancelled' ? 'cancelled' : queue && row.queue_state === 'rejected' ? 'failed'
      : row.run_state === 'waiting' && row.reason === 'paused' ? 'paused' : queue && (row.material_wait || row.queue_state === 'confirmation_required') ? 'waiting' : row.run_state
    const reason = queue ? safeCode(row.queue_reason) ?? (row.material_wait ? 'materials_pending' : options.checking?.(row.request_id) ? 'checking_input' : undefined) : row.evaluating ? 'approval_evaluating' : safeCode(row.reason)
    const receipt = row.reply_receipt ? JSON.parse(row.reply_receipt) as DeliveryRow : undefined
    const readable = () => receipt && delivery(receipt, options.resolveResult).result ? 'confirmed' : 'unavailable'
    const reply: FlowSummary['reply'] = !row.terminal_slot ? undefined : ['deleting', 'stopping'].includes(row.task_state) ? 'unavailable'
      : receipt?.id === row.terminal_slot ? readable()
      : row.pending_reply || unknown ? 'pending'
      : state === 'blocked' && reason === 'HARNESS_EMPTY_ANSWER' ? 'missing'
      : row.reply_work === 'completed' && state === 'completed' && row.task_state === 'active' && !row.reply_wait ? receipt ? readable() : 'missing' : undefined
    return [row.run_id, { request_id: row.request_id, run_id: row.run_id, message_id: row.message_id, created_at: row.created_at, excerpt: row.excerpt?.trim() ?? '',
      group: groups.get(row.run_id)!, state, reason, running: row.running, waiting: row.waiting, todo_count: step?.total ?? 0,
      ...(step ? { first_todo: todo(step) } : {}), delivered: refs?.delivered ?? 0, missing: refs?.missing ?? 0,
      unknown, ...(row.undeclared ? { undeclared: row.undeclared } : {}), ...(reply ? { reply } : {}), can_pause: !!row.can_pause, can_resume: !!row.can_resume }]
  }))
}

export function executionFlow(db: Database.Database, query: ExecutionFlowQuery, epoch: string, options: FlowOptions = {}): FlowOverview | FlowDetail {
  return db.transaction((): FlowOverview | FlowDetail => {
    const scope = { task_id: query.task_id, runtime_epoch: epoch }
    const params: Params = { task: query.task_id, epoch, now: new Date().toISOString(), surface: JSON.stringify(options.surface ?? []),
      variant: options.variant?.id ?? null, version: options.variant?.version ?? null }
    const cursorScope = (section: string, run?: string) => JSON.stringify([query.task_id, epoch, params.variant, params.version, section, run ?? null])
    if (query.mode === 'overview') {
      const gathered = flowGroups.map(bucket => {
        const bound = cursorScope(bucket), token = query.cursors?.[bucket], cursor = readCursor(token, bound)
        return { bucket, bound, reset: !!token && !cursor, at: cursor?.at ?? Number.MAX_SAFE_INTEGER, id: cursor?.id ?? '' }
      })
      const pages = flowGroups.map(bucket => `SELECT id,created_at at,bucket,NULL total FROM (SELECT * FROM board WHERE bucket='${bucket}'
        AND (created_at,id)<(@${bucket}_at,@${bucket}_id) ORDER BY created_at DESC,id DESC LIMIT @limit)`)
      const anchors = Object.fromEntries(gathered.flatMap(({ bucket, at, id }) => [[`${bucket}_at`, at], [`${bucket}_id`, id]]))
      const rows = db.prepare(`${classified} SELECT NULL id,NULL at,bucket,count(*) total FROM board GROUP BY bucket
        UNION ALL ${pages.join(' UNION ALL ')}`).all({ ...params, ...anchors, limit: overviewSize + 1 }) as { id: string; at: number; bucket: FlowGroup; total: number | null }[]
      const totals = new Map(rows.filter(row => row.total !== null).map(row => [row.bucket, row.total!]))
      const listed = gathered.map(group => ({ ...group, rows: rows.filter(row => row.bucket === group.bucket && row.total === null) }))
      const groups = new Map(listed.flatMap(({ bucket, rows }) => rows.slice(0, overviewSize).map(row => [row.id, bucket] as const)))
      const details = summaries(db, params, [...groups.keys()], groups, options)
      const output = Object.fromEntries(listed.map(({ bucket, bound, reset, rows }) => [bucket,
        page(rows, totals.get(bucket) ?? 0, overviewSize, bound, reset, row => details.get(row.id)!)])) as FlowOverview['groups']
      return { ...scope, mode: 'overview', groups: output }
    }

    const owner = db.prepare(`SELECT h.id FROM ${admitted} WHERE ${owned} AND (${targets[query.target.kind]})`)
      .get({ ...params, id: query.target.id }) as { id: string } | undefined
    if (!owner) return unavailable()
    const bound = { ...params, ids: JSON.stringify([owner.id]), run: owner.id }
    const group = (db.prepare(`${classified.replace('/*owner*/','AND h.id=@run')} SELECT bucket FROM board`).get(bound) as { bucket: FlowGroup }).bucket
    const request = summaries(db, params, [owner.id], new Map([[owner.id, group]]), options).get(owner.id)!
    const cursors = query.mode === 'detail' ? query.cursors : undefined
    function readPage<R extends { at: number; id: string }, T>(key: typeof flowDetailPages[number], select: string, project: (row: R) => T) {
      const scope = cursorScope(key, owner!.id), token = cursors?.[key], cursor = readCursor(token, scope)
      const total = count(db.prepare(`SELECT count(*) total FROM (${select})`).all(bound) as { total: number }[])
      const rows = db.prepare(`SELECT * FROM (${select}) WHERE (at,id)>(@at,@id) ORDER BY at,id LIMIT @limit`)
        .all({ ...bound, at: cursor?.at ?? 0, id: cursor?.id ?? '', limit: detailSize + 1 }) as R[]
      return page(rows, total, detailSize, scope, !!token && !cursor, project)
    }
    const target = query.target
    const located = target.kind === 'approval' || target.kind === 'wait' || target.kind === 'operation' || target.kind === 'message'
      ? (db.prepare(`SELECT * FROM (${todos}) WHERE id=@id`).get({ ...bound, id: target.id }) as TodoRow | undefined) : undefined
    const approval = located?.kind === 'approval' ? db.prepare(`SELECT json_extract(request_json,'$.type') type,
      substr(coalesce(json_extract(source_json,'$.edit_target_label'),json_extract(request_json,'$.capability'),json_extract(request_json,'$.id')),1,160) target,
      coalesce(json_extract(source_json,'$.approval_operations'),CASE WHEN json_extract(request_json,'$.type')='surface.update'
        THEN (SELECT json_group_array(DISTINCT json_extract(value,'$.type')) FROM json_each(request_json,'$.operations')) END) operations
      FROM actions WHERE id=? AND task_id=?`).get(located.action_id, params.task) as { type: string; target: string | null; operations: string | null } | undefined : undefined
    // A message or version only locates a run if its exact formal receipt still exists.
    let locatedResult: FlowResult | undefined
    if (target.kind === 'history' || (target.kind === 'message' && target.id !== request.message_id)) {
      const reference = db.prepare(`SELECT * FROM (${deliveries}) WHERE history_id=@id OR message_id=@id OR business_ref=@id`).get({ ...bound, id: target.id }) as DeliveryRow | undefined
      locatedResult = reference && delivery(reference, options.resolveResult).result
      if (!locatedResult) return unavailable()
    }
    const variant = db.prepare('SELECT variant_id FROM harness_runs WHERE id=?').pluck().get(owner.id)
    const operation = target.kind === 'operation' && !located ? db.prepare(`SELECT id,state,operation_key FROM harness_content_operations
      WHERE id=@id AND task_id=@task AND (principal=@run OR EXISTS(SELECT 1 FROM harness_work w WHERE w.run_id=@run AND w.id=principal))`)
      .get({ id: target.id, task: params.task, run: owner.id }) as FlowContentOperation | undefined : undefined
    return { ...scope, mode: query.mode, request, target, ...(locatedResult ? { located_result: locatedResult } : {}), ...(located ? { located_todo: todo(located) } : {}), ...(operation ? { content_operation: operation } : {}),
      ...(approval ? { approval_summary: { type: approval.type, ...(approval.target ? { target: approval.target } : {}), ...(approval.operations ? { operations: JSON.parse(approval.operations) } : {}) } } : {}),
      work: readPage('work', `SELECT w.id,w.rowid at,w.kind,w.lane,w.state,${workReason} reason FROM harness_work w ${workErrors} WHERE w.run_id=@run`,
        ({ id, kind, lane, state, reason }: Omit<FlowWork, 'reason'> & { at: number; kind: string; reason: string | null }): FlowWork => ({ id, lane, state, ...(safeCode(reason) ? { reason: safeCode(reason) } : {}), ...(variant === 'learning' && phases.has(kind) ? { label: phases.get(kind) } : {}) })),
      waits: readPage('waits', `SELECT x.id,x.rowid at,x.work_id,x.kind reason FROM ${openWaits} WHERE w.run_id=@run`,
        ({ id, work_id, reason }: FlowWait & { at: number }): FlowWait => ({ id, work_id, reason: safeCode(reason) ?? 'waiting' })),
      todo: readPage('todo', todos, todo), delivery: readPage('delivery', deliveries, (row: DeliveryRow) => delivery(row, options.resolveResult)),
      dependencies: readPage('dependencies', `SELECT s.rowid at,s.slot_key || ':' || j.key id,s.slot_key slot,j.value needs
        FROM harness_slots s JOIN json_each(s.prerequisites_json) j JOIN harness_slots p ON p.run_id=s.run_id AND p.slot_key=j.value WHERE s.run_id=@run`,
        ({ id, slot, needs }: FlowDependency & { at: number }): FlowDependency => ({ id, slot, needs })),
      operations: readPage('operations', operations, ({ id, kind, operation_key }: FlowOperation & { at: number }): FlowOperation => ({ id, kind, operation_key, state: 'unknown' })),
    }
  })()
}

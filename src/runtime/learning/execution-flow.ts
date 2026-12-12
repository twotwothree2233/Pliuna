import type Database from 'better-sqlite3'
import type { ExecutionFlowQuery } from '../../shared/execution-flow'
import { executionFlow, openWaits, type FlowOptions, type FlowProjection } from '../harness/execution-flow'
import { learningIdentity, practiceFeedbackSlot } from './harness-identity'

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
const phases = new Map(Object.entries({ publication: '准备学习内容', [practiceFeedbackSlot]: '反馈练习' }))
const labels = new Map(Object.entries({ reply: '答复', summary: '总结', [practiceFeedbackSlot]: '练习反馈' }))
const label = (slot: string) => labels.get(slot) ?? (slot.startsWith('artifact:') ? `内容 ${slot.slice(9)}` : /^(page|unit)\//.test(slot) ? `内容 ${slot.slice(5)}` : slot.startsWith('material/') ? `章节 ${slot.split('/').at(-1)}` : slot.startsWith('edit/') ? '正文更新' : undefined)
const projection: FlowProjection = {
  todos: [
    { kind: 'practice', at: 'x.rowid', id: 'x.id', from: practice,
      detail: `json_object('view_id',${practiceFields.view},'revision',${practiceFields.revision},'form_id',${practiceFields.form},'intent_key',${practiceFields.intent})` },
    { kind: 'clarification', at: 'question.sequence', id: 'question.id', from: clarification, distinct: true },
  ],
  receipt: {
    confirmed: `d.result_ref IS NOT NULL OR message_receipt.id IS NOT NULL OR v.id IS NOT NULL`,
    resultRef: `CASE WHEN d.result_ref IS NOT NULL THEN CASE WHEN json_extract(d.result_ref,'$.kind') IS NOT 'message'
      OR json_extract(d.result_ref,'$.id')=message_receipt.id THEN d.result_ref END
      WHEN message_receipt.id IS NOT NULL THEN json_object('kind','message','id',message_receipt.id,'version',d.business_version)
      WHEN v.id IS NOT NULL THEN json_object('kind','content-page','id',v.id,'locator',v.view_id,'version',d.business_version) END`,
    joins: `  LEFT JOIN records message_receipt ON candidate.id IS NOT NULL AND message_receipt.id=d.business_ref AND message_receipt.task_id=h.task_id AND message_receipt.kind='harness.answer'
    AND ((d.business_version=1 AND (json_extract(d.result_ref,'$.kind')='message' AND json_extract(d.result_ref,'$.id')=message_receipt.id
      OR s.slot_key IN ('reply','summary','${practiceFeedbackSlot}') OR s.slot_key LIKE 'artifact:%' OR s.slot_key='edit/'||json_extract(message_receipt.payload_json,'$.revision_operation_id')
      OR (s.slot_key LIKE 'reply:%' AND d.candidate_id=candidate.id AND substr(s.slot_key,7,length(candidate.work_id)+1)=candidate.work_id||':')))
      OR (json_extract(message_receipt.payload_json,'$.delivery')='learning-material' AND (s.slot_key='unit/'||d.business_version
        OR s.slot_key='material/'||json_extract(message_receipt.payload_json,'$.fragment_id')||'/unit/'||d.business_version)))
    AND json_extract(message_receipt.payload_json,'$.request_id')=h.request_id AND json_extract(message_receipt.payload_json,'$.run_id')=h.id AND json_extract(message_receipt.payload_json,'$.reply_to')=h.input_record_id
  LEFT JOIN view_history v ON candidate.id IS NOT NULL AND (s.slot_key LIKE 'page/%' OR s.slot_key LIKE 'artifact:%') AND v.id=d.business_ref
    AND v.task_id=h.task_id AND v.view_revision=d.business_version
    AND EXISTS (SELECT 1 FROM actions a JOIN json_each(a.result_json,'$.learning.pages') j
      WHERE a.task_id=h.task_id AND json_extract(a.source_json,'$.type')='learning.publication'
        AND json_extract(a.source_json,'$.harness.run_id')=h.id AND json_extract(a.source_json,'$.harness.request_id')=h.request_id
        AND a.result='success' AND (json_extract(j.value,'$.slot')=s.slot_key OR 'artifact:'||json_extract(j.value,'$.slot')=s.slot_key) AND json_extract(j.value,'$.history_id')=v.id
        AND json_extract(j.value,'$.view_id')=v.view_id AND json_extract(j.value,'$.view_revision')=v.view_revision)`,
  },
  workLabel: kind => phases.get(kind),
  slotLabel: label,
}

export function learningExecutionFlow(db: Database.Database, query: ExecutionFlowQuery, epoch: string, options: Omit<FlowOptions, 'variant' | 'projection'> = {}) {
  return executionFlow(db, query, epoch, { ...options, variant: learningIdentity, projection })
}

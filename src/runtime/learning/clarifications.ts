import type Database from 'better-sqlite3'
import type { InputOwner } from '../harness/kernel'
import { currentLearningRunSql } from './harness-identity'

export const clarificationAnswerId = `json_extract(payload_json,'$.clarification_id')`

export function matchedReplyFrom(request: string): string {
  return `FROM records reply JOIN records question ON question.id=json_extract(reply.payload_json,'$.clarification_id')
    AND question.task_id=reply.task_id AND question.kind='harness.answer' AND json_extract(question.payload_json,'$.delivery')='learning-clarification'
    JOIN harness_delivery_receipts d ON d.business_ref=question.id
    JOIN harness_candidates c ON c.id=d.candidate_id AND c.run_id=d.run_id
    JOIN harness_runs origin ON origin.id=d.run_id AND origin.task_id=reply.task_id AND ${currentLearningRunSql('origin')}
    WHERE reply.task_id=${request}.task_id AND reply.id=json_extract(${request}.input_json,'$.user_record_id') AND reply.kind='message.user'
    AND json_extract(reply.payload_json,'$.request_id')=${request}.id
    AND question.id=json_extract(${request}.input_json,'$.learning_workspace.clarification_id')
    AND json_extract(question.payload_json,'$.request_id')=origin.request_id
    AND (json_extract(question.payload_json,'$.wait_for_answer')=1 OR EXISTS (
      SELECT 1 FROM harness_input_awaits a JOIN harness_work w ON w.id=a.work_id
      WHERE w.run_id=origin.id AND a.kind='learning.clarification' AND a.subject=question.id))`
}

export function learningQuestion(db: Database.Database, task: string, id: string) {
  return db.prepare(`SELECT r.id,h.id run_id,c.work_id,h.state,h.reason,h.generation,
    json_extract(r.payload_json,'$.text') question,json_extract(r.payload_json,'$.clarification_focus') focus,
    (COALESCE(json_extract(r.payload_json,'$.wait_for_answer'),0) OR EXISTS (
      SELECT 1 FROM harness_input_awaits a JOIN harness_work w ON w.id=a.work_id
      WHERE w.run_id=h.id AND a.kind='learning.clarification' AND a.subject=r.id
    )) waits
    FROM records r JOIN harness_delivery_receipts d ON d.business_ref=r.id
    JOIN harness_candidates c ON c.id=d.candidate_id AND c.run_id=d.run_id
    JOIN harness_runs h ON h.id=d.run_id AND h.task_id=r.task_id AND ${currentLearningRunSql('h')}
    WHERE r.task_id=? AND r.id=? AND r.kind='harness.answer' AND json_extract(r.payload_json,'$.delivery')='learning-clarification'
    AND NOT EXISTS(SELECT 1 FROM harness_runs n WHERE n.task_id=h.task_id AND n.target_id=h.target_id AND n.generation>h.generation)`)
    .get(task, id) as { id: string; run_id: string; work_id: string; state: string; reason: string | null; generation: number; question: string; focus: string | null; waits: 0 | 1 } | undefined
}

export function learningClarificationResult(db: Database.Database, owner: InputOwner, id: string) {
  const question = learningQuestion(db, owner.taskId, id)
  if (!question || question.run_id !== owner.runId || question.work_id !== owner.workId || question.generation !== owner.generation) return
  const answer = learningQuestionAnswer(db, owner.taskId, id)
  if (answer) return { question, answer }
}

export function learningQuestionAnswer(db: Database.Database, task: string, id: string) {
  return db.prepare(`SELECT id AS message_id,json_extract(payload_json,'$.text') text FROM records
    WHERE task_id=? AND kind='message.user' AND ${clarificationAnswerId}=? ORDER BY sequence LIMIT 1`)
    .get(task, id) as { message_id: string; text: string } | undefined
}

import type Database from 'better-sqlite3'
import type { InputOwner } from '../harness/kernel'
import { currentLearningRunSql } from './harness-identity'

export const clarificationAnswerId = `json_extract(payload_json,'$.clarification_id')`
export const clarificationInputKind = 'learning.clarification'
export type ClarificationReceipt = { task_id: string; question_id: string; answer_request_id: string; message_id: string;
  origin_run_id: string; owner_work_id: string; state: 'owned' | 'linked' | 'unavailable' }
export function initializeClarificationReceipts(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS learning_clarification_receipts (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, question_id TEXT NOT NULL,
    answer_request_id TEXT NOT NULL, message_id TEXT NOT NULL,
    origin_run_id TEXT NOT NULL, owner_work_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('owned','linked','unavailable')),
    PRIMARY KEY(task_id,question_id), UNIQUE(task_id,answer_request_id), UNIQUE(task_id,message_id));
    CREATE INDEX IF NOT EXISTS learning_clarification_owner ON learning_clarification_receipts(owner_work_id,state);
    CREATE INDEX IF NOT EXISTS learning_clarification_origin ON learning_clarification_receipts(origin_run_id,state);`)
}

export function clarificationReceipt(db: Database.Database, task: string, question: string): ClarificationReceipt | undefined {
  return db.prepare('SELECT * FROM learning_clarification_receipts WHERE task_id=? AND question_id=?').get(task, question) as ClarificationReceipt | undefined
}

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
    AND (EXISTS (SELECT 1 FROM learning_clarification_receipts f WHERE f.task_id=reply.task_id AND f.question_id=question.id
      AND f.answer_request_id=${request}.id AND f.message_id=reply.id AND f.origin_run_id=origin.id)
      OR json_extract(question.payload_json,'$.wait_for_answer')=1 OR EXISTS (
      SELECT 1 FROM harness_input_awaits a JOIN harness_work w ON w.id=a.work_id
      WHERE w.run_id=origin.id AND a.kind='learning.clarification' AND a.subject=question.id))`
}

export function learningQuestion(db: Database.Database, task: string, id: string) {
  return db.prepare(`SELECT r.id,h.id run_id,c.work_id,h.state,h.reason,h.generation,w.state work_state,
    json_extract(r.payload_json,'$.text') question,json_extract(r.payload_json,'$.clarification_focus') focus,
    (COALESCE(json_extract(r.payload_json,'$.wait_for_answer'),0) OR EXISTS (
      SELECT 1 FROM harness_input_awaits a JOIN harness_work w ON w.id=a.work_id
      WHERE w.run_id=h.id AND a.kind='learning.clarification' AND a.subject=r.id
    )) waits
    FROM records r JOIN harness_delivery_receipts d ON d.business_ref=r.id
    JOIN harness_candidates c ON c.id=d.candidate_id AND c.run_id=d.run_id
    JOIN harness_runs h ON h.id=d.run_id AND h.task_id=r.task_id AND ${currentLearningRunSql('h')}
    JOIN harness_work w ON w.id=c.work_id AND w.run_id=h.id
    WHERE r.task_id=? AND r.id=? AND r.kind='harness.answer' AND json_extract(r.payload_json,'$.delivery')='learning-clarification'
    AND NOT EXISTS(SELECT 1 FROM harness_runs n WHERE n.task_id=h.task_id AND n.target_id=h.target_id AND n.generation>h.generation)`)
    .get(task, id) as { id: string; run_id: string; work_id: string; work_state: string; state: string; reason: string | null; generation: number; question: string; focus: string | null; waits: 0 | 1 } | undefined
}

export function learningClarificationResult(db: Database.Database, owner: InputOwner, id: string) {
  const question = learningQuestion(db, owner.taskId, id)
  if (!question) return
  const receipt = clarificationReceipt(db, owner.taskId, id)
  if (receipt ? receipt.state === 'unavailable' || receipt.owner_work_id !== owner.workId || receipt.origin_run_id !== question.run_id
      || (receipt.state === 'linked' ? receipt.answer_request_id !== owner.requestId : owner.runId !== question.run_id || owner.generation !== question.generation)
    : question.run_id !== owner.runId || question.work_id !== owner.workId || question.generation !== owner.generation) return
  const answer = receipt ? db.prepare(`SELECT id AS message_id,json_extract(payload_json,'$.text') text FROM records
    WHERE task_id=? AND id=? AND kind='message.user' AND ${clarificationAnswerId}=? AND json_extract(payload_json,'$.request_id')=?`)
    .get(owner.taskId, receipt.message_id, id, receipt.answer_request_id) as ReturnType<typeof learningQuestionAnswer>
    : learningQuestionAnswer(db, owner.taskId, id)
  if (answer) return { question, answer }
}

export function learningQuestionAnswer(db: Database.Database, task: string, id: string) {
  return db.prepare(`SELECT id AS message_id,json_extract(payload_json,'$.text') text FROM records
    WHERE task_id=? AND kind='message.user' AND ${clarificationAnswerId}=? ORDER BY sequence LIMIT 1`)
    .get(task, id) as { message_id: string; text: string } | undefined
}

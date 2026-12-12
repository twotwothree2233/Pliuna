import type Database from 'better-sqlite3'
import type { LearningFeedbackProgress } from '../../shared/learning-practice'
import { currentLearningRunSql } from './harness-identity'

export function feedbackProgress(db: Database.Database, task: string, target: { requestId: string } | { answerId: string }): LearningFeedbackProgress | null {
  const formScope = `(json_extract(q.input_json,'$.learning_feedback.answer_id')=?
    AND json_type(q.input_json,'$.learning_feedback.material_question') IS NULL OR EXISTS (
      SELECT 1 FROM learning_form_practice_owners o JOIN learning_answer_intents i USING(task_id,intent_key,view_id,view_revision,form_id)
      WHERE o.task_id=q.task_id AND o.request_id=q.id AND i.answer_id=?))`
  const args = 'requestId' in target ? [target.requestId] : [target.answerId, target.answerId]
  return db.prepare(`SELECT work.id AS request_id,
      CASE WHEN work.state IN ('cancelled','rejected') THEN work.state
        WHEN h.state IN ('completed','partial','blocked','failed','cancelled') THEN h.state
        WHEN work.state='confirmation_required' THEN work.state ELSE h.state END AS state,
      CASE WHEN h.state IN ('completed','partial','blocked','failed','cancelled') THEN COALESCE(h.reason,json_extract(work.input_json,'$.code'))
        ELSE COALESCE(json_extract(work.input_json,'$.code'),h.reason) END AS reason
    FROM requests work JOIN harness_runs h ON h.task_id=work.task_id AND h.request_id=work.id
    JOIN requests q ON q.task_id=work.task_id AND q.id=COALESCE(json_extract(work.input_json,'$.practice_request_id'),work.id)
    WHERE q.task_id=? AND ${currentLearningRunSql('h')}
      AND ${'requestId' in target ? 'q.id=?' : formScope}
    ORDER BY work.rowid DESC LIMIT 1`).get(task, ...args) as LearningFeedbackProgress | undefined ?? null
}

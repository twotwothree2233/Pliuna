import type Database from 'better-sqlite3'
import { ContractError } from '../../shared/validation'

export type AnswerIdentity = { task_id: string; view_id: string; view_revision: number; expected_state_revision: number; form_id: string }
export type AnswerReceipt = { answer_id: string; event_id: string }

export function currentFormFeedbackLayout(db: Database.Database): boolean {
  return !!db.prepare("SELECT 1 FROM pragma_table_info('learning_feedback_receipts') WHERE name='request_id' AND pk=2").get()
}

export function installAnswerIntents(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS learning_form_practice_owners (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, intent_key TEXT NOT NULL,
    request_id TEXT NOT NULL UNIQUE REFERENCES requests(id) ON DELETE CASCADE,
    work_id TEXT NOT NULL UNIQUE REFERENCES harness_work(id) ON DELETE CASCADE,
    view_id TEXT NOT NULL, view_revision INTEGER NOT NULL, form_id TEXT NOT NULL,
    PRIMARY KEY(task_id, intent_key)
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS learning_answer_intents (
    task_id TEXT NOT NULL REFERENCES tasks(id), intent_key TEXT NOT NULL,
    view_id TEXT NOT NULL, view_revision INTEGER NOT NULL, state_revision INTEGER NOT NULL, form_id TEXT NOT NULL,
    answer_id TEXT NOT NULL UNIQUE REFERENCES answers(id) ON DELETE CASCADE,
    PRIMARY KEY(task_id, intent_key)
  )`)
  db.transaction(() => {
    const existing = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_feedback_receipts'").get()
    const reform = existing && !currentFormFeedbackLayout(db)
    if (reform) db.exec('ALTER TABLE learning_feedback_receipts RENAME TO prior_learning_feedback_receipts')
    db.exec(`CREATE TABLE IF NOT EXISTS learning_feedback_receipts (
      task_id TEXT NOT NULL REFERENCES tasks(id),
      answer_id TEXT NOT NULL REFERENCES answers(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL REFERENCES records(id),
      request_id TEXT NOT NULL REFERENCES requests(id),
      PRIMARY KEY(task_id, request_id)
    )`)
    if (reform) db.exec(`INSERT INTO learning_feedback_receipts(task_id,answer_id,message_id,request_id)
      SELECT task_id,answer_id,message_id,request_id FROM prior_learning_feedback_receipts;
      DROP TABLE prior_learning_feedback_receipts`)
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS learning_feedback_message ON learning_feedback_receipts(task_id,message_id);
      CREATE INDEX IF NOT EXISTS learning_feedback_answer ON learning_feedback_receipts(task_id,answer_id)`)
    if (reform) for (const operation of ['insert', 'update', 'delete']) {
      db.exec(`CREATE TRIGGER business_v2_learning_feedback_receipts_${operation} AFTER ${operation} ON learning_feedback_receipts
        BEGIN UPDATE business_upgrade_state SET v2_writes=1 WHERE id=1 AND v2_writes=0; END`)
    }
  }).immediate()
}

export function answerReceipt(db: Database.Database, selection: AnswerIdentity, key: string): AnswerReceipt | undefined {
  const row = db.prepare(`SELECT i.view_id,i.view_revision,i.state_revision,i.form_id,a.id AS answer_id,a.event_id
    FROM learning_answer_intents i JOIN answers a ON a.id=i.answer_id AND a.task_id=i.task_id
    WHERE i.task_id=? AND i.intent_key=?`).get(selection.task_id, key) as (AnswerReceipt & Omit<AnswerIdentity, 'task_id' | 'expected_state_revision'> & { state_revision: number }) | undefined
  if (!row) return
  if (row.view_id !== selection.view_id || row.view_revision !== selection.view_revision || row.state_revision !== selection.expected_state_revision || row.form_id !== selection.form_id)
    throw new ContractError('ANSWER_INTENT_CONFLICT', 'The original submission identity belongs to another question, form, or draft version.')
  return { answer_id: row.answer_id, event_id: row.event_id }
}

export function saveAnswerReceipt(db: Database.Database, selection: AnswerIdentity, key: string, answerId: string): void {
  db.prepare(`INSERT INTO learning_answer_intents (task_id,intent_key,view_id,view_revision,state_revision,form_id,answer_id)
    VALUES (?,?,?,?,?,?,?)`).run(selection.task_id, key, selection.view_id, selection.view_revision, selection.expected_state_revision, selection.form_id, answerId)
}

import type Database from 'better-sqlite3'

export const clarificationAnswerId = `json_extract(payload_json,'$.clarification_id')`

export function learningQuestion(db: Database.Database, task: string, id: string) {
  return db.prepare(`SELECT r.id,h.id run_id,h.state,h.reason,h.generation,
    json_extract(r.payload_json,'$.text') question,json_extract(r.payload_json,'$.clarification_focus') focus,
    COALESCE(json_extract(r.payload_json,'$.wait_for_answer'),0) waits
    FROM records r JOIN harness_delivery_receipts d ON d.business_ref=r.id
    JOIN harness_runs h ON h.id=d.run_id AND h.task_id=r.task_id AND h.engine='harness'
    WHERE r.task_id=? AND r.id=? AND r.kind='harness.answer' AND json_extract(r.payload_json,'$.delivery')='learning-clarification'
    AND NOT EXISTS(SELECT 1 FROM harness_runs n WHERE n.task_id=h.task_id AND n.target_id=h.target_id AND n.generation>h.generation)`)
    .get(task, id) as { id: string; run_id: string; state: string; reason: string | null; generation: number; question: string; focus: string | null; waits: 0 | 1 } | undefined
}

export function learningQuestionAnswer(db: Database.Database, task: string, id: string) {
  return db.prepare(`SELECT id AS message_id,json_extract(payload_json,'$.text') text FROM records
    WHERE task_id=? AND kind='message.user' AND ${clarificationAnswerId}=? ORDER BY sequence LIMIT 1`)
    .get(task, id) as { message_id: string; text: string } | undefined
}

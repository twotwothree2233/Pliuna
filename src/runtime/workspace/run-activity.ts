import type Database from 'better-sqlite3'
import type { RunActivity, RunTimeline } from '../../shared/types'
import { runMessage } from '../runner/conversation-query'

type Item = Omit<RunActivity['items'][number], 'blocked_by_error'> & { sequence: number; position: number; created_at: string; blocked_by_error?: string | null }

export function runTimeline(db: Database.Database, task: string, run: string, after: number): RunTimeline {
  const pageSize = 100
  const items = db.prepare(`WITH events AS MATERIALIZED (
    SELECT e.cursor,e.kind,e.created_at,e.run_id,substr(e.ref_id,1,instr(e.ref_id,':')-1) work_id,
      substr(e.ref_id,instr(e.ref_id,':')+1) position
    FROM harness_events e JOIN harness_runs h ON h.id=e.run_id
    WHERE h.task_id=? AND e.run_id=? AND e.cursor>? AND e.kind IN ('work.started','model.requested','approval.requested',
      'call.settled','wait.opened','wait.resolved','run.paused','run.resumed','delivery.confirmed','run.ended')
    ORDER BY e.cursor LIMIT ?
  ) SELECT e.cursor,e.kind,e.created_at,c.tool,c.status FROM events e
    LEFT JOIN harness_work w ON e.kind='call.settled' AND w.run_id=e.run_id AND w.id=e.work_id
    LEFT JOIN harness_call_receipts c ON c.work_id=w.id AND c.round=CAST(e.position AS INTEGER)
      AND c.ordinal=CAST(substr(e.position,instr(e.position,':')+1) AS INTEGER)
    ORDER BY e.cursor`).all(task, run, after, pageSize + 1) as RunTimeline['items']
  const more = items.length > pageSize
  if (more) items.pop()
  return { items, next: more ? items.at(-1)!.cursor : null }
}

// Project only status metadata. Tool arguments, results and reply bodies stay in their original records.
export function runActivity(db: Database.Database, task: string, run: string): RunActivity {
  const harness = db.prepare(`SELECT substr(json_extract(r.payload_json,'$.text'),1,120) text FROM harness_runs h
    JOIN records r ON r.id=h.input_record_id AND r.task_id=h.task_id WHERE h.task_id=? AND h.id=? AND h.engine='harness'`).get(task, run) as { text: string } | undefined
  if (harness) {
    const rows = db.prepare(`SELECT CAST(e.cursor AS TEXT) id,CASE WHEN e.kind='delivery.confirmed' THEN 'reply' ELSE 'tool' END type,
      CASE WHEN e.kind='delivery.confirmed' THEN 'reply' ELSE 'call' END name,NULL operation,NULL target_kind,NULL target_id,
      c.tool label, CASE WHEN e.kind='delivery.confirmed' OR c.status IN ('ok','reused') THEN 'success' ELSE 'not_executed' END execution,
      NULL delivery,c.code error FROM harness_events e LEFT JOIN harness_call_receipts c ON e.ref_id=c.work_id||':'||c.round||':'||c.ordinal
      WHERE e.run_id=? AND e.kind IN ('delivery.confirmed','call.settled') ORDER BY e.cursor DESC LIMIT 3`).all(run) as RunActivity['items']
    return { request: harness.text, items: rows.reverse() }
  }
  const request = db.prepare(`SELECT substr(json_extract(r.payload_json,'$.text'),1,121) text FROM runs c
    JOIN records r ON r.task_id=c.task_id AND r.id=COALESCE(${runMessage('c')},
      (SELECT u.id FROM records u WHERE u.task_id=c.task_id AND u.kind='message.user'
        AND json_extract(u.payload_json,'$.run_id')=c.id ORDER BY u.sequence LIMIT 1))
    WHERE c.task_id=? AND c.id=?`).get(task, run) as { text: string } | undefined
  const items = db.prepare(`
    WITH requests AS MATERIALIZED (
      SELECT r.id,r.sequence,r.created_at,CAST(c.key AS INTEGER) position,
        json_extract(c.value,'$.id') call_id,
        json_extract(r.payload_json,'$.request_link.request_id') request_id,
        json_extract(r.payload_json,'$.owner.attempt_id') attempt_id,
        substr(json_extract(c.value,'$.function.name'),1,80) name,
        CASE WHEN json_valid(json_extract(c.value,'$.function.arguments')) THEN json_extract(c.value,'$.function.arguments') ELSE '{}' END args
      FROM records r,json_each(r.payload_json,'$.message.tool_calls') c
      WHERE r.task_id=? AND r.kind='model.response' AND json_extract(r.payload_json,'$.run_id')=?
      ORDER BY r.sequence DESC,position DESC LIMIT 3
    ), paired AS MATERIALIZED (
      SELECT q.*,(SELECT CASE WHEN json_valid(json_extract(s.payload_json,'$.message.content')) THEN json_extract(s.payload_json,'$.message.content') ELSE '{}' END
        FROM records s WHERE s.task_id=? AND s.kind='model.tool_result' AND s.sequence>q.sequence
          AND json_extract(s.payload_json,'$.run_id')=? AND json_extract(s.payload_json,'$.message.tool_call_id')=q.call_id
          AND json_extract(s.payload_json,'$.request_link.request_id') IS q.request_id
          AND (q.request_id IS NOT NULL OR json_extract(s.payload_json,'$.owner.attempt_id') IS q.attempt_id)
        ORDER BY s.sequence LIMIT 1) result
      FROM requests q
    ), details AS MATERIALIZED (
      SELECT p.*,CASE WHEN json_valid(json_extract(args,'$.input_json')) THEN json_extract(args,'$.input_json') ELSE '{}' END input
      FROM paired p
    )
    SELECT id||':'||position id,'tool' type,sequence,position,created_at,name,
      substr(json_extract(args,'$.operation'),1,80) operation,
      substr(json_extract(args,'$.kind'),1,80) target_kind,
      substr(coalesce(json_extract(args,'$.id'),json_extract(args,'$.capability'),json_extract(input,'$.id'),json_extract(result,'$.data.id'),json_extract(result,'$.data.resource.id')),1,120) target_id,
      substr(coalesce(json_extract(result,'$.data.metadata.display_name'),json_extract(result,'$.data.data.display_name'),json_extract(input,'$.display_name')),1,120) label,
      substr(json_extract(result,'$.execution'),1,32) execution,
      substr(json_extract(result,'$.delivery'),1,32) delivery,
      substr(json_extract(result,'$.error.code'),1,80) error,
      CASE WHEN json_extract(result,'$.error.code')='PREVIOUS_TOOL_FAILED' THEN substr(json_extract(result,'$.data.blocked_by.code'),1,80) END blocked_by_error
    FROM details
  `).all(task, run, task, run) as Item[]

  // The local development fixture predates model.response records. Keep its actual host operations visible.
  if (!items.length) {
    items.push(...db.prepare(`
      SELECT id,'tool' type,0 sequence,rowid position,created_at,'write' name,
        substr(coalesce(json_extract(request_json,'$.input.type'),json_extract(request_json,'$.type')),1,80) operation,NULL target_kind,
        substr(coalesce(json_extract(request_json,'$.input.id'),json_extract(request_json,'$.id')),1,120) target_id,NULL label,
        CASE WHEN state='ended' THEN result END execution,NULL delivery,
        substr(json_extract(result_json,'$.code'),1,80) error
      FROM actions WHERE task_id=? AND run_id=? ORDER BY rowid DESC LIMIT 3
    `).all(task, run) as Item[])
  }
  const reply = db.prepare(`SELECT id,sequence,created_at,kind FROM records WHERE task_id=?
    AND json_extract(payload_json,'$.run_id')=? AND (
      kind IN ('conversation.reply','chapter.route.clarification','conversation.delivery')
      OR (kind IN ('message.assistant','message.assistant.partial') AND json_type(payload_json,'$.routing_operation_id') IS NULL AND json_type(payload_json,'$.owner') IS NULL)
      OR (kind='runner.answer' AND json_extract(payload_json,'$.purpose')='final_answer')
    ) ORDER BY sequence DESC LIMIT 1`).get(task, run) as { id: string; sequence: number; created_at: string; kind: string } | undefined
  if (reply) items.push({ id: reply.id, sequence: reply.sequence, created_at: reply.created_at, position: 0, type: 'reply', name: 'reply', operation: null, target_kind: null, target_id: null, label: null, execution: reply.kind === 'message.assistant.partial' ? 'partial' : 'success', delivery: null, error: null })
  const recent = items.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.sequence - b.sequence || a.position - b.position).slice(-3)
  const text = request?.text
  return {
    request: text ? (Array.from(text).length > 120 ? Array.from(text).slice(0, 120).join('') + '…' : text) : null,
    items: recent.map(({ sequence, position, created_at, blocked_by_error, ...item }) => ({ ...item, ...(/^[A-Z0-9_]{1,80}$/.test(blocked_by_error ?? '') && blocked_by_error ? { blocked_by_error } : {}) }))
  }
}

import type Database from 'better-sqlite3'
import { citationProjection } from '../../shared/learning-presentation'
import type { MessageRequestState, ReplyVersion, SourceRef, TaskMessage, TaskMessagePage, TaskMessageText } from '../../shared/types'
import { ContractError } from '../../shared/validation'
import { confirmedHarnessAnswerSql, conversationBoundary, retainedHistory, type ConversationBinding, type ConversationResult } from './conversation'
import { harnessRunProjection } from '../harness/projection'
import { matchedReplyFrom } from '../learning/clarifications'
import { currentLearningRunSql, learningIdentity, learningPageReceiptBindingSql } from '../learning/harness-identity'
import { materialMessageSql } from '../learning/material-publication'
import { materialRemoved } from '../materials/removals'
import { learningFormFeedback } from '../learning/practice'

interface Cursors { read(binding: string, cursor: string): unknown; write(binding: string, value: unknown): string }
export interface BoundConversationDependency { message_id: string; request_id: string; result_id: string }
const pageBytes = 48 * 1024, pageItems = 24, previewBytes = 1024, chunkBytes = 8192
const payload = `CASE WHEN json_valid(r.payload_json) THEN r.payload_json ELSE '{}' END`
const field = (key: string) => `json_extract(${payload},'$.${key}')`
const text = `CAST(CASE r.kind WHEN 'model.response' THEN ${field('message.content')} ELSE ${field('text')} END AS BLOB)`
const user = "r.kind='message.user'"
const threadMatch = `COALESCE(CASE WHEN ${user} THEN ${field('agent_thread')} ELSE
  (SELECT json_extract(origin.payload_json,'$.agent_thread') FROM records origin
    WHERE origin.task_id=r.task_id AND origin.id=${field('reply_to')}) END,'default')=@thread`

export function activeThread(db: Database.Database, task: string, through = Number.MAX_SAFE_INTEGER): string {
  return db.prepare(`SELECT json_extract(payload_json,'$.thread') FROM records WHERE task_id=?
    AND kind='conversation.thread' AND sequence<=? ORDER BY sequence DESC LIMIT 1`).pluck().get(task, through) as string ?? 'default'
}

export function agentThreads(db: Database.Database, task: string) {
  const events = db.prepare(`SELECT kind,created_at,${field('thread')} id,${field('title')} title FROM records r
    WHERE task_id=? AND (kind IN ('conversation.renamed','conversation.deleted') OR
    (kind='conversation.thread' AND ${field('created')}=1)) ORDER BY sequence`).all(task) as
    {kind:string;created_at:string;id:string;title:string|null}[]
  const threads = new Map<string, {id:string;title:string|null;ordinal:number;updated:string}>()
  let ordinal = 1
  threads.set('default', {id:'default', title:null, ordinal, updated:''})
  for (const event of events) {
    const item = threads.get(event.id)
    if (event.kind === 'conversation.deleted') threads.delete(event.id)
    else if (event.kind === 'conversation.thread') threads.set(event.id, {id:event.id, title:null, ordinal:++ordinal, updated:event.created_at})
    else if (item) item.title = event.title
  }
  const messages = db.prepare(`WITH inputs AS (SELECT COALESCE(${field('agent_thread')},'default') thread,
    substr(trim(${field('text')}),1,80) title,sequence,created_at FROM records r WHERE task_id=? AND ${user} AND ${retainedHistory})
    SELECT DISTINCT thread,first_value(title) OVER (PARTITION BY thread ORDER BY title='',sequence) title,
      max(created_at) OVER (PARTITION BY thread) updated FROM inputs`).all(task) as {thread:string;title:string;updated:string}[]
  for (const row of messages) {
    const item = threads.get(row.thread)
    if (!item) continue
    item.title ??= row.title || null
    item.updated = row.updated
  }
  return [...threads.values()].sort((left,right) => right.updated.localeCompare(left.updated) || right.ordinal - left.ordinal)
}

export function threadMessageIds(db: Database.Database, task: string, thread: string) {
  return db.prepare(`SELECT r.id FROM records r WHERE r.task_id=@task AND r.kind IN
    ('message.user','harness.answer','conversation.delivery','message.assistant.partial') AND ${threadMatch} AND ${retainedHistory}`)
    .pluck().all({task,thread}) as string[]
}
const hasMessage = `(NOT (${user}) OR length(${text})>0)`
const materialDocument = `CASE WHEN r.kind='harness.answer' AND ${field('delivery')}='learning-material' THEN ${field('fragment_id')} END`
const visibleUser = `(${user} AND json_type(${payload},'$.text')='text' AND ((${field('request_id')} IS NULL AND ${field('run_id')} IS NULL)
  OR EXISTS (SELECT 1 FROM harness_runs h WHERE h.task_id=r.task_id AND h.request_id=${field('request_id')}
    AND h.input_record_id=r.id AND ${currentLearningRunSql('h')})
  OR EXISTS (SELECT 1 FROM requests q WHERE q.task_id=r.task_id AND q.id=${field('request_id')}
    AND json_extract(q.input_json,'$.user_record_id')=r.id AND json_type(q.input_json,'$.clarification_event_key')='text'
    AND EXISTS (SELECT 1 ${matchedReplyFrom('q')}))))`
const visiblePageDelivery = `(r.kind='conversation.delivery' AND json_type(${payload},'$.text')='text' AND EXISTS (
  SELECT 1 FROM view_history page JOIN harness_delivery_receipts receipt ON ${learningPageReceiptBindingSql('receipt', 'page')}
  JOIN harness_runs owner ON owner.id=receipt.run_id AND owner.task_id=page.task_id AND ${currentLearningRunSql('owner')}
  WHERE page.task_id=r.task_id AND page.id=${field('learning_page.history_id')} AND page.view_revision=${field('learning_page.revision')}
    AND owner.request_id=${field('request_id')} AND owner.input_record_id=${field('reply_to')}))`
const visibleAnswer = `(${confirmedHarnessAnswerSql('r')} AND ${materialMessageSql('r')})`
export const currentConversationMessage = `((${visibleUser} OR ${visibleAnswer} OR ${visiblePageDelivery}) AND ${retainedHistory})`
const visible = currentConversationMessage
const interrupted = `(r.kind='message.assistant.partial' AND ${field('delivery')}='learning-sidebar' AND EXISTS (
  SELECT 1 FROM harness_runs h WHERE h.task_id=r.task_id AND h.id=${field('run_id')} AND h.request_id=${field('request_id')}
  AND h.input_record_id=${field('reply_to')} AND h.state IN ('failed','cancelled','partial') AND ${currentLearningRunSql('h')}))`
const readable = `(${visible} OR (${interrupted} AND ${retainedHistory}))`
const versionAnswer = `(((${visibleAnswer} AND ${field('delivery')}='learning-sidebar') OR ${interrupted}) AND ${retainedHistory})`

export function clearableHistory(db: Database.Database) {
  const rows = db.prepare(`SELECT r.task_id,r.id,r.kind,${field('reply_to')} parent,${field('delivery')} delivery,
    ${field('version_group')} version_group,${field('reference_message_id')} reference,
    (${field('fragment_id')} IS NOT NULL OR ${field('sources')} IS NOT NULL OR ${field('content_sources')} IS NOT NULL OR ${field('published_pages')} IS NOT NULL
      OR r.id IN (SELECT json_extract(source,'$.message_id') FROM study_card_drafts WHERE json_type(source,'$.message_id')='text')) protected
    FROM records r WHERE ${readable} ORDER BY r.task_id,r.sequence`).all() as {
      task_id:string;id:string;kind:string;parent:string|null;delivery:string|null;protected:number;version_group:string|null;reference:string|null
    }[]
  const answers = new Map(rows.filter(row=>row.parent).map(row=>[row.id,row.parent!]))
  const parents = new Set<string>(), retained = new Set<string>(), dependencies = new Map<string,string[]>()
  for (const row of rows) {
    const parent=row.parent ?? row.id
    if (row.delivery==='learning-sidebar' && row.parent) parents.add(parent)
    if (row.protected || row.kind!=='message.user' && row.delivery!=='learning-sidebar') retained.add(parent)
    if (row.reference) retained.add(answers.get(row.reference) ?? row.reference)
    const root=row.version_group && answers.get(row.version_group)
    if (root) {
      dependencies.set(root,[...dependencies.get(root) ?? [],parent])
      dependencies.set(parent,[...dependencies.get(parent) ?? [],root])
    }
  }
  for (const parent of retained) for (const member of dependencies.get(parent) ?? []) retained.add(member)
  const messages = new Map<string,string[]>()
  for (const row of rows) {
    if (!parents.has(row.parent ?? row.id) || retained.has(row.parent ?? row.id)) continue
    const group = messages.get(row.task_id) ?? []
    group.push(row.id); messages.set(row.task_id,group)
  }
  const count = [...messages.values()].reduce((total,group) => total+group.length,0)
  return {messages,counts:{tasks:messages.size,messages:count},retained_dependencies:rows.length-count}
}

export function currentConversationRecordSql(record: string): string {
  return `(${record}.kind NOT LIKE 'message.%' AND ${record}.kind NOT IN (
    'harness.answer','conversation.reply','conversation.delivery','chapter.route.clarification','model.response',
    'runner.answer','runner.input.received','runner.input.clarification') OR EXISTS (
    SELECT 1 FROM records r WHERE r.id=${record}.id AND r.task_id=${record}.task_id AND ${currentConversationMessage}))`
}
const run = `CASE WHEN r.kind IN ('harness.answer','message.assistant.partial') THEN ${field('run_id')} ELSE (SELECT id FROM runs WHERE task_id=r.task_id AND id=${field('run_id')}) END`
const request = `COALESCE(${field('request_id')},${field('runner_input.request_id')},(SELECT request_id FROM runs WHERE task_id=r.task_id AND id=${run}))`
const originalInput = `(SELECT i.record_id FROM runner_inputs i JOIN runner_content_plans g
  ON g.task_id=i.task_id AND g.input_event_id=i.input_event_id WHERE i.task_id=r.task_id
  AND i.input_event_id=${field('input_event_id')} AND g.request_id=${request} AND g.intent_revision=${field('intent_revision')})`
const chapterInput = `(SELECT COALESCE(json_extract(origin.payload_json,'$.source_record_id'),origin.id)
  FROM runner_chapter_updates u JOIN records origin ON origin.task_id=u.task_id AND origin.id=json_extract(u.payload_json,'$.record_id')
  WHERE u.task_id=r.task_id AND u.update_id=${field('update_id')} AND u.input_event_id=${field('input_event_id')})`
const queuedInput = `(SELECT json_extract(q.input_json,'$.user_record_id') FROM requests q WHERE q.task_id=r.task_id AND q.id=${request})`
// Chapter Runs retain the request of the published content. Their initiating
// message comes from the specific update, not from that earlier request.
export function runMessage(runAlias: string): string {
  return `COALESCE((SELECT json_extract(rr.payload_json,'$.message_id') FROM runner_runs rr WHERE rr.task_id=${runAlias}.task_id AND rr.run_id=${runAlias}.id),
    (SELECT COALESCE(json_extract(origin.payload_json,'$.source_record_id'),origin.id)
    FROM runner_chapter_updates u JOIN records origin ON origin.task_id=u.task_id AND origin.id=json_extract(u.payload_json,'$.record_id')
    WHERE u.task_id=${runAlias}.task_id AND u.update_id=${runAlias}.chapter_update_id),
    (SELECT COALESCE(json_extract(q.input_json,'$.user_record_id'),
      (SELECT r.id FROM records r WHERE r.task_id=q.task_id AND r.kind='message.user' AND json_extract(r.payload_json,'$.request_id')=q.id ORDER BY r.sequence LIMIT 1))
      FROM requests q WHERE q.task_id=${runAlias}.task_id AND q.id=${runAlias}.request_id))`
}

const replyTo = `CASE WHEN NOT (${user}) THEN (SELECT origin.id FROM records origin
  WHERE origin.task_id=r.task_id AND origin.sequence<r.sequence AND origin.kind IN ('message.user','runner.input.received')
  AND origin.id=CASE WHEN r.kind='runner.answer' THEN COALESCE(${chapterInput},${originalInput})
  ELSE COALESCE(${field('reply_to')},${queuedInput},(SELECT CASE WHEN count(*)=1 THEN min(u.id) END FROM records u
    WHERE u.task_id=r.task_id AND u.sequence<r.sequence AND u.kind='message.user' AND json_extract(u.payload_json,'$.run_id')=${run})) END) END`
const referencedMessage = `(SELECT origin.id FROM records origin WHERE (r.kind='conversation.reply' OR r.kind='message.user')
  AND origin.task_id=r.task_id AND origin.sequence<r.sequence AND origin.id=CASE WHEN r.kind='message.user' THEN COALESCE(${field('clarification_id')},${field('reference_message_id')}) ELSE ${field('reference_message_id')} END
  AND EXISTS (SELECT 1 FROM records r WHERE r.id=origin.id AND ${visible}))`
const fail = (code: string, message: string): never => { throw new ContractError(code, message) }
const sequence = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

// An incomplete UTF-8 suffix belongs to the next chunk. SQLite returns bytes,
// so neither embedded nulls nor supplementary characters can change offsets.
function decode(bytes: Buffer, more: boolean): { text: string; size: number } {
  let size = bytes.length
  if (more) {
    let i = size - 1
    while (i >= 0 && (bytes[i]! & 0xc0) === 0x80) i--
    const first = bytes[i]!, width = first < 0x80 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4
    if (size - i < width) size = i
  }
  return { text: bytes.toString('utf8', 0, size), size }
}

function lastSequence(db: Database.Database, task: string): number {
  const row = db.prepare("SELECT next_sequence-1 AS through FROM tasks WHERE id=? AND state!='deleting'").get(task) as { through: number } | undefined
  return row?.through ?? fail('NOT_FOUND', 'Task is unavailable')
}

export function latestConversationMessages(db: Database.Database, task: string) {
  const thread = activeThread(db, task)
  const latest = (condition: string) => db.prepare(`SELECT id,kind,created_at FROM records r WHERE task_id=@task
    AND ${condition} AND ${threadMatch} ORDER BY sequence DESC LIMIT 1`).get({task,thread}) ?? null
  return { request: latest(visibleUser), reply: latest(visibleAnswer) }
}

export function conversationReference(db: Database.Database, task: string, id: string, through: number) {
  return db.prepare(`SELECT r.id,r.kind,${request} AS request_id FROM records r
    WHERE r.task_id=@task AND r.id=@id AND r.sequence<=@through AND ${visible}`).get({ task, id, through }) as
    { id: string; kind: string; request_id: string | null } | undefined
}

export function learningSourceReference(db: Database.Database, task: string, message: string, key: string): SourceRef {
  const row = db.prepare(`SELECT sources.value AS ref FROM records r, json_each(${payload}, '$.sources') sources
    WHERE r.task_id=@task AND r.id=@message AND r.kind='harness.answer' AND ${visible} AND json_extract(sources.value,'$.key')=@key`).get({ task, message, key, through: lastSequence(db, task) }) as { ref: string } | undefined
  if (!row) return fail('LEARNING_SOURCE_UNAVAILABLE', 'No source is bound to this message and key.')
  return JSON.parse(row.ref) as SourceRef
}

const liveHistory = `${threadMatch} AND EXISTS (SELECT 1 FROM tasks k WHERE k.id=r.task_id AND k.state='active') AND NOT EXISTS (
  SELECT 1 FROM json_each(${payload},'$.sources') s WHERE json_extract(s.value,'$.task_id') IS NOT r.task_id OR NOT EXISTS (
    SELECT 1 FROM task_resources t JOIN resources m ON m.id=t.resource_id WHERE t.task_id=r.task_id
    AND m.id=json_extract(s.value,'$.resource_id') AND m.sha256=json_extract(s.value,'$.version')
    AND NOT ${materialRemoved('t.task_id', 'm.id')}) OR (json_type(s.value,'$.pdf') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM task_resources t JOIN resources m ON m.id=t.resource_id WHERE t.task_id=r.task_id
    AND m.id=json_extract(s.value,'$.pdf.derived_resource_id') AND m.sha256=json_extract(s.value,'$.pdf.derived_version')
    AND NOT ${materialRemoved('t.task_id', 'm.id')})))`

const historyMetadata = `r.id AS message_id,r.sequence,r.kind,CASE WHEN ${user} THEN 'user' ELSE 'assistant' END AS role,
  ${request} AS request_id,${replyTo} AS reply_to`
type HistoryIdentity = { message_id: string; sequence: number; kind: string; role: 'user' | 'assistant'; request_id: string | null; reply_to: string | null }

export function authorizedHistoryIdentity(db: Database.Database, task: string, through: number, message: string) {
  return db.prepare(`SELECT ${historyMetadata} FROM records r
    WHERE r.task_id=@task AND r.id=@message AND r.sequence<=@through AND ${visible} AND ${liveHistory}`)
    .get({ task, through, message, thread: activeThread(db, task, through) }) as HistoryIdentity | undefined
}

export function captureHarnessConversation(db: Database.Database, task: string, reference?: string): ConversationBinding {
  const through_sequence = conversationBoundary(db, task)
  const selected = reference === undefined ? undefined : authorizedHistoryIdentity(db, task, through_sequence, reference)
  if (reference !== undefined && !selected) return fail('CONVERSATION_REFERENCE_INVALID', 'Select an available message in this task.')
  return { version: 1, through_sequence, reply_to_request_id: selected?.request_id ?? null,
    ...(selected ? { reference: { message_id: selected.message_id, request_id: selected.request_id } } : {}) }
}

export function replyVersions(db: Database.Database, task: string, through = Number.MAX_SAFE_INTEGER, boundary?: { through:number; predecessors:string[] }) {
  const rows = db.prepare(`SELECT r.id,r.sequence,r.kind,${field('reply_to')} AS input,${field('version_group')} AS root,
    ${field('parent_version_id')} AS parent,${field('version_id')} AS choice FROM records r
    WHERE r.task_id=@task AND r.sequence<=@through AND r.kind IN ('harness.answer','message.assistant.partial','conversation.selected')
    ${boundary ? `AND (r.sequence<=@admitted OR ${field('request_id')} IN (SELECT value FROM json_each(@predecessors)))` : ''}
    AND (r.kind='conversation.selected' OR ${versionAnswer}) ORDER BY r.sequence`).all({ task, through,
      ...(boundary ? {admitted:boundary.through,predecessors:JSON.stringify(boundary.predecessors)} : {}) }) as
    { id: string; sequence: number; kind: string; input: string; root?: string; parent?: string; choice?: string }[]
  const groups = new Map<string, typeof rows>(), selected = new Map<string, string>()
  const hidden = new Set<string>(), versions = new Map<string, ReplyVersion>()
  for (const row of rows) {
    const root = row.root ?? row.id
    if (row.choice) { selected.set(root, row.choice); continue }
    if (!row.root) groups.set(root, [])
    else hidden.add(row.input)
    groups.get(root)?.push(row)
    selected.set(root, row.id)
  }
  for (const [root, group] of groups) group.forEach((row, index) => {
    const choice = selected.get(root)!
    if (row.id !== choice) hidden.add(row.id)
    versions.set(row.id, { group_id: root, version_id: row.id, selected_version_id: choice, ordinal: index + 1,
      version_count: group.length, question_id: group[0]!.input, group_sequence: group[0]!.sequence,
      ...(row.parent ? { parent_version_id: row.parent } : {}), ...(index ? { previous_version_id: group[index-1]!.id } : {}),
      ...(group[index+1] ? { next_version_id: group[index+1]!.id } : {}) })
  })
  return { versions, hidden: JSON.stringify([...hidden]) }
}

export function versionBase(db: Database.Database, task: string, question: string, base: string, continuing: boolean, through: number) {
  const version = replyVersions(db, task, through).versions.get(base)
  if (!version || version.question_id !== question || version.selected_version_id !== base) return fail('CONVERSATION_REFERENCE_INVALID', '回答版本已改变。')
  const row = db.prepare(`SELECT r.kind,${field('text')} AS body,json_extract(origin.payload_json,'$.text') AS question,
    json_extract(origin.payload_json,'$.learning_workspace') AS workspace,
    json_extract(origin.payload_json,'$.reference_message_id') AS reference FROM records r JOIN records origin ON origin.task_id=r.task_id AND origin.id=@question
    WHERE r.task_id=@task AND r.id=@base AND ${liveHistory} AND origin.kind='message.user' AND ${versionAnswer}
    AND NOT EXISTS (SELECT 1 FROM requests q WHERE q.task_id=@task AND q.id=json_extract(origin.payload_json,'$.request_id') AND
      (json_extract(q.input_json,'$.learning_feedback') IS NOT NULL OR json_extract(q.input_json,'$.learning_guidance') IS NOT NULL))`)
    .get({ task, base, question, thread: activeThread(db, task, through) }) as { kind: string; body: string; question: string; reference?: string; workspace?: string } | undefined
  if (!row || continuing !== (row.kind === 'message.assistant.partial') || typeof row.question !== 'string') return fail('CONVERSATION_REFERENCE_INVALID', '原问题或回答不可用。')
  const workspace = JSON.parse(row.workspace ?? '{}') as { practice?: import('../../shared/learning-practice').PracticeReference[]; notes?: import('../../shared/annotations').NoteReference[]; skill?: { name: string; instructions: string }; focus?: import('../../shared/learning-presentation').LearningMaterialFocus; current_material?: import('../../shared/learning-presentation').LearningFragmentRef }
  return { ...row, workspace: workspace as typeof workspace & { skill_refs?: import('../../shared/skill-package').SkillRef[] }, group: version.group_id }
}

export function conversationHistoryIndex(db: Database.Database, task: string, through: number) {
  // Deliberately project identities only. The visibility predicates still inspect source metadata.
  const items = db.prepare(`SELECT ${historyMetadata} FROM records r WHERE r.task_id=@task AND r.sequence<=@through
    AND r.id NOT IN (SELECT value FROM json_each(@hidden)) AND ${hasMessage} AND ${visible} AND ${liveHistory} ORDER BY r.sequence DESC LIMIT 5`).all({ task, through, thread: activeThread(db, task, through), hidden: replyVersions(db, task, through).hidden }) as HistoryIdentity[]
  return { through_sequence: through, items }
}

const threadContent = `r.kind IN ('message.user','harness.answer','conversation.delivery')
      AND json_type(q.input_json,'$.learning_feedback') IS NULL AND json_type(q.input_json,'$.learning_preparation') IS NULL
      AND json_type(q.input_json,'$.learning_guidance') IS NULL AND ${visible} AND ${liveHistory}
      AND NOT EXISTS (SELECT 1 FROM json_each(${payload},'$.sources') source JOIN library_items item
        ON item.resource_id=json_extract(source.value,'$.resource_id') WHERE NOT EXISTS (
        SELECT 1 FROM library_bindings link WHERE link.task_id=r.task_id AND link.resource_id=item.resource_id AND link.active=1))`

export function threadQuote(db: Database.Database, task: string, thread: string, through: number, target: NonNullable<ConversationBinding['reference']>) {
  return db.prepare(`SELECT r.id message_id, CASE WHEN ${user} THEN 'user' ELSE 'assistant' END role, ${field('text')} text
    FROM records r JOIN requests q ON q.task_id=r.task_id AND q.id=${field('request_id')}
    WHERE r.task_id=@task AND r.sequence<=@through AND r.id=@message AND q.id=@request AND ${threadContent}
      AND coalesce(${field('delivery')},'')!='learning-coordination'`)
    .get({task,thread,through,message:target.message_id,request:target.request_id}) as {message_id:string;role:'user'|'assistant';text:string} | undefined
}

export function threadTimeline(db: Database.Database, task: string, thread: string, through: number, predecessors: string[], cutoff: number, parent?: string) {
  const rows = db.prepare(`SELECT r.id,r.sequence,r.kind,${field('text')} body,${field('reply_to')} origin,
    ${field('request_id')} request,${field('clarification_id')} clarification,${field('reply_intent.kind')} intent,
    ${field('reply_intent.parent_message_id')} parent,${field('delivery')} delivery,${field('version_group')} version_group,h.state
    FROM records r JOIN requests q ON q.task_id=r.task_id AND q.id=${field('request_id')}
    LEFT JOIN harness_runs h ON h.task_id=q.task_id AND h.request_id=q.id
    WHERE r.task_id=@task AND r.sequence<=@cutoff AND ${threadContent}
      AND (r.sequence<=@through OR (r.kind!='message.user' AND q.id IN (SELECT value FROM json_each(@predecessors))))
    ORDER BY r.sequence`).all({task,thread,through,cutoff,predecessors:JSON.stringify(predecessors)}) as {
      id:string; sequence:number; kind:string; body:string; origin:string|null; request:string; clarification:string|null;
      intent:string|null; parent:string|null; delivery:string|null; state:string|null; version_group:string|null
    }[]
  const {versions, hidden} = replyVersions(db, task, cutoff, {through,predecessors})
  const excluded = new Set<string>(JSON.parse(hidden))
  type Turn = { input:string; request:string; state:string|null; messages:typeof rows }
  const owners = new Map<string, Turn>()
  const previous = new Map<string, Turn | undefined>()
  let head: Turn | undefined
  for (const row of rows) {
    if (excluded.has(row.id) || row.delivery === 'learning-coordination') continue
    let turn: Turn | undefined
    if (row.kind === 'message.user' && !row.clarification) {
      if (row.intent && row.intent !== 'edit_resend') continue
      turn = { input:row.id, request:row.request, state:row.state, messages:[] }
      previous.set(row.id, row.intent === 'edit_resend' && row.parent ? previous.get(row.parent) : head)
      head = turn
    } else {
      const version = versions.get(row.id)
      turn = owners.get(row.clarification ?? version?.question_id ?? row.origin ?? '')
      if (!turn || row.version_group && !version) continue
    }
    turn.messages.push(row)
    owners.set(row.id, turn)
  }
  if (parent) {
    if (!previous.has(parent)) return fail('CONVERSATION_REFERENCE_INVALID', '原消息已不可用，请重新选择。')
    head = previous.get(parent)
  }
  const turns: Turn[] = []
  for (; head; head = previous.get(head.input)) turns.push(head)
  return turns.reverse()
}

export function recentConversationTurns(db: Database.Database, task: string, through: number, before = Number.MAX_SAFE_INTEGER) {
  const thread = activeThread(db, task, through)
  const { hidden, versions } = replyVersions(db, task, through)
  const inputs = db.prepare(`SELECT r.id AS message_id,r.sequence,length(${text}) AS bytes FROM records r
    WHERE r.task_id=@task AND r.sequence<=@through AND r.sequence<@before AND (${user}) AND ${visible} AND ${liveHistory}
    AND r.id NOT IN (SELECT value FROM json_each(@hidden)) ORDER BY r.sequence DESC LIMIT 2`).all({ task, through, before, hidden, thread }) as { message_id: string; sequence: number; bytes: number }[]
  if (!inputs.length) return { items: [], next_before: null }
  const [first] = inputs
  const reply = db.prepare(`SELECT r.id FROM records r WHERE r.task_id=@task AND r.sequence<=@through AND NOT (${user})
    AND ${visible} AND ${liveHistory} AND ${replyTo}=@message AND COALESCE(${field('delivery')},'') NOT IN ('learning-clarification','learning-coordination')
    ORDER BY r.sequence DESC LIMIT 1`).pluck().get({ task, through, thread, message: first!.message_id }) as string | undefined
  const chosen = reply ? versions.get(reply)?.selected_version_id ?? reply : [...versions.values()].find(version => version.question_id === first!.message_id)?.selected_version_id
  return { items: [...(first!.bytes ? [first!.message_id] : []), ...(chosen && authorizedHistoryIdentity(db, task, through, chosen) ? [chosen] : [])], next_before: inputs.length > 1 ? first!.sequence : null }
}

export type HistorySelection = { message_id?: string; query?: string; offset?: number }
export function readLearningHistory(db: Database.Database, task: string, through: number, input: HistorySelection, current?: { before?: number; allowed?: string[] }) {
  const { message_id, query, offset = 0 } = input
  const anchor = Math.min(lastSequence(db, task), through)
  const thread = activeThread(db, task, anchor)
  if (!message_id) {
    if (!current && !query?.trim()) return fail('LEARNING_HISTORY_QUERY', 'Search for a non-blank term from the prior conversation.')
    const items = db.prepare(`SELECT r.id AS message_id,r.sequence,CASE WHEN ${user} THEN 'user' ELSE 'assistant' END role,
      substr(CAST(${text} AS TEXT),1,180) excerpt FROM records r
      WHERE r.task_id=@task AND r.sequence<=@through AND r.sequence<@before AND ${hasMessage} AND ${visible} AND ${current ? liveHistory : threadMatch}
      ${current?.allowed ? 'AND r.id IN (SELECT value FROM json_each(@allowed))' : ''}
      AND (@query='' OR instr(lower(CAST(${text} AS TEXT)),lower(@query))>0)
      ORDER BY r.sequence DESC LIMIT 6 OFFSET @offset`).all({ task, thread, through: anchor, before: current?.before ?? Number.MAX_SAFE_INTEGER, query: query ?? '', offset,
        ...(current?.allowed ? {allowed:JSON.stringify(current.allowed)} : {}) }) as { sequence: number; message_id: string; role: string; excerpt: string }[]
    return { items: items.slice(0, 5).map(({ sequence: _sequence, ...item }) => item), next_offset: items.length > 5 ? offset + 5 : null,
      ...(current ? { next_before: items.length > 5 ? items[4]!.sequence : null } : {}) }
  }
  const row = db.prepare(`SELECT substr(${text},@offset+1,2048) part,length(${text}) bytes,CASE WHEN ${user} THEN 'user' ELSE 'assistant' END role,
    (SELECT json_group_array(json_object('source_key',json_extract(s.value,'$.key'),'resource_id',json_extract(s.value,'$.resource_id'),'page',json_extract(s.value,'$.pdf.page')))
     FROM json_each(${payload},'$.sources') s JOIN task_resources t ON t.task_id=@task AND t.resource_id=json_extract(s.value,'$.resource_id')
     JOIN resources m ON m.id=t.resource_id AND m.sha256=json_extract(s.value,'$.version')
     WHERE json_extract(s.value,'$.task_id')=@task AND NOT ${materialRemoved('t.task_id','t.resource_id')}) sources
    FROM records r WHERE r.task_id=@task AND r.id=@message_id AND r.sequence<=@through AND ${visible} AND ${current ? liveHistory : threadMatch}`).get({ task, thread, through: anchor, message_id, offset }) as { part: Buffer | null; bytes: number; role: string; sources: string } | undefined
  if (!row || offset > row.bytes || offset > 0 && row.part?.[0] !== undefined && (row.part[0] & 0xc0) === 0x80) return fail('LEARNING_HISTORY_UNAVAILABLE', 'Use a prior message and its returned continuation offset.')
  const bytes = row.part ?? Buffer.alloc(0), part = decode(bytes, offset + bytes.length < row.bytes), next = offset + part.size
  return { message_id, role: row.role, text: part.text, sources: JSON.parse(row.sources), next_offset: next < row.bytes ? next : null }
}

// A chapter update keeps the published content's request ID on its Run.
// A clarification can share that Run, whose reply still belongs to the original message.
function dependencyChapterRun(db: Database.Database, task: string, id: string, requestId: string) {
  return db.prepare(`SELECT c.id,c.state,${runMessage('c')} AS message_id,u.state AS chapter_state FROM requests q
    JOIN runs c ON c.task_id=q.task_id AND c.id=json_extract(q.input_json,'$.chapter_run_id') AND c.chapter_update_id IS NOT NULL
    JOIN runner_chapter_updates u ON u.task_id=c.task_id AND u.update_id=c.chapter_update_id
    LEFT JOIN requests original ON original.task_id=q.task_id AND original.id=json_extract(q.input_json,'$.clarifies_request_id')
      AND json_extract(original.input_json,'$.chapter_run_id')=c.id
    WHERE q.task_id=@task AND q.id=@requestId AND json_extract(q.input_json,'$.user_record_id')=@id
      AND ${runMessage('c')}=COALESCE(json_extract(original.input_json,'$.user_record_id'),@id)`)
    .get({ task, id, requestId }) as { id: string; state: string; message_id: string; chapter_state: string } | undefined
}

export function conversationDependencyRunning(db: Database.Database, task: string, id: string, requestId: string): boolean {
  const chapter = dependencyChapterRun(db, task, id, requestId)
  if (chapter) return ['running', 'waiting'].includes(chapter.state) || chapter.chapter_state === 'unknown'
  const plan = conversationContentPlan(db, task, id)
  if (plan) return !!db.prepare(`SELECT 1 FROM runner_runs n JOIN runs c ON c.id=n.run_id AND c.task_id=n.task_id
    WHERE n.task_id=@task AND n.request_id=@request AND n.intent_revision=@revision AND n.purpose='production'
      AND c.chapter_update_id IS NULL AND c.commit_valid=1 AND c.state IN ('running','waiting')
    UNION ALL
    SELECT 1 FROM runner_current_content_plans h JOIN runner_inputs i ON i.task_id=h.task_id AND i.input_event_id=h.input_event_id
    JOIN requests q ON q.task_id=i.task_id AND json_extract(q.input_json,'$.user_record_id')=i.record_id
    WHERE h.task_id=@task AND h.request_id=@request AND h.intent_revision=@revision AND i.kind='correction'
      AND json_extract(h.payload_json,'$.state')='active'
      AND q.state IN ('queued','confirmation_required') AND json_extract(q.input_json,'$.correction_pending')=1
      AND NOT EXISTS (SELECT 1 FROM runner_content_removals d WHERE d.task_id=h.task_id AND d.request_id=h.request_id AND d.intent_revision=h.intent_revision)
      AND NOT EXISTS (SELECT 1 FROM runner_runs n WHERE n.task_id=h.task_id AND n.request_id=h.request_id AND n.intent_revision=h.intent_revision AND n.purpose='production')
    LIMIT 1`).get({ task, request: plan.request_id, revision: plan.intent_revision })
  return !!db.prepare("SELECT 1 FROM runs WHERE task_id=? AND request_id=? AND state IN ('running','waiting')").get(task, requestId)
}

type PublishedView = { id: string; view_id: string; view_revision: number; bundle_resource_id: string }
const historyTarget = ({ id, view_id, view_revision, bundle_resource_id }: PublishedView) => ({
  view_id,
  history: { kind: 'view_history' as const, id, selection: { revision: view_revision } },
  content: { kind: 'resource' as const, id: bundle_resource_id, selection: { view: 'object' as const } }
})

export function conversationDependencyResult(db: Database.Database, task: string, id: string, requestId: string, resultId?: string): ConversationResult | null {
  const through = lastSequence(db, task)
  const chapter = dependencyChapterRun(db, task, id, requestId)
  const plan = !chapter && conversationContentPlan(db, task, id)
  if (plan) {
    // A manifest reports gaps per target, including unsealed inventories and
    // artifacts missing from this Surface version. Other targets may still be incomplete.
    const matchesTarget = (alias: string) => `json_extract(${alias}.value,'$.task_id')=@task
      AND json_extract(${alias}.value,'$.request_id')=@request AND json_extract(${alias}.value,'$.intent_revision')=@revision`
    const binding = { task, id, request: plan.request_id, revision: plan.intent_revision, resultId: resultId ?? null }
    const row = db.prepare(`SELECT r.id,r.sequence,p.operation_id,json_extract(p.result_json,'$.surface_revision') AS surface_revision,
      json_extract(p.result_json,'$.surface_history_id') AS surface_history_id,
      f.manifest_id
      FROM records r JOIN runner_publications p ON p.task_id=r.task_id AND p.action_id=${field('action_id')} AND p.state='published'
      JOIN runner_manifests f ON f.task_id=p.task_id AND f.operation_id=p.operation_id AND f.manifest_id=json_extract(p.result_json,'$.manifest_id')
      WHERE r.task_id=@task AND r.kind='conversation.delivery' AND ${field('reply_to')}=@id AND ${field('request_id')}=@request
        AND (@resultId IS NULL OR r.id=@resultId)
        AND EXISTS (SELECT 1 FROM json_each(f.payload_json,'$.targets') t WHERE ${matchesTarget('t')})
        AND EXISTS (SELECT 1 FROM json_each(f.payload_json,'$.contributions') c WHERE ${matchesTarget('c')})
        AND NOT EXISTS (SELECT 1 FROM json_each(f.payload_json,'$.unresolved') u WHERE ${matchesTarget('u')})
      ORDER BY r.sequence LIMIT 1`).get(binding) as
      { id: string; sequence: number; operation_id: string; surface_revision: number; surface_history_id: string; manifest_id: string } | undefined
    if (!row) return null
    const views = db.prepare(`SELECT DISTINCT h.id,h.view_id,h.view_revision,h.bundle_resource_id
      FROM runner_manifests f JOIN json_each(f.payload_json,'$.contributions') c
      JOIN view_history h ON h.task_id=f.task_id AND h.view_id=json_extract(c.value,'$.view_id')
        AND h.view_revision=json_extract(c.value,'$.view_revision') AND h.bundle_resource_id=json_extract(c.value,'$.published_bundle_resource_id')
      WHERE f.task_id=@task AND f.manifest_id=@manifest AND f.operation_id=@operation AND ${matchesTarget('c')}
      ORDER BY h.view_id,h.view_revision`).all({ ...binding, manifest: row.manifest_id, operation: row.operation_id }) as PublishedView[]
    return views.length ? { id: row.id, sequence: row.sequence, kind: 'conversation.delivery', text: '内容已发布。', publication: { operation_id: row.operation_id, surface_revision: row.surface_revision, surface_history_id: row.surface_history_id, manifest_id: row.manifest_id }, views: views.map(historyTarget) } : null
  }
  const row = db.prepare(`SELECT r.id,r.sequence,r.kind,${field('operation_id')} AS operation_id,COALESCE(substr(${text},1,${previewBytes}),X'') AS body,length(${text}) AS bytes FROM records r
    WHERE r.task_id=@task AND r.sequence<=@through AND ${chapter ? `r.kind='runner.answer' AND ${run}=@chapterRun` : `${request}=@requestId`}
    AND (@resultId IS NULL OR r.id=@resultId)
    AND NOT (${user}) AND r.kind NOT IN ('chapter.route.clarification','runner.input.clarification','message.assistant.partial') AND ${visible} AND ${replyTo}=@id ORDER BY r.sequence LIMIT 1`)
    .get({ task, id: chapter?.message_id ?? id, requestId, chapterRun: chapter?.id ?? null, through, resultId: resultId ?? null }) as { id: string; sequence: number; kind: string; body: Buffer; bytes: number; operation_id: string | null } | undefined
  if (!row) return null
  const view = chapter && db.prepare(`SELECT h.id,h.view_id,h.view_revision,h.bundle_resource_id FROM runner_chapter_publications p
    JOIN view_history h ON h.task_id=p.task_id AND h.view_id=json_extract(p.result_json,'$.view_id') AND h.view_revision=json_extract(p.result_json,'$.view_revision')
    WHERE p.task_id=? AND p.operation_id=? AND p.state='published'`).get(task, row.operation_id) as PublishedView | undefined
  if (chapter && !view) return null
  return { id: row.id, kind: row.kind, sequence: row.sequence, text: row.body.length === row.bytes ? row.body.toString('utf8') : null, ...(view ? { views: [historyTarget(view)] } : {}) }
}

export function conversationContentPlan(db: Database.Database, task: string, message: string) {
  return db.prepare(`SELECT p.request_id,p.intent_revision FROM runner_content_plans p
    JOIN runner_inputs i ON i.task_id=p.task_id AND i.input_event_id=p.input_event_id
    WHERE p.task_id=? AND i.record_id=? AND EXISTS (SELECT 1 FROM json_each(p.payload_json,'$.requirements') req WHERE json_extract(req.value,'$.kind')='artifact')`)
    .get(task, message) as { request_id: string; intent_revision: number } | undefined
}

export function conversationPublicationRun(db: Database.Database, task: string, request: string, revision: number) {
  // Batch targets include other scope entries that may not contribute to this publication.
  return db.prepare(`SELECT c.id,c.state,c.wait_reason,c.primary_reason,c.commit_valid,p.state AS publication_state
    FROM runner_batches b JOIN runner_runs n ON n.task_id=b.task_id AND n.batch_id=b.batch_id
    JOIN runs c ON c.task_id=n.task_id AND c.id=n.run_id LEFT JOIN runner_publications p ON p.task_id=b.task_id AND p.batch_id=b.batch_id
    WHERE b.task_id=@task AND EXISTS (SELECT 1 FROM json_each(b.payload_json,'$.indexes') x
      JOIN runner_artifacts a ON a.task_id=b.task_id AND a.artifact_id=json_extract(x.value,'$.artifact_id')
        AND a.artifact_revision=json_extract(x.value,'$.artifact_revision')
      WHERE json_extract(a.payload_json,'$.request_id')=@request AND json_extract(a.payload_json,'$.intent_revision')=@revision)
    ORDER BY (c.state IN ('running','waiting') AND c.commit_valid=1) DESC,b.rowid DESC LIMIT 1`)
    .get({ task, request, revision }) as { id: string; state: string; wait_reason: string | null; primary_reason: string | null; commit_valid: number; publication_state: string | null } | undefined
}

export function conversationPage(db: Database.Database, task: string, cursors: Cursors, before?: string, after?: string, throughLimit?: number, limit = pageItems, exact?: string): TaskMessagePage {
  return db.transaction(() => {
    const latest = Math.min(lastSequence(db, task), throughLimit ?? Number.MAX_SAFE_INTEGER)
    const pageSize = Math.min(limit, pageItems)
    const thread = activeThread(db, task, latest)
    const olderKey = JSON.stringify(['messages-before', task, throughLimit, pageSize, thread]), updateKey = JSON.stringify(['messages-after', task, throughLimit, pageSize, thread])
    let through = latest, low = 0, high = latest
    if (before !== undefined) {
      const position = cursors.read(olderKey, before)
      if (!Array.isArray(position) || position.length !== 2 || !sequence(position[0]) || !sequence(position[1]) || position[0] > latest || position[1] > position[0]) fail('INVALID_CURSOR', 'Invalid history cursor')
      const [top, edge] = position as [number, number]
      through = top; high = edge - 1
    }
    if (after !== undefined) {
      const position = cursors.read(updateKey, after)
      if (!sequence(position) || position > latest) return fail('INVALID_CURSOR', 'Invalid message update cursor')
      low = position
    }
    const forward = after !== undefined
    type Row = Omit<TaskMessage, 'text' | 'truncated' | 'learning_page' | 'learning_guidance_origin'> & { preview: Buffer; bytes: number; learning_history_id?: string; learning_history_revision?: number; learning_guidance_origin: number }
    const rows = db.prepare(`SELECT r.id,r.sequence,r.created_at,r.kind,CASE WHEN ${user} THEN 'user' ELSE 'assistant' END AS role,
      CASE WHEN ${user} AND ${field('learning_workspace.focus.selection')} IS NOT NULL THEN ${field('learning_workspace.focus')} END AS passage,
      CASE WHEN ${user} THEN coalesce(${field('skill_name')},${field('learning_workspace.skill.name')}) END AS skill,
      CASE WHEN ${user} THEN ${field('learning_workspace.notes')} END AS notes,
      CASE WHEN ${user} THEN ${field('learning_workspace.practice')} END AS practice,
      ${request} AS request_id,${run} AS run_id,${replyTo} AS reply_to,${referencedMessage} AS reference_message_id,
      CASE WHEN ${user} AND ${field('reply_intent.kind')}='edit_resend' THEN ${field('reply_intent.parent_message_id')} END AS edit_parent_id,
      CASE WHEN ${user} AND ${field('reply_intent.kind')} IN ('continue','regenerate') THEN ${field('reply_intent.base_version_id')} END AS retry_of,
      COALESCE(${field('learning_object_id')}, (SELECT json_extract(q.input_json,'$.learning_guidance.object_id') FROM requests q WHERE q.task_id=r.task_id AND q.id=${request})) AS learning_object_id,
      CASE WHEN r.kind='harness.answer' AND ${field('delivery')} IN ('learning-sidebar','learning-text') THEN EXISTS (
        SELECT 1 FROM requests q WHERE q.task_id=r.task_id AND q.id=${request} AND json_extract(q.input_json,'$.guidance_selection.kind')='new'
      ) END AS learning_guidance_origin,
      CASE WHEN r.kind IN ('harness.answer','message.assistant.partial') THEN ${field('delivery')} END AS delivery,
      ${materialDocument} AS learning_document_id,l.title AS learning_document_title,
      CASE WHEN ${materialDocument} IS NOT NULL THEN ${field('quiz_only')} END AS quiz,
      CASE WHEN ${materialDocument} IS NOT NULL THEN (SELECT json_extract(d.result_ref,'$.anchor') FROM harness_delivery_receipts d
        WHERE d.business_ref=r.id AND d.run_id=${run} AND json_extract(d.result_ref,'$.kind')='learning-material'
        AND json_extract(d.result_ref,'$.id')=${materialDocument} AND json_extract(d.result_ref,'$.version')=${field('material_version')}) END AS learning_document_block_id,
      CASE WHEN r.kind='conversation.delivery' THEN ${field('learning_page.history_id')} END AS learning_history_id,
      CASE WHEN r.kind='conversation.delivery' THEN ${field('learning_page.revision')} END AS learning_history_revision,
      CASE WHEN r.kind='harness.answer' AND ${field('fragment_id')} IS NOT NULL THEN 1 END AS learning_fragment,
      COALESCE(substr(${text},1,${previewBytes}),X'') AS preview,length(${text}) AS bytes
      FROM records r LEFT JOIN learning_material_releases l ON l.task_id=r.task_id AND l.document_id=${materialDocument}
      WHERE r.task_id=@task AND r.sequence>@low AND r.sequence<=@high ${exact ? 'AND r.id=@exact' : ''} AND ${readable} AND ${threadMatch}
      ORDER BY r.sequence ${forward ? 'ASC' : 'DESC'} LIMIT ${pageSize + 1}`).all({ task, thread, low, high, through, exact }) as (Row & { quiz: number | null; practice: string | null; notes: string | null; passage: string | null; skill: string | null })[]
    const versions = rows.some(row => row.delivery === 'learning-sidebar') ? replyVersions(db, task, latest).versions : undefined
    const items: TaskMessage[] = []
    const activatedSkill = db.prepare(`SELECT json_extract(binding.body_json,'$.name') name,json_extract(binding.body_json,'$.files') files
      FROM harness_bindings binding JOIN harness_delivery_receipts receipt USING(run_id)
      JOIN harness_candidates candidate ON candidate.id=receipt.candidate_id
      JOIN harness_call_receipts call ON call.work_id=candidate.work_id AND call.tool='activate_skill' AND call.status='ok'
      JOIN harness_events activated ON activated.run_id=binding.run_id AND activated.kind='call.settled'
        AND activated.ref_id=call.work_id||':'||call.round||':'||call.ordinal
      JOIN harness_events delivered ON delivered.run_id=binding.run_id AND delivered.kind='delivery.confirmed'
        AND delivered.ref_id=receipt.business_ref AND delivered.cursor>activated.cursor
      WHERE binding.run_id=? AND binding.binding_key='auto-skill:v1' AND receipt.business_ref=?`)
    const requestState = db.prepare("SELECT id,state,json_extract(input_json,'$.code') AS code FROM requests WHERE task_id=? AND id=?")
    const materialNames = db.prepare(`SELECT asset.display_name FROM records r,json_each(${payload},'$.resource_ids') selection
      JOIN task_resources owned ON owned.task_id=r.task_id AND owned.resource_id=selection.value
      JOIN resources asset ON asset.id=owned.resource_id WHERE r.task_id=@task AND r.id=@id
      UNION ALL SELECT json_extract(action.request_json,'$.display_name') FROM records r,json_each(${payload},'$.import_ids') selection
      JOIN actions action ON action.task_id=r.task_id AND action.id=selection.value
      WHERE r.task_id=@task AND r.id=@id AND json_extract(action.request_json,'$.type')='material.import'`).pluck()
    const sourceLabels = db.prepare(`SELECT json_extract(s.value,'$.key') key, substr(m.display_name,1,160) label, json_extract(s.value,'$.pdf.page') page
      FROM records r,json_each(${payload},'$.sources') s JOIN task_resources t ON t.task_id=r.task_id AND t.resource_id=json_extract(s.value,'$.resource_id')
      JOIN resources m ON m.id=t.resource_id AND m.sha256=json_extract(s.value,'$.version') WHERE r.task_id=? AND r.id=? AND r.task_id=json_extract(s.value,'$.task_id') ORDER BY s.key`)
    let bytes = 0
    for (const { quiz, practice, notes, passage, skill, preview, bytes: fullSize, retry_of, edit_parent_id, learning_object_id, learning_guidance_origin, delivery, learning_fragment, learning_document_id, learning_document_title, learning_document_block_id, learning_history_id, learning_history_revision, ...row } of rows.slice(0, pageSize)) {
      const truncated = fullSize > preview.length
      const execution = harnessRunProjection(db, task, row.run_id, row.role === 'user' ? row.id : null, learningIdentity)
      const automatic = execution && row.role === 'assistant' ? activatedSkill.get(execution.id, row.id) as TaskMessage['automatic_skill'] : undefined
      const request_state = row.role === 'user' && row.request_id ? requestState.get(task, row.request_id) as MessageRequestState | undefined : undefined
      const references = row.kind === 'message.user' ? materialNames.all({ task, id: row.id }).filter((name): name is string => typeof name === 'string') : []
      const sources = row.kind === 'harness.answer' ? (sourceLabels.all(task, row.id) as { key: string; label: string; page: number | null }[]).map(item => ({ key: item.key, label: item.label, ...(item.page !== null ? { page: item.page } : {}) })) : []
      const item = { ...row, ...citationProjection(decode(preview,truncated).text,sources), ...(learning_object_id ? { learning_object_id } : {}), ...(learning_guidance_origin ? { learning_guidance_origin: true as const } : {}), ...(delivery ? { delivery } : {}), ...(learning_fragment ? { learning_fragment: true as const } : {}), ...(learning_document_id ? { learning_document_id } : {}),
        ...versions?.get(row.id), ...(retry_of ? { retry_of } : {}), ...(edit_parent_id ? { edit_parent_id } : {}), ...(learning_document_title ? { learning_document_title } : {}),
        ...(learning_document_block_id ? { learning_document_block_id } : {}),
        ...(quiz ? { quiz_only: true } : {}),
        ...(passage ? { learning_selection: JSON.parse(passage) } : {}),
        ...(skill ? { skill_name: skill } : {}),
        ...(automatic && { automatic_skill: automatic }),
        ...(notes ? { note_previews: JSON.parse(notes).map((note: { text: string }) => note.text.slice(0, 160)) } : {}),
        ...(practice ? { practice_previews: JSON.parse(practice).map((item: { question: string }) => item.question.slice(0, 160)) } : {}),
        ...(references.length ? { material_reference_names: references } : {}),
        ...(learning_history_id && learning_history_revision ? { learning_page: { history_id: learning_history_id, revision: learning_history_revision } } : {}),
        ...(execution ? { run_id: execution.id } : {}), text: decode(preview, truncated).text, truncated, ...(execution ? { execution } : {}), ...(request_state ? { request_state } : {}), ...(sources.length ? { sources } : {}) }
      const size = Buffer.byteLength(JSON.stringify(item))
      if (items.length && bytes + size > pageBytes) break
      bytes += size; items.push(item)
    }
    const edge = items.at(-1)?.sequence, more = edge !== undefined && rows.length > items.length
    const selected_groups = forward ? db.prepare(`SELECT DISTINCT json_extract(payload_json,'$.version_group') FROM records
      WHERE task_id=? AND kind='conversation.selected' AND sequence>? AND sequence<=?`).pluck().all(task, low, more ? edge : through) as string[] : []
    return { items: forward ? items : items.reverse(), ...(selected_groups.length ? { selected_groups } : {}),
      older_cursor: !forward && more ? cursors.write(olderKey, [through, edge]) : null,
      update_cursor: cursors.write(updateKey, forward && more ? edge : through), more_updates: forward && more }
  })()
}

function textPage(db: Database.Database, task: string, id: string, cursors: Cursors, cursor?: string, answer?: string): TaskMessageText {
  return db.transaction(() => {
    const key = JSON.stringify(answer === undefined ? ['message-text', task, id] : ['feedback-text', task, answer, id])
    const through = lastSequence(db, task)
    const offset = cursor === undefined ? 0 : cursors.read(key, cursor)
    if (!sequence(offset)) return fail('INVALID_CURSOR', 'Invalid message text cursor')
    const row = db.prepare(`SELECT COALESCE(substr(${text},@start,${chunkBytes}),X'') AS part,length(${text}) AS bytes FROM records r
      WHERE r.task_id=@task AND r.id=@id AND r.sequence<=@through ${answer === undefined ? `AND ${readable} AND ${threadMatch}` : ''}`)
      .get({ task, id, through, thread: activeThread(db, task, through), start: offset + 1 }) as { part: Buffer; bytes: number } | undefined
    if (!row) return fail('NOT_FOUND', 'Message is unavailable within this task')
    const part = decode(row.part, offset + row.part.length < row.bytes), next = offset + part.size
    return { text: part.text, next_cursor: next < row.bytes ? cursors.write(key, next) : null }
  })()
}

export function conversationText(db: Database.Database, task: string, id: string, cursors: Cursors, cursor?: string): TaskMessageText {
  return { ...textPage(db, task, id, cursors, cursor), ...replyVersions(db, task).versions.get(id) }
}

export function formFeedbackText(db: Database.Database, task: string, answer: string, cursors: Cursors, id?: string, cursor?: string) {
  return db.transaction(() => {
    const feedback = learningFormFeedback(db, task, id ? { messageId: id } : { answerId: answer }, false)
    if (!feedback || feedback.answer_id !== answer) return null
    return { message_id: feedback.message_id, ...textPage(db, task, feedback.message_id, cursors, cursor, answer) }
  })()
}

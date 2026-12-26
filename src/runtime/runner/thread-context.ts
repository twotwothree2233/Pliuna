import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { ContractError } from '../../shared/validation'
import type { HarnessKernel, HarnessRun } from '../harness/kernel'
import type { ChatMessage } from '../model/adapter'
import type { ModelLease } from '../model/service'
import { continuousCapacity, estimateToolTokens, type UsageAnchor } from '../model/capacity'
import type { ThreadContextView } from '../../shared/types'
import { latestThreadContext } from '../model/accounting-query'
import { restoreThread } from './thread-compression'
import { learningContext } from '../learning/harness-variant'
import type { ExecutionHistory } from '../learning/execution-history'
import { workHistoryTool } from '../harness/turn-context'
import type { SkillPolicy } from '../skills/registry'
import { conversationBoundary, type ConversationBinding } from './conversation'
import { activeThread, authorizedHistoryIdentity, threadQuote, threadTimeline } from './conversation-query'

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type ContextModel = Pick<ModelLease,'id'|'revision'|'config'>
type Turns = ReturnType<typeof threadTimeline>
const retainedSnapshots = 8

function historyMessages(turns: Turns, boundary:number, target?:ConversationBinding['reference']) {
  const rows = turns.flatMap(turn => turn.messages)
  const messages: ChatMessage[] = []
  const positions = new Map<string, number>()
  let reference
  for (const row of rows) {
    const role = row.kind === 'message.user' ? 'user' : 'assistant'
    if (!row.body.trim() && role === 'assistant') continue
    if (row.id === target?.message_id && row.request === target.request_id) {
      reference = { message_id:row.id, role, history_position:messages.length + 1 }
    }
    positions.set(row.id, messages.length)
    messages.push({role,content:row.body.trim() ? row.body : JSON.stringify({action:'continue_task'})})
  }
  const through = rows.reduce((limit,row) => Math.max(limit,row.sequence),boundary)
  return { messages, reference, turns, through, ids:new Set(rows.map(row => row.id)), positions }
}

export function historyError(error: unknown): ContractError {
  if (error instanceof ContractError) return error
  const code = error instanceof Error && 'code' in error ? String(error.code) : ''
  const failure = /^SQLITE_[A-Z_]+$/.test(code)
    ? new ContractError('LEARNING_HISTORY_STORAGE_ERROR', `会话存储读取失败（${code}）。`)
    : error instanceof SyntaxError
      ? new ContractError('LEARNING_HISTORY_DATA_INVALID', '无法解析会话记录。')
      : new ContractError('LEARNING_HISTORY_INTERNAL_ERROR', '处理会话记录时发生内部错误。')
  Object.defineProperty(failure, 'cause', { value:error })
  return failure
}

export type ContextBindingV2 = {
  version: 2; policy: 'shadow' | 'continuous'; policy_version: 1; workspace_generation: string; thread_id: string
  through_sequence: number; selection_digest: string; input_record_id: string; predecessor_ids: string[]
  reference?: ConversationBinding['reference']; parent?: string
}

function dispatchEvidence(messages: ChatMessage[], lease: ModelLease, skillLoading: SkillPolicy) {
  let indexed = 0, referenced = false
  for (const message of messages) {
    if (message.role !== 'user') continue
    if (message.content?.startsWith('{"current_input":')) break
    if (message.content?.startsWith('{"conversation_index":')) indexed = JSON.parse(message.content).conversation_index.items.length
    if (message.content?.startsWith('{"referenced_message":')) referenced = true
  }
  return { skillLoading, protocol: lease.config.protocol ?? 'openai', profile:lease.config.compatibility_profile, model_revision: lease.revision,
    context_known: lease.config.context_tokens !== undefined, indexed, referenced, messages: messages.length,
    bytes: Buffer.byteLength(JSON.stringify(messages)) }
}

export class ThreadContext {
  private readonly pending = new Map<string,{phase:'running'|'compacting'; tokens?:number; reclaimed:boolean}>()
  private readonly generation: string
  private readonly installed: boolean
  constructor(private readonly db: Database.Database, workspace: string, readonly policy: 'legacy' | ContextBindingV2['policy']) {
    this.generation = digest(workspace)
    this.installed = policy !== 'legacy' || !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='context_snapshots'").get()
    if (!this.installed) return
    const install = db.transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS thread_context_heads (
        workspace_generation TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, thread_id TEXT NOT NULL,
        revision INTEGER NOT NULL, last_sequence INTEGER NOT NULL, selection_digest TEXT NOT NULL,
        PRIMARY KEY(workspace_generation,task_id,thread_id));
        CREATE TABLE IF NOT EXISTS context_snapshots (
        snapshot_id TEXT PRIMARY KEY, workspace_generation TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL, request_id TEXT NOT NULL, work_id TEXT NOT NULL REFERENCES harness_work(id) ON DELETE CASCADE,
        binding_version INTEGER NOT NULL, through_sequence INTEGER NOT NULL, cutoff INTEGER NOT NULL,
        source_manifest TEXT NOT NULL, digest TEXT NOT NULL, evidence TEXT NOT NULL, UNIQUE(workspace_generation,work_id));
        CREATE INDEX IF NOT EXISTS context_partition ON context_snapshots(task_id,thread_id);
        CREATE TABLE IF NOT EXISTS context_dependencies (
        snapshot_id TEXT NOT NULL REFERENCES context_snapshots(snapshot_id) ON DELETE CASCADE,
        source_id TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(snapshot_id,source_id));
        CREATE INDEX IF NOT EXISTS context_by_source ON context_dependencies(source_id,snapshot_id);
        CREATE TABLE IF NOT EXISTS thread_context_summary (
          partition_key TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL REFERENCES context_snapshots(snapshot_id) ON DELETE CASCADE,
          covered INTEGER NOT NULL, content TEXT NOT NULL, checksum TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS work_context_prefix (
          snapshot_id TEXT PRIMARY KEY REFERENCES context_snapshots(snapshot_id) ON DELETE CASCADE,
          body TEXT NOT NULL, checksum TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS thread_usage_anchor (
          partition_key TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL REFERENCES context_snapshots(snapshot_id) ON DELETE CASCADE,
          count INTEGER NOT NULL, prefix TEXT NOT NULL, actual INTEGER NOT NULL, tail INTEGER NOT NULL, tools INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS context_measurements (
          attempt_id TEXT PRIMARY KEY REFERENCES harness_attempts(id) ON DELETE CASCADE,
          snapshot_id TEXT NOT NULL REFERENCES context_snapshots(snapshot_id) ON DELETE CASCADE,
          purpose TEXT NOT NULL, measurement TEXT NOT NULL, input_bytes INTEGER NOT NULL,
          estimated_input INTEGER NOT NULL, available_input INTEGER, output_reserve INTEGER, estimation_error INTEGER
        );`)
      db.prepare('DELETE FROM context_snapshots WHERE workspace_generation<>?').run(this.generation)
      db.prepare('DELETE FROM thread_context_heads WHERE workspace_generation<>?').run(this.generation)
    })
    try { install.immediate() }
    catch {
      this.installed = false
      if (policy === 'shadow') this.policy = 'legacy'
      console.warn('M8_SHADOW_INSTALL_UNAVAILABLE')
    }
  }

  private selection(task: string, thread: string, through: number, advance = false) {
    const head = this.db.prepare(`SELECT last_sequence,selection_digest FROM thread_context_heads
      WHERE workspace_generation=? AND task_id=? AND thread_id=? AND last_sequence<=?`)
      .get(this.generation,task,thread,through) as {last_sequence:number;selection_digest:string}|undefined
    if (head?.last_sequence === through) return head.selection_digest
    const events = this.db.prepare(`SELECT r.id FROM records r WHERE r.task_id=? AND r.sequence>? AND r.sequence<=? AND (
      (r.kind='conversation.cleared' AND EXISTS (SELECT 1 FROM json_each(r.payload_json,'$.messages') removed
        JOIN records origin ON origin.id=removed.value WHERE origin.task_id=r.task_id AND origin.kind='message.user'
        AND coalesce(json_extract(origin.payload_json,'$.agent_thread'),'default')=?)) OR
      (r.kind='message.user' AND coalesce(json_extract(r.payload_json,'$.agent_thread'),'default')=?) OR
      (r.kind IN ('harness.answer','conversation.selected','message.assistant.partial') AND EXISTS (
        SELECT 1 FROM records answer JOIN records origin ON origin.id=json_extract(answer.payload_json,'$.reply_to')
        WHERE answer.id=CASE WHEN r.kind='conversation.selected' THEN json_extract(r.payload_json,'$.version_id') ELSE r.id END
          AND origin.task_id=r.task_id AND coalesce(json_extract(origin.payload_json,'$.agent_thread'),'default')=?)))
      ORDER BY r.sequence`).pluck().all(task,head?.last_sequence ?? 0,through,thread,thread,thread)
    let fingerprint = head?.selection_digest ?? digest([this.generation,task,thread])
    for (const event of events) fingerprint = digest([fingerprint,event])
    if (advance) this.db.prepare(`INSERT INTO thread_context_heads VALUES (?,?,?,1,?,?) ON CONFLICT(workspace_generation,task_id,thread_id)
      DO UPDATE SET revision=revision+(selection_digest<>excluded.selection_digest),last_sequence=excluded.last_sequence,
        selection_digest=excluded.selection_digest WHERE excluded.last_sequence>last_sequence`).run(this.generation,task,thread,through,fingerprint)
    return fingerprint
  }

  bind(task: string, thread: string, input: string, conversation: ConversationBinding, parent?: string): ContextBindingV2 {
    if (!this.installed || this.policy === 'legacy') throw new ContractError('LEARNING_HISTORY_UNAVAILABLE','当前会话未启用连续上下文。')
    const through = conversation.through_sequence
    if (parent && this.policy === 'continuous') threadTimeline(this.db,task,thread,through,[],through,parent)
    const predecessors = this.db.prepare(`SELECT h.request_id FROM harness_runs h JOIN records r ON r.id=h.input_record_id
      JOIN requests q ON q.id=h.request_id WHERE h.task_id=? AND r.task_id=h.task_id AND r.sequence<=?
      AND r.kind='message.user' AND coalesce(json_extract(r.payload_json,'$.agent_thread'),'default')=?
      AND h.state IN ('queued','running','waiting') AND json_type(q.input_json,'$.learning_feedback') IS NULL
      AND json_type(q.input_json,'$.learning_guidance') IS NULL ORDER BY r.sequence`).pluck().all(task,through,thread) as string[]
    return { version:2, policy:this.policy, policy_version:1, workspace_generation:this.generation, thread_id:thread,
      through_sequence:through, selection_digest:this.selection(task,thread,through,true), input_record_id:input,
      predecessor_ids:predecessors, reference:conversation.reference, parent }
  }

  invalidate(task: string, kind: string, payload: unknown) {
    if (!this.installed) return
    const event = payload as {messages?:string[]; thread?:string; version_group?:string}
    if (kind === 'material.removed' || kind === 'library.unbound' || kind === 'learning.material.deleted') {
      this.db.prepare(`DELETE FROM work_context_prefix WHERE snapshot_id IN (SELECT snapshot_id FROM context_snapshots WHERE task_id=?)`).run(task)
      this.db.prepare('DELETE FROM thread_context_summary WHERE snapshot_id IN (SELECT snapshot_id FROM context_snapshots WHERE task_id=?)').run(task)
      this.db.prepare('DELETE FROM thread_usage_anchor WHERE snapshot_id IN (SELECT snapshot_id FROM context_snapshots WHERE task_id=?)').run(task)
      this.db.prepare(`DELETE FROM context_snapshots WHERE task_id=? AND NOT EXISTS (
        SELECT 1 FROM harness_runs run WHERE run.task_id=context_snapshots.task_id AND run.request_id=context_snapshots.request_id
          AND run.state IN ('running','waiting','queued'))`).run(task)
      this.db.prepare('DELETE FROM thread_context_heads WHERE task_id=?').run(task)
    } else if (kind === 'conversation.deleted') {
      this.db.prepare('DELETE FROM context_snapshots WHERE task_id=? AND thread_id=?').run(task,event.thread)
      this.db.prepare('DELETE FROM thread_context_heads WHERE task_id=? AND thread_id=?').run(task,event.thread)
    } else if (kind === 'conversation.cleared' || kind === 'conversation.selected') {
      this.db.prepare(`DELETE FROM context_snapshots WHERE task_id=? AND snapshot_id IN (
        SELECT snapshot_id FROM context_dependencies WHERE source_id IN (SELECT value FROM json_each(?)))`)
        .run(task,JSON.stringify(event.messages ?? [event.version_group]))
    }
  }

  private project(task: string, binding: ContextBindingV2, cutoff: number) {
    const {thread_id:thread, through_sequence:through, reference} = binding
    if (binding.version !== 2 || !['shadow','continuous'].includes(binding.policy) || binding.policy_version !== 1 || this.generation !== binding.workspace_generation
      || cutoff < through || activeThread(this.db,task,through) !== thread || activeThread(this.db,task) !== thread
      || !this.db.prepare(`SELECT 1 FROM tasks WHERE id=? AND state='active' AND NOT EXISTS (
        SELECT 1 FROM task_organization WHERE task_id=? AND archived=1)`).get(task,task)
      || this.db.prepare(`SELECT 1 FROM records WHERE task_id=? AND kind='conversation.deleted' AND json_extract(payload_json,'$.thread')=?`).get(task,thread)
      || this.selection(task,thread,through) !== binding.selection_digest) throw new ContractError('LEARNING_HISTORY_ACCESS_DENIED','会话范围或消息选择已改变。')
    const turns = threadTimeline(this.db,task,thread,through,binding.predecessor_ids,cutoff,binding.parent)
    const selected = reference && authorizedHistoryIdentity(this.db,task,through,reference.message_id)
    const available = selected && selected.request_id === reference?.request_id
    const manifest = turns.map(turn => ({input:turn.input, request:turn.request,
      messages:turn.messages.map(row => ({id:row.id, sequence:row.sequence, kind:row.kind, group:row.version_group}))}))
    const missing_reference = !!reference && !available
    const identity: unknown[] = [binding,cutoff,manifest,available ? selected : undefined,missing_reference]
    if (binding.policy === 'continuous') identity.push(digest(turns.map(turn => turn.messages.map(row => row.body))))
    return { turns, manifest, reference:available ? selected : undefined, missing_reference, fingerprint:digest(identity) }
  }

  read(task: string, request: string, snapshot?: string) {
    if (!this.installed) return undefined
    const saved = this.db.prepare(`SELECT s.cutoff,s.digest,s.source_manifest,json_extract(q.input_json,'$.context_binding') binding
      FROM context_snapshots s JOIN requests q ON q.task_id=s.task_id AND q.id=s.request_id
      WHERE s.workspace_generation=? AND s.task_id=? AND s.request_id=? AND (? IS NULL OR s.snapshot_id=?)`).get(this.generation,task,request,snapshot ?? null,snapshot ?? null) as
      {cutoff:number;digest:string;source_manifest:string;binding:string}|undefined
    if (!saved) return undefined
    const projection = this.project(task,JSON.parse(saved.binding),saved.cutoff)
    if (saved.digest !== digest([projection.fingerprint,saved.source_manifest])) {
      if (snapshot) throw new ContractError('LEARNING_HISTORY_SNAPSHOT_INVALID','会话快照与原始消息不一致。')
      return undefined
    }
    const frozen = JSON.parse(saved.source_manifest) as {state:string|null}[]
    return projection.turns.map((turn,index) => {
      const state = frozen[index]!.state
      return {...turn,state,messages:turn.messages.map(row => ({...row,state}))}
    })
  }

  continuous(kernel: HarnessKernel, run: HarnessRun, work: string, binding: ContextBindingV2,
    history?: (turns: ReturnType<typeof threadTimeline>, saved?: ExecutionHistory) => ExecutionHistory) {
    const key = `context-v2:${work}`
    const unavailable = () => new ContractError('LEARNING_HISTORY_UNAVAILABLE', '会话记录或引用已改变，请刷新后重新提交。')
    const load = (estimate = false) => {
      try {
        if (!this.installed || binding.input_record_id !== run.inputRecordId || binding.policy !== 'continuous') throw unavailable()
        const snapshot = estimate ? kernel.binding<string>(run,key) : kernel.bind(run,key,() => this.freeze(run,work,binding))
        const turns = snapshot ? this.read(run.taskId,run.requestId,snapshot)
          : estimate ? this.project(run.taskId,binding,conversationBoundary(this.db,run.taskId)).turns : undefined
        if (!turns) throw unavailable()
        const ledger = `context-execution:v2:${work}`
        const saved = kernel.binding<ExecutionHistory>(run,ledger)
        if (saved && !history) throw new ContractError('LEARNING_HISTORY_ACCESS_DENIED','当前请求无权读取历史交付记录。')
        const execution = history?.(turns,saved)
        if (execution && !saved && !estimate) {
          kernel.bind(run,ledger,() => {
            const depend = this.db.prepare('INSERT OR IGNORE INTO context_dependencies VALUES (?,?,?)')
            for (const delivery of execution.deliveries) for (const result of delivery.results) {
              if ('document_id' in result) depend.run(snapshot,`material:${result.document_id}:${result.version}`,1)
              if ('id' in result) depend.run(snapshot,`${result.kind}:${result.id}`,result.revision)
            }
            for (const use of execution.uses) depend.run(snapshot,`skill:${use.id}:${use.group}`,use.revision)
            return execution
          })
        }
        const projection = historyMessages(turns,binding.through_sequence,binding.reference)
        const quote = binding.reference && !projection.reference
          ? threadQuote(this.db,run.taskId,binding.thread_id,binding.through_sequence,binding.reference) : undefined
        if (binding.reference && !projection.reference && !quote?.text?.trim()) throw unavailable()
        return { ...projection, reference:projection.reference ?? quote, execution, snapshot,
          partition:[binding.workspace_generation,run.taskId,binding.thread_id] }
      } catch (error) { throw historyError(error) }
    }
    return load
  }

  usage(task: string, thread: string, lease: ContextModel) {
    const key = digest([this.generation,task,thread,lease.id,lease.revision,lease.config])
    const anchor = this.policy === 'continuous' ? this.db.prepare('SELECT count,prefix,actual,tail,tools FROM thread_usage_anchor WHERE partition_key=?').get(key) as UsageAnchor | undefined : undefined
    return { key, anchor, pending:this.pending.get(key), start:(phase:'running'|'compacting',tokens?:number,reclaimed=false) => {
      const current = {phase,tokens,reclaimed}
      this.pending.set(key,current)
      return () => { if (this.pending.get(key) === current) this.pending.delete(key) }
    }, save:(snapshot:string, value:UsageAnchor) => {
      this.db.prepare(`INSERT OR REPLACE INTO thread_usage_anchor SELECT ?,snapshot_id,?,?,?,?,? FROM context_snapshots WHERE snapshot_id=?`)
        .run(key,value.count,value.prefix,value.actual,value.tail,value.tools,snapshot)
    } }
  }

  view(task:string, thread:string, workspace:string, model:ContextModel, progressive:boolean): ThreadContextView {
    const revision = conversationBoundary(this.db,task)
    const turns = threadTimeline(this.db,task,thread,revision,[],revision)
    const requests = [...new Set(turns.flatMap(turn => [turn.request,...turn.messages.map(row => row.request)]))]
    const latest = latestThreadContext(this.db,task,requests,model.id,model.revision)
    const continuous = this.policy === 'continuous'
    const meter = this.usage(task,thread,model)
    const restored = continuous ? restoreThread(this.db,{ ...historyMessages(turns,revision), execution:undefined,
      snapshot:undefined,partition:[this.generation,task,thread] }) : undefined
    const conversation:ConversationBinding = {version:1,through_sequence:revision,reply_to_request_id:null}
    const context = learningContext(this.db,task,{text:'',conversation,progressive},model.config,undefined,false,false,{
      work:'preview', guard:() => {}, pinLive:() => revision, continuous:restored ? () => restored.prior : undefined,
    })
    const tools = [...context.tools,workHistoryTool(() => [])].map(tool => tool.definition)
    const messages = context.preview()
    const anchor = meter.anchor
    const plan = continuousCapacity(model.config,messages,tools,anchor)
    const toolTokens = anchor?.tools ?? (latest ? Math.ceil(latest.toolBytes / 4) : undefined)
    const baseTools = estimateToolTokens(tools)
    const reported = !meter.pending ? latest?.last.input_tokens : null
    const tokens = meter.pending?.tokens ?? reported ?? (!continuous ? latest?.estimatedInput : undefined)
      ?? plan.estimated_input + Math.max(0,(toolTokens ?? baseTools) - baseTools)
    const capacity = plan.available_input
    const covered = restored?.covered ?? 0
    return { task_id:task, thread_id:thread, workspace_generation:workspace, revision, model_id:model.id, model_revision:model.revision,
      phase:meter.pending?.phase ?? (!turns.length ? 'empty' : 'ready'), capacity_tokens:capacity,
      projected:{input_tokens:tokens,measurement:reported != null ? 'reported' : 'estimate',remaining_input_tokens:capacity === null ? null : Math.max(0,capacity-tokens),includes_draft:false},
      last_main:latest?.last ?? null,
      history:{included_turns:continuous ? turns.length-covered : 0,summarized_turns:covered,omitted_turns:continuous ? 0 : turns.length},
      ...(meter.pending?.reclaimed ? {change_reason:'reclaim'} : covered ? {change_reason:'compaction'} : {}) }
  }

  measure(attempt: string, purpose: 'main' | 'summary', plan: ReturnType<typeof continuousCapacity>, actual?: number) {
    if (!this.db.open) return
    this.db.prepare(`INSERT OR IGNORE INTO context_measurements
      SELECT a.id,s.snapshot_id,?,?,?,?,?,?,? FROM harness_attempts a JOIN context_snapshots s ON s.work_id=a.work_id
      WHERE a.id=? AND a.dispatched=1 AND s.workspace_generation=?`).run(purpose,plan.measurement,plan.input_bytes,
      plan.estimated_input,plan.available_input,plan.output_reserve,actual === undefined ? null : plan.estimated_input - actual,attempt,this.generation)
  }

  observe(run: HarnessRun, work: string, binding: ContextBindingV2, messages: ChatMessage[], lease: ModelLease, policy: SkillPolicy) {
    try {
      this.db.transaction(() => this.freeze(run,work,binding,dispatchEvidence(messages,lease,policy))).immediate()
    } catch {
      console.warn('M8_SHADOW_PROJECTION_UNAVAILABLE')
    }
  }

  private freeze(run: HarnessRun, work: string, binding: ContextBindingV2, dispatch?: ReturnType<typeof dispatchEvidence>) {
    const started = performance.now()
    const task = run.taskId, thread = binding.thread_id, through = binding.through_sequence
    if (!this.installed || binding.input_record_id !== run.inputRecordId) throw new ContractError('LEARNING_HISTORY_UNAVAILABLE','无法绑定原始请求。')
    const existing = this.db.prepare('SELECT snapshot_id,cutoff,digest,source_manifest FROM context_snapshots WHERE workspace_generation=? AND work_id=?')
      .get(this.generation,work) as {snapshot_id:string;cutoff:number;digest:string;source_manifest:string}|undefined
    const cutoff = existing?.cutoff ?? conversationBoundary(this.db,task)
    const {turns,manifest,reference,missing_reference,fingerprint} = this.project(task,binding,cutoff)
    const sources = manifest.flatMap(turn => turn.messages)
    if (existing) {
      if (existing.digest !== digest([fingerprint,existing.source_manifest])) throw new ContractError('LEARNING_HISTORY_SNAPSHOT_INVALID','无法恢复原始会话快照。')
      return existing.snapshot_id
    }
    const evidence = { policy:binding.policy, ...dispatch, turns:turns.length, candidates:sources.length, delta_from_index:dispatch && sources.length-dispatch.indexed,
      late:sources.filter(row => row.sequence>through).length, missing_reference, elapsed_ms:Math.round(performance.now()-started) }
    this.db.prepare(`DELETE FROM context_snapshots WHERE snapshot_id IN (
      SELECT snapshot_id FROM context_snapshots WHERE workspace_generation=? AND task_id=? AND thread_id=?
      ORDER BY rowid DESC LIMIT -1 OFFSET ?
    ) AND NOT EXISTS (SELECT 1 FROM harness_runs run WHERE run.task_id=context_snapshots.task_id
      AND run.request_id=context_snapshots.request_id AND run.state IN ('queued','running','waiting'))
      AND NOT EXISTS (SELECT 1 FROM thread_context_summary WHERE snapshot_id=context_snapshots.snapshot_id)
      AND NOT EXISTS (SELECT 1 FROM thread_usage_anchor WHERE snapshot_id=context_snapshots.snapshot_id)`)
      .run(this.generation,task,thread,retainedSnapshots - 1)
    const snapshot = randomUUID()
    const frozen = JSON.stringify(manifest.map((turn,index) => ({...turn,state:turns[index]!.state})))
    this.db.prepare(`INSERT INTO context_snapshots VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(snapshot,this.generation,task,thread,
      run.requestId,work,binding.version,through,cutoff,frozen,digest([fingerprint,frozen]),JSON.stringify(evidence))
    const depend = this.db.prepare('INSERT OR IGNORE INTO context_dependencies VALUES (?,?,?)')
    for (const source of sources) {
      depend.run(snapshot,source.id,source.sequence)
      if (source.group) depend.run(snapshot,source.group,source.sequence)
    }
    if (reference) depend.run(snapshot,reference.message_id,reference.sequence)
    depend.run(snapshot,run.inputRecordId,through+1)
    this.selection(task,thread,cutoff,true)
    return snapshot
  }
}

import type Database from 'better-sqlite3'
import { ContractError } from '../../shared/validation'
import type { ToolResultRef } from '../harness/tool-contract'
import { currentSkillUse, type SkillUse } from '../skills/registry'
import { learningWorkspaceWork } from './harness-variant'
import { currentLearningRunSql } from './harness-identity'
import { materialVersionSql } from './material-publication'

type Turn = { input: string; request: string; state: string | null }
type Receipt = { kind: string; id: string; revision: number } | { kind: 'material'; document_id: string; version: string }
  | { kind: 'quiz'; id: string; revision: number; document_id: string; version: string }
export type ExecutionHistory = { deliveries: {request_id:string; status:string; results:Receipt[]}[]; uses:SkillUse[] }
const domains = new Map([['flashcard','flashcards'],['study-plan','study-plan'],['study-goal','study-plan'],['mistake','mistakes'],['note','notes'],['question','practice']])

const scope = `FROM json_each(@turns) turn JOIN harness_runs owner ON owner.task_id=@task
  AND owner.request_id=json_extract(turn.value,'$.request') AND owner.input_record_id=json_extract(turn.value,'$.input')
  JOIN harness_work work ON work.run_id=owner.id AND work.work_key=@main AND ${currentLearningRunSql('owner')}`
const successful = `${scope} JOIN harness_call_receipts call ON call.work_id=work.id AND call.status IN ('ok','reused')
  JOIN harness_operation_state op ON op.work_id=work.id AND op.operation_key=call.round||':'||call.ordinal AND op.state='confirmed'`

const accessibleWrite = `CASE w.kind
  WHEN 'flashcard' THEN EXISTS(SELECT 1 FROM study_cards WHERE task_id=@task AND id=w.id AND removed=0)
  WHEN 'study-plan' THEN EXISTS(SELECT 1 FROM study_plans WHERE task_id=@task AND id=w.id AND removed=0)
  WHEN 'study-goal' THEN w.id='preferences' AND EXISTS(SELECT 1 FROM study_settings WHERE id=1)
  WHEN 'mistake' THEN EXISTS(SELECT 1 FROM study_mistakes WHERE task_id=@task AND id=w.id)
  WHEN 'note' THEN EXISTS(SELECT 1 FROM study_notes n JOIN study_note_links l ON l.note_id=n.id WHERE l.task_id=@task AND n.id=w.id
    UNION ALL SELECT 1 FROM study_annotations WHERE task_id=@task AND id=w.id AND undo_until IS NULL AND trim(note)<>'')
  WHEN 'question' THEN EXISTS(SELECT 1 FROM practice_versions WHERE task_id=@task AND kind='question' AND id=w.id AND revision=w.revision AND removed=0)
END`

export function executionHistory(db: Database.Database, task: string, turns: Turn[], disabled: Set<string>,
  readable: (ref: ToolResultRef, receipt: string) => boolean, readableMistake: (id: string) => boolean, saved?: ExecutionHistory): ExecutionHistory {
  if (saved) {
    const unavailable = (): never => { throw new ContractError('LEARNING_HISTORY_ACCESS_DENIED','历史交付记录或技能的访问权限已改变。') }
    if (saved.uses.some(use => !currentSkillUse(use, disabled))) unavailable()
    if (!saved.deliveries.length) return saved
    const requests = new Map(turns.map(turn => [turn.request,turn.input]))
    const access = db.prepare(`SELECT ${accessibleWrite} FROM (SELECT @kind kind,@id id,@revision revision) w`).pluck()
    const publication = db.prepare(`SELECT d.business_ref FROM harness_delivery_receipts d JOIN harness_runs owner ON owner.id=d.run_id
      WHERE owner.task_id=@task AND owner.request_id=@request AND owner.input_record_id=@input
      AND json_extract(d.result_ref,'$.kind')='learning-material' AND json_extract(d.result_ref,'$.id')=@document
      AND json_extract(d.result_ref,'$.version')=@version AND ${materialVersionSql('@task','@document','@version',{receipt:'d.business_ref'})}`).pluck()
    for (const {request_id:request,results} of saved.deliveries) {
      const input = requests.get(request)
      if (!input) unavailable()
      for (const result of results) {
        if ('document_id' in result) {
          const {document_id:document,version} = result
          if (disabled.has(result.kind === 'quiz' ? 'builtin:practice' : 'builtin:lecture')) unavailable()
          if (result.kind === 'quiz' && !db.prepare(`SELECT 1 FROM practice_versions WHERE task_id=? AND kind='quiz' AND id=? AND document=? AND removed=0`).get(task,result.id,document)) unavailable()
          const receipt = publication.get({task,request,input,document,version})
          if (typeof receipt !== 'string' || !readable({kind:'learning-material',id:document,version},receipt)) unavailable()
        } else {
          const {kind,id} = result
          if (disabled.has(`builtin:${domains.get(kind)}`) || !(kind === 'mistake' ? readableMistake(id) : access.get({task,kind,id,revision:result.revision}))) unavailable()
        }
      }
    }
    return saved
  }
  const confirmed = new Map<string, Receipt[]>()
  const uses: SkillUse[] = []
  if (!turns.length) return { deliveries:[], uses }
  const params = { task, main: learningWorkspaceWork, turns: JSON.stringify(turns.map(({ input, request }) => ({ input, request }))) }
  const add = (request: string, receipt: Receipt) => {
    const items = confirmed.get(request) ?? []
    items.push(receipt)
    confirmed.set(request, items)
  }
  const materials = db.prepare(`SELECT owner.request_id request, d.business_ref receipt,
    json_extract(d.result_ref,'$.id') document_id,json_extract(d.result_ref,'$.version') version,
    quiz.id,quiz.revision,quiz.removed
    ${scope} JOIN harness_delivery_receipts d ON d.run_id=owner.id
    JOIN harness_candidates candidate ON candidate.id=d.candidate_id AND candidate.work_id=work.id
    LEFT JOIN practice_versions quiz ON quiz.task_id=@task AND quiz.kind='quiz' AND quiz.document=json_extract(d.result_ref,'$.id')
    WHERE json_extract(d.result_ref,'$.kind')='learning-material' AND ${materialVersionSql('@task',
      "json_extract(d.result_ref,'$.id')", "json_extract(d.result_ref,'$.version')", { receipt: 'd.business_ref' })}
    ORDER BY turn.key,d.rowid`).all(params) as { request:string; receipt:string; document_id:string; version:string;
      id:string|null; revision:number; removed:number }[]
  for (const { request, receipt, document_id, version, id, revision, removed } of materials) {
    if (disabled.has(id ? 'builtin:practice' : 'builtin:lecture') || removed) continue
    if (!readable({ kind:'learning-material', id:document_id, version }, receipt)) continue
    add(request, id ? { kind:'quiz', id, revision, document_id, version } : { kind:'material', document_id, version })
  }
  const changes = db.prepare(`WITH writes AS (SELECT owner.request_id request, turn.key position,call.round,call.ordinal,
    json_extract(result.value,'$.kind') kind,json_extract(result.value,'$.id') id,json_extract(result.value,'$.version') revision
    ${successful} JOIN json_each(op.evidence_json,'$.results') result
    JOIN harness_bindings effect ON effect.run_id=owner.id AND effect.binding_key='learning-effect:'||work.id||':'||op.operation_key
      AND json_extract(effect.body_json,'$.id')=json_extract(result.value,'$.id')
      AND json_extract(effect.body_json,'$.revision')=json_extract(result.value,'$.version')
    WHERE op.effect='content-write' AND json_extract(op.evidence_json,'$.state')='confirmed')
    SELECT DISTINCT request,kind,id,revision FROM writes w WHERE ${accessibleWrite}
    ORDER BY position,round,ordinal`).all(params) as { request:string; kind:string; id:string; revision:number }[]
  for (const { request, kind, id, revision } of changes) {
    if (disabled.has(`builtin:${domains.get(kind)}`) || kind === 'mistake' && !readableMistake(id)) continue
    add(request, { kind, id, revision })
  }
  const latest = turns.at(-1)
  if (latest?.state === 'completed') uses.push(...db.prepare(`SELECT DISTINCT call.tool,
    json_extract(binding.body_json,'$.id') id,json_extract(binding.body_json,'$.group') AS 'group',json_extract(binding.body_json,'$.revision') revision
    ${successful} JOIN harness_bindings binding ON binding.run_id=owner.id AND binding.binding_key GLOB 'skill:'||work.id||':builtin:*'
    WHERE owner.request_id=@latest AND json_extract(binding.body_json,'$.effective_round')<=call.round
      AND binding.binding_key='skill:'||work.id||':'||json_extract(binding.body_json,'$.id')||':'||json_extract(binding.body_json,'$.group') ORDER BY 2,3,1`)
    .all({ ...params, latest:latest.request }) as SkillUse[])
  const deliveries = turns.flatMap(({ request }) => confirmed.has(request) ? [{ request_id:request, status:'confirmed', results:confirmed.get(request)! }] : [])
  return { deliveries, uses:uses.filter(use => currentSkillUse(use, disabled)) }
}

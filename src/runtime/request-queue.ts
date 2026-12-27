import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { skillPlan, skillPolicyKey } from './skills/registry'
import { automaticCandidates, resolveSkills } from './skills/catalog'
import defaults from '../shared/contracts/development-defaults.json'
import { ContractError } from '../shared/validation'
import { isMaterialRemoved, materialUnavailable } from './materials/removals'
import { explicitPreparationWork, learningWorkspaceWork } from './learning/harness-variant'
import { currentLearningRunSql, isCurrentLearningRun, workspaceResourceRowSql, workspaceResourceSql } from './learning/harness-identity'
import type { Admission, HarnessKernel, HarnessRun, VariantIdentity } from './harness/kernel'
import { assertNewFormPractice, formFeedbackProtocol, formPracticeBinding, registerFormPractice, type LearningFeedback } from './learning/practice'
import type { BoundGuidance, Preparation } from './learning/guidance'
import type { GuidanceSelection } from '../shared/learning-guidance'
import { clarificationInputKind, clarificationReceipt, initializeClarificationReceipts, learningQuestion, learningQuestionAnswer, matchedReplyFrom, type ClarificationReceipt } from './learning/clarifications'
import { activeThread, authorizedHistoryIdentity, captureHarnessConversation, versionBase } from './runner/conversation-query'
import { requestMaterialScope, selectedRequestMaterials, type RequestMaterialScope } from './learning/request-material-scope'
type Row=Record<string,any>
type Ingress = Pick<import('./features').RuntimeFeatures, 'skillLoading'> & { kernel: HarnessKernel; variant: VariantIdentity; turnProtocol?: Admission['turnProtocol']; preflight(): void; clarificationAvailable?(task: string, question: string): boolean; feedback?(model: string, task: string, feedback: LearningFeedback, text: string): { target: string }; guidance?(task: string, request: string, text: string, selection?: GuidanceSelection, independent?: boolean): BoundGuidance | undefined; start(run: HarnessRun, config: string, attachments: Row[]): string | Promise<string> }
const pending="state IN ('queued','confirmation_required')"
export function acceptedLearningRequestSql(alias: string): string {
 return `json_extract(${alias}.input_json,'$.binding_version')=1 AND (EXISTS (SELECT 1 FROM harness_runs h
   JOIN records m ON m.id=h.input_record_id AND m.task_id=h.task_id AND json_extract(m.payload_json,'$.request_id')=h.request_id
   WHERE h.task_id=${alias}.task_id AND h.request_id=${alias}.id AND ${currentLearningRunSql('h')})
   OR (json_type(${alias}.input_json,'$.clarification_event_key')='text' AND EXISTS (SELECT 1 ${matchedReplyFrom(alias)})))`
}
const visible=acceptedLearningRequestSql('q')
const fail=(code:string):never=>{throw new ContractError(code,'Request not started. Query the original request and explicitly resolve its state; no automatic replay.')}
export class RequestQueue {
 private timer:ReturnType<typeof setTimeout>|undefined
 private closed=false
 private after=0
 private through=0
 private checking=new Set<string>()
 busy():boolean{return this.checking.size>0}
 checkingRequest(id:string):boolean{return this.checking.has(id)}
 constructor(private db:Database.Database,private epoch:string,private selection:(id:string)=>Row,private validateResource:(task:string,id:string)=>Row,private available:()=>boolean,private preflight:(task:string,resources:Row[])=>Promise<void>,private canAdmit:(task:string,request:string)=>boolean,private receive:(task:string,request:string,input:Row)=>Row,private ingress:Ingress){initializeClarificationReceipts(db);this.schedule()}
 close():void{this.closed=true;clearTimeout(this.timer)}
 enqueuePreparation(task: string, origin: string, model: string, prep: Preparation, key: string, record: (payload: Row) => string): string {
  const ingress=this.ingress
  ingress.preflight()
  const saved=ingress.kernel.byKey(task,key)
  if(saved)return saved.requestId
  const prior=JSON.parse(this.row(task,origin).input_json), id=randomUUID(), text='Optional learning help', config=this.selection(model)
  const inputRecord=record({ request_id:id, origin_request_id:origin, purpose:prep.purpose })
  const input={binding_version:1,epoch:this.epoch,text,effective_materials:selectedRequestMaterials(),code:null,conversation:prior.conversation,learning_preparation:{...prep,explicit:true},user_record_id:inputRecord}
  // The optional work has its own stable key, but no phantom user message.
  this.db.prepare("INSERT INTO requests VALUES (?,?,'queued',?,?,?)").run(id,task,JSON.stringify(config),JSON.stringify(input),new Date().toISOString())
  ingress.kernel.accept({taskId:task,requestId:id,inputRecordId:inputRecord,requestKey:key,targetId:id,generation:1,engine:'harness',variant:ingress.variant,turnProtocol:ingress.turnProtocol,entry:explicitPreparationWork})
  return id
 }
 private task(id:string):void{const t=this.db.prepare('SELECT state FROM tasks WHERE id=?').get(id) as Row|undefined;if(t?.state!=='active')fail('REQUEST_TASK_INACTIVE')}
 private find(task:string,id:string):Row|undefined{return this.db.prepare(`SELECT q.* FROM requests q WHERE q.id=? AND q.task_id=? AND ${visible}`).get(id,task) as Row|undefined}
 private row(task:string,id:string):Row{return this.find(task,id)??fail('REQUEST_NOT_FOUND')}
 messageRequests(task: string): { id: string; state: string; code: string | null }[] {
  return this.db.prepare(`SELECT id,state,json_extract(input_json,'$.code') AS code FROM requests q WHERE task_id=? AND ${visible} ORDER BY rowid DESC LIMIT 50`).all(task) as { id: string; state: string; code: string | null }[]
 }
 locate(task: string, id: string) {
  const row = this.row(task, id)
  const matched = this.matchedReply(row)
  return { requestId: this.ingress.kernel.byRequest(task, id) ? id : matched?.origin_request_id ?? id, matched }
 }
 private matchedReply(row: Row) {
  if (!JSON.parse(row.input_json).clarification_event_key) return
  const value = this.db.prepare(`SELECT (SELECT json_object('message_id',reply.id,'question_id',question.id,'origin_request_id',origin.request_id) ${matchedReplyFrom('q')})
    FROM requests q WHERE q.id=? AND q.task_id=?`).pluck().get(row.id,row.task_id) as string|null|undefined
  if (!value) return
  const matched = JSON.parse(value) as { message_id: string; question_id: string; origin_request_id: string }
  const formal = clarificationReceipt(this.db,row.task_id,matched.question_id)
  return { ...matched, ...(formal ? { state: this.clarificationState(formal) } : {}) }
 }
 private action(task:string,id:string):Row{const row=this.db.prepare("SELECT * FROM actions WHERE id=? AND task_id=? AND json_extract(request_json,'$.type')='material.import'").get(id,task) as Row|undefined;if(!row)fail('REQUEST_IMPORT_INVALID');return row!}
 private inputs(row:Row):Row{const input=JSON.parse(row.input_json);if(input.epoch!==this.epoch)fail('REQUEST_SOURCE_INVALID');return input}
 private inspect(row:Row):Row{
  const scope=requestMaterialScope(JSON.parse(row.input_json)),items:Row[]=[],ids=new Set<string>();let waiting=false,failed=false
  const add = (resource: Row, operation_id?: string) => {
   if(ids.has(resource.id))return
   ids.add(resource.id)
   const removed = materialUnavailable(this.db,row.task_id,resource.id)
   if(removed)failed=true
   items.push({...resource,...(operation_id?{operation_id}:{}),state:removed?'removed':'success'})
  }
  if(scope.mode==='task-library')return {items,waiting,failed}
  const selected = this.db.prepare(`SELECT id,display_name,byte_length,media_type,sha256 FROM (${workspaceResourceRowSql})`)
  for(const id of scope.resource_ids){const r=selected.get(row.task_id,id) as Row|undefined;if(r)add(r);else{items.push({id,state:'unavailable'});failed=true}}
  for(const id of scope.import_ids){
   const a=this.db.prepare("SELECT * FROM actions WHERE id=? AND task_id=? AND json_extract(request_json,'$.type')='material.import'").get(id,row.task_id) as Row|undefined
   if(!a){items.push({operation_id:id,state:'unavailable'});failed=true;continue}
   const request=JSON.parse(a.request_json),result=a.result_json?JSON.parse(a.result_json):null
   if(a.state!=='ended'){waiting=true;items.push({operation_id:id,display_name:request.display_name,state:'waiting'})}else if(a.result==='success'&&result?.resource?.id){add(result.resource,id)}else{failed=true;items.push({operation_id:id,display_name:request.display_name,state:'failed',retryable:['failure','not_executed'].includes(a.result),code:result?.code??'IMPORT_INTERRUPTED'})}
  }
  return {items,waiting,failed}
 }
 private public(row:Row):Row{
  const input=JSON.parse(row.input_json),owner=this.ingress.kernel.byRequest(row.task_id,row.id)
  const run=owner&&isCurrentLearningRun(owner)?owner:undefined
  const matched = this.matchedReply(row)
  return {request_id:row.id,task_id:row.task_id,state:row.state,code:input.code??null,text:input.learning_feedback?.material_question?'已请求原题反馈':input.text.slice(0,500),text_truncated:!input.learning_feedback?.material_question&&input.text.length>500,model_selection:JSON.parse(row.config_selection_json),materials:this.inspect(row).items,run_id:run?.id??null,run_state:run?.state??null,created_at:row.created_at,...(input.accepted_answer?{answer:input.accepted_answer}:{}),...(input.learning_workspace?{learning_workspace:input.learning_workspace}:{}),...(matched?{matched_reply:matched}:{}),...(run?{engine:'harness',run_reason:run.reason,missing_requirement_ids:this.ingress.kernel.missing(run)}:{})}
 }
 statusByKey(task: string, key: string): Row | null {
  const independent = this.independent(task, key)
  if (independent) this.assertCurrentIndependent(independent.payload)
  if (independent) return { state: 'answer_accepted', task_id: task, request_key: key, answer: JSON.parse(independent.receipt) }
  const { id } = this.requestOwner(task,key)
  const row = id && this.find(task,id)
  return row ? this.public(row) : this.abandoned(task, key)
 }
 private independent(task: string, key: string) {
  return this.db.prepare('SELECT payload,receipt FROM harness_independent_submissions WHERE task_id=? AND request_key=?').get(task,key) as { payload: string; receipt: string } | undefined
 }
 private assertCurrentIndependent(payload: string): void {
  const operation = JSON.parse(payload)
  if (operation.type === 'answer.submit' && operation.protocol !== 'managed-answer/v2') fail('HARNESS_PROTOCOL_RETIRED')
 }
 independentReceipt(task: string, key: string, type: string): unknown {
  const row = this.independent(task, key)
  if (row) this.assertCurrentIndependent(row.payload)
  return row && JSON.parse(row.payload).type === type ? JSON.parse(row.receipt) : null
 }
 inspectIndependent<T>(task: string, key: string, payload: unknown, conflict = 'HARNESS_REQUEST_CONFLICT'): { receipt: T } | undefined {
   const prior = this.independent(task,key)
   if (prior) {
    this.assertCurrentIndependent(prior.payload)
    if (!isDeepStrictEqual(JSON.parse(prior.payload), payload)) fail(conflict)
    return { receipt: JSON.parse(prior.receipt) as T }
   }
   if (this.requestOwner(task,key).id) fail('HARNESS_REQUEST_CONFLICT')
   if (this.abandoned(task,key)) fail('HARNESS_REQUEST_ABANDONED')
   this.task(task)
 }
 submitIndependent<T>(task: string, key: string, payload: unknown, commit: () => T, conflict = 'HARNESS_REQUEST_CONFLICT'): T {
  return this.db.transaction(() => {
   const prior = this.inspectIndependent<T>(task, key, payload, conflict)
   if (prior) return prior.receipt
   const receipt = commit()
   this.db.prepare('INSERT INTO harness_independent_submissions VALUES (?,?,?,?)').run(task,key,JSON.stringify(payload),JSON.stringify(receipt))
   return receipt
  }).immediate()
 }
 private requestOwner(task: string, key: string) {
  const owner = this.ingress.kernel.byKey(task,key)
  return { owner, id: owner?.requestId ?? this.inputEventRequest(task,key) }
 }
 private abandoned(task: string, key: string) {
  return this.db.prepare('SELECT 1 FROM harness_abandoned_request_keys WHERE task_id=? AND request_key=?').get(task,key)
   ? { state: 'abandoned' as const, task_id: task, request_key: key } : null
 }
 abandon(task: string, key: string): Row {
  return this.db.transaction(() => {
   const existing = this.statusByKey(task,key)
   if (existing) return existing
   this.db.prepare('INSERT INTO harness_abandoned_request_keys VALUES (?,?)').run(task,key)
   return { state: 'abandoned', task_id: task, request_key: key }
  }).immediate()
 }
 private inputEventRequest(task:string,key:string):string|undefined {
  return this.db.prepare(`SELECT id FROM requests q WHERE task_id=? AND json_extract(input_json,'$.clarification_event_key')=? AND ${visible}`).pluck().get(task,key) as string|undefined
 }
 handle(r:Row):Row{
  if(r.type==='request.list'){const rows=this.db.prepare(`SELECT rowid ordinal,* FROM requests q WHERE task_id=? AND ${visible} AND json_extract(input_json,'$.binding_version')=1 AND json_type(input_json,'$.learning_preparation') IS NULL AND rowid<? ORDER BY rowid DESC LIMIT 21`).all(r.task_id,r.before??Number.MAX_SAFE_INTEGER) as Row[];const items:Row[]=[];let bytes=0;for(const row of rows.slice(0,20)){const value=this.public(row),size=Buffer.byteLength(JSON.stringify(value));if(items.length&&bytes+size>defaults.transport.rpc_message_bytes/2)break;items.push(value);bytes+=size}const counts=this.db.prepare(`SELECT count(*) pending,COALESCE(sum(state='confirmation_required'),0) confirmation FROM requests q WHERE task_id=? AND ${visible} AND json_extract(input_json,'$.binding_version')=1 AND json_type(input_json,'$.learning_preparation') IS NULL AND state IN ('queued','confirmation_required')`).get(r.task_id);return {items,next_before:rows.length>items.length?rows[items.length-1]!.ordinal:null,summary:counts}}
  if(r.type==='request.submit'){
   const ingress=this.ingress, key=r.request_key
   const workspace=r.learning_workspace ?? {delivery:'material'}
   if(workspace.generate_flashcards && (workspace.generate_quiz || workspace.delivery!=='material' || r.learning_feedback || r.reply_intent || r.learning_guidance || workspace.clarification_id))fail('INVALID_INPUT')
   if(workspace.skill_refs && (workspace.skill || r.learning_feedback || r.reply_intent && r.reply_intent.kind!=='edit_resend' || r.learning_guidance || workspace.clarification_id))fail('INVALID_INPUT')
   if(workspace.skill && (Buffer.byteLength(workspace.skill.instructions)>defaults.data.object_bytes || r.learning_feedback || r.reply_intent && r.reply_intent.kind!=='edit_resend'))fail('INVALID_INPUT')
   if(workspace.skill?.package_id && !this.db.prepare("SELECT 1 FROM skill_files WHERE package_id=? AND path='SKILL.md'").get(workspace.skill.package_id))fail('SKILL_PACKAGE_UNAVAILABLE')
   if(workspace.focus?.additional_selections && !workspace.focus.selection)fail('INVALID_INPUT')
   const original={model_config_id:r.model_config_id,resource_ids:r.resource_ids??[],import_ids:r.import_ids??[]}
   const submitted={text:r.text,conversation_reference_id:r.conversation_reference_id,reply_intent:r.reply_intent,client_selection:original,learning_feedback:r.learning_feedback,guidance_selection:r.learning_guidance,learning_workspace:workspace}
   const {id,replay}=this.db.transaction(()=>{
    if(this.independent(r.task_id,key))fail('HARNESS_REQUEST_CONFLICT')
    const { owner: prior, id: previous } = this.requestOwner(r.task_id,key)
    if(previous){
     if(prior&&!isCurrentLearningRun(prior))fail('HARNESS_PROTOCOL_RETIRED')
     const input=JSON.parse(this.row(r.task_id,previous).input_json)
     if(input.expected_thread!==r.expected_thread)fail('HARNESS_REQUEST_CONFLICT')
     if(!isDeepStrictEqual(input.reply_intent,r.reply_intent))fail('HARNESS_REQUEST_CONFLICT')
     if(input.learning_feedback&&!input.learning_feedback.material_question&&input.form_feedback_protocol!==formFeedbackProtocol)fail('HARNESS_PROTOCOL_RETIRED')
     if(input.text!==r.text||input.conversation_reference_id!==r.conversation_reference_id||!isDeepStrictEqual(input.client_selection,original)||!isDeepStrictEqual(input.learning_feedback,r.learning_feedback)||!isDeepStrictEqual(input.guidance_selection,r.learning_guidance)||!isDeepStrictEqual(input.client_workspace??input.learning_workspace,workspace))fail('HARNESS_REQUEST_CONFLICT')
     return {id:previous,replay:true}
    }
    if(this.abandoned(r.task_id,key))fail('HARNESS_REQUEST_ABANDONED')
    if(r.expected_thread!==undefined&&activeThread(this.db,r.task_id)!==r.expected_thread)fail('REVISION_CONFLICT')
    this.task(r.task_id)
    ingress.preflight()
    const hasGoal=!!r.text.trim()
    const replayAnswer=r.reply_intent && r.reply_intent.kind!=='edit_resend'
    if(Buffer.byteLength(r.text)>defaults.data.object_bytes||workspace.continue_task&&hasGoal)fail('INVALID_INPUT')
    if(!hasGoal&&(!workspace.continue_task||r.learning_guidance||r.learning_feedback||r.conversation_reference_id||workspace.clarification_id||
      workspace.delivery!==(replayAnswer?'sidebar':'material')))fail('INVALID_INPUT')
    if(workspace.delivery==='sidebar'&&r.learning_feedback)fail('LEARNING_WORKSPACE_UNAVAILABLE')
    const question=workspace?.clarification_id ? learningQuestion(this.db,r.task_id,workspace.clarification_id) : undefined
    const route=question && this.clarificationRoute(question)
    if(workspace?.clarification_id&&(!question||!route||!hasGoal||r.learning_feedback||r.learning_guidance||learningQuestionAnswer(this.db,r.task_id,question.id)
      ||ingress.clarificationAvailable?.(r.task_id,question.id)===false))fail('LEARNING_CLARIFICATION_UNAVAILABLE')
    const event=route==='owned'||!!(question&&this.clarificationUncertain(question.work_id))
    if(question&&(workspace.focus||original.resource_ids.length||original.import_ids.length))fail('LEARNING_CLARIFICATION_SCOPE')
    const formPractice=formPracticeBinding(r.learning_feedback)
    if(formPractice)assertNewFormPractice(this.db,r.task_id,formPractice)
    const feedback=r.learning_feedback ? ingress.feedback?.(r.model_config_id,r.task_id,r.learning_feedback,r.text) ?? fail('LEARNING_FEEDBACK_UNAVAILABLE') : undefined
    const config=this.selection(r.model_config_id),id=randomUUID()
    if(r.conversation_reference_id!==undefined&&workspace.clarification_id)fail('CONVERSATION_REFERENCE_INVALID')
    let conversation=captureHarnessConversation(this.db,r.task_id,r.conversation_reference_id??workspace.clarification_id)
    let inherited:import('../shared/skill-package').SkillRef[]|undefined
    if(r.reply_intent){
     const intent=r.reply_intent
     if(!hasGoal&&!replayAnswer||conversation.reference||r.learning_feedback||r.learning_guidance||workspace.focus||workspace.current_material)fail('CONVERSATION_REFERENCE_INVALID')
     const parent=authorizedHistoryIdentity(this.db,r.task_id,conversation.through_sequence,intent.parent_message_id)
     if(parent?.role!=='user')fail('CONVERSATION_REFERENCE_INVALID')
     if(intent.kind==='edit_resend'){
      if(intent.parent_message_id!==intent.base_version_id)fail('CONVERSATION_REFERENCE_INVALID')
      if(!workspace.skill && !workspace.skill_refs){
       const refs=this.db.prepare(`SELECT json_extract(payload_json,'$.learning_workspace.skill_refs') FROM records
        WHERE task_id=? AND id=? AND kind='message.user'`).pluck().get(r.task_id,intent.parent_message_id)
       if(typeof refs==='string')inherited=JSON.parse(refs)
      }
     }else{
      if(workspace.delivery!=='sidebar'||original.resource_ids.length||original.import_ids.length)fail('CONVERSATION_REFERENCE_INVALID')
      const base=versionBase(this.db,r.task_id,intent.parent_message_id,intent.base_version_id,intent.kind==='continue',conversation.through_sequence)
      resolveSkills(this.db,base.workspace.skill_refs)
      if(base.question!==r.text)fail('CONVERSATION_REFERENCE_INVALID')
      if(this.db.prepare("SELECT 1 FROM harness_runs WHERE task_id=? AND state IN ('queued','running','waiting')").get(r.task_id))fail('REVISION_CONFLICT')
      if(base.reference)conversation=captureHarnessConversation(this.db,r.task_id,base.reference)
     }
    }
    const originId = question && ingress.kernel.run(r.task_id, question.run_id).requestId
    const origin = originId ? JSON.parse(this.row(r.task_id, originId).input_json) : undefined
    const bound: BoundGuidance | undefined = origin?.learning_guidance
    const practiceRequest = origin?.practice_request_id ?? (origin?.learning_feedback || bound?.attempt ? originId : undefined)
    const selection: GuidanceSelection | undefined = bound
      ? { kind: 'continue', object_id: bound.object_id, mode: bound.mode }
      : r.learning_guidance
    if(selection&&(!ingress.guidance||feedback))fail('LEARNING_GUIDANCE_UNAVAILABLE')
    const guidance = selection ? ingress.guidance?.(r.task_id,id,r.text,selection,true) ?? fail('LEARNING_GUIDANCE_UNAVAILABLE') : undefined
    const {resource_ids:resourceIds,import_ids:importIds}=original
    if(resourceIds.length+importIds.length>50||new Set(resourceIds).size!==resourceIds.length||new Set(importIds).size!==importIds.length)fail('REQUEST_MATERIAL_LIMIT')
    if (resourceIds.length || importIds.length) {
      const denied = this.db.prepare(`SELECT resource_id FROM library_items item WHERE (item.resource_id IN (SELECT value FROM json_each(@resources))
        OR item.resource_id IN (SELECT json_extract(result_json,'$.resource.id') FROM actions WHERE task_id=@task AND id IN (SELECT value FROM json_each(@imports))))
        AND NOT EXISTS (SELECT 1 FROM library_bindings link WHERE link.task_id=@task AND link.resource_id=item.resource_id AND link.active=1)`)
        .pluck().all({ task: r.task_id, resources: JSON.stringify(resourceIds), imports: JSON.stringify(importIds) }) as string[]
      if (denied.some(id => !isMaterialRemoved(this.db, r.task_id, id))) fail('REQUEST_MATERIAL_UNAVAILABLE')
    }
    if(resourceIds.length&&this.db.prepare(`SELECT 1 FROM task_resources t WHERE t.task_id=?
      AND t.resource_id IN (SELECT value FROM json_each(?)) AND NOT ${workspaceResourceSql('t.task_id', 't.resource_id')}`)
      .get(r.task_id,JSON.stringify(resourceIds)))fail('REQUEST_MATERIAL_UNAVAILABLE')
    const count=this.db.prepare(`SELECT count(*) n FROM requests q WHERE task_id=? AND ${visible} AND ${pending}`).get(r.task_id) as Row;if(!event&&count.n>=defaults.queues.task_pending)fail('REQUEST_QUEUE_FULL')
    const effective:RequestMaterialScope=origin
     ? requestMaterialScope(origin)
     : resourceIds.length||importIds.length ? selectedRequestMaterials(resourceIds,importIds) : {mode:'task-library'}
    const policy=ingress.skillLoading
    const selected=resolveSkills(this.db,inherited??workspace.skill_refs,!inherited)
    if(selected.domains.length && policy!=='progressive')fail('SKILL_UNAVAILABLE')
    if(workspace.skill?.package_id && this.db.prepare('SELECT 1 FROM skill_revisions WHERE package_id=?').get(workspace.skill.package_id))fail('SKILL_UNAVAILABLE')
    const skill_name=selected.method?.name ?? selected.domains[0]?.id.slice(8)
    const input={binding_version:1,epoch:this.epoch,...submitted,effective_materials:effective,code:null,
     ...(r.expected_thread!==undefined?{expected_thread:r.expected_thread}:{}),
     ...(inherited?{client_workspace:workspace,learning_workspace:{...workspace,skill_refs:inherited}}:{}),
     ...(practiceRequest ? { practice_request_id: practiceRequest } : {}),
     ...(r.learning_feedback&&!('material_question' in r.learning_feedback)?{form_feedback_protocol:formFeedbackProtocol}:{}),
     ...(question?{clarification_event_key:key}:{}),...(guidance?{learning_guidance:guidance}:{}),conversation}
    const received:Row={...input,...this.receive(r.task_id,id,{...input,skill_name})}
    this.db.prepare('INSERT INTO requests VALUES (?,?,?,?,?,?)').run(id,r.task_id,event?'started':'queued',JSON.stringify(config),JSON.stringify(received),new Date().toISOString())
    if(question&&route){
     this.db.prepare('INSERT INTO learning_clarification_receipts VALUES (?,?,?,?,?,?,?)')
      .run(r.task_id,question.id,id,received.user_record_id,question.run_id,question.work_id,'owned')
     const formal=clarificationReceipt(this.db,r.task_id,question.id)!
     if(event&&route==='owned'){
      const run=ingress.kernel.run(r.task_id,question.run_id), work=ingress.kernel.work(r.task_id,run.id).find(item=>item.id===question.work_id)
       ?? fail('LEARNING_CLARIFICATION_UNAVAILABLE')
      // An already parked wait registers the handoff when it wakes. While the
      // owner is running, register it now without altering its active attempt.
      if(!question.waits||work.state!=='waiting') ingress.kernel.recordInputHandoff(run,work,{kind:clarificationInputKind,subject:question.id,inputId:formal.message_id})
     }else if(!event)this.linkClarification(formal,key)
    }else{
     if(typeof received.user_record_id!=='string')fail('HARNESS_INPUT_INVALID')
     const run=ingress.kernel.accept({taskId:r.task_id,requestId:id,inputRecordId:received.user_record_id,requestKey:key,
      targetId:id,generation:1,engine:'harness',variant:ingress.variant,turnProtocol:ingress.turnProtocol,entry:learningWorkspaceWork})
     if(policy && policy!=='legacy' && !r.learning_feedback && (!r.reply_intent || r.reply_intent.kind==='edit_resend' && (inherited || workspace.skill_refs)))
      ingress.kernel.bind(run,skillPolicyKey,()=>skillPlan(policy,workspace.generate_quiz===true,selected.domains,effective.mode==='selected',workspace))
     if(!workspace.skill && !workspace.skill_refs && !inherited && !r.learning_feedback && !guidance && !question && !r.reply_intent && r.text.trim()) {
      const candidates=automaticCandidates(this.db)
      if(candidates.length) ingress.kernel.bind(run,'auto-candidates:v1',()=>candidates)
     }
     if(formPractice){
      const work=ingress.kernel.work(run.taskId,run.id).find(item=>item.key===learningWorkspaceWork) ?? fail('HARNESS_INPUT_INVALID')
      registerFormPractice(this.db,run,work.id,formPractice)
     }
    }
    return {id,replay:false}
   }).immediate()
    if(!replay)this.tickTask(r.task_id);return this.public(this.row(r.task_id,id))
  }
  const row=this.row(r.task_id,r.request_id)
  if(r.type==='request.status')return this.public(row)
  if(r.type==='request.cancel'){if(['queued','confirmation_required'].includes(row.state)){const input=this.inputs(row);this.cancel(row,input,'USER_CANCELLED')}return this.public(this.row(row.task_id,row.id))}
  if(r.type==='request.resolve'){
   this.ingress.preflight()
   const owner=this.ingress.kernel.byRequest(row.task_id,row.id)
   if(!owner||!isCurrentLearningRun(owner))fail('HARNESS_PROTOCOL_RETIRED')
   this.db.transaction(()=>{
    this.task(row.task_id)
    const fresh=this.row(row.task_id,row.id)
    if(fresh.state!=='confirmation_required')fail('REQUEST_NOT_CONFIRMABLE')
    const input=this.inputs(fresh), original=requestMaterialScope(input)
    let effective=original
    for(const replacement of r.replacements??[]){
     if(effective.mode!=='selected'||!effective.import_ids.includes(replacement.operation_id))fail('REQUEST_RETRY_INVALID')
     const prior=this.action(row.task_id,replacement.operation_id),next=this.action(row.task_id,replacement.new_operation_id)
     if(prior.state!=='ended'||!['failure','not_executed'].includes(prior.result)||JSON.parse(next.request_json).retry_of!==prior.id)fail('REQUEST_RETRY_INVALID')
     if(effective.mode==='selected')effective=selectedRequestMaterials(effective.resource_ids,effective.import_ids.map(id=>id===prior.id?next.id:id))
    }
    const inspection=this.inspect({...fresh,input_json:JSON.stringify({...input,effective_materials:effective})})
    if(r.use_successful){
     if(inspection.waiting)fail('REQUEST_IMPORT_PENDING')
     if(inspection.items.some((item:Row)=>item.state==='unavailable'))fail('REQUEST_MATERIAL_UNAVAILABLE')
     const resources=inspection.items.filter((item:Row)=>item.state==='success').map((item:Row)=>item.id)
     effective=selectedRequestMaterials(resources,[])
    }else if(inspection.failed)fail('REQUEST_MATERIALS_INCOMPLETE')
    const selection=this.selection(r.model_config_id)
    const {resource_ids:_resources,import_ids:_imports,material_scope:_mode,admission_route:_route,admission_dispatch:_dispatch,...retained}=input
    this.db.prepare('UPDATE requests SET config_selection_json=? WHERE id=?').run(JSON.stringify(selection),fresh.id)
    this.update(fresh,'queued',{...retained,effective_materials:effective,code:null})
   }).immediate()
   this.tickTask(row.task_id);return this.public(this.row(row.task_id,row.id))
  }
  return fail('UNSUPPORTED_OPERATION')
 }

 private clarificationRoute(question: NonNullable<ReturnType<typeof learningQuestion>>): 'owned'|'linked'|undefined {
  if(question.work_state==='completed'&&['queued','running','waiting','completed'].includes(question.state))return 'linked'
  if(['queued','running','waiting'].includes(question.state)&&['ready','running','waiting'].includes(question.work_state))return 'owned'
 }

 private clarificationAccepted(receipt:ClarificationReceipt):boolean{
  return !!this.db.prepare(`SELECT 1 FROM harness_input_handoffs WHERE work_id=? AND kind=? AND subject=? AND input_id=? AND accepted_round IS NOT NULL`)
   .get(receipt.owner_work_id,clarificationInputKind,receipt.question_id,receipt.message_id)
 }

 private clarificationUncertain(work:string):boolean{
  return !!this.db.prepare(`SELECT 1 FROM harness_operation_state WHERE work_id=? AND effect IS NOT 'read'
   AND (state IN ('dispatched','unknown') OR json_extract(evidence_json,'$.state') IN ('pending','unknown')) LIMIT 1`).get(work)
 }

 private clarificationState(receipt:ClarificationReceipt){
  if(receipt.state==='unavailable')return receipt.state
  if(this.clarificationUncertain(receipt.owner_work_id))return 'pending' as const
  if(this.clarificationAccepted(receipt))return 'processed' as const
  return receipt.state==='owned'?'pending' as const:receipt.state
 }

 reconcileClarifications(scope: {runId:string}|{taskId:string}|undefined = undefined):void{
  this.db.transaction(()=>{
   const filter=scope&&('runId' in scope?'(f.origin_run_id=? OR w.run_id=?)':'f.task_id=?')
   const bindings=scope?('runId' in scope?[scope.runId,scope.runId]:[scope.taskId]):[]
   const rows=this.db.prepare(`SELECT f.*,w.state owner_state,w.run_id owner_run,t.state task_state,r.state run_state,
    json_extract(q.input_json,'$.clarification_event_key') request_key FROM learning_clarification_receipts f
    JOIN tasks t ON t.id=f.task_id JOIN requests q ON q.id=f.answer_request_id AND q.task_id=f.task_id
    LEFT JOIN harness_work w ON w.id=f.owner_work_id LEFT JOIN harness_runs r ON r.id=w.run_id
    WHERE f.state!='unavailable'${filter?` AND ${filter}`:''} AND NOT EXISTS (
      SELECT 1 FROM harness_input_handoffs h WHERE h.work_id=f.owner_work_id AND h.kind='learning.clarification'
      AND h.subject=f.question_id AND h.input_id=f.message_id AND h.accepted_round IS NOT NULL)`).all(...bindings) as (ClarificationReceipt & {
     owner_state:string|null; owner_run:string|null; task_state:string; run_state:string|null; request_key:string })[]
   for(const row of rows){
    const question=learningQuestion(this.db,row.task_id,row.question_id)
    const invalid=row.task_state!=='active'||!question||question.run_id!==row.origin_run_id||
     !row.owner_state||['cancelled','failed','blocked'].includes(row.owner_state)||
     !row.run_state||['cancelled','failed','blocked','partial'].includes(row.run_state)||
     this.ingress.clarificationAvailable?.(row.task_id,row.question_id)===false
    if(invalid){
     this.db.prepare("UPDATE learning_clarification_receipts SET state='unavailable' WHERE task_id=? AND question_id=? AND owner_work_id=?")
      .run(row.task_id,row.question_id,row.owner_work_id)
     if(row.state==='linked'&&row.owner_run)this.ingress.kernel.cancel(row.task_id,row.owner_run,'LEARNING_CLARIFICATION_UNAVAILABLE')
    }else if(row.state==='owned'&&this.clarificationRoute(question)==='linked'&&!this.clarificationUncertain(row.owner_work_id)){
     this.linkClarification(row,row.request_key)
    }
   }
  }).immediate()
 }

 private linkClarification(receipt:ClarificationReceipt,key:string):void{
  const { task_id:task, answer_request_id:id }=receipt, { kernel, variant, turnProtocol }=this.ingress
  const run=kernel.accept({taskId:task,requestId:id,inputRecordId:receipt.message_id,requestKey:key,targetId:id,generation:1,engine:'harness',variant,turnProtocol,entry:learningWorkspaceWork})
  const work=kernel.work(task,run.id).find(item=>item.key===learningWorkspaceWork) ?? fail('HARNESS_INPUT_INVALID')
  if(!this.db.prepare("UPDATE learning_clarification_receipts SET state='linked',owner_work_id=? WHERE task_id=? AND question_id=? AND state='owned' AND owner_work_id=?")
   .run(work.id,task,receipt.question_id,receipt.owner_work_id).changes)fail('HARNESS_REQUEST_CONFLICT')
  this.db.prepare(`UPDATE requests SET state='queued',input_json=json_set(input_json,'$.epoch',?) WHERE id=? AND task_id=?`).run(this.epoch,id,task)
  kernel.recordInputHandoff(run,work,{kind:clarificationInputKind,subject:receipt.question_id,inputId:receipt.message_id})
 }
 private update(row:Row,state:string,input:Row):void{this.db.prepare(`UPDATE requests SET state=?,input_json=? WHERE id=? AND ${pending}`).run(state,JSON.stringify(input),row.id)}
 private cancel(row:Row,input:Row,code:string):void{this.db.transaction(()=>{
  this.update(row,'cancelled',{...input,code})
  this.ingress.kernel.cancelQueued(row.task_id,row.id,code)
  const run=this.ingress.kernel.byRequest(row.task_id,row.id)
  if(run?.state==='cancelled')this.reconcileClarifications({runId:run.id})
 }).immediate()}
 invalidateConfiguration():void{
  // The queue also contains work woken from a wait. Its execution configuration is already bound.
  const hasBinding=`AND NOT EXISTS (SELECT 1 FROM harness_runs h JOIN harness_bindings b ON b.run_id=h.id
     WHERE h.task_id=q.task_id AND h.request_id=q.id AND b.binding_key='execution-configuration')`
  const unbound=this.db.prepare(`SELECT q.* FROM requests q WHERE ${pending} AND ${visible} ${hasBinding}`).all() as Row[]
  for(const row of unbound)this.update(row,'confirmation_required',{...JSON.parse(row.input_json),code:'REQUEST_CONFIGURATION_CHANGED'})
 }
 cancelTask(task:string):void{for(const row of this.db.prepare(`SELECT * FROM requests q WHERE task_id=? AND ${visible} AND ${pending} AND json_extract(input_json,'$.binding_version')=1`).all(task) as Row[])this.cancel(row,JSON.parse(row.input_json),'TASK_STOPPED')}
 private tickTask(task:string):void{
  if(this.closed||!this.available())return
  const rows=this.db.prepare(`SELECT * FROM requests q WHERE task_id=? AND state='queued' AND ${visible} ORDER BY rowid LIMIT ?`).all(task,defaults.queues.task_pending) as Row[]
  for(const row of rows)this.tickRequest(row)
 }
 private startFailed(row:Row,error:unknown):void{
  if(this.closed)return
  const fresh=this.db.prepare('SELECT * FROM requests WHERE id=? AND task_id=?').get(row.id,row.task_id) as Row|undefined
  if(fresh?.state==='queued'&&fresh.input_json===row.input_json&&fresh.config_selection_json===row.config_selection_json)this.update(row,'confirmation_required',{...JSON.parse(row.input_json),code:error instanceof ContractError?error.code:'REQUEST_START_FAILED'})
 }
 private afterStart(row:Row):void{
  this.checking.delete(row.id)
  if(this.closed)return
  const next=this.db.prepare("SELECT * FROM requests WHERE id=? AND task_id=? AND state='queued'").get(row.id,row.task_id) as Row|undefined
  if(next)this.tickRequest(next)
 }
 private tickRequest(row:Row):void{
  if(this.closed||this.checking.has(row.id)||!this.available())return
  const task=row.task_id
  let deferred=false
  const startRejected=(error:unknown)=>{
   this.checking.delete(row.id)
   this.startFailed(row,error)
  }
  const trackStart=(result:ReturnType<Ingress['start']>|undefined)=>{
   if(!result||typeof result==='string')return
   deferred=true
   void result.then(()=>this.afterStart(row)).catch(startRejected)
  }
  try{
   if(!this.canAdmit(task,row.id))return
   this.checking.add(row.id)
   this.task(task);const input=this.inputs(row)
   const owner=this.ingress.kernel.byRequest(task,row.id)
   if(!owner||!isCurrentLearningRun(owner))return
   if(input.learning_workspace&&!input.learning_feedback){
    const saved=JSON.parse(row.config_selection_json)
    if(JSON.stringify(saved)!==JSON.stringify(this.selection(saved.id)))fail('REQUEST_CONFIGURATION_CHANGED')
    const previous=this.ingress.kernel.binding<{attachments:string[]}>(owner,'execution-configuration')
    const effective=requestMaterialScope(input)
    const attachments=previous?.attachments??(effective.mode==='selected'?effective.resource_ids:[])
    trackStart(this.ingress.start(owner,saved.id,attachments.map(id=>({kind:'resource',id}))))
    return
   }
   const inspection=this.inspect(row)
   if(inspection.waiting)return
   if(inspection.failed){this.update(row,'confirmation_required',{...input,code:'REQUEST_MATERIALS_INCOMPLETE'});return}
   const saved=JSON.parse(row.config_selection_json),current=this.selection(saved.id)
   if(JSON.stringify(saved)!==JSON.stringify(current))fail('REQUEST_CONFIGURATION_CHANGED')
   const resources=inspection.items.map((item:Row)=>this.validateResource(task,item.id))
   const start=()=>{
    if(this.closed||!this.available()||!this.canAdmit(task,row.id))return
    this.task(task);const fresh=this.row(task,row.id)
    if(fresh.state!=='queued'||fresh.input_json!==row.input_json||fresh.config_selection_json!==row.config_selection_json)return
    if(JSON.stringify(this.selection(saved.id))!==JSON.stringify(saved))fail('REQUEST_CONFIGURATION_CHANGED')
    const latest=this.inspect(fresh)
    if(latest.waiting)return
    if(latest.failed)fail('REQUEST_MATERIALS_INCOMPLETE')
    const checked=latest.items.map((resource:Row)=>this.validateResource(task,resource.id))
    if(JSON.stringify(checked)!==JSON.stringify(resources))fail('REQUEST_MATERIAL_UNAVAILABLE')
    const attachments=resources.map((x:Row)=>({kind:'resource',id:x.id}))
    return this.ingress.start(owner,saved.id,attachments)
   }
   if(resources.some((resource:Row)=>resource.byte_length>262144)){
    const check=this.preflight(task,resources)
    deferred=true
    void check.then(start).then(result=>{
     if(result)this.afterStart(row);else this.checking.delete(row.id)
    }).catch(startRejected)
   }else trackStart(start())
  }catch(error){this.startFailed(row,error)}finally{if(!deferred)this.checking.delete(row.id)}
 }
 private schedule():void{this.timer=setTimeout(()=>{if(this.closed)return;try{
  // Fix each sweep's end so continuous arrivals cannot starve an earlier wait.
  if(this.after===0)this.through=(this.db.prepare('SELECT COALESCE(max(rowid),0) ordinal FROM requests').get() as Row).ordinal
  const rows=this.db.prepare(`SELECT rowid ordinal,* FROM requests q WHERE state='queued' AND ${visible} AND rowid>? AND rowid<=? ORDER BY rowid LIMIT 50`).all(this.after,this.through) as Row[]
  for(const row of rows)this.tickRequest(row)
  this.after=rows.length===50&&rows.at(-1)!.ordinal<this.through?rows.at(-1)!.ordinal:0
 }catch{/* Original persistent requests remain queryable after a scheduling failure. */}this.schedule()},250);this.timer.unref?.()}
}

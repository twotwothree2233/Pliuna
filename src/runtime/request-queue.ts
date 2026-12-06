import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import defaults from '../shared/contracts/development-defaults.json'
import { ContractError } from '../shared/validation'
import { isMaterialRemoved, materialRemoved } from './material-removals'
import { requestDelivery } from './runner/delivery-state'
import type { HarnessKernel, HarnessRun, VariantIdentity } from './harness/kernel'
import type { LearningFeedback } from './learning/practice'
import type { BoundGuidance, Preparation } from './learning/guidance'
import type { GuidanceSelection } from '../shared/learning-guidance'
import { explicitPreparationWork, guidancePreparationWork, learningWorkspaceWork } from './learning/harness-variant'
import { learningQuestion, learningQuestionAnswer } from './learning/clarifications'
type Row=Record<string,any>
type Ingress = { kernel: HarnessKernel; variant: VariantIdentity; sole?: boolean; preflight?(): void; pilot(model: string, task: string, text: string): boolean; feedback?(model: string, task: string, feedback: LearningFeedback, text: string): { target: string; delivered?: string }; guidance?(task: string, request: string, text: string, selection?: GuidanceSelection, independent?: boolean): BoundGuidance | undefined; start(run: HarnessRun, config: string, attachments: Row[]): string | Promise<string> }
const pending="state IN ('queued','confirmation_required')"
const fail=(code:string):never=>{throw new ContractError(code,'Request not started. Query the original request and explicitly resolve its state; no automatic replay.')}
export class RequestQueue {
 private timer:ReturnType<typeof setTimeout>|undefined
 private closed=false
 private after=0
 private through=0
 private checking=new Set<string>()
 busy():boolean{return this.checking.size>0}
 checkingRequest(id:string):boolean{return this.checking.has(id)}
 // A host admission adapter owns Run limits and actual call/cleanup conflicts.
 // Without it, the legacy single-Run and Task-wide resource guards still apply.
 constructor(private db:Database.Database,private epoch:string,private selection:(id:string)=>Row,private validateResource:(task:string,id:string)=>Row,private start:(task:string,text:string,config:string,attachments:Row[],requestId:string)=>string|Promise<string>,private available:()=>boolean,private preflight?:(task:string,resources:Row[])=>Promise<void>,private canAdmit?:(task:string,request:string)=>boolean,private receive?:(task:string,request:string,input:Row)=>Row,private ingress?:Ingress){this.schedule()}
 close():void{this.closed=true;clearTimeout(this.timer)}
 enqueuePreparation(task: string, origin: string, model: string, prep: Preparation, key: string, record: (payload: Row) => string): string {
  const ingress=this.ingress
  ingress?.preflight?.()
  if(!ingress?.pilot(model,task,''))return fail('LEARNING_GUIDANCE_UNAVAILABLE')
  const saved=ingress.kernel.byKey(task,key)
  if(saved)return saved.requestId
  const prior=JSON.parse(this.row(task,origin).input_json), id=randomUUID(), text='Optional learning help', config=this.selection(model)
  const inputRecord=record({ request_id:id, origin_request_id:origin, purpose:prep.purpose })
  const input={binding_version:1,epoch:this.epoch,text,resource_ids:[],import_ids:[],code:null,conversation:prior.conversation,learning_preparation:ingress.sole ? {...prep,explicit:true} : prep,user_record_id:inputRecord}
  // The optional work has its own stable key, but no phantom user message.
  this.db.prepare("INSERT INTO requests VALUES (?,?,'queued',?,?,?)").run(id,task,JSON.stringify(config),JSON.stringify(input),new Date().toISOString())
  ingress.kernel.accept({taskId:task,requestId:id,inputRecordId:inputRecord,requestKey:key,targetId:id,generation:1,engine:'harness',variant:ingress.variant,entry:prep.explicit || ingress.sole ? explicitPreparationWork : guidancePreparationWork})
  return id
 }
 private task(id:string):void{const t=this.db.prepare('SELECT state FROM tasks WHERE id=?').get(id) as Row|undefined;if(t?.state!=='active')fail('REQUEST_TASK_INACTIVE')}
 private row(task:string,id:string):Row{const row=this.db.prepare('SELECT * FROM requests WHERE id=? AND task_id=?').get(id,task) as Row|undefined;if(!row||JSON.parse(row.input_json).binding_version!==1)fail('REQUEST_NOT_FOUND');return row!}
 private action(task:string,id:string):Row{const row=this.db.prepare("SELECT * FROM actions WHERE id=? AND task_id=? AND json_extract(request_json,'$.type')='material.import'").get(id,task) as Row|undefined;if(!row)fail('REQUEST_IMPORT_INVALID');return row!}
 private inputs(row:Row):Row{const input=JSON.parse(row.input_json);if(input.epoch!==this.epoch)fail('REQUEST_SOURCE_INVALID');return input}
 private materialBinding(input:Row):{resourceIds:string[];importIds:string[]}{
  if(input.resource_ids?.length||input.import_ids?.length)return {resourceIds:input.resource_ids??[],importIds:input.import_ids??[]}
  // Freeze imported materials at acceptance, before a queued request can wait.
  // Generated resources and unsuccessful imports are not default attachments.
  const resources=this.db.prepare(`SELECT DISTINCT t.resource_id FROM actions a JOIN task_resources t ON t.task_id=a.task_id AND t.resource_id=json_extract(a.result_json,'$.resource.id') WHERE a.task_id=? AND json_extract(a.request_json,'$.type')='material.import' AND a.state='ended' AND a.result='success' AND NOT ${materialRemoved('t.task_id', 't.resource_id')} ORDER BY a.rowid LIMIT 51`).all(input.task_id) as Row[]
  const imports=this.db.prepare("SELECT id FROM actions WHERE task_id=? AND json_extract(request_json,'$.type')='material.import' AND state!='ended' ORDER BY rowid LIMIT 51").all(input.task_id) as Row[]
  return {resourceIds:resources.map(row=>row.resource_id),importIds:imports.map(row=>row.id)}
 }
 private inspect(row:Row):Row{
  const input=JSON.parse(row.input_json),items:Row[]=[],ids=new Set<string>();let waiting=false,failed=false
  const add = (resource: Row, operation_id?: string) => {
   if(ids.has(resource.id))return
   ids.add(resource.id)
   const removed = input.material_scope === 'request' && isMaterialRemoved(this.db,row.task_id,resource.id)
   if(removed)failed=true
   items.push({...resource,...(operation_id?{operation_id}:{}),state:removed?'removed':'success'})
  }
  for(const id of input.resource_ids){const r=this.db.prepare('SELECT r.id,r.display_name,r.byte_length,r.media_type,r.sha256 FROM resources r JOIN task_resources t ON t.resource_id=r.id WHERE t.task_id=? AND r.id=?').get(row.task_id,id) as Row|undefined;if(r)add(r);else{items.push({id,state:'unavailable'});failed=true}}
  for(const id of input.import_ids){
   const a=input.material_scope==='request'?this.db.prepare("SELECT * FROM actions WHERE id=? AND task_id=? AND json_extract(request_json,'$.type')='material.import'").get(id,row.task_id) as Row|undefined:this.action(row.task_id,id)
   if(!a){items.push({operation_id:id,state:'unavailable'});failed=true;continue}
   const request=JSON.parse(a.request_json),result=a.result_json?JSON.parse(a.result_json):null
   if(a.state!=='ended'){waiting=true;items.push({operation_id:id,display_name:request.display_name,state:'waiting'})}else if(a.result==='success'&&result?.resource?.id){add(result.resource,id)}else{failed=true;items.push({operation_id:id,display_name:request.display_name,state:'failed',retryable:['failure','not_executed'].includes(a.result),code:result?.code??'IMPORT_INTERRUPTED'})}
  }
  return {items,waiting,failed}
 }
 private public(row:Row):Row{
  const input=JSON.parse(row.input_json),boundRun=input.chapter_run_id??input.correction_run_id
  const owner=this.ingress?.kernel.byRequest(row.task_id,row.id)
  const run=owner?.engine==='harness'?owner:boundRun?this.db.prepare('SELECT id,state FROM runs WHERE id=? AND task_id=?').get(boundRun,row.task_id) as Row|undefined:this.db.prepare("SELECT r.id,r.state FROM runs r LEFT JOIN runner_runs n ON n.run_id=r.id WHERE r.request_id=? AND (n.purpose IS NULL OR n.purpose='production') ORDER BY (r.state IN ('running','waiting')) DESC,r.rowid DESC LIMIT 1").get(row.id) as Row|undefined
  const delivery=requestDelivery(this.db,row.task_id,row.id)
  const harness=owner?.engine==='harness'?{engine:'harness',run_reason:owner.reason,missing_requirement_ids:this.ingress!.kernel.missing(owner)}:undefined
  return {request_id:row.id,task_id:row.task_id,state:row.state,code:input.code??null,text:input.learning_feedback?.material_question?'已请求原题反馈':input.text.slice(0,500),text_truncated:!input.learning_feedback?.material_question&&input.text.length>500,model_selection:JSON.parse(row.config_selection_json),materials:this.inspect(row).items,run_id:run?.id??null,run_state:run?.state??null,created_at:row.created_at,...(input.learning_workspace?{learning_workspace:input.learning_workspace}:{}),...(delivery?{delivery_state:delivery.state, ...(delivery.state!=='open'?{missing_requirement_ids:delivery.missing_requirement_ids}:{})}:{}),...(delivery?.state==='incomplete'&&delivery.format_blocked?{format_blocked:true}:{}),...harness}
 }
 statusByKey(task: string, key: string): Row | null {
  const owner = this.ingress?.kernel.byKey(task, key)
  const id = owner?.requestId ?? this.inputEventRequest(task,key)
  return id ? this.public(this.row(task,id)) : null
 }
 private inputEventRequest(task:string,key:string):string|undefined {
  return this.db.prepare(`SELECT id FROM requests WHERE task_id=? AND json_extract(input_json,'$.clarification_event_key')=?`).pluck().get(task,key) as string|undefined
 }
 handle(r:Row):Row{
  if(r.type==='request.list'){const rows=this.db.prepare("SELECT rowid ordinal,* FROM requests WHERE task_id=? AND json_extract(input_json,'$.binding_version')=1 AND json_type(input_json,'$.learning_preparation') IS NULL AND rowid<? ORDER BY rowid DESC LIMIT 21").all(r.task_id,r.before??Number.MAX_SAFE_INTEGER) as Row[];const items:Row[]=[];let bytes=0;for(const row of rows.slice(0,20)){const value=this.public(row),size=Buffer.byteLength(JSON.stringify(value));if(items.length&&bytes+size>defaults.transport.rpc_message_bytes/2)break;items.push(value);bytes+=size}const counts=this.db.prepare("SELECT count(*) pending,COALESCE(sum(state='confirmation_required'),0) confirmation FROM requests WHERE task_id=? AND json_extract(input_json,'$.binding_version')=1 AND json_type(input_json,'$.learning_preparation') IS NULL AND state IN ('queued','confirmation_required')").get(r.task_id);return {items,next_before:rows.length>items.length?rows[items.length-1]!.ordinal:null,summary:counts}}
  if(r.type==='request.submit'){
   const ingress=typeof r.request_key==='string'||this.ingress?.sole?this.ingress:undefined
   const key=r.request_key ?? (ingress?.sole ? randomUUID() : undefined)
   const workspace=r.learning_workspace ?? (ingress?.sole ? {delivery:'material'} : undefined)
   const original={model_config_id:r.model_config_id,resource_ids:r.resource_ids??[],import_ids:r.import_ids??[]}
   const {id,replay}=this.db.transaction(()=>{
    const prior=ingress&&key?ingress.kernel.byKey(r.task_id,key):undefined
    const previous=prior?.requestId??(ingress&&key?this.inputEventRequest(r.task_id,key):undefined)
    if(previous){
     if(ingress?.sole&&prior&&!this.compatible(prior))fail('HARNESS_PROTOCOL_RETIRED')
     const input=JSON.parse(this.row(r.task_id,previous).input_json)
     if(input.text!==r.text||!isDeepStrictEqual(input.client_selection,original)||!isDeepStrictEqual(input.learning_feedback,r.learning_feedback)||!isDeepStrictEqual(input.guidance_selection,r.learning_guidance)||!isDeepStrictEqual(input.learning_workspace,workspace))fail('HARNESS_REQUEST_CONFLICT')
     return {id:previous,replay:true}
    }
    this.task(r.task_id)
    ingress?.preflight?.()
    const hasGoal=!!r.text.trim()
    if(Buffer.byteLength(r.text)>defaults.data.object_bytes||!hasGoal&&(!workspace||workspace.delivery!=='material'||r.learning_guidance||r.learning_feedback))fail('INVALID_INPUT')
    if(workspace&&(!ingress?.pilot(r.model_config_id,r.task_id,r.text)||workspace.delivery==='sidebar'&&r.learning_feedback))fail('LEARNING_WORKSPACE_UNAVAILABLE')
    const question=workspace?.clarification_id ? learningQuestion(this.db,r.task_id,workspace.clarification_id) : undefined
    if(workspace?.clarification_id&&(!question||!hasGoal||r.learning_feedback||r.learning_guidance||learningQuestionAnswer(this.db,r.task_id,question.id)
      ||question.waits&&ingress?.sole&&!this.compatible(ingress.kernel.run(r.task_id,question.run_id))
      ||question.waits&&(!['queued','running','waiting'].includes(question.state)||question.reason==='paused')))fail('LEARNING_CLARIFICATION_UNAVAILABLE')
    const event=question?.waits===1
    if(event&&(workspace.delivery!=='material'||workspace.focus||original.resource_ids.length||original.import_ids.length))fail('LEARNING_CLARIFICATION_SCOPE')
    const feedback=r.learning_feedback ? ingress?.feedback?.(r.model_config_id,r.task_id,r.learning_feedback,r.text) ?? fail('LEARNING_FEEDBACK_UNAVAILABLE') : undefined
    const materialFeedback = r.learning_feedback && 'material_question' in r.learning_feedback
    const unifiedFeedback = !!feedback && (!!workspace || materialFeedback)
    const target=feedback && !unifiedFeedback ? this.db.prepare('SELECT request_id,state,generation FROM harness_runs WHERE task_id=? AND target_id=? ORDER BY generation DESC LIMIT 1').get(r.task_id,feedback.target) as { request_id:string;state:string;generation:number }|undefined : undefined
    if(!unifiedFeedback&&feedback?.delivered)return {id:feedback.delivered,replay:true}
    if(target&&['queued','running','waiting','completed'].includes(target.state)){
     const previous=JSON.parse(this.row(r.task_id,target.request_id).input_json).learning_feedback as LearningFeedback
     if('intent_key' in previous&&'intent_key' in r.learning_feedback&&!isDeepStrictEqual(previous,r.learning_feedback))fail('LEARNING_ANSWER_INTENT_CONFLICT')
     return {id:target.request_id,replay:true}
    }
    const config=this.selection(r.model_config_id),id=randomUUID()
    const engine=feedback||ingress?.pilot(r.model_config_id,r.task_id,r.text)?'harness':'legacy'
    if(r.learning_guidance&&(engine!=='harness'||!ingress?.guidance||feedback))fail('LEARNING_GUIDANCE_UNAVAILABLE')
    const guidance=engine==='harness'&&!feedback&&hasGoal&&(!workspace||r.learning_guidance)?ingress?.guidance?.(r.task_id,id,r.text,r.learning_guidance,!!workspace):undefined
    const focused=r.learning_guidance?.source || r.learning_guidance?.question
    const {resourceIds,importIds}=workspace || focused || feedback
      ? {resourceIds:original.resource_ids,importIds:original.import_ids} : this.materialBinding(r)
    if(resourceIds.length+importIds.length>50||new Set(resourceIds).size!==resourceIds.length||new Set(importIds).size!==importIds.length)fail('REQUEST_MATERIAL_LIMIT')
    const count=this.db.prepare(`SELECT count(*) n FROM requests WHERE task_id=? AND ${pending}`).get(r.task_id) as Row;if(count.n>=defaults.queues.task_pending)fail('REQUEST_QUEUE_FULL')
    if(!workspace){
     if(!hasGoal&&!resourceIds.length&&!importIds.length)fail('INVALID_INPUT')
     for(const id of resourceIds){if(isMaterialRemoved(this.db,r.task_id,id))fail('REQUEST_MATERIAL_REMOVED');this.validateResource(r.task_id,id)}
     for(const id of importIds){const a=this.action(r.task_id,id),resource=a.result==='success'&&JSON.parse(a.result_json)?.resource?.id;if(resource&&isMaterialRemoved(this.db,r.task_id,resource))fail('REQUEST_MATERIAL_REMOVED')}
    }else if(!hasGoal){
     const explicit=resourceIds.length>0||importIds.length>0
     const sources=explicit ? {resourceIds,importIds} : this.materialBinding(r)
     const inspected=this.inspect({task_id:r.task_id,input_json:JSON.stringify({resource_ids:sources.resourceIds,import_ids:sources.importIds,material_scope:'request'})})
     if(!inspected.items.some((item:Row)=>item.state==='success'||explicit&&item.state==='waiting'))fail('INVALID_INPUT')
    }
    const input={binding_version:1,epoch:this.epoch,text:r.text,resource_ids:resourceIds,import_ids:importIds,code:null,...(ingress?{client_selection:original}:{}),...(workspace?{learning_workspace:workspace,material_scope:'request'}:{}),...(event?{clarification_event_key:key}:{}),...(feedback?{learning_feedback:r.learning_feedback}:{}),...(guidance?{learning_guidance:guidance,...(r.learning_guidance?{guidance_selection:r.learning_guidance}:{})}:{})}
    const received:Row={...input,...this.receive?.(r.task_id,id,input)}
    this.db.prepare('INSERT INTO requests VALUES (?,?,?,?,?,?)').run(id,r.task_id,event?'started':'queued',JSON.stringify(config),JSON.stringify(received),new Date().toISOString())
    if(ingress&&!event){
     if(typeof received.user_record_id!=='string')fail('HARNESS_INPUT_INVALID')
     ingress.kernel.accept({taskId:r.task_id,requestId:id,inputRecordId:received.user_record_id,requestKey:key??id,
      targetId:unifiedFeedback?id:feedback?.target??id,generation:(target?.generation??0)+1,engine,variant:ingress.variant,
      ...(workspace||materialFeedback?{entry:learningWorkspaceWork}:{})})
    }
    return {id,replay:false}
   }).immediate()
    if(!replay)this.tickTask(r.task_id);return this.public(this.row(r.task_id,id))
  }
  const row=this.row(r.task_id,r.request_id)
  if(r.type==='request.status')return this.public(row)
  if(r.type==='request.cancel'){if(['queued','confirmation_required'].includes(row.state)){const input=this.inputs(row);this.cancel(row,input,'USER_CANCELLED')}return this.public(this.row(row.task_id,row.id))}
  if(r.type==='request.resolve'){
   this.ingress?.preflight?.()
   if(this.ingress?.sole&&!this.compatible(this.ingress.kernel.byRequest(row.task_id,row.id)))fail('HARNESS_PROTOCOL_RETIRED')
   this.task(row.task_id);if(row.state!=='confirmation_required')fail('REQUEST_NOT_CONFIRMABLE');let input=this.inputs(row);delete input.admission_route;delete input.admission_dispatch
   for(const replacement of r.replacements??[]){if(!input.import_ids.includes(replacement.operation_id))fail('REQUEST_RETRY_INVALID');const prior=this.action(row.task_id,replacement.operation_id),next=this.action(row.task_id,replacement.new_operation_id);if(prior.state!=='ended'||!['failure','not_executed'].includes(prior.result)||JSON.parse(next.request_json).retry_of!==prior.id)fail('REQUEST_RETRY_INVALID');input={...input,import_ids:input.import_ids.map((id:string)=>id===prior.id?next.id:id)}}
   const changed={...row,input_json:JSON.stringify(input)},inspection=this.inspect(changed)
   if(r.use_successful){if(inspection.waiting)fail('REQUEST_IMPORT_PENDING');if(inspection.items.some((x:Row)=>x.state==='unavailable'))fail('REQUEST_MATERIAL_UNAVAILABLE');const resources=inspection.items.filter((x:Row)=>x.state==='success').map((x:Row)=>x.id);if(!input.text.trim()&&!resources.length)fail('REQUEST_MATERIALS_INCOMPLETE');input={...input,resource_ids:resources,import_ids:[]}}
   if(!r.use_successful&&inspection.failed)fail('REQUEST_MATERIALS_INCOMPLETE')
   const selection=this.selection(r.model_config_id)
   this.db.transaction(()=>{this.db.prepare('UPDATE requests SET config_selection_json=? WHERE id=?').run(JSON.stringify(selection),row.id);this.update(row,'queued',{...input,code:null})})()
   this.tickTask(row.task_id);return this.public(this.row(row.task_id,row.id))
  }
  return fail('UNSUPPORTED_OPERATION')
 }
 private compatible(run?:HarnessRun):boolean{return run?.engine==='harness'&&run.variantId===this.ingress?.variant.id&&run.variantVersion===this.ingress.variant.version}
 private update(row:Row,state:string,input:Row):void{this.db.prepare(`UPDATE requests SET state=?,input_json=? WHERE id=? AND ${pending}`).run(state,JSON.stringify(input),row.id)}
 private cancel(row:Row,input:Row,code:string):void{this.db.transaction(()=>{
  this.update(row,'cancelled',{...input,code})
  this.ingress?.kernel.cancelQueued(row.task_id,row.id,code)
 }).immediate()}
 invalidateConfiguration():void{
  // The queue also contains work woken from a wait. Its execution configuration is already bound.
  const hasBinding=this.ingress?`AND NOT EXISTS (SELECT 1 FROM harness_runs h JOIN harness_bindings b ON b.run_id=h.id
     WHERE h.task_id=q.task_id AND h.request_id=q.id AND b.binding_key='execution-configuration')`:''
  const unbound=this.db.prepare(`SELECT q.* FROM requests q WHERE ${pending} AND json_extract(q.input_json,'$.binding_version')=1 ${hasBinding}`).all() as Row[]
  for(const row of unbound)this.update(row,'confirmation_required',{...JSON.parse(row.input_json),code:'REQUEST_CONFIGURATION_CHANGED'})
 }
 cancelTask(task:string):void{for(const row of this.db.prepare(`SELECT * FROM requests WHERE task_id=? AND ${pending} AND json_extract(input_json,'$.binding_version')=1`).all(task) as Row[])this.cancel(row,JSON.parse(row.input_json),'TASK_STOPPED')}
 private admitted(task:string,request:string):boolean{
  if(this.closed||!this.available())return false
  if(this.canAdmit)return this.canAdmit(task,request)===true
  if(this.db.prepare("SELECT 1 FROM runs WHERE task_id=? AND state IN ('running','waiting')").get(task))return false
  return !this.db.prepare("SELECT 1 FROM calls WHERE task_id=? AND state!='ended' UNION ALL SELECT 1 FROM cleanup_jobs WHERE task_id=? AND necessary=1 AND state!='done' LIMIT 1").get(task,task)
 }
 private tickTask(task:string):void{
  if(this.closed||!this.available())return
  const rows=this.db.prepare("SELECT * FROM requests WHERE task_id=? AND state='queued' AND json_extract(input_json,'$.binding_version')=1 ORDER BY rowid LIMIT ?").all(task,defaults.queues.task_pending) as Row[]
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
  if(next&&this.ingress?.kernel.byRequest(row.task_id,row.id)?.engine==='harness')this.tickRequest(next)
 }
 private tickRequest(row:Row):void{
  if(this.closed||this.checking.has(row.id)||!this.available())return
  const task=row.task_id
  let deferred=false
  try{
   if(!this.admitted(task,row.id))return
   this.checking.add(row.id)
   this.task(task);const input=this.inputs(row)
   const owner=this.ingress?.kernel.byRequest(task,row.id)
   if(owner?.engine==='harness'&&input.learning_workspace&&!input.learning_feedback){
    const saved=JSON.parse(row.config_selection_json)
    if(JSON.stringify(saved)!==JSON.stringify(this.selection(saved.id)))fail('REQUEST_CONFIGURATION_CHANGED')
    const previous=this.ingress!.kernel.binding<{attachments:string[]}>(owner,'execution-configuration')
    const result=this.ingress!.start(owner,saved.id,(previous?.attachments??input.resource_ids).map((id:string)=>({kind:'resource',id})))
    if(typeof result!=='string'){
     deferred=true
     void result.then(()=>this.afterStart(row)).catch(error=>{this.checking.delete(row.id);this.startFailed(row,error)})
    }
    return
   }
   const inspection=this.inspect(row)
   if(inspection.waiting)return
   if(inspection.failed){this.update(row,'confirmation_required',{...input,code:'REQUEST_MATERIALS_INCOMPLETE'});return}
   const saved=JSON.parse(row.config_selection_json),current=this.selection(saved.id)
   if(JSON.stringify(saved)!==JSON.stringify(current))fail('REQUEST_CONFIGURATION_CHANGED')
   const resources=inspection.items.map((item:Row)=>this.validateResource(task,item.id))
   const start=()=>{
    if(!this.admitted(task,row.id))return
    this.task(task);const fresh=this.row(task,row.id)
    if(fresh.state!=='queued'||fresh.input_json!==row.input_json||fresh.config_selection_json!==row.config_selection_json)return
    if(JSON.stringify(this.selection(saved.id))!==JSON.stringify(saved))fail('REQUEST_CONFIGURATION_CHANGED')
    const latest=this.inspect(fresh)
    if(latest.waiting)return
    if(latest.failed)fail('REQUEST_MATERIALS_INCOMPLETE')
    const checked=latest.items.map((resource:Row)=>this.validateResource(task,resource.id))
    if(JSON.stringify(checked)!==JSON.stringify(resources))fail('REQUEST_MATERIAL_UNAVAILABLE')
    const attachments=resources.map((x:Row)=>({kind:'resource',id:x.id}))
    const owner=this.ingress?.kernel.byRequest(task,row.id)
    return owner?.engine==='harness'?this.ingress!.start(owner,saved.id,attachments):this.start(task,input.text,saved.id,attachments,row.id)
   }
   if(this.preflight&&resources.some((resource:Row)=>resource.byte_length>262144)){
    const check=this.preflight(task,resources)
    deferred=true
    void check.then(start).then(result=>{
     if(result)this.afterStart(row);else this.checking.delete(row.id)
    }).catch(error=>{this.checking.delete(row.id);this.startFailed(row,error)})
   }else {
    const result=start()
    if(result&&typeof result!=='string'){
     deferred=true
     void result.then(()=>this.afterStart(row)).catch(error=>{this.checking.delete(row.id);this.startFailed(row,error)})
    }
   }
  }catch(error){this.startFailed(row,error)}finally{if(!deferred)this.checking.delete(row.id)}
 }
 private schedule():void{this.timer=setTimeout(()=>{if(this.closed)return;try{
  // Fix each sweep's end so continuous arrivals cannot starve an earlier wait.
  if(this.after===0)this.through=(this.db.prepare('SELECT COALESCE(max(rowid),0) ordinal FROM requests').get() as Row).ordinal
  const rows=this.db.prepare("SELECT rowid ordinal,* FROM requests WHERE state='queued' AND json_extract(input_json,'$.binding_version')=1 AND rowid>? AND rowid<=? ORDER BY rowid LIMIT 50").all(this.after,this.through) as Row[]
  for(const row of rows)this.tickRequest(row)
  this.after=rows.length===50&&rows.at(-1)!.ordinal<this.through?rows.at(-1)!.ordinal:0
 }catch{/* Original persistent requests remain queryable after a scheduling failure. */}this.schedule()},250);this.timer.unref?.()}
}

import { materialRegistration } from '../helpers/material-registration'
import {afterEach,it,expect} from 'vitest'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import { randomUUID } from 'node:crypto'
import {SubmissionFixtureStore as RuntimeStore} from '../helpers/submission-store'
import {ModelService} from '../../src/runtime/model/service'
import {modelServer,synthetic,textStream,toolStream,type Exchange} from '../helpers/model-server'
import type {ServerResponse} from 'node:http'
const cleanups:(()=>void|Promise<void>)[]=[]
afterEach(async()=>{for(const f of cleanups.splice(0).reverse())await f()})
async function until(check:()=>boolean){const start=Date.now();while(!check()){if(Date.now()-start>4000)throw Error('request model timeout');await new Promise(r=>setTimeout(r,5))}}
async function setup(handler:(x:Exchange,r:ServerResponse)=>void){
 const server=await modelServer((x,r)=>{if(!synthetic(x.body,r))handler(x,r)});cleanups.push(server.close)
 const root=mkdtempSync(join(tmpdir(),'pliuna-request-http-')),models=new ModelService(),configuration={id:'main',base_url:server.url,wire_model_id:'synthetic-wire',context_tokens:1000000,max_output_tokens:1024,compatibility_profile:'chat-max-tokens'}
 models.configure({type:'model.configure',configuration,api_key:'synthetic',confirm_memory_only:true});await models.test('main','main')
 const store=new RuntimeStore(root,models),task=store.create('isolated request').task.id;cleanups.push(()=>{store.close();rmSync(root,{recursive:true,force:true})})
 const call=(type:string,extra:Record<string,unknown>={})=>store.handle({type,task_id:task,...extra}) as any
 const submit=(extra={})=>call('request.submit',{request_key:randomUUID(),text:'synthetic request',model_config_id:'main',resource_ids:[],import_ids:[],...extra})
 return {store,models,configuration,call,submit,task,server}
}
it('lets the Agent park on the selected import and resumes the same request once it is ready',async()=>{
 let id: string
 const traffic:string[]=[];const {store,task,call,submit}=await setup((x,r)=>{
   traffic.push(x.body.model)
   if (traffic.length === 1) toolStream(r,'await_material_import',{operation_id:id},'','wait-import')
   else textStream(r,'done')
 })
 id=call('material.internal.register',{registration:materialRegistration(store,task),items:[{display_name:'synthetic.txt',source:'text'}]}).items[0].operation_id
 const r=submit({import_ids:[id]})
 await until(()=>call('request.status',{request_id:r.request_id}).run_state==='waiting')
 expect(traffic).toEqual(['synthetic-wire'])
 const body=Buffer.from('ready material')
 call('material.internal.begin',{operation_id:id,byte_length:body.length,media_type:'text/plain; charset=utf-8'});call('material.internal.chunk',{operation_id:id,offset:0,data:body.toString('base64')});call('material.internal.finish',{operation_id:id})
 await until(()=>call('request.status',{request_id:r.request_id}).run_state==='completed')
 expect(traffic).toEqual(['synthetic-wire','synthetic-wire'])
})
it('actual wire receives selected metadata but never automatically receives material body',async()=>{
 let items: unknown, wire='';const {store,task,call,submit}=await setup((x,r)=>{
   wire+=JSON.stringify(x.body.messages)
   const receipt=x.body.messages.find((message:{tool_call_id?: string})=>message.tool_call_id==='list-test')
   if (!receipt) return toolStream(r,'list_request_materials',{},'','list-test')
   items=JSON.parse(receipt.content).data?.items;textStream(r,'done')
 })
 const id=call('material.internal.register',{registration:materialRegistration(store,task),items:[{display_name:'selected.txt',source:'text'}]}).items[0].operation_id,body=Buffer.from('PRIVATE_SYNTHETIC_BODY')
 call('material.internal.begin',{operation_id:id,byte_length:body.length,media_type:'text/plain; charset=utf-8'});call('material.internal.chunk',{operation_id:id,offset:0,data:body.toString('base64')});const resource=call('material.internal.finish',{operation_id:id}).resource.id
 const r=submit({resource_ids:[resource]});await until(()=>call('request.status',{request_id:r.request_id}).run_state==='completed');expect(items).toMatchObject([{material_key:expect.any(String),display_name:'selected.txt',byte_length:body.length}]);expect(wire).not.toContain('PRIVATE_SYNTHETIC_BODY');expect(call('request.status',{request_id:r.request_id}).run_id).toBe(r.run_id)
})
it('cancels just one real HTTP request while a concurrent request completes',async()=>{
 let traffic=0,disconnected=false;const {store,models,call,submit,task}=await setup((_x,r)=>{traffic++;if(traffic===1){r.once('close',()=>{disconnected=true});return}textStream(r,'second')})
 const first=submit();await until(()=>traffic===1);const second=submit()
 await until(()=>call('request.status',{request_id:second.request_id}).run_state==='completed')
 expect(traffic).toBe(2);expect(disconnected).toBe(false)
 call('run.cancel',{run_id:first.run_id});await until(()=>disconnected&&!models.busy())
 expect(call('request.status',{request_id:first.request_id}).run_state).toBe('cancelled');expect(store.snapshot(task).runs.filter(r=>['running','waiting'].includes(r.state))).toHaveLength(0)
})

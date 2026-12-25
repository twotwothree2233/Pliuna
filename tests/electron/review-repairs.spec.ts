import { openWorkspaceTab } from '../helpers/workspace-ui'
import { sendTestRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { toolStream, modelServer, synthetic } from '../helpers/model-server'
const require = createRequire(import.meta.url), electronPath: string = require('electron')
const repairedPath = process.env.PLIUNA_CANDIDATE_EXECUTABLE || electronPath
const repairedArgs = process.env.PLIUNA_CANDIDATE_EXECUTABLE ? [] : ['.']

async function sample():Promise<any> {
  const work=await mkdtemp(join(tmpdir(),'pliuna-review-seed-')),entry=join(work,'entry.ts'),output=join(work,'seed.cjs')
  await writeFile(entry,`import {reviewRepairSample} from ${JSON.stringify(resolve('tests/helpers/review-repair-sample.ts'))};reviewRepairSample().then(value=>console.log(JSON.stringify(value)))`)
  const esbuild=createRequire(require.resolve('vite'))('esbuild')
  await esbuild.build({entryPoints:[entry],outfile:output,bundle:true,platform:'node',format:'cjs',packages:'external',plugins:[{name:'raw',setup(build:any){build.onResolve({filter:/\?raw$/},(args:any)=>({path:resolve(args.resolveDir,args.path.slice(0,-4)),namespace:'raw'}));build.onLoad({filter:/.*/,namespace:'raw'},async(args:any)=>({contents:await readFile(args.path,'utf8'),loader:'text'}))}}],logLevel:'silent'})
  return JSON.parse(execFileSync(electronPath,[output],{env:{...process.env,NODE_OPTIONS:'',ELECTRON_RUN_AS_NODE:'1',NODE_PATH:join(process.cwd(),'node_modules')},encoding:'utf8',timeout:30000}))
}

test('frozen pre-fix candidate reproduces the top-layer escape in an isolated profile',async()=>{
  test.skip(!process.env.PLIUNA_REVIEW_BASELINE_EXECUTABLE,'Explicit immutable baseline path required')
  const fixture=await sample()
  const app=await electron.launch({executablePath:process.env.PLIUNA_REVIEW_BASELINE_EXECUTABLE!,args:[],env:{...process.env,NODE_OPTIONS:'',ELECTRON_RUN_AS_NODE:'',ELECTRON_RENDERER_URL:'',PLIUNA_TEST_DATA:fixture.root}})
  try{
    const page=await app.firstWindow()
    await page.locator('.task-row').filter({hasText:'Review repair synthetic'}).click()
    const view=page.locator('.managed').first()
    await view.getByRole('button',{name:'OPEN_COVER',exact:true}).click()
    const evidence=await view.locator('[popover]').evaluate(el=>{
      const rect=el.getBoundingClientRect(),host=el.getRootNode() as ShadowRoot,outer=host.host.closest('.managed')!.getBoundingClientRect()
      return {open:el.matches(':popover-open'),left:rect.left,top:rect.top,right:rect.right,bottom:rect.bottom,outer:{left:outer.left,top:outer.top,right:outer.right,bottom:outer.bottom},viewport:{width:innerWidth,height:innerHeight}}
    })
    expect(evidence.open).toBe(true)
    expect(evidence.left<evidence.outer.left||evidence.top<evidence.outer.top||evidence.right>evidence.outer.right||evidence.bottom>evidence.outer.bottom).toBe(true)
    const target=join(fixture.root,'baseline-top-layer-evidence.json')
    await writeFile(target,JSON.stringify(evidence,null,2))
  }finally{await app.close()}
})

test('blocks historical top-layer controls while preserving neighboring controls and restart data',async()=>{
  const fixture=await sample(),launch=()=>electron.launch({executablePath:repairedPath,args:repairedArgs,env:{...process.env,NODE_OPTIONS:'',ELECTRON_RUN_AS_NODE:'',ELECTRON_RENDERER_URL:'',PLIUNA_TEST_DATA:fixture.root}})
  let app=await launch(),page=await app.firstWindow()
  const errors:string[]=[]
  try{
    page.on('pageerror',e=>errors.push(e.message))
    await page.locator('.task-row').filter({hasText:'Review repair synthetic'}).click()
    await openWorkspaceTab(page, '内容')
    await expect(page.getByRole('alert').filter({hasText:'VIEW_TOP_LAYER_DISABLED'})).toBeVisible()
    await expect(page.getByText('OPEN_COVER',{exact:true})).toHaveCount(0)
    const safe=page.locator('.managed').nth(1)
    await safe.getByLabel('Note',{exact:true}).fill('REPAIR_PRESERVED_DRAFT')
    await expect(safe.getByLabel('Note',{exact:true})).toHaveValue('REPAIR_PRESERVED_DRAFT')
    await expect(safe.getByRole('status')).toHaveText('已保存')
    await expect.poll(async()=>{
      const result=await page.evaluate(task=>window.pliuna.request({type:'task.snapshot',task_id:task}),fixture.task)
      if(!result.ok)throw Error(result.error.code)
      return (result.data as any).views[1].draft.note
    }).toBe('REPAIR_PRESERVED_DRAFT')
    await expect(page.getByRole('button',{name:'更多 Agent 操作',exact:true})).toBeVisible()
    expect(await page.evaluate(()=>document.querySelectorAll(':popover-open').length)).toBe(0)
    expect(await readFile(join(fixture.root,'resources',fixture.resource),'utf8')).toBe(fixture.source)
    await app.close();app=await launch();page=await app.firstWindow()
    await page.locator('.task-row').filter({hasText:'Review repair synthetic'}).click()
    await openWorkspaceTab(page, '内容')
    await expect(page.getByRole('alert').filter({hasText:'VIEW_TOP_LAYER_DISABLED'})).toBeVisible()
    await expect(page.getByLabel('Note',{exact:true})).toHaveValue('REPAIR_PRESERVED_DRAFT')
    expect(await readFile(join(fixture.root,'resources',fixture.resource),'utf8')).toBe(fixture.source)
    expect(errors).toEqual([])
  }finally{await app.close()}
})

for (const ending of ['cancel', 'quit'] as const) test(`ordinary plugin ${ending} confirms child cleanup and never redispatches after restart`,async()=>{
  test.setTimeout(45000)
  const fixture=await sample()
  const stages:string[]=[],modelErrors:string[]=[]
  let discoveredCapability:string|undefined
  const server=await modelServer(({body},res)=>{
    try{
      if(synthetic(body,res))return
      expect(body.max_tokens).toBe(4096)
      const user=body.messages.findLast((message:any)=>message.role==='user')
      expect(user.content).toBe('Synthetic cancellation')
      const last=body.messages.at(-1)
      if(last.role!=='tool'){
        expect(stages).toEqual([])
        stages.push('discover')
        toolStream(res,'list_plugins',{},'','harness-plugin-discover')
      }else if(last.tool_call_id==='harness-plugin-discover'){
        expect(stages).toEqual(['discover'])
        const result=JSON.parse(last.content)
        const capability=result.data.find((item:any)=>item.id===fixture.capability)
        expect(capability).toMatchObject({id:fixture.capability})
        discoveredCapability=capability.id
        stages.push('read')
        toolStream(res,'read_plugin_contract',{capability:discoveredCapability},'','harness-plugin-contract')
      }else if(last.tool_call_id==='harness-plugin-contract'){
        expect(stages).toEqual(['discover','read'])
        const contract=JSON.parse(last.content).data
        expect(contract).toMatchObject({id:discoveredCapability,capability:{id:'wait',effect:'read'}})
        stages.push('call')
        toolStream(res,'invoke_plugin',{capability:contract.id,arguments:{}},'','harness-plugin-invoke')
      }else throw Error('A cancelled plugin call must not cause another model request')
    }catch(error){
      modelErrors.push(error instanceof Error?error.message:String(error))
      res.writeHead(500);res.end('Harness plugin fixture failed')
    }
  })
  const env={...process.env}
  delete env.PLIUNA_TEST_RUNNER
  delete env.TRELLIS_TEST_RUNNER
  delete env.PLIUNA_TEST_RUNNER_COLLATOR
  delete env.TRELLIS_TEST_RUNNER_COLLATOR
  const launch=()=>electron.launch({executablePath:repairedPath,args:repairedArgs,env:{...env,NODE_OPTIONS:'',ELECTRON_RUN_AS_NODE:'',ELECTRON_RENDERER_URL:'',PLIUNA_TEST_DATA:fixture.root}})
  let app=await launch(),page=await app.firstWindow()
  const call=async(request:any):Promise<any>=>{const result=await page.evaluate(sendTestRequest,request);if(!result.ok)throw Error(`${request.type}: ${result.error.code}: ${result.error.message} (fixture ${fixture.root})`);return result.data}
  try{
    await call({type:'model.configure',configuration:{id:'review',base_url:server.url,wire_model_id:'synthetic',context_tokens:100000,max_output_tokens:4096,compatibility_profile:'chat-max-tokens'},api_key:'synthetic-only',confirm_memory_only:true})
    await call({type:'model.test',model_id:'review',role:'main',confirm_cost:true})
    await page.locator('.task-row').filter({hasText:'Review repair synthetic'}).click()
    const submitted=await call({type:'request.submit',task_id:fixture.task,text:'Synthetic cancellation',model_config_id:'review',resource_ids:[],import_ids:[]})
    await expect.poll(async()=>{expect(modelErrors).toEqual([]);return readFile(join(fixture.root,'plugin-executions'),'utf8').catch(()=>'' )}).not.toBe('')
    const pid=Number((await readFile(join(fixture.root,'plugin-starts'),'utf8')).trim())
    const request=await call({type:'request.status',task_id:fixture.task,request_id:submitted.request_id})
    expect(request).toMatchObject({state:'started',run_id:expect.any(String)})
    expect(stages).toEqual(['discover','read','call'])
    expect(()=>process.kill(pid,0)).not.toThrow()
    const pluginCalls=await app.evaluate((_electron,{directory,task,run})=>{
      const Database = process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('better-sqlite3')
      const db=new Database(directory+'/pliuna.sqlite',{readonly:true})
      try{return db.prepare("SELECT id,capability_id,dispatch,limits_json FROM calls WHERE task_id=? AND json_extract(limits_json,'$.harness.run_id')=?").all(task,run).map((row:any)=>({id:row.id,capability:row.capability_id,dispatch:row.dispatch,owner:JSON.parse(row.limits_json).harness}))}finally{db.close()}
    },{directory:fixture.root,task:fixture.task,run:request.run_id})
    expect(pluginCalls).toEqual([{id:expect.any(String),capability:discoveredCapability,dispatch:'sent',owner:{run_id:request.run_id,work_id:expect.any(String),request_id:submitted.request_id,operation_key:expect.any(String)}}])
    expect((await readFile(join(fixture.root,'plugin-executions'),'utf8')).trim()).toBe(pluginCalls[0].id)
    const pluginInstances=async()=>(await call({type:'plugin.list',task_id:fixture.task})).items[0].instances
    const instanceId=(await pluginInstances())[0].instance_id
    const cleanup=()=>app.evaluate((_electron,{directory,task,instance})=>{
      const Database=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('better-sqlite3')
      const db=new Database(directory+'/pliuna.sqlite',{readonly:true})
      try{
        const row=db.prepare("SELECT state,detail_json FROM cleanup_jobs WHERE task_id=? AND owner_kind='plugin_instance' AND owner_id=?").get(task,instance)
        return row && {state:row.state,call_ids:JSON.parse(row.detail_json).call_ids}
      }finally{db.close()}
    },{directory:fixture.root,task:fixture.task,instance:instanceId})
    if(ending==='cancel'){
      await call({type:'run.cancel',task_id:fixture.task,run_id:request.run_id})
      await expect.poll(async()=>readFile(join(fixture.root,'cancel-received'),'utf8').catch(()=>'' )).toBe('yes')
      expect(await pluginInstances()).toMatchObject([{instance_id:instanceId,state:'stopping'}])
      expect(()=>process.kill(pid,0)).not.toThrow()
      await expect.poll(async()=>(await call({type:'request.status',task_id:fixture.task,request_id:submitted.request_id})).run_state,{timeout:12000}).toBe('cancelled')
      await expect.poll(cleanup,{timeout:12000}).toEqual({state:'done',call_ids:[pluginCalls[0].id]})
      expect(()=>process.kill(pid,0)).toThrow()
      expect(await pluginInstances()).toEqual([])
    }
    const executions=await readFile(join(fixture.root,'plugin-executions'),'utf8'),count=server.exchanges.length
    await app.close()
    expect(()=>process.kill(pid,0)).toThrow()
    app=await launch();page=await app.firstWindow()
    expect((await call({type:'plugin.list',task_id:fixture.task})).items[0].instances).toEqual([])
    const ended=await call({type:'request.status',task_id:fixture.task,request_id:submitted.request_id})
    expect(ended).toMatchObject({run_id:request.run_id})
    if(ending==='cancel')expect(ended.run_state).toBe('cancelled')
    else expect(ended.run_state).not.toBe('running')
    const original=await call({type:'task.query',task_id:fixture.task,query:{type:'read',input:{target:{kind:'call',id:pluginCalls[0].id}}}})
    expect(original.data).toMatchObject({id:pluginCalls[0].id,state:'ended',dispatch:'sent'})
    expect(await readFile(join(fixture.root,'plugin-executions'),'utf8')).toBe(executions)
    expect(server.exchanges).toHaveLength(count)
    expect(modelErrors).toEqual([])
  }finally{await app.close();await server.close()}
})

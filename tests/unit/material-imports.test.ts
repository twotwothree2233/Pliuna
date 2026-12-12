import { materialRegistration } from '../helpers/material-registration'
import { beforeEach,afterEach,it,expect,vi } from 'vitest'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { RuntimeStore } from '../../src/runtime/store'
import { MaterialSources } from '../../src/main/material-sources'
import { validateIpc,validateModel } from '../../src/shared/validation'
import { binaryPreviewChunk } from '../../src/shared/material-formats'
import * as resourceReader from '../../src/runtime/plugins/resource-reader'
let root:string,store:RuntimeStore,task:string
beforeEach(()=>{root=fs.mkdtempSync(join(tmpdir(),'pliuna-material-'));store=new RuntimeStore(root);task=store.create('isolated material').task.id})
afterEach(()=>{vi.restoreAllMocks();store.close();fs.rmSync(root,{recursive:true,force:true})})
const call=(type:string,extra:Record<string,unknown>={})=>store.handle({type,task_id:task,...extra}) as any
function register(n=1,retry_of?:string):any[]{return call('material.internal.register',{registration:materialRegistration(store,task),items:Array.from({length:n},()=>({display_name:'material.txt',source:'file'})),...(retry_of?{retry_of}:{})}).items}
function begin(body:Buffer,id=register()[0].operation_id,media='text/plain; charset=utf-8'):string{call('material.internal.begin',{operation_id:id,byte_length:body.length,media_type:media});return id}
function chunk(id:string,body:Buffer,offset=0){return call('material.internal.chunk',{operation_id:id,offset,data:body.toString('base64')})}
function save(body=Buffer.from('material'),id=begin(body)):any{if(body.length)chunk(id,body);return call('material.internal.finish',{operation_id:id})}
function facts(){const db=new Database(join(root,'pliuna.sqlite'));try{return {version:db.prepare('SELECT version FROM schema_version').all(),runs:db.prepare('SELECT * FROM runs').all(),resources:db.prepare('SELECT * FROM resources').all(),stages:db.prepare('SELECT * FROM staging').all(),actions:db.prepare('SELECT * FROM actions').all() as any[]}}finally{db.close()}}
it('registers and atomically commits host actions without Run or schema/control change',()=>{const r=save(),f=facts();expect(r.state).toBe('success');expect(f.runs).toEqual([]);expect(f.version).toEqual([{version:2}]);expect(f.stages[0]).toMatchObject({state:'committed',resource_id:r.resource.id});expect(f.actions[0]).toMatchObject({run_id:null,state:'ended',result:'success',commit_valid:0});expect(call('material.read',{resource_id:r.resource.id})).toMatchObject({text:'material',truncated:false});expect(JSON.stringify(f)).not.toContain(root)})
it.each([0,1,8192,8193,262144,262145])('handles %i bytes with exact ordered boundaries',async n=>{const body=Buffer.alloc(n,97),id=begin(body);for(let off=0;off<n;off+=262144)chunk(id,body.subarray(off,off+262144),off);const r=await call('material.internal.finish',{operation_id:id});expect(fs.readFileSync(join(root,'resources',r.resource.id))).toEqual(body)})
it('commits the 256 MiB boundary with bounded transfer buffers',async()=>{const size=268435456,id=register()[0].operation_id,body=Buffer.alloc(262144,97);call('material.internal.begin',{operation_id:id,byte_length:size,media_type:'text/plain; charset=utf-8'});for(let offset=0;offset<size;offset+=body.length)chunk(id,body,offset);const r=await call('material.internal.finish',{operation_id:id});expect(r).toMatchObject({state:'success',resource:{byte_length:size}});const read=await call('material.read',{resource_id:r.resource.id});expect(read.text.length).toBe(4096);expect(read.next_offset).toBe(4096)},120000)
it('rejects oversized persisted text metadata before scanning the managed file',async()=>{const r=save(),db=new Database(join(root,'pliuna.sqlite'));db.prepare('UPDATE resources SET byte_length=? WHERE id=?').run(268435457,r.resource.id);db.close();await expect(call('material.read',{resource_id:r.resource.id})).rejects.toMatchObject({code:'RESOURCE_CORRUPT'})})
it.each(['duplicate','offset','overrun','finish-short'])('rejects %s without a formal half-resource',mode=>{const id=begin(Buffer.from('abc'));if(mode==='duplicate')chunk(id,Buffer.from('a'));expect(()=>mode==='finish-short'?call('material.internal.finish',{operation_id:id}):chunk(id,Buffer.from(mode==='overrun'?'abcd':'a'),mode==='offset'?1:0)).toThrow();expect(facts().resources).toHaveLength(0);expect(call('material.status',{operation_id:id}).state).toBe('failed')})
it('preserves successful items on partial batch cancellation',()=>{const ids=register(3).map(r=>r.operation_id);save(Buffer.from('ok'),begin(Buffer.from('ok'),ids[0]));call('material.cancel',{operation_id:ids[1]});call('material.cancel',{operation_id:ids[2]});expect(call('material.list').items.map((r:any)=>r.state).sort()).toEqual(['cancelled','cancelled','success']);expect(facts().resources).toHaveLength(1)})
it('retry is a new action only for one failed item, never a replay of success',()=>{const id=register()[0].operation_id;call('material.internal.fail',{operation_id:id,code:'IMPORT_SOURCE_UNAVAILABLE'});const retry=register(1,id)[0];expect(retry.operation_id).not.toBe(id);expect(retry.retry_of).toBe(id);save(Buffer.from('x'),begin(Buffer.from('x'),retry.operation_id));expect(()=>register(1,retry.operation_id)).toThrow();expect(()=>register(2,id)).toThrow();expect(call('material.status',{operation_id:id}).state).toBe('failed')})
it.each(['waiting','receiving','committed'])('restart only reconciles %s facts and never resumes transfer',phase=>{const id=register()[0].operation_id;if(phase!=='waiting')begin(Buffer.from('x'),id);if(phase==='receiving')chunk(id,Buffer.from('x'));if(phase==='committed')save(Buffer.from('x'),id);store.close();store=new RuntimeStore(root);const r=call('material.status',{operation_id:id});expect(r.state).toBe(phase==='committed'?'success':'failed');expect(facts().resources).toHaveLength(phase==='committed'?1:0);expect(facts().runs).toEqual([])})
it('active imports block maintenance and stopped tasks revoke all late submissions',()=>{const id=begin(Buffer.from('x'));expect(()=>store.handle({type:'maintenance.begin'})).toThrow();store.handle({type:'task.stop',task_id:task});expect(()=>chunk(id,Buffer.from('x'))).toThrow();expect(call('material.status',{operation_id:id}).state).toBe('cancelled');expect(facts().resources).toHaveLength(0)})
it('maintenance reservation refuses imports and stopped tasks cannot register',()=>{const token=(store.handle({type:'maintenance.begin'}) as any).reservation.token;expect(()=>register()).toThrow();store.handle({type:'maintenance.cancel',token});store.handle({type:'task.stop',task_id:task});expect(()=>register()).toThrow()})
it.each(['write','sync','rename','commit'])('injected %s failure retains source and never publishes half a resource',mode=>{const id=begin(Buffer.from('x'));if(mode==='write')vi.spyOn(fs,'writeSync').mockImplementation(()=>{throw Object.assign(Error('private path'),{code:'ENOSPC'})});else chunk(id,Buffer.from('x'));if(mode==='sync')vi.spyOn(fs,'fsyncSync').mockImplementation(()=>{throw Object.assign(Error('private path'),{code:'EIO'})});if(mode==='rename')vi.spyOn(fs,'renameSync').mockImplementation(()=>{throw Error('private path')});if(mode==='commit'){const db=new Database(join(root,'pliuna.sqlite'));db.exec("CREATE TRIGGER fail_import BEFORE INSERT ON resources BEGIN SELECT RAISE(ABORT,'fail'); END;");db.close()}expect(()=>mode==='write'?chunk(id,Buffer.from('x')):call('material.internal.finish',{operation_id:id})).toThrow();expect(facts().resources).toHaveLength(0);expect(call('material.status',{operation_id:id}).state).toBe('failed')})
it('modified destination is not committed',()=>{const id=begin(Buffer.from('x'));chunk(id,Buffer.from('x'));const stage=facts().stages[0] as any;fs.writeFileSync(join(root,'resources',stage.storage_key+'.tmp'),'y');expect(()=>call('material.internal.finish',{operation_id:id})).toThrow();expect(facts().resources).toHaveLength(0)})
it('UTF8 continuation never splits complete multi-byte characters',async()=>{const body=Buffer.from('字'.repeat(90000)),id=begin(body);for(let off=0;off<body.length;off+=262144)chunk(id,body.subarray(off,off+262144),off);const r=await call('material.internal.finish',{operation_id:id});let text='',offset=0;do{const part=await call('material.read',{resource_id:r.resource.id,offset});text+=part.text;offset=part.next_offset}while(offset!==null);expect(text).toBe(body.toString());const first=await call('task.query',{query:{type:'read',input:{target:{kind:'resource',id:r.resource.id}}}});expect(first.representation).toBe('text/plain; charset=utf-8');expect(first.next_cursor).toBeTruthy();expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(32768)})
it('invalid UTF8 remains saved but is not represented as text',()=>{const r=save(Buffer.from([0xff]));expect(r.resource.media_type).toBe('application/octet-stream');expect(call('material.read',{resource_id:r.resource.id})).toMatchObject({content_available:false})})
it('reads enforce same-task access and refuse corrupted content',()=>{const r=save();const other=store.create('other').task.id;expect(()=>store.handle({type:'material.read',task_id:other,resource_id:r.resource.id})).toThrow();fs.writeFileSync(join(root,'resources',r.resource.id),'tampered');expect(()=>call('material.read',{resource_id:r.resource.id})).toThrow()})
it('reuses verified preview bytes across chunks and refuses a changed managed file', async () => {
 const body = Buffer.alloc(binaryPreviewChunk * 2 + 8, 33)
 Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]).copy(body)
 const operation = call('material.internal.register', { registration: materialRegistration(store,task), items: [{ display_name: 'large.png', source: 'file' }] }).items[0].operation_id
 begin(body, operation, 'application/octet-stream')
 for (let offset = 0; offset < body.length; offset += binaryPreviewChunk) chunk(operation, body.subarray(offset, offset + binaryPreviewChunk), offset)
 const { resource } = await call('material.internal.finish', { operation_id: operation })
 const verify = vi.spyOn(resourceReader, 'verifiedResource')
 const preview = (offset: number) => call('material.read', { resource_id: resource.id, representation: 'preview', offset })
 const first = await preview(0), second = await preview(first.next_offset)
 expect(second.next_offset).toBe(binaryPreviewChunk * 2)
 expect(Buffer.from(first.base64 + second.base64, 'base64')).toEqual(body.subarray(0, second.next_offset))
 expect(verify).toHaveBeenCalledTimes(1)
 const path = join(root, 'resources', resource.id)
 fs.writeFileSync(path + '.replacement', body)
 fs.renameSync(path + '.replacement', path)
 await expect(preview(second.next_offset)).rejects.toMatchObject({ code: 'RESOURCE_CORRUPT' })
 expect(verify).toHaveBeenCalledTimes(1)
})
it('task deletion retains file and complete source for separate explicit cleanup',()=>{const r=save();store.handle({type:'task.delete',task_id:task});expect(fs.existsSync(join(root,'resources',r.resource.id))).toBe(true);const candidate=(store.handle({type:'maintenance.resource.list'}) as any).items[0];expect(candidate.resource_id).toBe(r.resource.id);expect(candidate.phase).toBe('candidate')})
it('pages 21 operations and bounds registration queue',()=>{register(21);const first=call('material.list'),last=call('material.list',{before:first.next_before});expect(first.items).toHaveLength(20);expect(last.items).toHaveLength(1);expect(()=>register(30)).toThrow()})
it('reconciles the exact batch outside recent history without registering or transferring again', () => {
 const original = materialRegistration(store,task), absent = materialRegistration(store,task)
 const read = (registration = original, task_id = task) => call('material.activity', { task_id, registration })
 expect(read(absent)).toMatchObject({ state: 'unknown', items: [] })
 const items = call('material.internal.register', { registration: original, items: [{ display_name: 'original.txt', source: 'file' }] }).items
 register(21)
 expect(call('material.list').items.map((item: any) => item.operation_id)).not.toContain(items[0].operation_id)
 const before = facts()
 expect(read()).toMatchObject({ state: 'active', registration: original, items })
 expect(() => call('material.internal.register', { registration: original, items: [{ display_name: 'duplicate', source: 'file' }] })).toThrow(expect.objectContaining({ code: 'IMPORT_BATCH_CONFLICT' }))
 expect(() => read({ ...original, workspace_generation: 'unrelated' })).toThrow(expect.objectContaining({ code: 'WORKSPACE_CHANGED' }))
 expect(facts()).toEqual(before)
 const other = store.create('still active').task.id
 const otherReg = materialRegistration(store,other)
 call('material.internal.register', { task_id: other, registration: otherReg, items: [{ display_name:'peer', source:'text' }] })
 store.handle({ type: 'task.delete', task_id: task })
 expect(read()).toMatchObject({ state: 'task_gone', items: [] })
 expect(read(otherReg, other)).toMatchObject({ state: 'active' })
 store.close(); store = new RuntimeStore(root)
 expect(read(otherReg, other)).toMatchObject({ state: 'settled', items: [{ state: 'failed' }] })
 expect(read({ ...otherReg, batch_id: absent.batch_id }, other)).toMatchObject({ state: 'missing', items: [] })
 expect(() => call('material.internal.register', { task_id: other, registration: { ...otherReg, batch_id: absent.batch_id }, items: [{ display_name: 'late', source: 'text' }] })).toThrow(expect.objectContaining({ code: 'WORKSPACE_CHANGED' }))
 expect(() => read({ ...otherReg, batch_id: randomUUID() }, other)).toThrow(expect.objectContaining({ code: 'IMPORT_PROTOCOL_RETIRED' }))
})

it('settles only absent registrations and rejects late writes for that exact batch', () => {
 const late = materialRegistration(store, task), accepted = materialRegistration(store, task), other = store.create('other scope').task.id
 const registerBatch = (registration: typeof late, task_id = task) => call('material.internal.register', { task_id, registration, items: [{ display_name: 'exact.txt', source: 'file' }] })
 const status = (type: 'material.activity' | 'material.reconcile', registration: typeof late) => call(type, { registration })
 expect(status('material.activity', late)).toMatchObject({ state: 'unknown' })
 expect(status('material.reconcile', late)).toMatchObject({ state: 'missing', items: [] })
 expect(status('material.activity', late)).toMatchObject({ state: 'missing' })
 expect(() => registerBatch(late)).toThrow(expect.objectContaining({ code: 'IMPORT_BATCH_CLOSED' }))
 expect(facts().actions).toEqual([])
 expect(registerBatch(late, other).items).toHaveLength(1)
 const { items } = registerBatch(accepted)
 expect(status('material.reconcile', accepted)).toMatchObject({ state: 'active', items })
 call('material.cancel', { operation_id: items[0].operation_id })
 expect(status('material.reconcile', accepted)).toMatchObject({ state: 'settled', items: [{ state: 'cancelled' }] })
})

it('host schema forbids paths, oversized batches and model importing',()=>{expect(()=>validateIpc({type:'material.pick',task_id:task,path:'/private'})).toThrow();expect(()=>validateIpc({type:'material.internal.register',task_id:task,items:Array(51).fill({display_name:'x',source:'file'})})).toThrow();expect(()=>validateModel({type:'material.pick',task_id:task,registration:materialRegistration(store,task)})).toThrow()})
it('committed import is protected by recovery and remains readable after controlled restore',async()=>{
 const r=save(),token=(store.handle({type:'maintenance.begin'}) as any).reservation.token
 const { workspace_generation, runtime_epoch } = store.snapshot(task)
 const point=(await store.handle({type:'maintenance.create',token,inputs_saved:true,replace_id:null}) as any).active
 expect(point.resource_count).toBe(1)
 const gcToken=(store.handle({type:'maintenance.begin'}) as any).reservation.token,preview=store.handle({type:'maintenance.gc.preview',token:gcToken,inputs_saved:true}) as any
 expect(preview.items).toEqual([]);expect(preview.protected).toBeGreaterThan(0);store.handle({type:'maintenance.cancel',token:gcToken})
 save(Buffer.from('newer'));const restoreToken=(store.handle({type:'maintenance.begin'}) as any).reservation.token
 await store.handle({type:'maintenance.restore',token:restoreToken,point_id:point.id,database_sha256:point.database_sha256,inputs_saved:true,confirm_replace_newer_data:true})
 expect(() => store.handle({ type: 'maintenance.begin', expected_workspace: { workspace_generation, runtime_epoch } })).toThrow(expect.objectContaining({ code: 'WORKSPACE_CHANGED' }))
 expect(store.handle({ type: 'maintenance.status' })).toMatchObject({ phase: 'idle', reservation: null })
 expect(call('material.read',{resource_id:r.resource.id})).toMatchObject({text:'material'});expect(call('material.list').items).toHaveLength(1)
})
it.each(['chunk','finish'])('lost %s response never replays or downgrades committed success',async phase=>{
 const source=join(root,'lost.txt');fs.writeFileSync(source,'one');let count=0
 const proxy=new MaterialSources(async r=>{const result=store.handle(r);if(r.type==='material.internal.'+phase){count++;throw Error('UNKNOWN_RESULT')}return result},async()=>[source])
 const batch=await proxy.start({type:'material.pick',task_id:task,registration:materialRegistration(store,task)});await vi.waitFor(()=>expect(call('material.status',{operation_id:batch.items[0].operation_id}).state).toBe(phase==='finish'?'success':'failed'))
 expect(count).toBe(1);expect(facts().resources).toHaveLength(phase==='finish'?1:0)
})
it('native source proxy streams files, no paths persisted and selection cancel registers nothing',async()=>{const path=join(root,'input.txt');fs.writeFileSync(path,'source');const proxy=new MaterialSources(async r=>store.handle(r),async()=>[path]);const r=await proxy.start({type:'material.pick',task_id:task,registration:materialRegistration(store,task)});await vi.waitFor(()=>expect(call('material.status',{operation_id:r.items[0].operation_id}).state).toBe('success'));expect(JSON.stringify(facts())).not.toContain(path);const empty=new MaterialSources(async r=>store.handle(r),async()=>[]);expect(await empty.start({type:'material.pick',task_id:task,registration:materialRegistration(store,task)})).toMatchObject({cancelled:true,items:[]});expect(fs.readFileSync(path,'utf8')).toBe('source')})
it('cancelled native selection releases the source slot for a subsequent explicit import',async()=>{const proxy=new MaterialSources(async r=>store.handle(r),async()=>[]);expect(await proxy.start({type:'material.pick',task_id:task,registration:materialRegistration(store,task)})).toMatchObject({cancelled:true});const r=await proxy.start({type:'material.text',task_id:task,registration:materialRegistration(store,task),display_name:'after-cancel',text:'ready'});await vi.waitFor(()=>expect(call('material.status',{operation_id:r.items[0].operation_id}).state).toBe('success'))})
it.each(['symlink','directory','oversize','changed'])('native proxy reports unsafe source %s without modifying it',async mode=>{const path=join(root,'input.txt');fs.writeFileSync(path,'source');let source=path;if(mode==='symlink'){source+='.link';fs.symlinkSync(path,source)}if(mode==='directory')source=root;if(mode==='oversize')fs.truncateSync(path,268435457);const proxy=new MaterialSources(async r=>{const result=store.handle(r);if(mode==='changed'&&r.type==='material.internal.chunk')fs.writeFileSync(path,'changed');return result},async()=>[source]);const r=await proxy.start({type:'material.pick',task_id:task,registration:materialRegistration(store,task)});await vi.waitFor(()=>expect(call('material.status',{operation_id:r.items[0].operation_id}).state).toBe('failed'));expect(facts().resources).toHaveLength(0)})

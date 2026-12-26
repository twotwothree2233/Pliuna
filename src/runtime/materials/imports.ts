import { fileHandleStat, fileLstat, fileLstatSync, fileFstatSync, flushDirectorySync, managedFile, openExclusiveFileSync, openRegularFileSync, publishManagedFileSync, removeOwnedFileSync } from '../../platform/files'
import type Database from 'better-sqlite3'
import { createHash,randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { TextDecoder } from 'node:util'
import defaults from '../../shared/contracts/development-defaults.json'
import { ContractError } from '../../shared/validation'
import { pluginFileIdentity, readPluginResource, readResourceContent, verifiedResource, type Resource } from '../plugins/resource-reader'
import { binaryPreviewChunk, binaryPreviewLimit, binaryPreviewType, libraryPreviewLimit, libraryPreviewType } from '../../shared/material-formats'
import type { RestoreJournal } from '../storage/restore-journal'
import type { StorageLifecycle } from '../storage/lifecycle'
import type { MaterialActivity, MaterialImportFact, MaterialRegistration } from '../../shared/types'
import { isMaterialRemoved } from './removals'
import { catalogue } from '../library'
import { workspaceResourceRowSql } from '../learning/harness-identity'

type Row = Record<string, any>
type Transfer = { fd: number; key: string; stage: string; received: number; expected: number; hash: ReturnType<typeof createHash>; text: TextDecoder | null; media: string }
type VerifiedPreview = { resource: string; identity: string; bytes: Buffer }
const previewCacheEntries = 2
const now=()=>new Date().toISOString()
const fail=(code:string):never=>{throw new ContractError(code,'Material operation unavailable; query the original result. No automatic retry or source path access.')}
const materialBatch = `json_extract(request_json,'$.type')='material.import'`
export function currentMaterialRegistration(db: Database.Database): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='material_registration_v2'").get()
}
export class MaterialImports {
  private closed = false
  private transfers=new Map<string,Transfer>()
  private previews = new Map<string, VerifiedPreview>()
  private fencedBatches = new Set<string>()
  constructor(private db:Database.Database,private root:string,private epoch:string,private storage:StorageLifecycle,private journal:RestoreJournal,private record:(task:string,kind:string,data:unknown)=>void){
    db.exec(`CREATE INDEX IF NOT EXISTS material_registration_v2 ON actions(task_id,json_extract(request_json,'$.batch_id')) WHERE ${materialBatch}`)
  }
  private batch(task: string, batch: string) {
    return this.db.prepare(`SELECT * FROM actions WHERE task_id=? AND ${materialBatch} AND json_extract(request_json,'$.batch_id')=? ORDER BY rowid`).all(task,batch) as Row[]
  }
  private registration(row: Row): MaterialRegistration | undefined {
    const source = JSON.parse(row.source_json), { batch_id } = JSON.parse(row.request_json)
    if (source.workspace_generation && batch_id?.startsWith('material-v2:'))
      return { batch_id, expected_epoch: source.epoch, workspace_generation: source.workspace_generation }
  }
  private batchKey(task: string, registration: MaterialRegistration) {
    return JSON.stringify([task, registration.workspace_generation, registration.expected_epoch, registration.batch_id])
  }
  activity(task_id: string, registration: MaterialRegistration): MaterialActivity {
    const runtime_epoch = this.epoch, result = { task_id, registration, runtime_epoch, items: [] as MaterialImportFact[] }
    if (registration.workspace_generation !== this.journal.workspaceIdentity()) fail('WORKSPACE_CHANGED')
    const task = this.db.prepare('SELECT state FROM tasks WHERE id=?').get(task_id) as Row | undefined
    if (!task || task.state === 'deleting') return { ...result, state: 'task_gone' }
    const rows = this.batch(task_id, registration.batch_id).filter(row => {
      const saved = this.registration(row)
      return saved?.workspace_generation === registration.workspace_generation && saved.expected_epoch === registration.expected_epoch
    })
    if (!rows.length) return { ...result, state: registration.expected_epoch === this.epoch && !this.fencedBatches.has(this.batchKey(task_id, registration)) ? 'unknown' : 'missing' }
    return { ...result, state: rows.some(row => row.state !== 'ended') ? 'active' : 'settled', items: rows.map(row => this.public(row)) }
  }
  reconcile(task: string, registration: MaterialRegistration): MaterialActivity {
    const activity = this.activity(task, registration)
    if (activity.state !== 'unknown') return activity
    // The runtime handles the fence and registration synchronously in the same epoch.
    this.fencedBatches.add(this.batchKey(task, registration))
    return { ...activity, state: 'missing' }
  }
  private row(task:string,id:string):Row {
    const row=this.db.prepare("SELECT * FROM actions WHERE id=? AND task_id=? AND json_extract(request_json,'$.type')='material.import'").get(id,task) as Row|undefined
    if(!row)fail('IMPORT_NOT_FOUND');return row!
  }
  private qualify(task:string,id:string):Row {
    const row=this.row(task,id),source=JSON.parse(row.source_json),t=this.db.prepare('SELECT state FROM tasks WHERE id=?').get(task) as Row|undefined
    if(!row.commit_valid||row.state==='ended'||source.type!=='host_import'||source.epoch!==this.epoch||t?.state!=='active')fail('IMPORT_SOURCE_INVALID')
    return row
  }
  private public(row:Row) {
    const request=JSON.parse(row.request_json),result=row.result_json?JSON.parse(row.result_json):null
    const stage=this.db.prepare("SELECT received_bytes,expected_bytes FROM staging WHERE owner_id=? AND owner_kind='action'").get(row.id) as Row|undefined
    const resource = result?.resource ?? null
    const removed = resource !== null && (isMaterialRemoved(this.db, row.task_id, resource.id) ||
      this.db.prepare('SELECT removed FROM library_items WHERE resource_id=?').pluck().get(resource.id) === 1)
    const unbound = resource && !removed && this.db.prepare('SELECT 1 FROM library_bindings WHERE task_id=? AND resource_id=? AND active=0').get(row.task_id, resource.id)
    const registration = this.registration(row)
    const state: MaterialImportFact['state'] = row.state==='ended'?(row.result==='success'?'success':row.result==='cancelled'?'cancelled':'failed'):row.state==='registered'?'waiting':'importing'
    return {operation_id:row.id,batch_id:request.batch_id,...(registration ? { registration } : {}),display_name:request.display_name,source:request.source,retry_of:request.retry_of??null,state,code:result?.code??(row.state==='ended'&&row.result!=='success'?'IMPORT_INTERRUPTED':null),resource,removed,...(unbound ? { unbound: true } : {}),...(result?.reused ? { reused: true } : {}),received_bytes:stage?.received_bytes??resource?.byte_length??0,expected_bytes:stage?.expected_bytes??resource?.byte_length??null,created_at:row.created_at,ended_at:row.ended_at}
  }
  existingMaterial(hash: string, size: number, task: string | null) {
    const matches = this.db.prepare(`SELECT id,storage_key,sha256,size AS byte_length,media_type,title AS display_name,bound
      FROM (${catalogue}) WHERE removed=0 AND sha256=@hash AND size=@size ORDER BY bound DESC,created_at,id`)
      .all({ task, hash, size }) as (Resource & { display_name: string; media_type: string; bound: number })[]
    for (const match of matches) {
      if (task && isMaterialRemoved(this.db, task, match.id)) continue
      try { this.readText(match, 0) }
      catch (error) {
        if (error instanceof ContractError || (error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      const { id, sha256, byte_length, media_type, display_name } = match
      return { resource: { id, sha256, byte_length, media_type, display_name }, bound: !!match.bound }
    }
  }
  private remove(task: string, resource: string) {
    return this.db.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM task_resources WHERE task_id=? AND resource_id=?').get(task, resource)) fail('IMPORT_NOT_FOUND')
      if (!isMaterialRemoved(this.db, task, resource)) this.record(task, 'material.removed', { resource_id: resource })
      this.previews.delete(JSON.stringify([task, resource]))
      return { resource_id: resource, removed: true }
    })()
  }
  handle(r:Row):unknown {
    if(r.type==='material.list'){
      const rows=this.db.prepare("SELECT rowid ordinal,* FROM actions WHERE task_id=? AND json_extract(request_json,'$.type')='material.import' AND rowid<? ORDER BY rowid DESC LIMIT 21").all(r.task_id,r.before??Number.MAX_SAFE_INTEGER) as Row[]
      return {items:rows.slice(0,20).map(row=>this.public(row)),next_before:rows.length>20?rows[19]!.ordinal:null}
    }
    if(r.type==='material.status')return this.public(this.row(r.task_id,r.operation_id))
    if(r.type==='material.delete')return this.remove(r.task_id,r.resource_id)
    if(r.type==='material.cancel')return this.end(r.task_id,r.operation_id,'cancelled','IMPORT_CANCELLED')
    if(r.type==='material.internal.fail')return this.end(r.task_id,r.operation_id,'failure',r.code)
    if(r.type==='material.read')return r.representation === 'preview' ? this.preview(r.task_id, r.resource_id, r.offset ?? 0) : this.read(r.task_id,r.resource_id,r.offset??0)
    if(r.type==='material.internal.register'){
      const registration: MaterialRegistration = r.registration, batch = registration.batch_id, ids: string[] = []
      if (registration.workspace_generation !== this.journal.workspaceIdentity() || registration.expected_epoch !== this.epoch) fail('WORKSPACE_CHANGED')
      if (this.fencedBatches.has(this.batchKey(r.task_id, registration))) fail('IMPORT_BATCH_CLOSED')
      return this.db.transaction(() => {
      if (this.batch(r.task_id, batch).length) fail('IMPORT_BATCH_CONFLICT')
      const task=this.db.prepare('SELECT state FROM tasks WHERE id=? AND NOT EXISTS (SELECT 1 FROM task_organization WHERE task_id=tasks.id AND archived=1)').get(r.task_id) as Row|undefined
      if(task?.state!=='active')fail('IMPORT_TASK_INACTIVE')
      const live=(this.db.prepare("SELECT count(*) n FROM actions WHERE state!='ended' AND json_extract(request_json,'$.type')='material.import'").get() as Row).n
      if(live+r.items.length>50)fail('IMPORT_QUEUE_FULL')
      if(r.retry_of&&(r.items.length!==1||this.row(r.task_id,r.retry_of).state!=='ended'||!['failure','not_executed'].includes(this.row(r.task_id,r.retry_of).result)))fail('IMPORT_RETRY_INVALID')
      for(const item of r.items){const id=randomUUID();ids.push(id);const display=item.display_name.replace(/[\x00-\x1f\x7f/\\]/g,'_').slice(0,200)
        this.db.prepare("INSERT INTO actions (id,task_id,kind,state,source_json,request_json,commit_valid,created_at) VALUES (?,?,'mutation','registered',?,?,1,?)").run(id,r.task_id,JSON.stringify({type:'host_import',epoch:this.epoch,workspace_generation:registration.workspace_generation}),JSON.stringify({type:'material.import',batch_id:batch,display_name:display,source:item.source,...(r.retry_of?{retry_of:r.retry_of}:{})}),now())
      }
      return {batch_id:batch,items:ids.map(id=>this.public(this.row(r.task_id,id)))}
      }).immediate()
    }
    const row=this.qualify(r.task_id,r.operation_id)
    try {
      if(r.type==='material.internal.begin'){
        if(row.state!=='registered'||this.transfers.has(row.id))fail('IMPORT_SEQUENCE_INVALID')
        const key=row.id,stage=randomUUID()
        this.journal.assertResource({id:key,storage_key:key})
        this.db.transaction(()=>{
          this.db.prepare("INSERT INTO staging (id,task_id,owner_kind,owner_id,runtime_epoch,state,storage_key,expected_bytes,sha256,created_at) VALUES (?,?,'action',?,?,'receiving',?,?,NULL,?)").run(stage,r.task_id,row.id,this.epoch,key,r.byte_length,now())
          this.db.prepare("UPDATE actions SET state='executing',request_json=? WHERE id=?").run(JSON.stringify({...JSON.parse(row.request_json),byte_length:r.byte_length,media_type:r.media_type}),row.id)
        })()
        const fd=openExclusiveFileSync(managedFile(this.root,'resources',key+'.tmp'))
        this.transfers.set(row.id,{fd,key,stage,received:0,expected:r.byte_length,hash:createHash('sha256'),text:r.media_type.startsWith('text/')?new TextDecoder('utf-8',{fatal:true}):null,media:r.media_type})
      }else{
        const t=this.transfers.get(row.id);if(!t)fail('IMPORT_SEQUENCE_INVALID')
        if(r.type==='material.internal.chunk'){
          const body=Buffer.from(r.data,'base64')
          if(body.toString('base64')!==r.data||!body.length||body.length>defaults.transport.upload_chunk_bytes||r.offset!==t!.received||t!.received+body.length>t!.expected)fail('IMPORT_SEQUENCE_INVALID')
          if(t!.text){try{t!.text.decode(body,{stream:true})}catch{t!.text=null;t!.media='application/octet-stream'}}
          let written=0;while(written<body.length){const n=fs.writeSync(t!.fd,body,written,body.length-written,t!.received+written);if(!n)fail('IMPORT_WRITE_FAILED');written+=n}
          t!.hash.update(body);t!.received+=body.length
          this.db.prepare('UPDATE staging SET received_bytes=? WHERE id=?').run(t!.received,t!.stage)
        }else if(r.type==='material.internal.finish'){
          if(t!.received!==t!.expected)fail('IMPORT_LENGTH_MISMATCH')
          if(t!.text){try{t!.text.decode()}catch{t!.media='application/octet-stream'}}
          const owned = fileFstatSync(t!.fd)
          fs.fsyncSync(t!.fd);fs.closeSync(t!.fd);t!.fd=-1
          const hash=t!.hash.digest('hex'),temporary=join(this.root,'resources',t!.key+'.tmp'),stat=fileLstatSync(temporary)
          if(!stat.isFile()||stat.nlink!==1||stat.size!==t!.expected)fail('IMPORT_FILE_CHANGED')
          publishManagedFileSync(temporary,managedFile(this.root,'resources',t!.key));this.sync()
          this.db.prepare("UPDATE staging SET state='prepared',sha256=? WHERE id=?").run(hash,t!.stage)
          const commit = () => { if (this.closed) fail('IMPORT_SOURCE_INVALID'); this.db.transaction(()=>{
            this.qualify(r.task_id,row.id);this.journal.assertResource({id:t!.key,storage_key:t!.key})
            const existing = this.existingMaterial(hash, t!.expected, r.task_id)
            const resource = existing?.resource ?? { id: t!.key, sha256: hash, byte_length: t!.expected, media_type: t!.media, display_name: JSON.parse(row.request_json).display_name }
            if (existing) {
              if (!existing.bound) {
                this.db.prepare('INSERT OR IGNORE INTO task_resources VALUES (?,?)').run(r.task_id, resource.id)
                this.db.prepare('INSERT INTO library_bindings VALUES (?,?,1) ON CONFLICT(task_id,resource_id) DO UPDATE SET active=1').run(r.task_id, resource.id)
                this.db.prepare('UPDATE library_items SET revision=revision+1 WHERE resource_id=?').run(resource.id)
                this.record(r.task_id, 'library.bound', { resource_id: resource.id })
              }
              removeOwnedFileSync(managedFile(this.root, 'resources', t!.key), owned)
              this.sync()
              this.db.prepare("DELETE FROM staging WHERE id=? AND owner_id=? AND state='prepared'").run(t!.stage, row.id)
            } else {
              this.db.prepare('INSERT INTO resources VALUES (?,?,?,?,?,?,?)').run(t!.key,t!.key,hash,t!.expected,t!.media,resource.display_name,now())
              this.db.prepare('INSERT INTO task_resources VALUES (?,?)').run(r.task_id,t!.key)
              this.storage.commit(t!.stage,t!.key)
              this.record(r.task_id,'material.imported',{action_id:row.id,resource_id:t!.key})
              this.db.prepare('UPDATE library_jobs SET job_id=? WHERE resource_id=?').run(row.id,t!.key)
            }
            const result = existing ? { resource, reused: true } : { resource }
            this.db.prepare("UPDATE actions SET state='ended',result='success',commit_valid=0,authorization_json=?,result_json=?,ended_at=? WHERE id=?").run('{"basis":"explicit_host_import"}',JSON.stringify(result),now(),row.id)
          })(); this.transfers.delete(row.id); return this.public(this.row(r.task_id,row.id)) }
          const resource = { id: t!.key, storage_key: t!.key, sha256: hash, byte_length: t!.expected }
          if (t!.expected > 262144) return verifiedResource(this.root, resource, async () => {}, undefined, t!.media.startsWith('text/')).then(commit).catch(error => { if (!this.closed) this.end(r.task_id,row.id,'failure',error instanceof ContractError ? error.code : 'IMPORT_SAVE_FAILED'); throw new ContractError('IMPORT_SAVE_FAILED','Material final verification failed; query the original operation') })
          this.readText(resource,0); return commit()
        }else fail('IMPORT_SEQUENCE_INVALID')
      }
      return this.public(this.row(r.task_id,row.id))
    }catch(e){this.end(r.task_id,row.id,'failure',e instanceof ContractError?e.code:'IMPORT_SAVE_FAILED');throw e instanceof ContractError?e:new ContractError('IMPORT_SAVE_FAILED','Material save failed; original source was not changed')}
  }
  private sync():void {flushDirectorySync(managedFile(this.root,'resources'))}
  private end(task:string,id:string,result:string,code:string):unknown {
    const row=this.row(task,id);if(row.state==='ended')return this.public(row)
    this.db.prepare("UPDATE actions SET state='ended',result=?,commit_valid=0,result_json=?,ended_at=? WHERE id=?").run(result,JSON.stringify({code}),now(),id)
    const t=this.transfers.get(id);if(t){if(t.fd>=0)fs.closeSync(t.fd);this.transfers.delete(id)}
    this.storage.failed(id);return this.public(this.row(task,id))
  }
  cancelTask(task:string):void {for(const r of this.db.prepare("SELECT id FROM actions WHERE task_id=? AND state!='ended' AND json_extract(request_json,'$.type')='material.import'").all(task) as Row[])this.end(task,r.id,'cancelled','IMPORT_TASK_STOPPED')}
  close():void {this.closed=true;for(const t of this.transfers.values())if(t.fd>=0)fs.closeSync(t.fd);this.transfers.clear();this.previews.clear()}
  libraryPreview(id: string, version: string, offset: number) {
    return this.preview(null, id, offset, version)
  }
  private async preview(task: string | null, id: string, offset: number, version?: string) {
    const resource = () => (task === null
      ? this.db.prepare(`SELECT id,storage_key,sha256,size AS byte_length,title AS display_name,media_type FROM (${catalogue}) WHERE id=@id AND removed=0 AND sha256=@version`).get({ task, id, version })
      : this.db.prepare(workspaceResourceRowSql).get(task, id)) as (Resource & { display_name: string; media_type: string }) | undefined
    const r = resource()
    if (!r) throw new ContractError('IMPORT_NOT_FOUND', 'Material is not available in this task')
    const mime = (task === null ? libraryPreviewType : binaryPreviewType)(r.display_name, r.media_type)
    if (!mime) throw new ContractError('UNSUPPORTED_REPRESENTATION', 'Material does not support binary preview')
    const original = JSON.stringify(r), key = JSON.stringify([task, id])
    const valid = () => {
      if (this.closed || !this.db.open || JSON.stringify(resource()) !== original) throw new ContractError('RESOURCE_CORRUPT', 'Material changed during preview')
      this.journal.assertResource(r)
    }
    valid()
    if (mime === 'text/plain') {
      const part = await readResourceContent(this.root, r, offset, r.byte_length, 32000, valid)
      return { data: { text: part.text }, next_cursor: part.end < r.byte_length ? String(part.end) : null, content_version: r.sha256 }
    }
    if (r.byte_length > (task === null ? libraryPreviewLimit : binaryPreviewLimit)) throw new ContractError('PREVIEW_TOO_LARGE', 'Preview size limit exceeded')
    if (!Number.isSafeInteger(offset) || offset < 0 || offset % binaryPreviewChunk !== 0 || offset >= r.byte_length) throw new ContractError('RESOURCE_RANGE_INVALID', 'Preview requires a bounded chunk offset')
    let preview = this.previews.get(key)
    if (preview) {
      const current = await fileLstat(managedFile(this.root, 'resources', r.storage_key)).catch(() => null)
      if (!current || preview.resource !== original || preview.identity !== pluginFileIdentity(current)) {
        this.previews.delete(key)
        if (offset !== 0) throw new ContractError('RESOURCE_CORRUPT', 'Material changed during preview')
        preview = undefined
      }
    }
    preview ??= await verifiedResource(this.root, r, async file => {
      const bytes = Buffer.alloc(r.byte_length)
      for (let read = 0; read < bytes.length;) {
        const { bytesRead } = await file.read(bytes, read, bytes.length - read, read)
        if (!bytesRead) throw new ContractError('RESOURCE_CORRUPT', 'Material preview is incomplete')
        read += bytesRead
      }
      if (!hasPreviewSignature(mime, bytes.subarray(0, 12))) throw new ContractError('UNSUPPORTED_REPRESENTATION', 'Material bytes do not match the preview format')
      return { resource: original, identity: pluginFileIdentity(await fileHandleStat(file)), bytes }
    }, valid)
    valid()
    this.previews.delete(key)
    this.previews.set(key, preview)
    if (this.previews.size > previewCacheEntries) this.previews.delete(this.previews.keys().next().value!)
    const end = Math.min(offset + binaryPreviewChunk, r.byte_length), bytes = preview.bytes.subarray(offset, end)
    return { base64: bytes.toString('base64'), mime, offset, byte_length: r.byte_length, content_version: r.sha256, next_offset: end < r.byte_length ? end : null }
  }
  private read(task:string,id:string,offset:number):unknown {
    const r=this.db.prepare(workspaceResourceRowSql).get(task,id) as Row|undefined
    if(!r)fail('IMPORT_NOT_FOUND');this.journal.assertResource(r!)
    if(r!.media_type!=='text/plain; charset=utf-8')return {id,content_available:false,reason:'UNSUPPORTED_REPRESENTATION'}
    if(!Number.isSafeInteger(offset)||offset<0||offset>r!.byte_length)fail('INVALID_RANGE')
    if (r!.byte_length > 262144) {
      const frozen = JSON.stringify(r)
      return readPluginResource(this.root, r as any, offset).then(part => {
        if (this.closed || !this.db.open) fail('IMPORT_SOURCE_INVALID')
        const current = this.db.prepare(workspaceResourceRowSql).get(task,id)
        if (!current || JSON.stringify(current)!==frozen) fail('RESOURCE_CORRUPT')
        this.journal.assertResource(r!); return { id,sha256:r!.sha256,offset,content_available:true,...part }
      })
    }
    return this.readText(r!,offset)
  }
  readText(r:Row,offset:number):Row {
    this.journal.assertResource(r)
    if(!Number.isSafeInteger(r.byte_length)||r.byte_length<0||r.byte_length>defaults.transport.resource_bytes)fail('RESOURCE_CORRUPT')
    if(!Number.isSafeInteger(offset)||offset<0||offset>r.byte_length)fail('INVALID_RANGE')
    if(!/^[A-Za-z0-9_-]+$/.test(r.storage_key))fail('RESOURCE_CORRUPT')
    const id=r.id,path=managedFile(this.root,'resources',r.storage_key),initial=fileLstatSync(path)
    if(!/^[A-Za-z0-9_-]+$/.test(r!.storage_key)||!initial.isFile()||initial.nlink!==1||initial.size!==r!.byte_length)fail('RESOURCE_CORRUPT')
    const fd=openRegularFileSync(path)
    try {
      const open=fileFstatSync(fd);if(open.ino!==initial.ino||open.dev!==initial.dev)fail('RESOURCE_CORRUPT')
      const hash=createHash('sha256'),buffer=Buffer.alloc(defaults.transport.upload_chunk_bytes);let pos=0
      while(pos<initial.size){const n=fs.readSync(fd,buffer,0,Math.min(buffer.length,initial.size-pos),pos);if(!n)fail('RESOURCE_CORRUPT');hash.update(buffer.subarray(0,n));pos+=n}
      const end=fileFstatSync(fd);if(end.size!==initial.size||end.mtimeMs!==initial.mtimeMs||end.ctimeMs!==initial.ctimeMs||hash.digest('hex')!==r!.sha256)fail('RESOURCE_CORRUPT')
      const piece=Buffer.alloc(Math.min(4096,r!.byte_length-offset)),n=piece.length?fs.readSync(fd,piece,0,piece.length,offset):0
      let stop=n;if(offset+stop<r!.byte_length){let start=stop-1;while(start>=0&&(piece[start]!&0xc0)===0x80)start--;if(start>=0){const first=piece[start]!,needed=first<128?1:first<224?2:first<240?3:4;if(stop-start<needed)stop=start}}
      let text:string;try{text=new TextDecoder('utf-8',{fatal:true}).decode(piece.subarray(0,stop))}catch{if(r.media_type==='text/plain; charset=utf-8')return fail('RESOURCE_CORRUPT');text=''}
      const final=fileFstatSync(fd),current=fileLstatSync(path)
      if([final,current].some(s=>s.ino!==initial.ino||s.dev!==initial.dev||s.size!==initial.size||s.mtimeMs!==initial.mtimeMs||s.ctimeMs!==initial.ctimeMs))fail('RESOURCE_CORRUPT')
      return {id,sha256:r!.sha256,text,offset,next_offset:offset+stop<r!.byte_length?offset+stop:null,content_available:true,truncated:offset+stop<r!.byte_length}
    }finally{fs.closeSync(fd)}
  }
}

function hasPreviewSignature(mime: string, bytes: Buffer): boolean {
  const ascii = (start: number, end: number) => bytes.toString('latin1', start, end)
  switch (mime) {
    case 'application/pdf': return bytes.indexOf('%PDF-') === 0
    case 'image/png': return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    case 'image/jpeg': return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(ascii(0, 6))
    case 'image/webp': return ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP'
    case 'image/bmp': return ascii(0, 2) === 'BM'
    case 'image/avif': return ['ftypavif', 'ftypavis'].includes(ascii(4, 12))
    case 'audio/mpeg': return ascii(0, 3) === 'ID3' || (bytes[0] === 255 && (bytes[1]! & 224) === 224)
    case 'audio/wav': return ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE'
    case 'audio/ogg': return ascii(0, 4) === 'OggS'
    case 'audio/flac': return ascii(0, 4) === 'fLaC'
    case 'audio/mp4': case 'video/mp4': return ascii(4, 8) === 'ftyp'
    case 'video/webm': return bytes.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]))
    default: return false
  }
}

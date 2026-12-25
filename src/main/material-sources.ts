import { fileLstatSync, fileFstatSync, type FileStat, openRegularFileSync, regularFile } from '../platform/files'
import fs from 'node:fs'
import { basename } from 'node:path'
import { isTextMaterialName } from '../shared/material-formats'
import { setImmediate } from 'node:timers/promises'
import defaults from '../shared/contracts/development-defaults.json'
import type { MaterialRegistration } from '../shared/types'
type Row=Record<string,any>
export class MaterialSources {
  private active=false
  private admitting?: { task: string; registration: MaterialRegistration }
  constructor(private call:(r:Row)=>Promise<any>,private choose:()=>Promise<string[]>){}
  async standalone(paths?: string[]) {
    const files = paths ?? await this.choose()
    if (files.length > 50) throw Error('IMPORT_BATCH_LIMIT')
    let remaining = 16 * 1024 * 1024
    return files.map(path => {
      const fd = openRegularFileSync(path)
      try {
        const before = regularFile(fileFstatSync(fd))
        if (before.size > remaining) throw Error('IMPORT_TOO_LARGE')
        const body = Buffer.alloc(before.size)
        const received = fs.readSync(fd, body, 0, body.length, 0)
        const after = fileFstatSync(fd)
        if (received !== before.size || before.ctimeMs !== after.ctimeMs || before.size !== after.size) throw Error('IMPORT_SOURCE_CHANGED')
        remaining -= received
        const display_name = basename(path).slice(0,200)
        return { display_name, body: body.toString('base64'), textual: isTextMaterialName(display_name) }
      } finally { fs.closeSync(fd) }
    })
  }
  isAdmitting(task: string, registration: MaterialRegistration): boolean {
    const admission = this.admitting, pending = admission?.registration
    return admission?.task === task && pending?.batch_id === registration.batch_id &&
      pending.expected_epoch === registration.expected_epoch && pending.workspace_generation === registration.workspace_generation
  }
  async start(r:Row, dropped?: string[]):Promise<any>{
    if(this.active)throw Error('IMPORT_BUSY')
    this.active=true
    this.admitting = { task: r.task_id, registration: r.registration }
    try{
      const files=r.type==='material.pick'?dropped ?? await this.choose():[]
      if(r.type==='material.pick'&&!files.length){this.active=false;return {cancelled:true,items:[]}}
      if(files.length>50)throw Error('IMPORT_BATCH_LIMIT')
      const sources=r.type==='material.text'?[{name:r.display_name,text:r.text,path:null}]:files.map(path=>({name:basename(path).slice(0,200),path,text:null}))
      const registered=await this.call({type:'material.internal.register',task_id:r.task_id,registration:r.registration,items:sources.map(s=>({display_name:s.name,source:s.path?'file':'text'})),...(r.retry_of?{retry_of:r.retry_of}:{})})
      void this.transfer(r.task_id,sources,registered.items).catch(()=>{}).finally(()=>{this.active=false})
      return registered
    }catch(e){this.active=false;throw e}
    finally { this.admitting = undefined }
  }
  private async transfer(task:string,sources:{name:string;path:string|null;text:string|null}[],items:Row[]):Promise<void>{
    for(let i=0;i<sources.length;i++){
      const source=sources[i]!,id=items[i]!.operation_id;let fd:number|undefined
      const call=(type:string,extra:Row={})=>this.call({type,task_id:task,operation_id:id,...extra})
      try{
        const status=await call('material.status');if(status.state!=='waiting')continue
        let initial:FileStat|undefined,body:Buffer|undefined,size:number
        if(source.path){
          initial=fileLstatSync(source.path)
          try { regularFile(initial) } catch { throw Error('IMPORT_UNSAFE_SOURCE') }
          size=initial.size;if(size>defaults.transport.resource_bytes)throw Error('IMPORT_TOO_LARGE')
          fd=openRegularFileSync(source.path)
          const opened=fileFstatSync(fd);if(opened.ino!==initial.ino||opened.dev!==initial.dev)throw Error('IMPORT_SOURCE_CHANGED')
        }else{body=Buffer.from(source.text!,'utf8');size=body.length;if(size>defaults.resource.inline_bytes)throw Error('IMPORT_TOO_LARGE')}
        const textual=!source.path||isTextMaterialName(source.name)
        await call('material.internal.begin',{byte_length:size,media_type:textual?'text/plain; charset=utf-8':'application/octet-stream'})
        const buffer=Buffer.alloc(defaults.transport.upload_chunk_bytes);let offset=0
        while(offset<size){
          const n=body?Math.min(buffer.length,size-offset):fs.readSync(fd!,buffer,0,Math.min(buffer.length,size-offset),offset)
          if(!n)throw Error('IMPORT_SOURCE_CHANGED')
          const chunk=body?body.subarray(offset,offset+n):buffer.subarray(0,n)
          await call('material.internal.chunk',{offset,data:chunk.toString('base64')});offset+=n;await setImmediate()
        }
        if(source.path){const end=fileFstatSync(fd!),path=fileLstatSync(source.path);if([end,path].some(s=>s.ino!==initial!.ino||s.dev!==initial!.dev||s.size!==initial!.size||s.mtimeMs!==initial!.mtimeMs||s.ctimeMs!==initial!.ctimeMs))throw Error('IMPORT_SOURCE_CHANGED')}
        await call('material.internal.finish')
      }catch(e){const code=(e as Error).message;await call('material.internal.fail',{code:['IMPORT_UNSAFE_SOURCE','IMPORT_TOO_LARGE','IMPORT_SOURCE_CHANGED'].includes(code)?code:'IMPORT_SOURCE_UNAVAILABLE'}).catch(()=>{})}
      finally{if(fd!==undefined)fs.closeSync(fd)}
    }
  }
}

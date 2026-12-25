import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { crc32 } from 'node:zlib'
import { entryExistsSync, flushDirectorySync, managedFile, openExclusiveFileSync, openRegularFileSync, publishPreparedFileSync } from '../platform/files'
import { ContractError } from '../shared/validation'
import { digest, publishResourceFile, resourceBody } from './resources'
import { describeDatabase, verifyDatabase } from './restore-journal'
import { assertCurrentBusinessFormat } from './schema-upgrade'

const maximum = 128 * 1024 * 1024
const reject = (code='ARCHIVE_INVALID'):never => { throw new ContractError(code,'备份格式、完整性或兼容性检查未通过') }
type Entry = [string,Buffer]
type Resource = Parameters<typeof resourceBody>[1]

function space(folder:string, bytes:number) {
  const disk = fs.statfsSync(folder)
  if (disk.bavail * disk.bsize < bytes + 16*1024*1024) reject('ARCHIVE_SPACE')
}

function zip(entries:Entry[]) {
  const local:Buffer[] = [], directory:Buffer[] = []
  let offset = 0, size = 0
  if (entries.length>10002) reject('ARCHIVE_LIMIT')
  for (const [name,body] of entries) {
    const filename = Buffer.from(name), header = Buffer.alloc(30), central = Buffer.alloc(46)
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20,4); header.writeUInt16LE(33,12)
    header.writeUInt32LE(crc32(body),14); header.writeUInt32LE(body.length,18); header.writeUInt32LE(body.length,22)
    header.writeUInt16LE(filename.length,26)
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20,4); header.copy(central,6,4)
    central.writeUInt32LE(offset,42); directory.push(central,filename); size+=central.length+filename.length
    local.push(header,filename,body); offset+=header.length+filename.length+body.length
    if (offset+size+22>maximum) reject('ARCHIVE_LIMIT')
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length,8); end.writeUInt16LE(entries.length,10)
  end.writeUInt32LE(size,12); end.writeUInt32LE(offset,16)
  return Buffer.concat([...local,...directory,end])
}

function pack(entries:Entry[],created_at:string) {
  const files = entries.map(([name,data]) => ({name,bytes:data.length,sha256:digest(data)}))
  return zip([['manifest.json',Buffer.from(JSON.stringify({format:'pliuna',version:1,created_at,files}))],...entries])
}

function unpack(bytes:Buffer) {
  let offset=0
  const entries:Entry[]=[]
  while (offset+30<=bytes.length && bytes.readUInt32LE(offset)===0x04034b50) {
    const start=offset+30, content=start+bytes.readUInt16LE(offset+26), end=content+bytes.readUInt32LE(offset+18)
    if (end>bytes.length || entries.length>=10002 || content-start>200) reject()
    const name=bytes.toString('utf8',start,content)
    if (entries.length<2 ? name!==['manifest.json','workspace.sqlite'][entries.length] : !/^resources\/[a-zA-Z0-9_-]+$/.test(name)) reject()
    entries.push([name,bytes.subarray(content,end)]); offset=end
  }
  if (entries.length<2 || entries[0]![1].length>4*1024*1024) reject()
  let created_at:unknown
  try { created_at=JSON.parse(entries.shift()![1].toString()).created_at } catch { return reject() }
  if (typeof created_at!=='string' || !Number.isFinite(Date.parse(created_at)) || !pack(entries,created_at).equals(bytes)) return reject()
  return {created_at,entries}
}

function databaseSize(db:Database.Database) {
  return Number(db.pragma('page_count',{simple:true}))*Number(db.pragma('page_size',{simple:true}))
}

export async function exportWorkspace(db:Database.Database,root:string,file:string) {
  if (entryExistsSync(file)) reject('EEXIST')
  assertCurrentBusinessFormat(db)
  const image=describeDatabase(db,''), resources=image.resources as Resource[]
  const estimate=databaseSize(db)+resources.reduce((total,item)=>total+item.byte_length,0)
  if (estimate>maximum || resources.length>10000) reject('ARCHIVE_LIMIT')
  space(root,databaseSize(db)); space(dirname(file),estimate)
  const folder=fs.mkdtempSync(join(root,'archive-')), database=join(folder,'workspace.sqlite')
  try {
    await db.backup(database)
    const copy=new Database(database,{fileMustExist:true})
    try {
      copy.pragma('journal_mode=DELETE'); copy.pragma('secure_delete=ON')
      copy.exec('DELETE FROM recovery_resources; DELETE FROM recovery_tasks; DELETE FROM recovery_points; DELETE FROM workspace_operation_receipts')
      verifyDatabase(copy,root,[],image)
    } finally { copy.close() }
    const entries:Entry[]=[['workspace.sqlite',fs.readFileSync(database)]]
    for (const item of resources) entries.push([`resources/${item.storage_key}`,resourceBody(root,item)])
    const bytes=pack(entries,new Date().toISOString())
    space(dirname(file),bytes.length)
    const temporary=join(dirname(file),`.pliuna-${randomUUID()}.tmp`), handle=openExclusiveFileSync(temporary)
    try {
      try { fs.writeFileSync(handle,bytes); fs.fsyncSync(handle) } finally { fs.closeSync(handle) }
      publishPreparedFileSync(temporary,file)
    } finally { if (entryExistsSync(temporary)) fs.unlinkSync(temporary) }
    flushDirectorySync(dirname(file))
    return {job_id:randomUUID(),bytes:bytes.length,resources:resources.length,tasks:image.tasks.length}
  } finally { fs.rmSync(folder,{recursive:true,force:true}) }
}

const schema = (db:Database.Database) => JSON.stringify(db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all())
export function inspectWorkspace(db:Database.Database,root:string,file:string,deleted:string[],expected?:string) {
  const handle=openRegularFileSync(file)
  let bytes:Buffer
  try {
    const size=fs.fstatSync(handle).size
    if (size>maximum) reject('ARCHIVE_LIMIT')
    bytes=Buffer.alloc(size)
    if (fs.readSync(handle,bytes)!==size) reject()
  } finally { fs.closeSync(handle) }
  const hash=digest(bytes)
  if (expected && hash!==expected) reject('STALE_PREVIEW')
  const {created_at,entries}=unpack(bytes), database=entries.shift()![1]
  space(root,bytes.length*2+database.length+databaseSize(db)*2)
  const folder=fs.mkdtempSync(join(root,'archive-')), path=join(folder,'workspace.sqlite')
  try {
    fs.writeFileSync(path,database,{mode:0o600,flag:'wx'})
    fs.mkdirSync(join(folder,'resources'),{mode:0o700})
    const copy=new Database(path,{readonly:true,fileMustExist:true})
    try {
      copy.pragma('trusted_schema=OFF')
      if (schema(copy)!==schema(db)) reject('ARCHIVE_SCHEMA')
      assertCurrentBusinessFormat(copy)
      const image=describeDatabase(copy,''), resources=image.resources as Resource[]
      if (resources.length!==entries.length || copy.prepare('SELECT 1 FROM recovery_points UNION ALL SELECT 1 FROM workspace_operation_receipts LIMIT 1').get()) reject()
      resources.forEach((item,index) => {
        const [name,body]=entries[index]!
        if (name!==`resources/${item.storage_key}` || body.length!==item.byte_length || digest(body)!==item.sha256) reject()
        publishResourceFile(folder,item.storage_key,body)
        if (fs.existsSync(managedFile(root,'resources',item.storage_key))) resourceBody(root,item)
      })
      verifyDatabase(copy,folder,deleted,image)
      return {hash,created_at,image,resources,database,entries}
    } finally { copy.close() }
  } finally { fs.rmSync(folder,{recursive:true,force:true}) }
}

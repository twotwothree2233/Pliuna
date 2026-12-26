import Ajv from 'ajv'
import type Database from 'better-sqlite3'
import type { LearningLink, LearningLinksRequest } from '../../shared/learning-presentation'
import type { SourceRef } from '../../shared/types'
import { ContractError } from '../../shared/validation'
import type { ObjectQueries } from '../workspace/queries'
import { materialReleaseSql, materialVersionSql } from './material-publication'

const id = { type:'string',minLength:1,maxLength:200 }
const number = { type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER }
const shape = (fields:object, optional = {}) => ({ type:'object',properties:{...fields,...optional},required:Object.keys(fields),additionalProperties:false })
const query = (action:string, ref:object) => shape({ type:{const:'host.learning.links'},task_id:id,action:{const:action},ref },{cursor:{...id,maxLength:1024},limit:{type:'integer',minimum:1,maximum:100}})
const valid = new Ajv().compile<LearningLinksRequest>({oneOf:[
  query('forward',shape({document_id:id,version:id},{block_id:id})),
  query('reverse',shape({resource_id:id,version:id},{page:{...number,minimum:1},start_offset:number,end_offset:number,document_id:id,document_version:id}))
]})

export function learningLinks(db:Database.Database, queries:ObjectQueries, input:unknown, check:(task:string,ref:SourceRef) => string) {
  if (!valid(input)) throw new ContractError('INVALID_REQUEST','引用查询格式不正确')
  const reverse = input.action === 'reverse' ? input.ref : undefined
  if (reverse && ((reverse.start_offset === undefined) !== (reverse.end_offset === undefined) || reverse.end_offset !== undefined && reverse.end_offset <= reverse.start_offset! || !!reverse.document_id !== !!reverse.document_version))
    throw new ContractError('INVALID_REQUEST','请提供完整的引用范围及版本')
  const task = input.task_id, document = input.ref.document_id ?? null
  const version = input.action === 'forward' ? input.ref.version : input.ref.document_version ?? null
  const params = {task,document,version}
  const publications = `FROM learning_material_releases release JOIN harness_content_heads head USING(task_id,document_id)
    JOIN harness_content_versions edition ON edition.task_id=release.task_id AND edition.document_id=release.document_id AND edition.version=coalesce(@version,head.version)
    JOIN tasks owner_task ON owner_task.id=release.task_id AND owner_task.state NOT IN ('deleting','stopping')`
  const confirmed = `release.task_id=@task AND (@document IS NULL OR release.document_id=@document) AND ${materialReleaseSql('release')}
    AND ${materialVersionSql('edition.task_id','edition.document_id','edition.version')}`
  if (document && !db.prepare(`SELECT 1 ${publications} WHERE ${confirmed}`).get(params)) throw new ContractError('CONTENT_VERSION_UNAVAILABLE','讲义版本已失效')
  const rows = db.prepare(`SELECT edition.document_id,edition.version,body.block_id,body.revision,coalesce(json_extract(block.value,'$.locator'),release.title) label,body.body
    ${publications} JOIN json_each(edition.body,'$.blocks') block JOIN learning_fragment_bodies body ON body.task_id=edition.task_id AND body.document_id=edition.document_id
    AND body.block_id=json_extract(block.value,'$.id') AND body.revision=json_extract(block.value,'$.revision')
    WHERE ${confirmed} AND json_extract(block.value,'$.parentId')='fragment' AND (@block IS NULL OR body.block_id=@block)
    AND EXISTS (SELECT 1 FROM json_each(body.body,'$.sources') source WHERE @resource IS NULL OR json_extract(source.value,'$.resource_id')=@resource)
    ORDER BY release.rowid DESC,block.key`).iterate({...params,block:input.action==='forward' ? input.ref.block_id ?? null : null,resource:reverse?.resource_id ?? null}) as Iterable<LearningLink['from'] & {body:string}>
  const links:LearningLink[] = []
  for (const {body,...from} of rows) {
    const refs = [...new Map((JSON.parse(body).sources as SourceRef[]).map(ref => [ref.key,ref])).values()]
    let labels:string[]
    try { labels = refs.map(ref => check(task,ref)) }
    catch (error) { if (error instanceof ContractError) continue; throw error }
    refs.forEach((to,index) => {
      if (reverse && (to.resource_id !== reverse.resource_id || to.version !== reverse.version || reverse.page !== undefined && to.pdf?.page !== reverse.page ||
        reverse.start_offset !== undefined && (to.end_offset <= reverse.start_offset || to.start_offset >= reverse.end_offset!))) return
      links.push({from,to,label:labels[index]!,precision:to.pdf ? 'page':'range',...(to.pdf ? {page:to.pdf.page}:{})})
    })
  }
  const limit = input.limit ?? 40
  const position = queries.libraryPage({links:input.action,task,ref:input.ref,versions:links.map(link => [link.from.version,link.from.block_id,link.to.key])},links.length,limit,input.cursor)
  return {...position,items:links.slice(position.offset,position.offset+limit)}
}

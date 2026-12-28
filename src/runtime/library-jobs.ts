import Ajv from 'ajv'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import { libraryKinds, unsupportedTextExtraction, type JobRequest, type ProcessRequest, type LibraryJob } from '../shared/library'
import type { StudyWrite } from '../shared/study-home'
import { ContractError } from '../shared/validation'
import { binaryPreviewType, isOfficeMaterial, materialExtension } from '../shared/material-formats'
import { officeText } from './office-text'
import type { ModelService } from './model/service'
import { ModelError } from './model/adapter'
import { capacityPlan } from './model/capacity'
import summaryPrompt from './model/prompts/library-summary.txt?raw'
import { resourceBody, type ResourceDescriptor as Resource } from './storage/resources'
import { catalogue, segmentMatch, taskResources } from './library'
import type { ObjectQueries } from './workspace/queries'

const processor = 'local-1'
const moduleURL = typeof __filename === 'string' ? pathToFileURL(__filename) : new URL(import.meta.url)
const helper = fileURLToPath(new URL(moduleURL.pathname.endsWith('.ts') ? '../../out/main/library-extract' : './library-extract', moduleURL))
const native = process.platform === 'darwin' && existsSync(helper)
const id = { type: 'string', minLength: 1, maxLength: 256 }
const page = { cursor: id, limit: { type: 'integer', minimum: 1, maximum: 50 } }
const write = { operation_key: id, expected_epoch: id, workspace_generation: id }
function command(action: string, fields: object, optional = {}, type = 'host.library.process') {
  const required = { type: { const: type }, action: { const: action }, ...fields }
  return { type: 'object', properties: { ...required, ...optional }, required: Object.keys(required), additionalProperties: false }
}
const valid = new Ajv().compile<ProcessRequest | JobRequest>({ oneOf: [
  command('list', { kind: { const: 'library' } }, { ...page,task_id:id },'host.job'),
  command('status', { job_id:id }, {}, 'host.job'),
  ...['retry','cancel'].map(action => command(action,{ ...write,job_id:id },{},'host.job')),
  command('status', { job_id: id }), command('cancel', { ...write, job_id: id }),
  ...['start','retry_ocr'].map(action => command(action, { ...write, id, version: id })),
  command('summarize', { ...write, id, version: id, model_config_id: id }),
  command('result', { id, version: id }, { ...page, stage: { enum: ['extract','chunk','index','summarize'] } }),
  command('search', { query: { type: 'string', minLength: 1 } }, { ...page, task_id: id, id, version: id, kind: { enum: libraryKinds } })
] })
type Job = LibraryJob & { resource_id: string; version: string; summary_revision: number | null }
type Commit = (request: StudyWrite, apply: () => { task: null; receipt: object }) => unknown
const fail = (code: string, message: string): never => { throw new ContractError(code, message) }
const fields = 'job_id,resource_id,version,processor,state,completed,error,ocr,pages,summary,summary_model,summary_revision'
const available = `SELECT asset.* FROM resources asset JOIN (${catalogue}) entry ON asset.id=entry.id WHERE entry.removed=0 AND asset.id=@id AND asset.sha256=@version`

async function generateSummary(models: ModelService, job: Job, pages: string[], signal: AbortSignal) {
  const lease = models.acquire(job.summary_model!, 'main')
  try {
    if (lease.revision !== job.summary_revision) throw Error('模型配置已更改，请重新生成摘要。')
    lease.lane = 'background'
    const messages = (content: string, merge: boolean) => [
      { role: 'system' as const, content: merge ? `${summaryPrompt}\n输入是同一份资料的分段摘要。围绕共同问题重组全文，合并重复观点，串联跨段的因果和对比关系，保留各自的适用条件。不要按分段顺序拼接。` : summaryPrompt },
      { role: 'user' as const, content }
    ]
    const fits = (text: string, merge: boolean) => lease.config.context_tokens === undefined || capacityPlan(lease.config, messages(text, merge)).fits
    const summarize = async (text: string, merge: boolean) => {
      signal.throwIfAborted()
      const result = await models.request(lease, job.job_id, messages(text, merge), undefined, signal)
      if (result.calls.length || !result.text.trim()) throw Error('模型未返回有效摘要，请重试。')
      return result.text.trim()
    }
    const parts: string[] = []
    const split = (text: string) => {
      if (fits(text, false)) { parts.push(text); return }
      const middle = Math.floor(text.length / 2)
      const boundary = Math.max(text.lastIndexOf('\n', middle), text.lastIndexOf('。', middle), text.lastIndexOf(' ', middle))
      const end = boundary > middle / 2 ? boundary + 1 : middle + Number(/[\uDC00-\uDFFF]/.test(text[middle] ?? ''))
      if (!end || end >= text.length) throw new ModelError('CONTEXT_BUDGET_EXCEEDED')
      split(text.slice(0, end))
      split(text.slice(end))
    }
    split(pages.join('\n'))
    let summaries: string[] = []
    for (const part of parts) summaries.push(await summarize(part, false))
    while (summaries.length > 1) {
      const combined = summaries.join('\n\n')
      if (fits(combined, true)) return await summarize(combined, true)
      const next: string[] = []
      for (let index = 0; index < summaries.length; index++) {
        const left = summaries[index]!, right = summaries[index + 1]
        if (right && fits(`${left}\n\n${right}`, true)) {
          next.push(await summarize(`${left}\n\n${right}`, true))
          index++
        } else next.push(left)
      }
      if (next.length === summaries.length) throw new ModelError('CONTEXT_BUDGET_EXCEEDED')
      summaries = next
    }
    return summaries[0]!
  } finally { lease.release() }
}

async function extract(asset: Resource, body: Buffer, ocr: number, signal: AbortSignal): Promise<string[]> {
  if (asset.media_type.startsWith('text/') || asset.media_type === 'application/json') return [new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(body)]
  if (isOfficeMaterial(asset.display_name)) return officeText(body, materialExtension(asset.display_name), signal)
  const format = binaryPreviewType(asset.display_name, asset.media_type) ?? asset.media_type
  const pdf = format === 'application/pdf'
  if (!pdf && !format.startsWith('image/')) throw Error(unsupportedTextExtraction)
  if (!native) throw Error('本机没有可用的 PDF 或图片处理器，请粘贴文本')
  return new Promise((resolve, reject) => {
    const child = execFile(helper, [pdf ? ocr ? 'ocr' : 'pdf' : 'image'], { signal, timeout: 120000, maxBuffer: 12 * 1024 * 1024, env: {} }, (error, output) => {
      if (error) return reject(Error(error.code === 3 ? '超出 200 页或 4 MiB 文字限制' : error.code === 4 ? '本机 OCR 不可用' : '文件损坏、加密或处理超时'))
      try { resolve(JSON.parse(output)) } catch { reject(Error('无法解析本机处理结果')) }
    })
    child.stdin!.on('error', () => {}).end(body)
  })
}

function segments(pages: string[]) {
  const result = []
  let offset = 0
  for (const [index, text] of pages.entries()) {
    let start = 0
    while (start < text.length) {
      let end = Math.min(text.length, start + 1000)
      if (end < text.length) {
        const boundary = text.lastIndexOf('\n', end - 1)
        if (boundary >= start + 400) end = boundary + 1
        if (/^[\uDC00-\uDFFF]$/.test(text[end]!)) end--
      }
      const body = text.slice(start, end), next = offset + Buffer.byteLength(body)
      result.push({ page: index + 1, start: offset, end: next, body })
      offset = next; start = end
    }
  }
  return result
}

export class LibraryJobs {
  private active = new Map<string, AbortController>()
  private closed = false
  private timer?: NodeJS.Timeout
  constructor(private db: Database.Database, private root: string, private queries: ObjectQueries, private guard: () => void, private check: (asset: Resource) => void, private models: ModelService) {}
  resume() {
    this.db.prepare("UPDATE library_jobs SET state='queued' WHERE state='running'").run()
    this.wake()
  }
  busy() { return this.active.size > 0 }
  nativeAvailable() { return native }
  close() {
    this.closed = true
    clearTimeout(this.timer)
    for (const controller of this.active.values()) controller.abort()
  }
  wake(delay = 0) {
    if (this.closed || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      try {
        this.guard()
        if (!this.active.size) this.db.prepare("UPDATE library_jobs SET state='queued' WHERE state='running'").run()
        for (const [key, controller] of this.active) if (!this.db.prepare("SELECT 1 FROM library_jobs WHERE job_id=? AND state='running'").get(key)) controller.abort()
        while (this.active.size < 2) {
          const job = this.db.prepare(`SELECT ${fields} FROM library_jobs WHERE state='queued' ORDER BY rowid LIMIT 1`).get() as Job | undefined
          if (!job) return
          this.db.prepare("UPDATE library_jobs SET state='running' WHERE job_id=?").run(job.job_id)
          const controller = new AbortController()
          this.active.set(job.job_id, controller)
          void this.run(job, controller.signal).finally(() => { this.active.delete(job.job_id); this.wake() })
        }
      } catch { this.wake(1500) }
    }, delay)
    this.timer.unref()
  }
  status(resource: string, version: string) {
    const job = this.db.prepare(`SELECT ${fields} FROM library_jobs WHERE resource_id=? AND version=? AND processor=?`).get(resource, version, processor) as Job | undefined
    return job && { ...job, can_ocr: native && job.error === 'PDF_NO_TEXT' && !job.ocr }
  }
  private asset(id: string, version: string) {
    const asset = this.db.prepare(available).get({ id, version, task: '' }) as Resource | undefined
    if (!asset) return fail('SOURCE_STALE', '资料已移除或版本已改变')
    this.check(asset)
    return asset
  }
  noteSource(task: string, id: string, version: string) {
    const asset = this.db.prepare(`${available} UNION ALL SELECT asset.* FROM resources asset JOIN (${taskResources}) owned
      ON owned.id=asset.id WHERE asset.id=@id AND asset.sha256=@version`).get({ task, id, version }) as Resource | undefined
    if (!asset) return fail('SOURCE_STALE', '资料已移除或版本已改变')
    this.check(asset)
    const extracted = this.db.prepare('SELECT extracted FROM library_jobs WHERE resource_id=? AND version=? AND processor=? AND completed>=2').pluck().get(id, version, processor)
    const pages: string[] = extracted ? JSON.parse(String(extracted)) : asset.media_type.startsWith('text/') || asset.media_type === 'application/json'
      ? [new TextDecoder('utf8', { fatal: true }).decode(resourceBody(this.root, asset))] : []
    return { title: asset.display_name, pages, pdfBytes: binaryPreviewType(asset.display_name, asset.media_type) === 'application/pdf' ? asset.byte_length : undefined }
  }
  private async run(job: Job, signal: AbortSignal) {
    const { job_id, resource_id, version } = job
    const live = () => !this.closed && !signal.aborted && !!this.db.prepare("SELECT 1 FROM library_jobs WHERE job_id=? AND state='running'").get(job_id)
    const advance = (completed: number, extra = '', values: unknown[] = []) => {
      this.guard()
      this.db.prepare(`UPDATE library_jobs SET completed=?${extra} WHERE job_id=? AND state='running'`).run(completed, ...values, job_id)
    }
    try {
      await setImmediate()
      if (!live()) return
      const asset = this.asset(resource_id, version)
      if (asset.byte_length > 16 * 1024 * 1024) throw Error('本地解析上限为 16 MiB，请拆分文件')
      const body = resourceBody(this.root, asset)
      if (!job.completed) advance(1)
      await setImmediate()
      if (!live()) return
      if (job.completed < 2) {
        const pages = await extract(asset, body, job.ocr, signal)
        if (!live()) return
        if (!pages.some(text => text.trim())) throw Error(!job.ocr && (asset.media_type === 'application/pdf' || /\.pdf$/i.test(asset.display_name) && !asset.media_type.startsWith('text/')) ? 'PDF_NO_TEXT' : '未识别到文字，请粘贴文本')
        if (pages.some(text => text.includes('\0')) || Buffer.byteLength(pages.join('')) > 4194304) throw Error('包含二进制内容或超过 4 MiB 文字限制')
        advance(2, ',extracted=?,pages=?', [JSON.stringify(pages), pages.length])
      }
      await setImmediate()
      if (!live()) return
      if (job.completed < 3) {
        const pages = JSON.parse(this.db.prepare('SELECT extracted FROM library_jobs WHERE job_id=?').pluck().get(job_id) as string)
        const parts = segments(pages)
        this.db.transaction(() => {
          const insert = this.db.prepare('INSERT INTO library_segments(resource_id,ordinal,page,start_offset,end_offset,body) VALUES(?,?,?,?,?,?)')
          parts.forEach((part, index) => insert.run(resource_id, index, part.page, part.start, part.end, part.body))
          advance(3)
        })()
      }
      await setImmediate()
      if (!live()) return
      if (job.completed < 4) this.db.transaction(() => {
        this.db.prepare(`UPDATE library_segments AS part SET indexed=lower(body || coalesce((SELECT substr(next.body,1,255) FROM library_segments next
          WHERE next.resource_id=part.resource_id AND next.page=part.page AND next.ordinal=part.ordinal+1),'')) WHERE resource_id=?`).run(resource_id)
        this.db.prepare('INSERT INTO library_fts(rowid,indexed) SELECT segment_id,indexed FROM library_segments WHERE resource_id=?').run(resource_id)
        advance(4)
      })()
      await setImmediate()
      if (!live()) return
      this.asset(resource_id, version)
      if (!job.summary_model) { advance(4, ",state='done'"); return }
      const extracted = this.db.prepare('SELECT extracted FROM library_jobs WHERE job_id=?').pluck().get(job_id) as string
      const summary = await generateSummary(this.models, job, JSON.parse(extracted), signal)
      if (!live()) return
      this.asset(resource_id, version)
      advance(5, ",state='done',summary=?", [summary])
    } catch (reason) {
      if (!live()) return
      try {
        this.guard()
        const error = job.summary_model && (reason instanceof ModelError || reason instanceof ContractError) ? reason.code
          : reason instanceof Error && /^(PDF_NO_TEXT|[\u4e00-\u9fff])/.test(reason.message) ? reason.message
          : job.summary_model ? '摘要生成失败，请检查模型配置或稍后重试。' : '原件不可读或校验失败，请重新导入'
        this.db.prepare("UPDATE library_jobs SET state='failed',error=? WHERE job_id=?").run(error, job_id)
      } catch { this.wake(1500) }
    }
  }
  handle(input: unknown, commit: Commit) {
    if (!valid(input)) return fail('INVALID_REQUEST','资料处理请求格式不正确')
    if (input.action === 'search' || input.action === 'result') return this.results(input)
    const lookup = (key: string) => {
      const row = this.db.prepare('SELECT resource_id,version FROM library_jobs WHERE job_id=?').get(key) as Job | undefined
      if (!row) return fail('NOT_FOUND','作业已更新')
      this.asset(row.resource_id, row.version)
      return this.status(row.resource_id, row.version) ?? fail('SOURCE_STALE','处理版本已改变')
    }
    const present = (job: Job) => ({ ...job, kind: 'library', state: job.state === 'done' ? 'succeeded' : job.state,
      stage: ['read','extract','chunk','index','summarize'][Math.min(job.summary_model ? 4 : 3,job.completed)], total: job.summary_model ? 5 : 4,
      retryable: ['failed','cancelled'].includes(job.state), result_ref: { id:job.resource_id,version:job.version } })
    if (input.action === 'list') {
      const task = input.task_id ?? '', limit = input.limit ?? 20
      const from = `FROM library_jobs job JOIN (${catalogue}) entry ON entry.id=job.resource_id AND entry.sha256=job.version
        WHERE entry.removed=0 AND (@task='' OR entry.bound=1) AND job.processor=@processor`
      const total = this.db.prepare(`SELECT count(*) ${from}`).pluck().get({task,processor}) as number
      const position = this.queries.libraryPage({ jobs:processor,task },total,limit,input.cursor)
      const keys = this.db.prepare(`SELECT job.job_id ${from} ORDER BY job.rowid DESC LIMIT @limit OFFSET @offset`).pluck().all({task,processor,limit,offset:position.offset}) as string[]
      return { ...position,items:keys.map(key => present(lookup(key))) }
    }
    if (input.action === 'status') return input.type === 'host.job' ? present(lookup(input.job_id)) : lookup(input.job_id)
    const result = commit(input, () => {
      if (input.action === 'cancel') {
        const job = lookup(input.job_id)
        if (!['running','queued'].includes(job.state)) return fail('REVISION_CONFLICT','作业已结束')
        this.db.prepare("UPDATE library_jobs SET state='cancelled' WHERE job_id=?").run(job.job_id)
        return { task: null, receipt: { job_id: job.job_id } }
      }
      if (input.type === 'host.job') {
        const job = lookup(input.job_id)
        if (!present(job).retryable) return fail('REVISION_CONFLICT','只能重试失败或已取消的作业')
        const job_id = randomUUID()
        this.db.prepare("UPDATE library_jobs SET job_id=?,state='queued',error=NULL WHERE job_id=?").run(job_id,job.job_id)
        return { task: null, receipt: { job_id,retry_of:job.job_id } }
      }
      const { id, version, action } = input
      this.asset(id, version)
      const current = this.status(id, version)
      if (action === 'retry_ocr' && !current?.can_ocr || action === 'summarize' && (!current || current.completed < 4)) return fail('INVALID_REQUEST','阶段或处理能力不满足条件')
      if (current && ['running','queued'].includes(current.state)) return fail('REVISION_CONFLICT','已有处理中的作业')
      const job_id = randomUUID()
      if (action === 'summarize') {
        const lease = this.models.acquire(input.model_config_id, 'main')
        try {
          this.db.prepare("UPDATE library_jobs SET job_id=?,state='queued',error=NULL,completed=4,summary_model=?,summary_revision=? WHERE resource_id=?").run(job_id, lease.id, lease.revision, id)
        } finally { lease.release() }
      } else if (current && current.state !== 'done') {
        this.db.prepare("UPDATE library_jobs SET job_id=?,state='queued',error=NULL,completed=min(completed,4),ocr=? WHERE resource_id=?").run(job_id, action === 'retry_ocr' ? 1 : current.ocr, id)
      } else {
        this.db.prepare('DELETE FROM library_jobs WHERE resource_id=?').run(id)
        this.db.prepare("INSERT INTO library_jobs(resource_id,job_id,version,processor,state) VALUES(?,?,?,?,'queued')").run(id, job_id, version, processor)
      }
      return { task: null, receipt: { job_id } }
    })
    this.wake()
    return result
  }
  private results(input: Extract<ProcessRequest, { action: 'search' | 'result' }>) {
    const search = input.action === 'search'
    if (!search) this.asset(input.id,input.version)
    if (search && (!input.query.trim() || !!input.id !== !!input.version)) return fail('INVALID_REQUEST','请提供关键词或完整资料版本')
    const query = search ? input.query.trim() : '', match = segmentMatch(query)
    const params = { task: search ? input.task_id ?? '' : '', id: input.id ?? null, version: input.version ?? null, kind: search ? input.kind ?? null : null, query, processor, ...match.params }
    const stage = search ? 'index' : input.stage ?? 'chunk'
    if (!search && stage === 'extract') {
      const extracted = this.db.prepare('SELECT extracted FROM library_jobs WHERE resource_id=? AND version=? AND processor=?').pluck().get(input.id,input.version,processor)
      const rows = extracted ? segments(JSON.parse(String(extracted))) : []
      const limit = input.limit ?? 20, position = this.queries.libraryPage({ ...params,stage },rows.length,limit,input.cursor)
      return { ...position,items: rows.slice(position.offset,position.offset + limit).map((part,index) => ({ id: input.id, version: input.version, processor, ordinal: position.offset + index, page: part.page, start_offset: part.start, end_offset: part.end, text: part.body })) }
    }
    const source = stage === 'summarize' ? 'SELECT resource_id,0 ordinal,NULL page,NULL start_offset,NULL end_offset,summary body,NULL indexed FROM library_jobs WHERE summary IS NOT NULL' : 'SELECT * FROM library_segments'
    const from = `FROM (${catalogue}) asset JOIN library_jobs job ON job.resource_id=asset.id AND job.version=asset.sha256 JOIN (${source}) part ON part.resource_id=asset.id
      WHERE asset.removed=0 AND job.processor=@processor AND (@task='' OR asset.bound=1) AND (@kind IS NULL OR asset.kind=@kind)
      AND (@id IS NULL OR asset.id=@id AND job.version=@version) AND (@query='' OR ${match.sql}) ${stage === 'index' ? 'AND job.completed>=4' : ''}`
    const total = this.db.prepare(`SELECT count(*) ${from}`).pluck().get(params) as number
    const limit = input.limit ?? 20, position = this.queries.libraryPage({ ...params, stage }, total, limit, input.cursor)
    const items = this.db.prepare(`SELECT asset.id,asset.title,job.version,job.processor,part.ordinal,part.page,part.start_offset,part.end_offset,part.body AS text ${from} ORDER BY asset.id,part.ordinal LIMIT @limit OFFSET @offset`).all({ ...params, limit, offset: position.offset }) as { id: string; version: string }[]
    for (const item of items) this.asset(item.id,item.version)
    return { ...position, total, items }
  }
}

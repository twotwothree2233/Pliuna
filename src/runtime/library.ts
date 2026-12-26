import Ajv from 'ajv'
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { libraryKinds, librarySorts, type Citation, type LibraryItem, type LibraryRequest } from '../shared/library'
import type { StudyWrite } from '../shared/study-home'
import type { SourceRef } from '../shared/types'
import { ContractError } from '../shared/validation'
import { currentConversationMessage } from './runner/conversation-query'
import { isMaterialRemoved, materialRemoved } from './materials/removals'
import { workspaceResourceRowSql, workspaceResourceSql } from './learning/harness-identity'
import type { ObjectQueries } from './workspace/queries'

const id = { type: 'string', minLength: 1, maxLength: 256 }
const page = { cursor: id, limit: { type: 'integer', minimum: 1, maximum: 100 } }
const write = { workspace_generation: id, expected_epoch: id, operation_key: id }
const edit = { ...write, id, expected_revision: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }
const shape = (fields: object, optional = {}) => ({ type: 'object', properties: { ...fields, ...optional }, required: Object.keys(fields), additionalProperties: false })
const command = (action: string, fields: object, optional = {}) => shape({ type: { const: 'host.library' }, action: { const: action }, task_id: id, ...fields }, optional)
const removal = (action: string, fields: object) => shape({ type: { const: 'host.library' }, action: { const: action }, ...fields }, { task_id: id })
const filters = { ...page, query: { type: 'string' }, kind: { enum: libraryKinds }, sort: { enum: librarySorts }, in_use: { type: 'boolean' } }
const valid = new Ajv().compile<LibraryRequest>({ oneOf: [
  shape({ type: { const: 'host.library' }, action: { const: 'preview' }, id, version: id, offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }),
  shape({ type: { const: 'host.library' }, action: { const: 'list' }, scope: { enum: ['global', 'removed'] } }, filters),
  command('list', { scope: { enum: ['global', 'task', 'removed'] } }, { ...filters, bound: { type: 'boolean' }, include_task_resources: { type: 'boolean' } }),
  command('source', { id }),
  command('get', { id }), removal('remove_preview', { id }), command('citations', { id, version: id }, page),
  command('register', { ...write, resource_ref: shape({ id, version: id }) }),
  command('bind', edit), command('unbind', edit), removal('restore', edit), removal('remove', { ...edit, confirm: { const: true }, preview_id: id })
] })

const resourceFields = `asset.id,asset.sha256,asset.storage_key,asset.display_name AS title,asset.media_type,asset.created_at,asset.byte_length AS size,
  CASE WHEN asset.media_type='application/pdf' OR (asset.media_type='application/octet-stream' AND lower(asset.display_name) LIKE '%.pdf') THEN 'PDF'
    WHEN asset.media_type LIKE 'text/%' OR asset.media_type='application/json' THEN '文本'
    WHEN asset.media_type LIKE 'image/%' OR lower(substr(asset.display_name,-4)) IN ('.png','.jpg','.gif','webp','jpeg','.bmp','avif') THEN '图片'
    WHEN asset.media_type LIKE 'audio/%' OR lower(substr(asset.display_name,-4)) IN ('.mp3','.wav','.ogg','.m4a','flac') THEN '音频' ELSE '其他' END AS kind`
export const taskResources = `SELECT ${resourceFields},0 AS revision,0 AS removed,0 AS bound,1 AS task_only
  FROM task_resources owned JOIN resources asset ON asset.id=owned.resource_id
  WHERE owned.task_id=@task AND NOT EXISTS (SELECT 1 FROM library_items WHERE resource_id=asset.id)
    AND ${workspaceResourceSql('owned.task_id','asset.id')} AND NOT ${materialRemoved('owned.task_id','asset.id')}`
export const catalogue = `SELECT ${resourceFields},item.revision,item.removed,coalesce(link.active,0) AS bound
  FROM library_items item JOIN resources asset ON asset.id=item.resource_id
  LEFT JOIN library_bindings link ON link.resource_id=asset.id AND link.task_id=@task
  WHERE EXISTS (SELECT 1 FROM library_roots WHERE resource_id=asset.id) OR EXISTS (SELECT 1 FROM library_bindings origin JOIN tasks owner ON owner.id=origin.task_id
    WHERE origin.resource_id=asset.id AND owner.state!='deleting' AND NOT EXISTS (SELECT 1 FROM records deletion
      WHERE deletion.task_id=owner.id AND deletion.kind='material.removed' AND json_extract(deletion.payload_json,'$.resource_id')=asset.id))`
type Row = Omit<LibraryItem, 'resource_ref' | 'bindings' | 'processing' | 'citation_count' | 'bound' | 'removed' | 'accessible'> & { sha256: string; storage_key: string; bound: number; removed: number }
type Commit = (request: StudyWrite, apply: () => { task: string | null; receipt: object }) => unknown
const fail = (code: string, message: string): never => { throw new ContractError(code, message) }
export function segmentMatch(query: string) {
  const characters = Array.from(query)
  const indexed = characters.length >= 3 && !query.includes('\0')
  const overlap = 255
  const phrase = characters.slice(0, overlap + 1).join('')
  const body = characters.length <= overlap + 1 ? 'part.indexed' : `lower((
    SELECT group_concat(chunk.body, '' ORDER BY chunk.ordinal) FROM library_segments chunk
    WHERE chunk.resource_id=part.resource_id AND chunk.page=part.page AND chunk.ordinal>=part.ordinal
      AND chunk.start_offset < part.end_offset + length(CAST(@query AS BLOB))
  ))`
  return {
    sql: `${indexed ? 'part.segment_id IN (SELECT rowid FROM library_fts WHERE library_fts MATCH @phrase) AND ' : ''}instr(${body},lower(@query)) BETWEEN 1 AND length(part.body)`,
    params: indexed ? { phrase: `"${phrase.replaceAll('"','""')}"` } : {}
  }
}

export function library(db: Database.Database, queries: ObjectQueries, input: unknown, commit: Commit, check: (row: Row) => void,
  source: (task: string, ref: SourceRef) => unknown, changed: (task: string, id: string, active: boolean) => void,
  status: (id: string, version: string) => LibraryItem['job'], read: (id: string, version: string, offset: number) => unknown) {
  if (!valid(input)) return fail('INVALID_REQUEST', '资料库请求格式不正确')
  const task = input.task_id ?? ''
  const globalChange = input.action === 'remove_preview' || input.action === 'remove' || input.action === 'restore'
  const writable = (target: string) => !!db.prepare(`SELECT 1 FROM tasks LEFT JOIN task_organization org ON org.task_id=tasks.id
    WHERE tasks.id=? AND tasks.state='active' AND (?=1 OR coalesce(org.archived,0)=0)`).get(target, Number(globalChange))
  const get = (id: string) => db.prepare(`SELECT * FROM (${catalogue}) WHERE id=@id`).get({ task, id }) as Row | undefined ?? fail('NOT_FOUND', '资料不存在或已不可访问')
  const activeBindings = `SELECT task_id,resource_id FROM library_bindings JOIN tasks ON tasks.id=task_id WHERE active=1 AND state!='deleting'`
  const bindings = (id: string) => db.prepare(`SELECT task_id FROM (${activeBindings}) WHERE resource_id=? ORDER BY task_id`).pluck().all(id) as string[]
  const citations = (assets: Row[]) => {
    const results = new Map<string, Map<string, Citation>>()
    if (!assets.length) return results
    const rows = db.prepare(`SELECT r.id AS ref,r.task_id,owner.title AS task_title,part.value AS locator,
      substr(json_extract(r.payload_json,'$.text'),1,160) AS excerpt FROM records r JOIN tasks owner ON owner.id=r.task_id,
      json_each(r.payload_json,'$.sources') part WHERE r.kind='harness.answer' AND owner.state!='deleting'
      AND json_extract(part.value,'$.resource_id') IN (SELECT value FROM json_each(?)) AND ${currentConversationMessage}
      ORDER BY r.created_at DESC,r.id,part.key`).all(JSON.stringify(assets.map(asset => asset.id))) as (Citation & { locator: string })[]
    for (const { locator, ...citation } of rows) {
      const ref = JSON.parse(locator) as SourceRef
      try { source(citation.task_id, ref) } catch (error) { if (error instanceof ContractError) continue; throw error }
      const matches = results.get(ref.resource_id) ?? new Map<string, Citation>()
      matches.set(JSON.stringify([citation.ref, ref.start_offset, ref.end_offset, ref.pdf?.page]), { ...citation, excerpt: citation.excerpt ?? '', ...(ref.pdf ? { page: ref.pdf.page } : {}) })
      results.set(ref.resource_id, matches)
    }
    return results
  }
  const references = (row: Row) => Array.from(citations([row]).get(row.id)?.values() ?? [])
  const item = (row: Row, citation_count: number): LibraryItem => {
    const { storage_key, sha256, bound, removed, task_only, ...fields } = row
    let accessible = true
    try { check(row) } catch (error) { if (!(error instanceof ContractError)) throw error; accessible = false }
    if (task_only) return { ...fields, task_only: true, bound: false, removed: false, accessible, resource_ref: { id: row.id, version: sha256 }, processing: 'imported', bindings: [], citation_count: 0 }
    const job = accessible && !removed ? status(row.id, sha256) : undefined
    return { ...fields, bound: !!bound, removed: !!removed, accessible, resource_ref: { id: row.id, version: sha256 }, processing: job?.state ?? 'imported', job, bindings: bindings(row.id), citation_count }
  }
  const preview = (row: Row) => {
    const tasks = bindings(row.id), refs = references(row)
    const objects = db.prepare(`SELECT task_id,source_kind,source_id,name FROM object_references WHERE target_kind='resource' AND target_id=? ORDER BY task_id,source_kind,source_id,name`).all(row.id)
    return { bindings: tasks.length, references: refs.length + objects.length, can_remove: !row.removed && (!task || writable(task)) && tasks.every(writable),
      preview_id: createHash('sha256').update(JSON.stringify([task,row.id,row.revision,row.sha256,tasks,refs,objects])).digest('hex') }
  }
  if (!('operation_key' in input)) {
    if (input.action === 'preview') return read(input.id, input.version, input.offset)
    if (task && !db.prepare("SELECT 1 FROM tasks WHERE id=? AND state!='deleting'").get(task)) return fail('NOT_FOUND', '当前任务不可用')
    if (input.action === 'source') return queries.resourceSource(task, input.id)
    if (input.action === 'list') {
      const order = input.sort === '名称' ? 'title COLLATE NOCASE,' : input.sort === '大小' ? 'size DESC,' : input.sort === '已绑定优先' ? 'bound DESC,' : ''
      const query = input.query?.trim() ?? '', match = segmentMatch(query)
      const params = { task: task || null, removed: Number(input.scope === 'removed'), scope: input.scope, bound: 'bound' in input && input.bound !== undefined ? Number(input.bound) : null, inUse: input.in_use === undefined ? null : Number(input.in_use), kind: input.kind ?? null, query, ...match.params }
      const directory = `SELECT *,0 AS task_only FROM (${catalogue})` + (input.scope === 'task' && input.include_task_resources ? ` UNION ALL ${taskResources}` : '')
      const matches = `FROM (${directory}) AS entry WHERE removed=@removed AND (@scope!='task' OR bound=1 OR task_only=1) AND (@bound IS NULL OR bound=@bound)
        AND (@inUse IS NULL OR (task_only=1 OR EXISTS (SELECT 1 FROM (${activeBindings}) WHERE resource_id=entry.id))=@inUse)
        AND (@kind IS NULL OR kind=@kind) AND (id=@query OR instr(lower(title),lower(@query))>0 OR (removed=0 AND EXISTS (
          SELECT 1 FROM library_segments part JOIN library_jobs job USING(resource_id) WHERE part.resource_id=id AND job.version=sha256
          AND job.processor='local-1' AND job.completed>=4 AND ${match.sql})))`
      const limit = input.limit ?? 40
      const { total, revision } = db.prepare(`SELECT count(*) total,sum(revision) revision ${matches}`).get(params) as { total: number; revision: number | null }
      const position = queries.libraryPage({ ...params, order, revision }, total, limit, input.cursor)
      const rows = db.prepare(`SELECT * ${matches} ORDER BY ${order} created_at DESC,id LIMIT @limit OFFSET @offset`).all({ ...params, limit, offset: position.offset }) as Row[]
      const bound_count = task ? db.prepare('SELECT count(*) FROM library_bindings WHERE task_id=? AND active=1').pluck().get(task) : 0
      const counts = citations(rows)
      return { ...position, items: rows.map(row => item(row, counts.get(row.id)?.size ?? 0)), bound_count }
    }
    const row = get(input.id)
    if (input.action === 'get') return item(row, references(row).length)
    if (input.action === 'remove_preview') return preview(row)
    if (input.action === 'citations') {
      if (row.sha256 !== input.version) return fail('SOURCE_STALE', '原始资料版本不匹配')
      const refs = references(row), limit = input.limit ?? 40
      const position = queries.libraryPage({ task, id: row.id, version: row.sha256, revision: row.revision }, refs.length, limit, input.cursor)
      return { ...position, items: refs.slice(position.offset, position.offset + limit) }
    }
    return fail('INVALID_REQUEST', '未知的资料库操作')
  }
  return commit(input, () => {
    if (task && !writable(task)) return fail('READ_ONLY', '当前任务不可修改')
    if (input.action === 'register') {
      const { id, version } = input.resource_ref
      const original = db.prepare(`SELECT 1 FROM (${workspaceResourceRowSql}) owned WHERE owned.sha256=?
        AND EXISTS (SELECT 1 FROM records event WHERE event.task_id=? AND event.kind='material.imported' AND json_extract(event.payload_json,'$.resource_id')=owned.id)`).get(task, id, version, task)
      if (!original || isMaterialRemoved(db, task, id)) return fail('SOURCE_STALE', '只能登记当前任务已导入的原始版本')
      if (!db.prepare('SELECT 1 FROM library_items WHERE resource_id=?').get(id)) {
        db.prepare('INSERT INTO library_items(resource_id) VALUES(?)').run(id)
        db.prepare('INSERT INTO library_bindings VALUES(?,?,1)').run(task,id)
        changed(task, id, true)
      }
      const row = get(id)
      if (!row.bound || row.removed) return fail('SOURCE_STALE', '资料已解绑或移除，请明确绑定或恢复')
      check(row)
      return { task, receipt: { id: row.id, revision: row.revision, binding_id: `${task}:${row.id}` } }
    }
    const row = get(input.id)
    if (input.expected_revision !== row.revision || !!row.removed !== (input.action === 'restore')) return fail('REVISION_CONFLICT', '资料状态已变化，请刷新后重试')
    const setBinding = (target: string, active: boolean) => {
      db.prepare('INSERT OR IGNORE INTO task_resources VALUES (?,?)').run(target, row.id)
      db.prepare(`INSERT INTO library_bindings VALUES (?,?,?) ON CONFLICT(task_id,resource_id) DO UPDATE SET active=excluded.active`).run(target,row.id,Number(active))
      changed(target, row.id, active)
    }
    if (input.action === 'remove') {
      const current = preview(row)
      if (!current.can_remove || current.preview_id !== input.preview_id) return fail('REVISION_CONFLICT', '移除范围已变化，请重新确认')
      for (const target of bindings(row.id)) setBinding(target, false)
    } else if (input.action === 'restore') check(row)
    else {
      const active = input.action === 'bind'
      if (!!row.bound === active) return fail('REVISION_CONFLICT', '此绑定状态已变化')
      if (active) {
        if (isMaterialRemoved(db, task, row.id)) return fail('SOURCE_STALE', '原材料已从此任务删除')
        check(row)
      }
      setBinding(task, active)
    }
    db.prepare('UPDATE library_items SET revision=revision+1,removed=? WHERE resource_id=?').run(Number(input.action === 'remove'),row.id)
    return { task: task || null, receipt: { id: row.id, revision: row.revision + 1, ...(input.action === 'bind' ? { binding_id: `${task}:${row.id}` } : {}) } }
  })
}

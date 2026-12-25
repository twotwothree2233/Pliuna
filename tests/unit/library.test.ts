import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { pdfFixture } from '../helpers/pdf-fixture'
import { DroppedFiles, publicText } from '../../src/main/library-import'
import { SubmissionFixtureStore } from '../helpers/submission-store'
import type { HostCapabilities } from '../../src/shared/types'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-library-'))
  let store = new SubmissionFixtureStore(root)
  cleanup.push(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  const origin = store.create('原任务').task.id, target = store.create('另一任务').task.id
  const call = (type: string, task_id: string, fields: object = {}) => store.handle({ type, task_id, ...fields }) as any
  const library = (task: string, action: string, fields: object = {}) => call('host.library', task, { action, ...fields })
  const key = () => {
    const host = store.handle({ type: 'host.capabilities' }) as HostCapabilities
    return { operation_key: randomUUID(), workspace_generation: host.workspace_generation, expected_epoch: host.runtime_epoch }
  }
  const add = (text: string | Buffer, display_name = '同名笔记') => {
    const operation_id = call('material.internal.register', origin, { items: [{ display_name, source: typeof text === 'string' ? 'text' : 'file' }] }).items[0].operation_id
    const bytes = Buffer.from(text)
    call('material.internal.begin', origin, { operation_id, byte_length: bytes.length, media_type: typeof text === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream' })
    call('material.internal.chunk', origin, { operation_id, offset: 0, data: bytes.toString('base64') })
    return call('material.internal.finish', origin, { operation_id }).resource.id as string
  }
  const list = (task: string, scope = 'global', fields = {}) => library(task, 'list', { scope, ...fields })
  return { root, origin, target, add, call, key, list, library, store: () => store, restart() { store.close(); store = new SubmissionFixtureStore(root) } }
}
it('persists checkpoints and byte ranges, limits search to bindings and refuses stale versions', async () => {
  const { add, origin, target, list, library, key, store, restart } = setup()
  const text = '我'.repeat(999) + '😀复习。第二句。'
  const id = add(text), { resource_ref, job } = list(origin).items[0]
  const run = (action: string, fields: object) => store().handle({ type: 'host.library.process', action, ...fields }) as any
  const cancel = { ...key(), job_id: job.job_id }
  expect(run('cancel',cancel)).toEqual(run('cancel',cancel))
  restart()
  expect(list(origin).items[0].processing).toBe('cancelled')
  expect(store().handle({type:'host.job',action:'list',kind:'library',task_id:origin})).toMatchObject({items:[{state:'cancelled',retryable:true}]})
  const start = store().handle({type:'host.job',action:'retry',job_id:job.job_id,...key()}) as {job_id:string}
  restart()
  await vi.waitFor(() => expect(run('status',{ job_id: start.job_id })).toMatchObject({ state:'done',completed:4,summary:null }))
  expect(list(target,'global',{ query:'复习' }).total).toBe(1)
  expect(run('search',{query:'我😀复习'}).total).toBe(1)
  expect(store().handle({ type:'host.job',action:'status',job_id:start.job_id })).toMatchObject({state:'succeeded',completed:4,total:4})
  expect(run('search',{task_id:target,query:'复习'}).total).toBe(0)
  expect(run('search',{task_id:origin,query:'复习'}).items[0]).toMatchObject({id,start_offset:2997,end_offset:Buffer.byteLength(text),processor:'local-1'})
  const page = run('result',{ ...resource_ref,limit:1 })
  expect(page.items[0].text + run('result',{ ...resource_ref,limit:1,cursor:page.next_cursor }).items[0].text).toBe(text)
  expect(() => run('result',{ id,version:'stale' })).toThrow()
  expect(() => run('retry_ocr',{ ...key(),...resource_ref })).toThrow()
  expect(() => run('summarize',{ ...key(),...resource_ref,model_config_id:'external' })).toThrow()
  library(origin,'unbind',{...key(),id,expected_revision:1})
  expect(run('search',{task_id:origin,query:'复习'}).total).toBe(0)
})
it.each([undefined, 2048])('summarizes the entire source using only configured context (%s)', async context => {
  const { add, origin, list, key, store } = setup()
  const source = '完整资料。'.repeat(4000)
  add(source)
  const item = () => list(origin).items[0]
  await vi.waitFor(() => expect(item().processing).toBe('done'))
  const models = store().models
  models.configure({ type: 'model.configure', configuration: { id: 'reader', base_url: 'https://example.invalid/v1', wire_model_id: 'reader',
    compatibility_profile: 'chat-max-tokens', ...(context ? { context_tokens: context } : {}) }, api_key: 'isolated', confirm_memory_only: true })
  const inputs: string[] = []
  const request = vi.spyOn(models, 'request').mockImplementation(async (_lease, _task, messages) => {
    const text = messages.at(-1)!.content!
    if (!text.includes('要点')) inputs.push(text)
    return { text: '要点', calls: [], finish: 'stop' }
  })
  store().handle({ type: 'host.library.process', action: 'summarize', ...key(), ...item().resource_ref, model_config_id: 'reader' })
  await vi.waitFor(() => expect(item().job.summary).toBe('要点'))
  expect(inputs.join('')).toBe(source)
  if (context) expect(inputs.length).toBeGreaterThan(32)
  else expect(request).toHaveBeenCalledTimes(1)
})
it('never claims more than two jobs and resumes unfinished stages after restart', async () => {
  const { add, list, origin, restart, store } = setup()
  for (let index = 0; index < 4; index++) add(`待处理 ${index}`)
  const database = (store() as unknown as { db: import('better-sqlite3').Database }).db
  database.exec(`CREATE TRIGGER queue_check BEFORE UPDATE OF state ON library_jobs WHEN NEW.state='running' AND (SELECT count(*) FROM library_jobs WHERE state='running')>=2 BEGIN SELECT RAISE(ABORT,'too many jobs'); END`)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(list(origin).items.filter((item: {processing:string}) => item.processing==='running')).toHaveLength(2)
  restart()
  await vi.waitFor(() => expect(list(origin).items.map((item:{processing:string}) => item.processing)).toEqual(Array(4).fill('done')))
})
it.runIf(process.platform === 'darwin')('uses actual PDF pages and allows local OCR only for a missing text layer', async () => {
  const { add, origin, list, key, store } = setup()
  const pdf = add(pdfFixture(),'扫描.pdf'), scan = add(pdfFixture(['']),'normal.pdf'), bad = add(Buffer.from('bad'),'bad.pdf')
  const item = (id: string) => list(origin).items.find((entry: { id: string }) => entry.id === id)
  const run = (action: string, fields: object) => store().handle({ type: 'host.library.process', action, ...fields }) as any
  await vi.waitFor(() => expect(item(pdf).job).toMatchObject({state:'done',pages:2}),{ timeout:5000 })
  expect(run('search',{query:'two'}).items[0].page).toBe(2)
  await vi.waitFor(() => expect(item(scan).job).toMatchObject({state:'failed',completed:1,error:'PDF_NO_TEXT',can_ocr:true}))
  await vi.waitFor(() => expect(item(bad).job).toMatchObject({state:'failed',can_ocr:false}))
  run('retry_ocr',{ ...key(),...item(scan).resource_ref })
  await vi.waitFor(() => expect(item(scan).job).toMatchObject({ state:'failed',ocr:1,can_ocr:false }),{timeout:15000})
},25000)
it('consumes opaque drop tokens only once and rejects unrelated links before dispatch', async () => {
  const drops = new DroppedFiles(), path = join(tmpdir(),'file.txt'), tokens = drops.issue([path])
  expect(tokens).not.toContain(path)
  expect(() => drops.consume([path])).toThrow()
  expect(drops.consume(tokens)).toEqual([path])
  expect(() => drops.consume(tokens)).toThrow()
  const fetch = vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response('WEBVTT\n00:01 --> 00:02\n笔记'))
  try {
    await expect(publicText('https://example.org/video','web')).rejects.toThrow()
    expect(fetch).not.toHaveBeenCalled()
    await expect(publicText('https://raw.githubusercontent.com/demo/source/main/test.vtt','subtitle')).resolves.toMatchObject({text:'笔记'})
  } finally { fetch.mockRestore() }
})
it('migrates only actual imports, excludes deleted material and indexes each surviving import once', async () => {
  const { origin, target, add, call, list, store, restart } = setup()
  const id = add('original'), removed = add('removed')
  call('material.delete', origin, { resource_id: removed, confirm: true })
  const database = (store() as unknown as { db: import('better-sqlite3').Database }).db
  database.exec('DROP TRIGGER library_import; DROP TRIGGER library_delete; DROP TABLE library_bindings; DROP TABLE library_items')
  restart()
  expect(list(target)).toMatchObject({ total: 1, items: [{ id, bound: false, bindings: [origin] }] })
  await vi.waitFor(() => expect(list(target,'global',{query:'original'})).toMatchObject({total:1,items:[{id,processing:'done'}]}))
  const job = list(target).items[0].job.job_id
  restart()
  expect(list(target).items[0].job.job_id).toBe(job)
})
it('preserves shared content when the importing task is deleted and marks missing originals unavailable', () => {
  const { root, origin, target, add, call, list, library, key, restart } = setup()
  const id = add('shared')
  library(target, 'bind', { ...key(), id, expected_revision: 1 })
  call('task.delete', origin)
  restart()
  expect(list(target, 'task')).toMatchObject({ items: [{ id, accessible: true, bindings: [target] }] })
  expect(JSON.stringify(call('material.read', target, { resource_id: id }))).toContain('shared')
  rmSync(join(root, 'resources', id))
  expect(list(target).items[0]).toMatchObject({ accessible: false })
})
it('copies only active bindings on demand and keeps the same underlying file after the original is unbound', () => {
  const { origin, add, call, key, list, library, store } = setup()
  const id = add('shared'), other = add('excluded')
  library(origin, 'unbind', { ...key(), id: other, expected_revision: 1 })
  const expected_revision = store().tasks().find(task => task.id === origin)!.revision
  const copy = (include_materials: boolean) => call('host.task.edit', origin, { ...key(), action: 'duplicate', title: '副本', expected_revision, include_materials }).new_task_id
  expect(list(copy(false), 'task').total).toBe(0)
  const target = copy(true)
  expect(list(target, 'task')).toMatchObject({ total: 1, items: [{ id, revision: 2 }] })
  library(origin, 'unbind', { ...key(), id, expected_revision: 2 })
  expect(list(target, 'task').items[0].bindings).toEqual([target])
  expect(JSON.stringify(call('material.read', target, { resource_id: id }))).toContain('shared')
})
it('keeps distinct versions, scopes and durable bindings independent from one-shot attachments', () => {
  const { origin, target, add, call, key, list, library, restart } = setup()
  const id = add('longer original'), second = add('other')
  expect(list(target, 'task').items).toEqual([])
  const page = list(target, 'global', { sort: '大小', kind: '文本', query: '笔记', limit: 1 })
  expect(page).toMatchObject({ total: 2, next_cursor: expect.any(String), items: [{ id, bound: false, bindings: [origin] }] })
  const next = { sort: '大小', kind: '文本', query: '笔记', limit: 1, cursor: page.next_cursor }
  expect(list(target, 'global', next).items[0].id).toBe(second)
  expect(() => list(origin, 'global', next)).toThrow(expect.objectContaining({ code: 'INVALID_CURSOR' }))
  expect(() => list(target, 'global', { ...next, sort: '名称' })).toThrow(expect.objectContaining({ code: 'INVALID_CURSOR' }))
  const resource_ref = page.items[0].resource_ref
  expect(library(origin, 'register', { ...key(), resource_ref })).toMatchObject({ id, revision: 1 })
  expect(() => library(target, 'register', { ...key(), resource_ref })).toThrow('只能登记')
  const change = { ...key(), id, expected_revision: 1 }
  const receipt = library(target, 'bind', change)
  expect(library(target, 'bind', change)).toEqual(receipt)
  expect(() => library(origin, 'unbind', { ...key(), id, expected_revision: 1 })).toThrow('资料状态已变化')
  restart()
  expect(list(target, 'task')).toMatchObject({ total: 1, items: [{ id, bound: true, resource_ref }] })
  expect(JSON.stringify(call('material.read', target, { resource_id: id }))).toContain('longer original')
  library(target, 'unbind', { ...key(), id, expected_revision: 2 })
  restart()
  expect(list(target, 'task').items).toEqual([])
  expect(list(origin, 'task').total).toBe(2)
  expect(call('task.query', target, { query: { type: 'list', input: { kind: 'resource' } } }).items).toEqual([])
  expect(library(target, 'citations', { id, version: resource_ref.version })).toMatchObject({ total: 0 })
  expect(() => library(target, 'citations', { id, version: 'old' })).toThrow('版本不匹配')
})
it('removes shared materials from archived tasks without reopening them or losing historical access', () => {
  const { origin, target, add, call, key, list, library, restart, store } = setup()
  const id = add('archived source')
  library(target, 'bind', { ...key(), id, expected_revision: 1 })
  for (const task of [origin, target]) call('host.task.organize', task, { field: 'archived', value: true })
  expect(() => library(origin, 'unbind', { ...key(), id, expected_revision: 2 })).toThrow('当前任务不可修改')
  const preview = store().handle({ type: 'host.library', action: 'remove_preview', id }) as { preview_id: string }
  expect(preview).toMatchObject({ bindings: 2, can_remove: true })
  const removal = { type: 'host.library', action: 'remove', ...key(), id, expected_revision: 2, preview_id: preview.preview_id, confirm: true } as const
  const receipt = store().handle(removal)
  expect(store().handle(removal)).toEqual(receipt)
  restart()
  expect(list(origin, 'removed')).toMatchObject({ items: [{ id, bindings: [], removed: true }] })
  for (const task of [origin, target]) {
    expect(call('task.snapshot', task).task_archived).toBe(true)
    expect(list(task, 'task').total).toBe(0)
    expect(call('material.read', task, { resource_id: id })).toMatchObject({ text: 'archived source' })
  }
  library(origin, 'restore', { ...key(), id, expected_revision: 3 })
  expect(list(origin)).toMatchObject({ items: [{ id, bindings: [], removed: false }] })
  expect(() => library(origin, 'bind', { ...key(), id, expected_revision: 4 })).toThrow('当前任务不可修改')
  call('host.task.organize', target, { field: 'archived', value: false })
  expect(list(target, 'task').total).toBe(0)
})
it('previews global removal, rejects stale confirmation and restores without silently granting access', () => {
  const { origin, target, add, call, key, list, library, restart } = setup()
  const history = () => call('material.list', origin).items[0]
  const id = add('notes')
  const stale = library(origin, 'remove_preview', { id })
  library(target, 'bind', { ...key(), id, expected_revision: 1 })
  const remove = (preview_id: string) => library(origin, 'remove', { ...key(), id, expected_revision: 2, preview_id, confirm: true })
  expect(() => remove(stale.preview_id)).toThrow('移除范围已变化')
  const current = library(origin, 'remove_preview', { id })
  expect(current).toMatchObject({ bindings: 2, can_remove: true })
  remove(current.preview_id)
  restart()
  expect(list(origin).total).toBe(0)
  expect(list(target, 'removed')).toMatchObject({ total: 1, items: [{ id, bindings: [], removed: true }] })
  expect(history()).toMatchObject({ resource: { id }, removed: true })
  library(origin, 'restore', { ...key(), id, expected_revision: 3 })
  expect(history()).toMatchObject({ removed: false, unbound: true })
  expect(list(target, 'global', { in_use: false })).toMatchObject({ total: 1, items: [{ id }] })
  expect(list(target).items[0]).toMatchObject({ id, bound: false, revision: 4 })
  library(origin, 'bind', { ...key(), id, expected_revision: 4 })
  expect(history().unbound).toBeUndefined()
  expect(list(target, 'global', { in_use: false }).total).toBe(0)
  expect(list(target, 'global', { in_use: true })).toMatchObject({ total: 1, items: [{ id, bound: false, bindings: [origin] }] })
  expect(list(origin, 'task').total).toBe(1)
})

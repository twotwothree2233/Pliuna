import { expect, test } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SubmissionFixtureStore } from '../helpers/submission-store'
import type { HostCapabilities } from '../../src/shared/types'
import { annotationProjection } from '../../src/runtime/learning/annotation-projection'
import { anchorFor, resolveAnchor } from '../../src/shared/annotations'

test('task notes protect draft images, enforce owner permissions and disappear only with their task', () => {
  const root = mkdtempSync(join(tmpdir(),'pliuna-notes-'))
  const store = new SubmissionFixtureStore(root)
  try {
    const task_id = store.create('笔记').task.id, other = store.create('另一任务').task.id
    const host = store.handle({type:'host.capabilities'}) as HostCapabilities
    const type = 'host.learning.note'
    const write = (action:string, fields:object) => store.handle({type,action,operation_key:randomUUID(),
      workspace_generation:host.workspace_generation,expected_epoch:host.runtime_epoch,...fields}) as {id:string;image_id:string}
    const note = {note:'学习笔记',color:'y'}
    const {id} = write('create',{...note,task_id})
    const keep = write('create',{...note,task_id:other})
    const data = Buffer.from('89504e470d0a1a0a00','hex').toString('base64')
    const upload = (final:boolean) => write('image_put',{task_id,mime:'image/png',data,part:0,final}).image_id
    const draft = upload(true), incomplete = upload(false)
    const database = (store as unknown as {db:import('better-sqlite3').Database}).db
    database.exec('UPDATE study_note_images SET created_at=0')
    upload(true)
    const read = (image_id:string) => store.handle({type,action:'image_get',task_id,image_id,part:0})
    expect(read(draft)).toMatchObject({data})
    expect(() => read(incomplete)).toThrow(expect.objectContaining({code:'NOT_FOUND'}))
    store.handle({type:'host.task.organize',task_id,field:'archived',value:true})
    const edit = {id,expected_revision:1}
    for (const link of [{},{task_id:null},{task_id:other}]) {
      expect(() => write('update',{...edit,...note,...link})).toThrow(expect.objectContaining({code:'READ_ONLY'}))
    }
    expect(() => write('remove',edit)).toThrow(expect.objectContaining({code:'READ_ONLY'}))
    store.handle({type:'host.task.organize',task_id,field:'archived',value:false})
    store.handle({type:'task.delete',task_id})
    expect(store.handle({type,action:'list'})).toMatchObject({items:[{id:keep.id,task_id:other}]})
    expect(() => read(draft)).toThrow(expect.objectContaining({code:'NOT_FOUND'}))
  } finally { store.close(); rmSync(root,{recursive:true,force:true}) }
})

function documentText(text: string, version = 'one') {
  return annotationProjection({ document_id: 'lesson', version, blocks: [
    { id: 'intro', revision: 1, kind: 'markdown', fallback: text },
    { id: 'quiz', revision: 1, kind: 'exercise', fallback: 'hidden answer' },
    { id: 'end', revision: 1, kind: 'markdown', fallback: '收尾' }
  ] })
}

test('canonical UTF-16 offsets skip citations, answers and markup across blocks', () => {
  const doc = documentText('🌻 **向量**[[S1.1]]\n\n`长度` &amp; 方向')
  expect(doc.text).toBe('🌻 向量\n长度 & 方向\n收尾')
  const start = { block_id: 'intro', offset: 3 }, end = { block_id: 'end', offset: 1 }
  expect(anchorFor(doc, start, end)).toMatchObject({ quote: '向量\n长度 & 方向\n收', prefix: '🌻 ', suffix: '尾' })
  expect(anchorFor(doc, end, start)).toBeUndefined()
  expect(anchorFor(doc, { ...start, offset: 1 }, end)).toBeUndefined()
  expect(anchorFor(doc, { block_id: 'quiz', offset: 0 }, end)).toBeUndefined()
})

test('changed versions distinguish unique, ambiguous and missing text without moving the saved anchor', () => {
  const doc = documentText('原来这句话很重要')
  const anchor = anchorFor(doc, { block_id: 'intro', offset: 2 }, { block_id: 'intro', offset: 5 })!
  expect(resolveAnchor(doc, anchor)).toEqual({ state: 'exact', candidates: [anchor] })
  expect(resolveAnchor(documentText('新的这句话。', 'two'), anchor)).toMatchObject({ state: 'exact', candidates: [{ version: 'two' }] })
  const repeated = resolveAnchor(documentText('这句话和这句话', 'two'), anchor)
  expect(repeated.state).toBe('ambiguous')
  expect(repeated.candidates.map(item => item.start.offset)).toEqual([0, 4])
  expect(resolveAnchor(documentText('原文不见了', 'two'), anchor).state).toBe('missing')
  expect(resolveAnchor({ ...doc, document_id: 'other' }, anchor).state).toBe('missing')
  expect(anchor.version).toBe('one')
})

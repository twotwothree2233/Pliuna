import { expect, test } from 'vitest'
import { annotationProjection } from '../../src/runtime/learning/annotation-projection'
import { anchorFor, resolveAnchor } from '../../src/shared/annotations'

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

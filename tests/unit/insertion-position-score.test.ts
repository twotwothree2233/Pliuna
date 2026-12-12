import { expect, it } from 'vitest'
import { insertionMatches, scoreInsertion } from '../../scripts/insertion-position-score.mjs'

it('counts only new content between the ordered anchors, including repeated headings', () => {
  const test = { id: 'two-sections', blocks: ['## Check\n\nMeasure the width.\n\n## Note\n\nWidth goes first.', '## Check\n\nMeasure the height.\n\n## Note\n\nHeight goes second.'],
    afterAnchor: 'Measure the height.', beforeAnchor: '## Note', terms: ['pencil'] }
  const row = (text: string) => {
    const start = text.search(/Use a pencil|The count/u), end = text.indexOf('\n', start)
    const range = { start, end, unit: 'utf16' }
    return { result: 'collected', request: { run_state: 'completed' }, before: [{ document_id: 'doc', version: '1', blocks: [{ id: 'body', fallback: seed }] }],
      after: [{ document_id: 'doc', version: '2', blocks: [{ id: 'body', fallback: text }] }],
      edits: [{ input: { documentId: 'doc', edits: [{ type: 'insert' }] }, outcome: { state: 'committed', document: { documentId: 'doc', version: '2' },
        landings: [{ edit: 0, blockId: 'body', range }] } }] }
  }
  const seed = test.blocks.join('\n\n')
  expect(scoreInsertion(test, row(seed.replace('Measure the height.', 'Measure the height.\n\nUse a pencil.')))).toBe('correct')
  expect(scoreInsertion(test, row(seed.replace('Measure the width.', 'Measure the width.\n\nUse a pencil.')))).toBe('wrong')
  expect(scoreInsertion(test, { ...row(seed), edits: [] })).toBe('not-inserted')
  expect(scoreInsertion(test, { ...row(seed), result: 'provider' })).toBe('unsettled')
  const number = { ...test, terms: ['123456'] }
  expect(scoreInsertion(number, row(seed.replace('Measure the height.', 'Measure the height.\n\nThe count is $123\\,456$.')))).toBe('correct')
  expect(scoreInsertion(number, row(seed.replace('Measure the width.', 'Measure the width.\n\nThe count is $123\\,456$.')))).toBe('wrong')
})

it('matches complete numeric values, including normalized thousands and decimals', () => {
  const fixture = { id: 'numeric', blocks: ['Before', 'After'], afterAnchor: 'Before', beforeAnchor: 'After', terms: ['2', '50000'] }
  const matches = (addition: string) => insertionMatches(fixture, `Before\n${addition}\nAfter`)
  expect(matches('图上 12 厘米，比例尺 1:150000。')).toBe(false)
  expect(matches('2.5 cm at 1:50,000')).toBe(false)
  expect(matches('0.2 cm at 1:50000')).toBe(false)
  expect(matches('图上 ２ 厘米，比例尺 $1:50\\,000$。')).toBe(true)
})

it('checks only the insert landing in the requested gap, not neighboring edits or a different document', () => {
  const fixture = { id: 'mixed', blocks: ['First', 'Second'], afterAnchor: 'First', beforeAnchor: 'Second', terms: ['example'] }
  const before = [{ document_id: 'doc', version: '1', blocks: [{ id: 'first', fallback: 'First' }, { id: 'second', fallback: 'Second' }] }]
  const after = [{ document_id: 'doc', version: '2', blocks: [{ id: 'first', fallback: 'First\n\nExample' },
    { id: 'inserted', fallback: 'Unrelated' }, { id: 'second', fallback: 'Second' }, { id: 'last', fallback: 'Other example' }] }]
  const input = { documentId: 'doc', edits: [{ type: 'replace' }, { type: 'insert' }, { type: 'insert' }] }
  const outcome = { state: 'committed', document: { documentId: 'doc', version: '2' }, landings: [{ edit: 1, blockId: 'inserted' }, { edit: 2, blockId: 'last' }] }
  const sample = { before, after, request: { run_state: 'completed' }, edits: [{ input, outcome }] }
  expect(scoreInsertion(fixture, sample)).toBe('wrong')
  expect(scoreInsertion(fixture, { ...sample, edits: [{ input, outcome: { ...outcome, landings: [] } }] })).toBe('unsettled')
  expect(scoreInsertion(fixture, { ...sample, edits: [{ input, outcome: { ...outcome, document: { documentId: 'other', version: '2' } } }] })).toBe('unsettled')
  after[0]!.blocks[1]!.fallback = 'Example from this insertion'
  expect(scoreInsertion(fixture, sample)).toBe('correct')
})

it('credits an earlier insertion only while its recorded block revision survives later edits', () => {
  const fixture = { id: 'versions', blocks: ['First', 'Second'], afterAnchor: 'First', beforeAnchor: 'Second', terms: ['example'] }
  const first = { id: 'first', fallback: 'First' }, second = { id: 'second', fallback: 'Second' }
  const sample = { request: { run_state: 'completed' }, before: [{ document_id: 'doc', version: '1', blocks: [first, second] }],
    after: [{ document_id: 'doc', version: '3', blocks: [first, { id: 'added', revision: 1, fallback: 'Example' }, second, { id: 'end', fallback: 'Summary' }] }],
    edits: [{ input: { documentId: 'doc', edits: [{ type: 'insert' }] }, outcome: { state: 'committed', document: { documentId: 'doc', version: '2' },
      landings: [{ edit: 0, blockId: 'added' }] } }] }
  const evidence = (revision: number) => ({ versions: [{ documentId: 'doc', version: '2', blocks: [{ id: 'added', revision }] }] })
  expect(scoreInsertion(fixture, sample)).toBe('unsettled')
  expect(scoreInsertion(fixture, { ...sample, placementEvidence: evidence(1) })).toBe('correct')
  expect(scoreInsertion(fixture, { ...sample, placementEvidence: evidence(2) })).toBe('unsettled')
})

import { expect, it } from 'vitest'
import { insertionAssessment, insertionMatches, scoreInsertion } from '../../scripts/insertion-position-score.mjs'
import { deliveryFacts } from '../../scripts/turn-outcome-facts.mjs'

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

it('keeps the original landing separate from a later move and the final delivery', () => {
  const fixture = { id: 'versions', blocks: ['First', 'Second'], afterAnchor: 'First', beforeAnchor: 'Second', terms: ['example'] }
  const first = { id: 'first', fallback: 'First' }, second = { id: 'second', fallback: 'Second' }
  const sample = { request: { run_state: 'completed' }, before: [{ document_id: 'doc', version: '1', blocks: [first, second] }],
    after: [{ document_id: 'doc', version: '3', blocks: [first, { id: 'added', revision: 1, fallback: 'Example' }, second, { id: 'end', fallback: 'Summary' }] }],
    edits: [{ input: { documentId: 'doc', edits: [{ type: 'insert' }] }, outcome: { state: 'committed', document: { documentId: 'doc', version: '2' },
      landings: [{ edit: 0, blockId: 'added' }] } }] }
  const added = { id: 'added', revision: 1, body: { text: 'Example' }, positionRevision: 1 }
  const evidence = (blocks: object[]) => ({ versions: [{ documentId: 'doc', version: '2', blocks }] })
  expect(scoreInsertion(fixture, sample)).toBe('unsettled')
  expect(scoreInsertion(fixture, { ...sample, placementEvidence: evidence([first, added, second]) })).toBe('correct')
  expect(scoreInsertion(fixture, { ...sample, placementEvidence: evidence([{ id: 'added', revision: 1 }]) })).toBe('unsettled')
  const moved = { ...sample, placementEvidence: evidence([first, second, added]),
    edits: [...sample.edits, { input: { documentId: 'doc', edits: [{ type: 'move', blockId: 'added' }] },
      outcome: { state: 'committed', document: { documentId: 'doc', version: '3' }, landings: [{ edit: 0, blockId: 'added' }] } }],
    replies: [], receipts: [{ id: 'move', confirmed: true, result: { kind: 'material', document_id: 'doc', version: '3' } }] }
  expect(scoreInsertion(fixture, moved)).toBe('wrong')
  expect(deliveryFacts({ ...fixture, action: 'insert' }, moved)).toMatchObject({ status: 'pass', insertionPlacement: 'wrong' })
  const movedAway = { ...sample, placementEvidence: evidence([first, added, second]),
    after: [{ document_id: 'doc', version: '3', blocks: [first, second, { ...added, positionRevision: 2 }] }] }
  expect(insertionAssessment(fixture, movedAway)).toEqual({ placement: 'correct', delivery: 'wrong' })
})

it('combines the exact inserted parts inside the gap across edits and versions', () => {
  const fixture = { id: 'split', blocks: ['First', 'Second'], afterAnchor: 'First', beforeAnchor: 'Second', terms: ['40', '800'] }
  const first = { id: 'first', fallback: 'First' }, second = { id: 'second', fallback: 'Second' }
  const sample = { id: 'sample', fallback: 'Ask 40 students.', revision: 1 }, population = { id: 'population', fallback: 'The school has 800 students.', revision: 1 }
  const insert = (version: string, blocks: string[]) => ({ input: { documentId: 'doc', edits: blocks.map(() => ({ type: 'insert' })) },
    outcome: { state: 'committed', document: { documentId: 'doc', version }, landings: blocks.map((blockId, edit) => ({ blockId, edit })) } })
  const row = { request: { run_state: 'completed' }, before: [{ document_id: 'doc', version: '1', blocks: [first, second] }],
    after: [{ document_id: 'doc', version: '3', blocks: [first, sample, population, second] }], edits: [insert('3', ['sample', 'population'])] }
  expect(insertionAssessment(fixture, row)).toEqual({ placement: 'correct', delivery: 'correct' })
  expect(scoreInsertion(fixture, { ...row, after: [{ ...row.after[0], blocks: [first, sample, second, population] }] })).toBe('wrong')
  const split = { ...row, edits: [insert('2', ['sample']), insert('3', ['population'])],
    placementEvidence: { versions: [{ documentId: 'doc', version: '2', blocks: [first, sample, second] }] } }
  expect(insertionAssessment(fixture, split)).toEqual({ placement: 'correct', delivery: 'correct' })
})

it('tracks a surviving inline addition after unrelated edits shift its UTF-16 range', () => {
  const fixture = { id: 'inline', blocks: ['First', 'Second'], afterAnchor: 'First', beforeAnchor: 'Second', terms: ['example'] }
  const doc = (revision: number, fallback: string) => ({ document_id: 'doc', version: String(revision), blocks: [{ id: 'body', revision, fallback }] })
  const row = { request: { run_state: 'completed' }, before: [doc(1, 'First\nSecond')], after: [doc(3, 'Note\nFirst\nExample\nSecond')],
    placementEvidence: { versions: [{ ...doc(2, 'First\nExample\nSecond'), documentId: 'doc' }] },
    edits: [{ input: { documentId: 'doc', edits: [{ type: 'insert' }] }, outcome: { state: 'committed', document: { documentId: 'doc', version: '2' },
      landings: [{ edit: 0, blockId: 'body', range: { start: 6, end: 13, unit: 'utf16' } }] } }] }
  expect(insertionAssessment(fixture, row)).toEqual({ placement: 'correct', delivery: 'correct' })
  expect(insertionAssessment(fixture, { ...row, after: [doc(3, 'First\nReplaced\nSecond')] })).toEqual({ placement: 'correct', delivery: 'wrong' })
})

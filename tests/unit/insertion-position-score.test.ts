import { expect, it } from 'vitest'
import { scoreInsertion } from '../../scripts/insertion-position-score.mjs'

it('counts only new content between the ordered anchors, including repeated headings', () => {
  const test = { id: 'two-sections', blocks: ['## Check\n\nMeasure the width.\n\n## Note\n\nWidth goes first.', '## Check\n\nMeasure the height.\n\n## Note\n\nHeight goes second.'],
    afterAnchor: 'Measure the height.', beforeAnchor: '## Note', terms: ['pencil'] }
  const row = (text: string) => ({ result: 'collected', request: { run_state: 'completed' }, before: [{ document_id: 'doc', version: '1' }], after: [{ document_id: 'doc', version: '2' }],
    edits: [{ input: { documentId: 'doc', edits: [{ type: 'insert' }] }, outcome: { state: 'committed' } }], fullMaterials: [{ blocks: [{ text }] }] })
  const seed = test.blocks.join('\n\n')
  expect(scoreInsertion(test, row(seed.replace('Measure the height.', 'Measure the height.\n\nUse a pencil.')))).toBe('correct')
  expect(scoreInsertion(test, row(seed.replace('Measure the width.', 'Measure the width.\n\nUse a pencil.')))).toBe('wrong')
  expect(scoreInsertion(test, { ...row(seed), edits: [] })).toBe('not-inserted')
  expect(scoreInsertion(test, { ...row(seed), result: 'provider' })).toBe('unsettled')
  const number = { ...test, terms: ['123456'] }
  expect(scoreInsertion(number, row(seed.replace('Measure the height.', 'Measure the height.\n\nThe count is $123\\,456$.')))).toBe('correct')
  expect(scoreInsertion(number, row(seed.replace('Measure the width.', 'Measure the width.\n\nThe count is $123\\,456$.')))).toBe('wrong')
})

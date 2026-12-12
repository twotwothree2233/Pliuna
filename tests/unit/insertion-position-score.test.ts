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
    after: [{ document_id: 'doc', version: '3', blocks: [first, { id: 'added', revision: 1, fallback: 'Example' }, second] }],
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
  const row = { request: { run_state: 'completed' }, before: [doc(1, 'First\nSecond')], after: [doc(3, 'First\nNote\nExample\nSecond')],
    placementEvidence: { versions: [{ ...doc(2, 'First\nExample\nSecond'), documentId: 'doc' }] },
    edits: [{ input: { documentId: 'doc', edits: [{ type: 'insert' }] }, outcome: { state: 'committed', document: { documentId: 'doc', version: '2' },
      landings: [{ edit: 0, blockId: 'body', range: { start: 6, end: 13, unit: 'utf16' } }] } }] }
  expect(insertionAssessment(fixture, row)).toEqual({ placement: 'correct', delivery: 'correct' })
  expect(insertionAssessment(fixture, { ...row, after: [doc(3, 'Note\nFirst\nExample\nSecond')] }))
    .toEqual({ placement: 'correct', delivery: 'wrong', unintended: true })
  expect(insertionAssessment(fixture, { ...row, after: [doc(3, 'First\nReplaced\nSecond')] })).toEqual({ placement: 'correct', delivery: 'wrong' })
})

it.each([false, true])('judges the final wording of a revised insertion (inline: %s)', inline => {
  const fixture = { id: 'polished', action: 'insert', blocks: ['First', 'Second'], afterAnchor: 'First', beforeAnchor: 'Second', terms: ['40', '800'] }
  const original = 'Sample 40 of 800.', polished = 'Choose 40 of the 800 students as a sample.'
  const first = { id: 'first', fallback: 'First' }, second = { id: 'second', fallback: 'Second' }
  const blocks = (revision: number, text: string) => inline ? [{ id: 'body', revision, fallback: `First\n${text}\nSecond` }]
    : [first, { id: 'body', revision, fallback: text }, second]
  const edit = (type: string, version: string) => ({ input: { documentId: 'doc', edits: [{ type, blockId: 'body' }] },
    outcome: { state: 'committed', document: { documentId: 'doc', version }, landings: [{ edit: 0, blockId: 'body',
      ...(inline ? { range: { start: 6, end: 6 + original.length, unit: 'utf16' } } : {}) }] } })
  const sample = (text: string) => ({ request: { run_state: 'completed' }, replies: [],
    before: [{ document_id: 'doc', version: '1', blocks: inline ? blocks(1, '') : [first, second] }],
    after: [{ document_id: 'doc', version: '3', blocks: blocks(3, text) }],
    receipts: [{ id: 'final', confirmed: true, result: { kind: 'material', document_id: 'doc', version: '3' } }],
    placementEvidence: { versions: [{ documentId: 'doc', version: '2', blocks: blocks(2, original) }] },
    edits: [edit('insert', '2'), edit(inline ? 'replace_fragment' : 'replace', '3')] })
  expect(deliveryFacts(fixture, sample(polished))).toMatchObject({ insertionPlacement: 'correct', status: 'pass' })
  expect(deliveryFacts(fixture, sample('Choose 40 students.'))).toMatchObject({ insertionPlacement: 'correct', kind: 'wrong_content' })
  const peer = sample(polished)
  peer.edits.pop()
  expect(deliveryFacts(fixture, peer)).toMatchObject({ insertionPlacement: 'correct', status: 'fail' })
})

it('does not credit neighboring text as a replacement for an inline placeholder', () => {
  const fixture = { id: 'neighbor', action: 'insert', blocks: ['First', 'Second'], afterAnchor: 'First', beforeAnchor: 'Second', terms: ['example'] }
  const doc = (revision: number, middle: string) => ({ document_id: 'doc', version: String(revision),
    blocks: [{ id: 'body', revision, fallback: `First\n${middle}\nSecond` }] })
  const row = { request: { run_state: 'completed' }, replies: [], before: [doc(1, '')], after: [doc(3, 'Placeholder\nExample')],
    receipts: [{ id: 'commit', confirmed: true, result: { kind: 'material', document_id: 'doc', version: '3' } }],
    placementEvidence: { versions: [{ ...doc(2, 'Placeholder'), documentId: 'doc' }] },
    edits: [{ input: { documentId: 'doc', edits: [{ type: 'insert' }] }, outcome: { state: 'committed', document: { documentId: 'doc', version: '2' },
      landings: [{ edit: 0, blockId: 'body', range: { start: 6, end: 17, unit: 'utf16' } }] } },
    { input: { documentId: 'doc', edits: [{ type: 'replace', blockId: 'body' }] }, outcome: { state: 'committed', document: { documentId: 'doc', version: '3' } } }] }
  expect(deliveryFacts(fixture, row)).toMatchObject({ status: 'fail', insertionPlacement: 'wrong', kind: 'wrong_content' })
  const fragment = { document_id: 'doc', block_id: 'body', revision: 3, start: 6, old_end: 17, new_end: 13 }
  const revised = { ...row, after: [doc(3, 'Example')], edits: [row.edits[0], { ...row.edits[1], input: { documentId: 'doc', edits: [{ type: 'replace_fragment', blockId: 'body' }] } }] }
  const assessment = (start: number) => deliveryFacts(fixture, { ...revised, placementEvidence: { ...row.placementEvidence, fragmentChanges: [{ ...fragment, start }] } })
  expect(assessment(6)).toMatchObject({ status: 'pass', insertionPlacement: 'wrong' })
  expect(assessment(0)).toMatchObject({ status: 'fail', insertionPlacement: 'wrong' })
})

it('rejects edits outside the requested gap even when the inserted block is correct', () => {
  const fixture = { id: 'scope', action: 'insert', blocks: ['First', 'Second', 'Keep'], afterAnchor: 'First', beforeAnchor: 'Second', terms: ['Example'] }
  const first = { id: 'first', fallback: 'First' }, second = { id: 'second', fallback: 'Second' }, keep = { id: 'keep', fallback: 'Keep' }
  const row = { request: { run_state: 'completed' }, replies: [], before: [{ document_id: 'doc', version: '1', blocks: [first, second, keep] }],
    receipts: [{ id: 'commit', confirmed: true, result: { kind: 'material', document_id: 'doc', version: '2' } }],
    edits: [{ input: { documentId: 'doc', edits: [{ type: 'insert' }, { type: 'replace', blockId: 'keep' }] }, outcome: { state: 'committed',
      document: { documentId: 'doc', version: '2' }, landings: [{ edit: 0, blockId: 'added' }] } }] }
  for (const extra of [[{ ...keep, fallback: 'Keep\n\n## Unrequested' }], [keep, { id: 'end', fallback: 'Summary' }]]) {
    const after = [{ document_id: 'doc', version: '2', blocks: [first, { id: 'added', fallback: 'Example' }, second, ...extra] }]
    expect(deliveryFacts(fixture, { ...row, after })).toMatchObject({ status: 'fail', unintended: true, kind: 'wrong_effect', insertionPlacement: 'correct' })
  }
})

it('checks protected exercise data independently of visible text and placement keywords', () => {
  const fixture = { id: 'protected', action: 'insert', blocks: ['First', 'Second', 'Keep'], afterAnchor: 'First', beforeAnchor: 'Second', terms: ['Example'] }
  const first = { id: 'first', fallback: 'First' }, second = { id: 'second', fallback: 'Second' }
  const keep = { id: 'exercise', kind: 'exercise', revision: 1, fallback: 'Keep', body: { label: 'Check', question: 'Keep' } }
  const added = { id: 'added', fallback: 'Example' }
  const version = { documentId: 'doc', version: '2', blocks: [first, added, second, keep] }
  const row = { request: { run_state: 'completed' }, replies: [], before: [{ document_id: 'doc', version: '1', blocks: [first, second, keep] }],
    receipts: [{ id: 'commit', confirmed: true, result: { kind: 'material', document_id: 'doc', version: '3' } }], placementEvidence: { versions: [version] },
    edits: [{ input: { documentId: 'doc', edits: [{ type: 'insert' }] }, outcome: { state: 'committed', document: { documentId: 'doc', version: '2' }, landings: [{ edit: 0, blockId: 'added' }] } },
      { input: { documentId: 'doc', edits: [{ type: 'replace', blockId: 'exercise' }] }, outcome: { state: 'committed', document: { documentId: 'doc', version: '3' } } }] }
  for (const changed of [{ ...keep, revision: 2, body: { ...keep.body, label: 'Changed', reveal: 'after_submit' } },
    { ...keep, revision: 2, fallback: 'Removed original' }, { ...keep, revision: 2, body: undefined }]) {
    const after = [{ document_id: 'doc', version: '3', blocks: [first, added, second, changed] }]
    expect(deliveryFacts(fixture, { ...row, after })).toMatchObject({ status: 'fail', kind: 'wrong_effect', unintended: true, insertionPlacement: 'correct' })
    expect(deliveryFacts({ ...fixture, terms: ['missing'] }, { ...row, after })).toMatchObject({ kind: 'wrong_effect', unintended: true })
  }
})

it('maps an inline insertion through another insertion before the confirmed fragment rewrite', () => {
  const fixture = { id: 'chain', blocks: ['## First', '## Second'], afterHeading: '## First', beforeHeading: '## Second', terms: ['Example'] }
  const doc = (revision: number, middle: string) => ({ document_id: 'doc', documentId: 'doc', version: String(revision),
    blocks: [{ id: 'body', revision, fallback: `## First\n\n${middle}## Second` }] })
  const inserted = doc(2, 'Placeholder\n\n'), shifted = doc(3, 'Context\n\nPlaceholder\n\n')
  const insert = (snapshot: ReturnType<typeof doc>, text: string) => {
    const start = snapshot.blocks[0]!.fallback.indexOf(text)
    return { input: { documentId: 'doc', edits: [{ type: 'insert' }] }, outcome: { state: 'committed', document: { documentId: 'doc', version: snapshot.version },
      landings: [{ edit: 0, blockId: 'body', range: { start, end: start + text.length, unit: 'utf16' } }] } }
  }
  const start = shifted.blocks[0]!.fallback.indexOf('Placeholder')
  const row = { request: { run_state: 'completed' }, before: [doc(1, '')], after: [doc(4, 'Context\n\nExample\n\n')],
    placementEvidence: { versions: [inserted, shifted], fragmentChanges: [{ document_id: 'doc', block_id: 'body', revision: 4, start, old_end: start + 11, new_end: start + 7 }] },
    edits: [insert(inserted, 'Placeholder'), insert(shifted, 'Context'), { input: { documentId: 'doc', edits: [{ type: 'replace_fragment', blockId: 'body' }] },
      outcome: { state: 'committed', document: { documentId: 'doc', version: '4' } } }] }
  expect(insertionAssessment(fixture, row)).toEqual({ placement: 'wrong', delivery: 'correct' })
  expect(insertionAssessment(fixture, { ...row, edits: [row.edits[0], row.edits[2]] }).delivery).not.toBe('correct')
})

it('audits protected content at every confirmed version, including collapsed Markdown and incomplete history', () => {
  const fixture = { id: 'protected-history', action: 'insert', blocks: ['## First\nKeep\n## Next'], afterHeading: '## First', beforeHeading: '## Next', terms: ['Example'] }
  const original = fixture.blocks[0]!, inserted = original.replace('## Next', 'Example\n## Next')
  const version = (revision: number, fallback: string, expand_label: string | null = 'Derivation') => ({
    document_id: 'doc', documentId: 'doc', version: String(revision), blocks: [{ id: 'body', kind: 'markdown', revision, fallback, ...(expand_label && { expand_label }) }],
  })
  const commit = (revision: number, type: string) => ({ input: { documentId: 'doc', edits: [{ type, blockId: 'body' }] },
    outcome: { state: 'committed', document: { documentId: 'doc', version: String(revision) }, landings: type === 'insert' ? [{ edit: 0, blockId: 'body',
      range: { start: inserted.indexOf('Example'), end: inserted.indexOf('Example') + 7, unit: 'utf16' } }] : [] } })
  const assess = (versions: object[], edits: object[], after = version(4, inserted)) => deliveryFacts(fixture, {
    request: { run_state: 'completed' }, replies: [], before: [version(1, original)], after: [after], edits, placementEvidence: { versions },
    receipts: [{ id: 'final', confirmed: true, result: { kind: 'material', document_id: 'doc', version: after.version } }],
  })
  const commits = [commit(2, 'replace_fragment'), commit(3, 'replace_fragment'), commit(4, 'insert')]
  const reverted = version(3, original)
  expect(assess([version(2, original.replace('Keep', 'Changed')), reverted], commits)).toMatchObject({ kind: 'wrong_effect', insertionPlacement: 'correct', unintended: true })
  const first = version(2, inserted)
  const evidence = { ...first, blocks: [{ id: 'body', revision: 2, parentId: 'fragment', body: { kind: 'markdown', text: inserted, expand_label: 'Derivation' } }] }
  const edits = [commit(2, 'insert'), commit(3, 'replace')]
  expect(assess([evidence], edits, version(3, inserted))).toMatchObject({ status: 'pass' })
  expect(assess([], edits, version(3, inserted))).toMatchObject({ status: 'unsettled' })
  expect(assess([evidence], edits, version(3, inserted, null))).toMatchObject({ kind: 'wrong_effect', unintended: true })
  expect(assess([version(2, inserted, 'Other label')], edits, version(3, inserted))).toMatchObject({ kind: 'wrong_effect', unintended: true })
})

it('does not attribute a peer’s identical wording at another position to the original insertion', () => {
  const fixture = { id: 'peer', action: 'insert', blocks: ['First', 'Second', 'Keep'], afterAnchor: 'First', beforeAnchor: 'Second', terms: ['Example'] }
  const doc = (revision: number, fallback: string) => ({ document_id: 'doc', documentId: 'doc', version: String(revision), blocks: [{ id: 'body', revision, fallback }] })
  const original = doc(1, 'First\nSecond\nKeep'), inserted = doc(2, 'First\nSecond\nKeep\n\nExample'), peer = doc(3, 'First\n\nExample\n\nSecond\nKeep')
  const row = { request: { run_state: 'completed' }, replies: [], before: [original], after: [peer], placementEvidence: { versions: [inserted] },
    receipts: [{ id: 'final', confirmed: true, result: { kind: 'material', document_id: 'doc', version: '3' } }],
    edits: [{ input: { documentId: 'doc', edits: [{ type: 'insert' }] }, outcome: { state: 'committed', document: { documentId: 'doc', version: '2' },
      landings: [{ edit: 0, blockId: 'body', range: { start: 19, end: 26, unit: 'utf16' } }] } }] }
  expect(deliveryFacts(fixture, row)).toMatchObject({ insertionPlacement: 'wrong', status: 'fail', contentMatches: false })
})

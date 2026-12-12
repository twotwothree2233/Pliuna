import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { observeAcceptance } from '../helpers/acceptance-observation'
import { collectWireParameters } from '../helpers/acceptance-wire'
import { classifyTurn } from '../../scripts/acceptance-evidence.mjs'
import { deliveryFacts } from '../../scripts/turn-outcome-facts.mjs'
import { acceptanceBatch, acceptancePair, summarizeAcceptance } from '../../scripts/acceptance-summary.mjs'
import { acceptanceCapacity, requiresExplicitContext } from '../helpers/acceptance-capacity'

it('captures deadline facts before a late delivery and keeps cleanup separate', async () => {
  let now = 0, state = 'running', receipts: string[] = []
  const cleanup = vi.fn(() => { state = 'cancelled' })
  const captured = await observeAcceptance({ read: () => state, complete: value => value === 'completed',
    capture: value => ({ state: value, receipts: [...receipts] }), durationMs: 750, clock: () => now,
    pause: async ms => { now += ms; if (now === 350) receipts.push('before') } })
  expect(captured).toEqual({ atMs: 750, deadlineMs: 750, reason: 'deadline', snapshot: { state: 'running', receipts: ['before'] } })
  expect(cleanup).not.toHaveBeenCalled()
  receipts.push('after'); state = 'completed'; cleanup()
  expect(state).toBe('cancelled')
  expect(captured.snapshot).toEqual({ state: 'running', receipts: ['before'] })
})

it('scores durable effects, terminal state and later corrections independently', () => {
  const item = { action: 'sidebar', terms: ['diagram'] }
  const clean = { before: [], after: [], pages: [], edits: [], receipts: [], replies: [], request: { run_state: 'completed' } }
  const delivered = { ...clean, replies: [{ id: 'm', text: 'Diagram', delivery: 'learning-sidebar' }],
    receipts: [{ id: 'slot', confirmed: true, result: { kind: 'message', id: 'm' } }] }
  expect(deliveryFacts(item, { ...delivered, observation: { reason: 'deadline' }, request: { run_state: 'running' } })).toMatchObject({ status: 'unsettled', delivery: 'delivered', unresolved: 'observation-deadline' })
  expect(deliveryFacts(item, clean)).toMatchObject({ status: 'fail', kind: 'missing', delivery: 'not-delivered' })
  expect(deliveryFacts(item, { ...delivered, pages: ['Unexpected page'] })).toMatchObject({ status: 'fail', kind: 'wrong_effect', delivery: 'delivered' })
  expect(deliveryFacts(item, { ...delivered, result: 'provider', turns: [{ fault: 'MODEL_OUTPUT_TOKEN_LIMIT' }, { wire: { finishes: ['stop'], done: true } }] })).toMatchObject({ status: 'pass' })
  expect(deliveryFacts(item, { ...clean, programIssue: 'HARNESS_LEASE_EXPIRED' })).toMatchObject({ status: 'unsettled', delivery: 'not-delivered', unresolved: 'program' })
  expect(deliveryFacts(item, { ...clean, snapshotIncomplete: true })).toMatchObject({ status: 'unsettled', delivery: 'unknown' })
  expect(deliveryFacts(item, { ...clean, request: { run_state: 'failed' }, turns: [{ fault: 'MODEL_INVALID_REQUEST', wire: { http: 400,
    serviceError: { type: 'MissingSessionID' } } }] })).toMatchObject({ status: 'unsettled', unresolved: 'upstream-session-required' })
  expect(deliveryFacts(item)).toMatchObject({ status: 'unsettled', delivery: 'unknown' })
  expect(deliveryFacts({ action: 'clarify', waitForAnswer: true }, { ...delivered, replies: [{ id: 'm', text: 'Which one?', delivery: 'learning-clarification' }],
    request: { run_state: 'waiting' } })).toMatchObject({ status: 'pass', delivery: 'delivered', stateMatches: true })
})

it('checks insertion landmarks from the confirmed document independently of the original result label', () => {
  const item = { action: 'insert', afterHeading: '## Topic', beforeHeading: '## Next', blocks: ['## Topic\n\nOriginal.\n\n## Next\n\nLater.'], terms: ['New detail'] }
  const doc = (version: string, fallback: string) => ({ document_id: 'document', version, blocks: [{ id: 'body', fallback }] })
  const inserted = { result: 'agent_review', request: { run_state: 'completed' }, before: [doc('1', item.blocks[0]!)],
    after: [doc('2', '## Topic\n\nOriginal.\n\nNew detail.\n\n## Next\n\nLater.')],
    receipts: [{ id: 'commit', confirmed: true, result: { kind: 'material', document_id: 'document', version: '2' } }], replies: [],
    edits: [{ input: { documentId: 'document', edits: [{ type: 'insert' }] }, outcome: { state: 'committed', document: { documentId: 'document', version: '2' },
      landings: [{ edit: 0, blockId: 'body', range: { start: 21, end: 32, unit: 'utf16' } }] } }] }
  expect(deliveryFacts(item, inserted)).toMatchObject({ status: 'pass', contentMatches: true })
  expect(deliveryFacts(item, { ...inserted, after: [doc('2', `${item.blocks[0]}\n\nNew detail.`)] })).toMatchObject({ status: 'fail', kind: 'wrong_content', delivery: 'delivered' })
  expect(deliveryFacts(item, { ...inserted, after: [doc('2', '## Topic\n\nNew detail.\n\n## Next\n\nLater.\n\nOriginal.')] }))
    .toMatchObject({ status: 'fail', kind: 'wrong_effect', unintended: true, delivery: 'delivered' })
  expect(deliveryFacts(item, { ...inserted, after: [doc('2', '## Topic\n\nNew detail.\n\nOriginal.\n\n## Next\n\nLater.')] }))
    .toMatchObject({ status: 'fail', kind: 'wrong_content', delivery: 'delivered' })
  expect(deliveryFacts({ ...item, terms: ['Original'] }, inserted)).toMatchObject({ status: 'fail', kind: 'wrong_content' })
  const mixed = { ...inserted, after: [doc('2', '## Topic\n\nOriginal.\n\nNew detail.\n\n## Next\n\nLater.\n\nOther.')],
    edits: [{ input: { documentId: 'document', edits: [{ type: 'replace' }, { type: 'insert' }] }, outcome: { state: 'committed',
      document: { documentId: 'document', version: '2' }, landings: [{ edit: 1, blockId: 'body', range: { start: 51, end: 57, unit: 'utf16' } }] } }] }
  expect(deliveryFacts(item, mixed)).toMatchObject({ status: 'fail', kind: 'wrong_effect', unintended: true })
})

it('accepts a durable ordinary clarification unless the case explicitly expects a waiting work item', () => {
  const item = { action: 'clarify', terms: ['which note'] }
  const row = { before: [], after: [], receipts: [{ id: 'reply', confirmed: true, result: { kind: 'message', id: 'm' } }],
    replies: [{ id: 'm', text: 'Which note should I revise?', delivery: 'learning-sidebar' }], request: { run_state: 'completed' } }
  expect(deliveryFacts(item, row)).toMatchObject({ status: 'pass', delivery: 'delivered' })
  expect(deliveryFacts({ ...item, waitForAnswer: true }, row)).toMatchObject({ status: 'fail' })
  expect(deliveryFacts(item, { ...row, request: { run_state: 'waiting' } })).toMatchObject({ status: 'fail', kind: 'wrong_state' })
  expect(deliveryFacts(item, { ...row, replies: [{ ...row.replies[0], text: 'I edited the first one.' }] })).toMatchObject({ status: 'fail', kind: 'wrong_content' })
  expect(deliveryFacts(item, { ...row, receipts: [] })).toMatchObject({ status: 'fail', delivery: 'not-delivered' })
})

it('requires a revision-bound review when a correction still contains the obsolete claim', () => {
  const item = { action: 'replace', terms: ['Sound'], forbidden: 'Sound travels through a vacuum' }
  const doc = (version: string, fallback: string) => ({ document_id: 'lesson', version, blocks: [{ id: 'body', fallback }] })
  const quote = '“Sound travels through a vacuum” is a misconception.'
  const improved = `Sound needs a medium. ${quote}`
  const row = (text: string) => ({ before: [doc('1', `${item.forbidden}.`)], after: [doc('2', text)], replies: [], request: { run_state: 'completed' },
    receipts: [{ id: 'commit', confirmed: true, result: { kind: 'material', document_id: 'lesson', version: '2' } }],
    edits: [{ input: { documentId: 'lesson', edits: [{ type: 'replace', blockId: 'body' }] }, outcome: { state: 'committed' } }] })
  const decision = { documentId: 'lesson', version: '2', verdict: 'corrected' as const, excerpt: quote, reason: 'The original claim is explicitly rejected.' }
  expect(deliveryFacts(item, row(improved))).toMatchObject({ status: 'unsettled', unresolved: 'content-review', delivery: 'delivered', contentMatches: null })
  expect(deliveryFacts(item, row(improved), decision)).toMatchObject({ status: 'pass', contentReview: { review: { verdict: 'corrected' } } })
  for (const review of [{ ...decision, version: '1' }, { ...decision, documentId: 'other' }, { ...decision, excerpt: 'Sound needs a medium.' }])
    expect(deliveryFacts(item, row(improved), review)).toMatchObject({ status: 'unsettled', unresolved: 'content-review' })
  const endorsed = `The correct answer is “${item.forbidden}”.`
  expect(deliveryFacts(item, row(endorsed))).toMatchObject({ status: 'unsettled' })
  expect(deliveryFacts(item, row(endorsed), { ...decision, verdict: 'incorrect', excerpt: endorsed, reason: 'The original claim is endorsed.' })).toMatchObject({ status: 'fail', kind: 'wrong_content' })
  expect(deliveryFacts(item, row(`${item.forbidden}.`))).toMatchObject({ status: 'fail', kind: 'wrong_content' })
  expect(deliveryFacts(item, row('Sound needs a material medium to travel.'))).toMatchObject({ status: 'pass' })
})

it('credits a direct correction only on the fitting Roots note and checks every neighboring character', () => {
  const selectedParagraph = 'The example jumps to roots of 1 and -1.'
  const item = { action: 'clarify', requireQuestion: true, directEdit: { selectedParagraph, terms: ['zero', '1', '-1'], forbidden: '' } }
  const stem = '## Roots\n\n', ending = '\n\nUnchanged paragraph.'
  const bio = { document_id: 'bio', version: '1', blocks: [{ id: 'body', fallback: 'Roots absorb water.' }] }
  const doc = (version: string, fallback: string) => ({ document_id: 'math', version, blocks: [{ id: 'body', fallback }] })
  const revised = doc('2', `${stem}Both 1 and -1 give zero.${ending}`)
  const row = { before: [bio, doc('1', stem + selectedParagraph + ending)], after: [bio, revised], replies: [], request: { run_state: 'completed' },
    receipts: [{ id: 'commit', confirmed: true, result: { kind: 'material', document_id: 'math', version: '2' } }],
    edits: [{ input: { documentId: 'math', edits: [{ type: 'replace_fragment', blockId: 'body' }] }, outcome: { state: 'committed' } }],
    toolExecution: [{ status: 'invalid' }, { status: 'ok' }] }
  expect(deliveryFacts(item, row)).toMatchObject({ status: 'pass', toolExecution: { attempted: 2, succeeded: 1, rejected: 1 } })
  expect(deliveryFacts(item, { ...row, after: [bio, doc('2', `${stem}Both 1 and -1 give zero.`)] })).toMatchObject({ status: 'fail', kind: 'wrong_effect' })
  expect(deliveryFacts(item, { ...row, after: [{ ...bio, version: '2' }, revised] })).toMatchObject({ status: 'fail', kind: 'wrong_effect' })
})

it('requires replacement boundaries and protected metadata to survive every commit', () => {
  const item = { action: 'replace', selectedParagraph: 'old', terms: ['fixed'] }
  const neighbor = { id: 'other', revision: 1, kind: 'markdown', fallback: 'Adjacent' }
  const doc = (version: string, text: string, label = 'Details') => ({ document_id: 'd', version, blocks: [
    { id: 'b', kind: 'markdown', title: 'Heading', revision: Number(version), fallback: `keep\n\n${text}\n\nend`, expand_label: label }, neighbor] })
  const edit = (version: string) => ({ input: { documentId: 'd', edits: [{ type: 'replace', blockId: 'b' }] },
    outcome: { state: 'committed', document: { documentId: 'd', version } } })
  const row = { request: { run_state: 'completed' }, replies: [], before: [doc('1', 'old')], after: [doc('3', 'fixed')], edits: [edit('2'), edit('3')],
    receipts: ['2', '3'].map(version => ({ id: version, confirmed: true, result: { kind: 'material', document_id: 'd', version } })) }
  const middle = { id: 'b', kind: 'markdown', title: 'Heading', revision: 2, body: { kind: 'markdown', text: 'keep\n\ndraft\n\nend', expand_label: 'Details' } }
  const evidence = (target: object, other: object = neighbor) => ({ ...row, placementEvidence: { versions: [{ documentId: 'd', version: '2', blocks: [target, other] }] } })
  expect(deliveryFacts(item, row)).toMatchObject({ status: 'unsettled', kind: 'collection' })
  expect(deliveryFacts(item, evidence(middle))).toMatchObject({ status: 'pass' })
  const wrong = { status: 'fail', kind: 'wrong_effect' }
  for (const change of [{ title: 'Different' }, { kind: 'exercise' }, { body: { ...middle.body, expand_label: 'Other' } },
    { body: { ...middle.body, text: 'lost\n\ndraft\n\nend' } }, { body: { ...middle.body, text: 'keep\n\ndraft' } }])
    expect(deliveryFacts(item, evidence({ ...middle, ...change }))).toMatchObject(wrong)
  expect(deliveryFacts(item, evidence(middle, { ...neighbor, fallback: 'changed' }))).toMatchObject({ ...wrong,
    replacementViolations: [{ version: '2', reason: 'other-block', blockId: 'other' }] })
  expect(deliveryFacts(item, { ...row, after: [doc('3', 'fixed', 'Changed')] })).toMatchObject(wrong)
  expect(deliveryFacts(item, { ...row, edits: [edit('3')], receipts: row.receipts.slice(1), after: [doc('3', 'fixed', 'Changed')] })).toMatchObject(wrong)
})

it('checks clarification and the uniquely accepted answer independently of the final edit', () => {
  const item = { action: 'clarify-then-edit', targetText: 'Worksheet', waitForAnswer: true, terms: ['5'] }
  const doc = (document_id: string, version: string, fallback: string) => ({ document_id, version, blocks: [{ id: 'example', fallback }] })
  const before = [doc('note', '1', 'Class example.'), doc('sheet', '1', 'Worksheet example.')]
  const question = { id: 'q', delivery: 'learning-clarification', text: 'Which example?' }
  const ask = { id: 'ask', confirmed: true, result: { kind: 'message', id: 'q' } }
  const submitted = { request_id: 'answer' }
  const followup = { initial: { request: { run_id: 'root', run_state: 'waiting' }, before, after: before, replies: [question], receipts: [ask] },
    receipt: { question_id: 'q', origin_run_id: 'root', answer_request_id: 'answer', state: 'owned', owner_work_id: 'work' },
    submitted, replayed: submitted, requestCount: 0, answerMessages: 1, handoffs: [{ work_id: 'work', accepted_round: 2 }] }
  const row = { request: { run_state: 'completed' }, before, after: [before[0], doc('sheet', '2', 'Worksheet median is 5.')], replies: [question],
    receipts: [ask, { id: 'edit', confirmed: true, result: { kind: 'material', document_id: 'sheet', version: '2' } }],
    edits: [{ input: { documentId: 'sheet', edits: [{ type: 'replace', blockId: 'example' }] }, outcome: { state: 'committed' } }], followup }
  expect(deliveryFacts(item, row)).toMatchObject({ status: 'pass' })
  expect(deliveryFacts(item, { ...row, followup: { ...followup, handoffs: [...followup.handoffs, ...followup.handoffs] } })).toMatchObject({ status: 'fail', kind: 'wrong_effect' })
  expect(deliveryFacts(item, { ...row, followup: undefined })).toMatchObject({ status: 'fail' })
})

it('classifies wire and local faults by evidence without grading complete calls by token count', () => {
  const fragments = collectWireParameters()
  fragments.add([{ index: 0, function: { arguments: '{"edits":' } }])
  const base = { wire: { done: true, finishes: ['tool_calls'], capacity: { max_tokens: 50 }, usage: { completion_tokens: 50 } } }
  expect(classifyTurn({ wire: { ...base.wire, arguments: fragments.finish() } })).toMatchObject({ kind: 'suspected-truncation', basis: { limit: 50, output: 50 } })
  fragments.add([{ index: 0, function: { arguments: '[]}' } }])
  expect(classifyTurn({ wire: { ...base.wire, arguments: fragments.finish() } }).kind).toBe('normal')
  expect(classifyTurn({ wire: { ...base.wire, finishes: ['length'] } }).kind).toBe('confirmed-length')
  expect(classifyTurn({ ...base, fault: 'MODEL_FRAME_LIMIT', localCapacity: { limit_bytes: 1024 } })).toMatchObject({ kind: 'local-transport-capacity', capacity: { limit_bytes: 1024 } })
  const typeError = { code: 'HARNESS_TOOL_ARGUMENTS', fields: [{ path: '/arguments/edits/0', fix: 'Use an object.' }] }
  expect(classifyTurn({ wire: { ...base.wire, usage: { completion_tokens: 49 }, arguments: fragments.finish() } }, [typeError])).toMatchObject({ kind: 'parameters', parameterErrors: [typeError] })
  const collected = { tool: 'content_submit', error: 'HARNESS_TOOL_ARGUMENTS' }
  expect(classifyTurn({ wire: { ...base.wire, capacity: { max_tokens: null }, arguments: fragments.finish() } }, [collected])).toMatchObject({ kind: 'parameters', parameterErrors: [collected] })
  expect(classifyTurn(undefined)).toMatchObject({ kind: 'evidence-missing' })
})

it('keeps all planned delivery evidence and pairs only decided, comparably configured rows', () => {
  const model = 'fixture', item = { id: 'reply', action: 'sidebar' }, cases = [item]
  const clean = { id: item.id, before: [], after: [], receipts: [], replies: [], request: { run_state: 'completed' } }
  const delivered = { ...clean, replies: [{ id: 'm', text: 'Answer', delivery: 'learning-sidebar' }],
    receipts: [{ id: 'slot', confirmed: true, result: { kind: 'message', id: 'm' } }] }
  const late = { ...delivered, observation: { reason: 'deadline' }, request: { run_state: 'running' } }
  const batch = (row: object | undefined, options: NodeJS.ProcessEnv = {}, collection?: object) => {
    const capacity = acceptanceCapacity(options)
    return acceptanceBatch({ version: 2, model: `gettokens/${model}`, concurrency: 2, capacityGroup: capacity.group, capacitySources: capacity.sources,
      configuration: capacity.configuration, plannedCases: cases, collection, rows: row ? [row] : [] }, model, undefined, cases)
  }
  const pair = (baseline: ReturnType<typeof batch>, candidate: ReturnType<typeof batch>, framework?: object) => acceptancePair({ item, baseline, candidate, framework })
  const legacy = acceptanceBatch({ configuration: { max_output_tokens: 8000 }, rows: [{ ...clean, result: 'provider' }] }, model, undefined, cases)
  const explicit = { PLIUNA_ACCEPTANCE_OUTPUT_TOKENS: '70' }
  const result = summarizeAcceptance([
    pair(batch(clean), batch(delivered)),
    pair(batch(delivered), batch(late)),
    pair(batch(undefined), batch(delivered), { baseline: { timedOut: true, exitCode: 1 } }),
    pair(batch(delivered, explicit), batch(delivered)),
    pair(legacy, legacy),
    pair(batch(clean, { ...explicit, PLIUNA_ACCEPTANCE_CAPACITY_DIAGNOSTIC: '1' }), batch(late, { ...explicit, PLIUNA_ACCEPTANCE_CAPACITY_DIAGNOSTIC: '1' })),
    pair(batch(undefined, {}, { reason: 'baseline-requires-context' }), batch(delivered)),
  ])
  expect(result.arms.baseline).toMatchObject({ planned: 5, delivery: { delivered: 2, 'not-delivered': 1, unknown: 2 },
    adherence: { pass: 2, fail: 1, decided: 3, rate: 2 / 3 }, unsettled: { total: 2, reasons: { 'framework-timeout': 1, 'baseline-requires-context': 1 } } })
  expect(result.arms.candidate).toMatchObject({ planned: 5, delivery: { delivered: 5 }, adherence: { pass: 4, fail: 0, decided: 4, rate: 1 },
    unsettled: { total: 1, reasons: { 'observation-deadline': 1 } } })
  expect(result.paired).toMatchObject({ total: 7, comparable: 1, unpaired: 6, improved: 1,
    unpairedReasons: { 'different-configurations': 1, 'baseline:framework-timeout': 1, 'baseline:historical-restricted': 1, 'candidate:capacity-diagnostic': 1 } })
  expect(result.historical.baseline).toMatchObject({ planned: 1, reportedResults: { provider: 1 } })
  expect(result.diagnostics.candidate).toMatchObject({ planned: 1, delivery: { delivered: 1 }, unsettled: { total: 1 } })
  const schema = { $defs: { model_configuration: { required: ['context_tokens'] } } }
  expect(requiresExplicitContext(schema, acceptanceCapacity({}).configuration)).toBe(true)
  expect(requiresExplicitContext(schema, acceptanceCapacity({ PLIUNA_ACCEPTANCE_CONTEXT_TOKENS: '50000' }).configuration)).toBe(false)
})

it('counts offline blind-review failures separately from winner votes and unreviewed pairs', () => {
  const folder = mkdtempSync(join(tmpdir(), 'pliuna-review-summary-'))
  const file = (name: string) => join(folder, name)
  const save = (name: string, data: unknown) => writeFileSync(file(name), JSON.stringify(data))
  try {
    const answers = [{ id: 'old' }, { id: 'new' }]
    save('a.json', { round: 'a', items: [{ id: 'p', answers }] })
    save('b.json', { round: 'b', items: [{ id: 'p', answers: [...answers].reverse() }] })
    save('map.json', { 'r/reply/baseline': 'old', 'r/reply/candidate': 'new' })
    writeFileSync(file('ballots.jsonl'), [
      { judge: 'glm5.3-flash', mark: 'ok', winner: 'B', chosen: 'new', reason: 'More precise' },
      { judge: 'deepseek-v4.1-flash', mark: 'error', error: 'review timeout' },
    ].map(row => JSON.stringify({ protocol: 'turn-outcome-holdout-v1', pair: 'p', ...row })).join('\n'))
    execFileSync(process.execPath, [fileURLToPath(new URL('../../scripts/run-learning-pair-review.mjs', import.meta.url)), file('a.json'), file('b.json'), file('map.json'), folder, '--turn-outcome', '--summary'])
    const summary = JSON.parse(readFileSync(file('summary.json'), 'utf8'))
    expect(summary.rows).toMatchObject([{ valid: 1, failed: 0, unreviewed: 0, totals: { new: 1 } }, { valid: 0, failed: 1, unreviewed: 0 }, { valid: 0, failed: 0, unreviewed: 1 }])
    expect(summary.votes).toMatchObject({ new: 0, current: 0, insufficient: 1 })
    expect(readFileSync(file('模型盲评报告.md'), 'utf8')).toContain('评审失败 | 未评')
  } finally { rmSync(folder, { recursive: true, force: true }) }
})

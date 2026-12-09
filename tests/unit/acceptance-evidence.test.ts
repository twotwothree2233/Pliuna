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
    edits: [{ input: { documentId: 'document', edits: [{ type: 'insert' }] }, outcome: { state: 'committed' } }] }
  expect(deliveryFacts(item, inserted)).toMatchObject({ status: 'pass', contentMatches: true })
  expect(deliveryFacts(item, { ...inserted, after: [doc('2', `${item.blocks[0]}\n\nNew detail.`)] })).toMatchObject({ status: 'fail', kind: 'wrong_content', delivery: 'delivered' })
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

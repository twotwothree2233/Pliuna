import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { summarizeMultiturn, type AgentTrial } from '../../scripts/skill-multiturn'

test('separates tool changes from append-only turns, retains zeros and excludes unaligned usage', () => {
  const initial = { input: 100, output: 5, hit: 0, trace: {}, elapsedMs: 100, resultBytes: 0, toolCount: 2 }
  const trial: AgentTrial = { target: 'first', index: 0, scenario: 'example', policy: 'progressive', valid: true, doneMs: 320,
    dispatches: 3, calls: [initial, { ...initial, input: 200, hit: null, trace: { tools: 'membership', firstDifference: 'append' } },
      { ...initial, input: 250, hit: 200, trace: { tools: 'same', firstDifference: 'append' } }] }
  const result = summarizeMultiturn([trial, { ...trial, target: 'second', dispatches: 1, calls: [{ ...initial, input: 500, hit: 500 }] },
    { ...trial, index: 1, valid: false, dispatches: 4 }])
  expect(result.total).toMatchObject({ incomplete: 1, previousInput: 200, first: { zero: 1 }, changed: { calls: 1, rate: null }, stable: { rate: 0.8 } })
  expect(result.macro.first).toEqual({ models: 2, rate: 0.5 })
  expect(result.paired.models[0]!.raw.count).toBe(0)
})

test.skipIf(!process.env.PLIUNA_MULTITURN_REPORT)('rebuild complete agent matrix offline', () => {
  const source = process.env.PLIUNA_MULTITURN_REPORT!
  if (!/^skill-(multiturn|details)-[a-zA-Z0-9]+$/.test(source)) throw Error('Invalid report name')
  const details = source.startsWith('skill-details-')
  const directory = join('test-results', source)
  const rows: AgentTrial[] = readFileSync(join(directory, 'samples.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const report = summarizeMultiturn(rows)
  expect(report.models).toHaveLength(5)
  for (const { model } of report.models) {
    const trials = rows.filter(row => row.target === model)
    expect(trials.map(row => row.index)).toEqual(details ? [0, 1] : [0, 1, 2, 3, 4, 5, 6, 7])
    expect(new Set(trials.map(row => `${row.scenario}:${row.policy}`)).size).toBe(details ? 2 : 8)
  }
  writeFileSync(join(directory, 'summary.json'), JSON.stringify(report, null, 2))
  console.info(report.total, report.macro, report.paired.raw, report.paired.filtered)
})

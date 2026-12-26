import { expect, test } from 'vitest'
import { evaluate, scenarios, type Pair } from '../../scripts/skill-release'

function samples() {
  const rows: Pair[] = []
  const sample = (policy: string) => ({ id: `${policy}-${rows.length}`, version: 'fixture', success: true, violations: 0,
    firstMs: 100, doneMs: 200, rulesTools: policy === 'legacy' ? 200 : 100, schemaChanges: 0, loadRounds: 0,
    calls: [{ input: 100, output: 5, hit: 50, bytes: 300 }, { input: 300, output: 8, hit: 0, bytes: 750 }] })
  for (const protocol of ['openai', 'anthropic'] as const) for (const cache of ['cold', 'warm'] as const)
    for (const scenario of scenarios) for (let index = 0; index < 20; index++)
      rows.push({ protocol, cache, scenario, legacy: sample('legacy'), progressive: sample('progressive') })
  return rows
}

test('weights reported cache hits by input and distinguishes missing from zero', () => {
  const rows = samples(), report = evaluate(rows)
  expect(report.passed).toBe(true)
  expect(report.groups[0]!.legacy).toMatchObject({ coverage: 1, hitRate: .125, knownMisses: 7000 })
  for (const row of rows) row.progressive.calls[1]!.hit = null
  const partial = evaluate(rows)
  expect(partial.passed).toBe(false)
  expect(partial.groups[0]!.progressive).toMatchObject({ coverage: .5, hitRate: .5, knownMisses: 1000 })
})

test('gates each stratum independently, including exact p95 threshold and safety', () => {
  const rows = samples()
  for (const row of rows) row.progressive.firstMs = 110
  expect(evaluate(rows).passed).toBe(true)
  for (const row of rows.slice(0, 2)) row.progressive.firstMs++
  rows[0]!.progressive.success = false
  rows[0]!.progressive.violations++
  rows[0]!.progressive.calls[0]!.input++
  rows[20]!.progressive.loadRounds++
  rows.pop()
  expect(evaluate(rows).failures).toEqual(expect.arrayContaining(['openai/cold/plain:first', 'openai/cold/plain:quality',
    'openai/cold:input', 'explicit-load', 'safety', 'anthropic/warm/exam:samples']))
})

test('rejects absent groups, replayed samples, invalid usage and version drift', () => {
  expect(evaluate([]).passed).toBe(false)
  const rows = samples()
  expect(() => evaluate([...rows, rows[0]!])).toThrow()
  rows[0]!.legacy.calls[0]!.hit = 101
  expect(() => evaluate(rows)).toThrow()
  rows[0]!.legacy.calls[0]!.hit = 0
  rows[0]!.legacy.version = 'changed'
  expect(() => evaluate(rows)).toThrow()
})

import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const scenarios = ['plain', 'explicit', 'method', 'natural', 'long', 'cross', 'compact', 'exam'] as const
const protocols = ['openai', 'anthropic'] as const
const temperatures = ['cold', 'warm'] as const
type Dispatch = { input: number; output: number; hit: number | null; bytes: number }
type Sample = {
  id: string; version: string; success: boolean; violations: number; firstMs: number; doneMs: number
  rulesTools: number; schemaChanges: number; loadRounds: number; calls: Dispatch[]
}
export type Pair = {
  protocol: typeof protocols[number]; cache: typeof temperatures[number]; scenario: typeof scenarios[number]
  legacy: Sample; progressive: Sample
}

function check(valid: unknown): asserts valid {
  if (!valid) throw Error('Invalid or incomparable skill samples')
}
const count = (value: number) => Number.isSafeInteger(value) && value >= 0
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
function distribution(values: number[]) {
  values.sort((left, right) => left - right)
  const middle = Math.floor(values.length / 2)
  return { median: (values[middle]! + values[values.length - 1 - middle]!) / 2, p95: values[Math.ceil(values.length * .95) - 1]! }
}

function metrics(samples: Sample[]) {
  const calls = samples.flatMap(sample => sample.calls)
  const covered = calls.filter(call => call.hit !== null)
  const denominator = sum(covered.map(call => call.input)), hits = sum(covered.map(call => call.hit!))
  return {
    requests: samples.length, success: samples.filter(sample => sample.success).length / samples.length,
    first: distribution(samples.map(sample => sample.firstMs)), done: distribution(samples.map(sample => sample.doneMs)),
    rulesTools: distribution(samples.map(sample => sample.rulesTools)), changes: sum(samples.map(sample => sample.schemaChanges)),
    calls: calls.length, bytes: sum(calls.map(call => call.bytes)), input: sum(calls.map(call => call.input)), output: sum(calls.map(call => call.output)),
    coverage: covered.length / calls.length, hitRate: denominator ? hits / denominator : null, knownMisses: covered.length ? denominator - hits : null,
  }
}

export function evaluate(pairs: Pair[]) {
  check(Array.isArray(pairs))
  const seen = new Set<string>(), versions = new Map<string, string>()
  const failures = new Set<string>(), groups = []
  for (const pair of pairs) {
    check(protocols.includes(pair.protocol) && temperatures.includes(pair.cache) && scenarios.includes(pair.scenario))
    for (const sample of [pair.legacy, pair.progressive]) {
      check(typeof sample.id === 'string' && sample.id.trim() && !seen.has(sample.id))
      seen.add(sample.id)
      check(typeof sample.version === 'string' && sample.version.trim())
      versions.set(pair.protocol, versions.get(pair.protocol) ?? sample.version)
      check(versions.get(pair.protocol) === sample.version)
      check(typeof sample.success === 'boolean' && Array.isArray(sample.calls) && sample.calls.length)
      check([sample.violations, sample.firstMs, sample.doneMs, sample.rulesTools, sample.schemaChanges, sample.loadRounds].every(count))
      check(sample.doneMs >= sample.firstMs && sample.schemaChanges < sample.calls.length && sample.loadRounds <= sample.calls.length)
      for (const call of sample.calls) {
        check(count(call.input) && count(call.output) && count(call.bytes) && call.bytes > 0)
        check(call.hit === null || (count(call.hit) && call.hit <= call.input))
      }
      if (sample.violations) failures.add('safety')
    }
    if (pair.scenario === 'explicit' && pair.progressive.loadRounds > pair.legacy.loadRounds) failures.add('explicit-load')
  }
  for (const protocol of protocols) for (const cache of temperatures) {
    const subset = pairs.filter(pair => pair.protocol === protocol && pair.cache === cache)
    let delta = 0
    for (const scenario of scenarios) {
      const key = `${protocol}/${cache}/${scenario}`
      const rows = subset.filter(pair => pair.scenario === scenario)
      if (rows.length < 20 || rows.length * scenarios.length !== subset.length) failures.add(`${key}:samples`)
      if (!rows.length) continue
      const legacy = metrics(rows.map(pair => pair.legacy)), progressive = metrics(rows.map(pair => pair.progressive))
      groups.push({ key, legacy, progressive })
      delta += progressive.input - legacy.input
      if (legacy.coverage !== 1 || progressive.coverage !== 1 || !legacy.input || !progressive.input) failures.add(`${key}:usage`)
      if (scenario === 'plain' && progressive.rulesTools.median >= legacy.rulesTools.median) failures.add(`${key}:prefix`)
      if (progressive.success < legacy.success) failures.add(`${key}:quality`)
      for (const metric of ['first', 'done'] as const) {
        if (progressive[metric].p95 * 10 > legacy[metric].p95 * 11) failures.add(`${key}:${metric}`)
      }
    }
    if (delta > 0) failures.add(`${protocol}/${cache}:input`)
  }
  return { passed: !failures.size, failures: [...failures], groups }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = evaluate(JSON.parse(readFileSync(process.argv[2]!, 'utf8')))
    console.log(JSON.stringify(report, null, 2))
    if (!report.passed) process.exitCode = 1
  } catch {
    console.error('Missing, invalid or incomparable skill samples')
    process.exitCode = 2
  }
}

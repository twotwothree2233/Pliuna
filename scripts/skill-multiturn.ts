import { summarizeBoundaries } from './skill-boundaries'

type Dispatch = {
  input?: number; output?: number; hit: number | null; elapsedMs: number; toolCount: number; resultBytes: number
  trace: { firstDifference?: string; tools?: string; systemChanged?: boolean; settingsChanged?: boolean; effortChanged?: boolean }
}
export type AgentTrial = {
  target: string; index: number; scenario: string; policy: string; valid: boolean; doneMs: number; dispatches: number; calls: Dispatch[]
}

function measure(calls: Dispatch[]) {
  const reported = calls.filter(call => Number.isSafeInteger(call.input) && call.input! > 0 && Number.isSafeInteger(call.hit) &&
    call.hit !== null && call.hit >= 0 && call.hit <= call.input!)
  const input = reported.reduce((sum, call) => sum + call.input!, 0)
  const hit = reported.reduce((sum, call) => sum + call.hit!, 0)
  return { calls: calls.length, reported: reported.length, zero: reported.filter(call => call.hit === 0).length,
    input, hit, rate: input ? hit / input : null, uncached: input - hit }
}

function summarizeTrials(rows: AgentTrial[]) {
  const complete = rows.filter(row => row.dispatches === row.calls.length)
  const calls = complete.flatMap(row => row.calls)
  const later = complete.flatMap(row => row.calls.slice(1))
  const stable = later.filter(({ trace }) => trace.tools === 'same' && trace.firstDifference === 'append' &&
    !trace.systemChanged && !trace.settingsChanged && !trace.effortChanged)
  const changed = later.filter(({ trace }) => trace.tools !== 'same')
  const previousInput = complete.reduce((total, row) => total + row.calls.slice(1).reduce((sum, call, index) =>
    sum + (stable.includes(call) ? row.calls[index]!.input ?? 0 : 0), 0), 0)
  return { tasks: rows.length, passed: rows.filter(row => row.valid).length, incomplete: rows.length - complete.length,
    doneMs: rows.reduce((sum, row) => sum + row.doneMs, 0), dispatches: rows.reduce((sum, row) => sum + row.dispatches, 0),
    input: calls.reduce((sum, call) => sum + (call.input ?? 0), 0), output: calls.reduce((sum, call) => sum + (call.output ?? 0), 0),
    first: measure(complete.flatMap(row => row.calls.slice(0, 1))), later: measure(later), stable: measure(stable), changed: measure(changed),
    previousInput, resultBytes: later.reduce((sum, call) => sum + call.resultBytes, 0) }
}

export function summarizeMultiturn(rows: AgentTrial[]) {
  const models = [...new Set(rows.map(row => row.target))].map(model => ({ model, ...summarizeTrials(rows.filter(row => row.target === model)) }))
  const groups = ['first', 'later', 'stable', 'changed'] as const
  function macro(omit?: string) {
    return Object.fromEntries(groups.map(group => {
      const rates = models.filter(item => item.model !== omit).map(item => item[group].rate).filter((rate): rate is number => rate !== null)
      return [group, { models: rates.length, rate: rates.length ? rates.reduce((sum, rate) => sum + rate, 0) / rates.length : null }]
    }))
  }
  const paired = summarizeBoundaries(rows.flatMap(row => row.calls.length === row.dispatches && row.calls.length >= 2 ?
    row.calls.slice(0, 2).map((call, position) => ({ model: row.target, pair: row.index, layout: position ? 'joined' as const : 'split' as const,
      elapsedMs: call.elapsedMs, input: call.input ?? null, hit: call.hit })) : []))
  const scenarios = [...new Set(rows.map(row => `${row.scenario}:${row.policy}`))].map(name => ({ name,
    ...summarizeTrials(rows.filter(row => `${row.scenario}:${row.policy}` === name)) }))
  return { total: summarizeTrials(rows), models, scenarios, macro: macro(), sensitivity: models.map(({ model }) => ({ omitted: model, ...macro(model) })), paired }
}

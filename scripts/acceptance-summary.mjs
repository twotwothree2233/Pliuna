import { isDeepStrictEqual } from 'node:util'
import { deliveryFacts } from './turn-outcome-facts.mjs'

export const arms = ['baseline', 'candidate']
const increment = (counts, key) => { counts[key] = (counts[key] ?? 0) + 1 }
const historical = 'historical-restricted'

export function acceptanceBatch(batch, model, expectedProtocol, cases) {
  if (!batch) return { cohort: 'missing', issue: 'uncollected' }
  if (!Array.isArray(batch.rows)) return { cohort: 'invalid', issue: 'rows-unavailable' }
  const byId = new Map(batch.rows.map(row => [row?.id, row]))
  if (byId.size !== batch.rows.length || batch.rows.some(row => !cases.some(item => item.id === row?.id)))
    return { cohort: 'invalid', issue: 'ambiguous-case-evidence' }
  if (batch.version !== 2 || !batch.capacityGroup) return { cohort: historical, byId, configuration: batch.configuration }
  const config = batch.configuration, sources = batch.capacitySources
  if (batch.concurrency !== 2 || batch.model !== `gettokens/${model}` || expectedProtocol && batch.protocol !== expectedProtocol ||
      !['acceptance', 'capacity-diagnostic'].includes(batch.capacityGroup) || !config || !sources || !isDeepStrictEqual(batch.plannedCases, cases) ||
      !['chat-max-tokens', 'chat-max-completion-tokens'].includes(config.compatibility_profile) ||
      [config.context_tokens, config.max_output_tokens].some(value => value != null && (!Number.isSafeInteger(value) || value < 1)) ||
      sources.context_tokens !== (config.context_tokens == null ? 'unknown' : 'explicit') ||
      sources.max_output_tokens !== (config.max_output_tokens == null ? 'service-default' : 'explicit'))
    return { cohort: 'invalid', issue: 'configuration-or-case-set-mismatch', configuration: config }
  const issue = batch.collection?.reason === 'baseline-requires-context' && byId.size === 0 ? batch.collection.reason : undefined
  return { cohort: batch.capacityGroup, byId, issue, signature: { config, sources, model, concurrency: batch.concurrency }, configuration: config }
}

function recordArm(input, item, framework, review) {
  const row = input.byId?.get(item.id)
  const unknown = { id: item.id, result: 'collection', absent: true,
    error: input.issue ?? (framework?.timedOut ? 'framework-timeout' : framework?.exitCode ? 'framework-exit' : 'uncollected') }
  const fact = deliveryFacts(item, row ?? unknown, review)
  if (fact.unresolved === 'collection' && unknown.error !== 'uncollected') fact.unresolved = unknown.error
  const configured = input.signature?.config
  const mismatchedWire = row?.turns?.some(turn => {
    if (!turn?.wire?.capacity || !configured) return false
    const expected = configured.max_output_tokens ?? null
    return configured.compatibility_profile === 'chat-max-tokens'
      ? turn.wire.capacity.max_tokens !== expected || turn.wire.capacity.max_completion_tokens !== null
      : turn.wire.capacity.max_completion_tokens !== expected || turn.wire.capacity.max_tokens !== null
  }) || false
  if (mismatchedWire) Object.assign(fact, { status: 'unsettled', kind: 'wire-configuration-mismatch', unresolved: 'wire-configuration-mismatch', passed: false })
  return { cohort: input.cohort, result: row ?? unknown, fact }
}

export function acceptancePair({ item, baseline, candidate, framework = {}, contentReviews = {} }) {
  const sides = { baseline: recordArm(baseline, item, framework.baseline, contentReviews.baseline),
    candidate: recordArm(candidate, item, framework.candidate, contentReviews.candidate) }
  const left = sides.baseline, right = sides.candidate
  const reasons = arms.flatMap(version => {
    const side = sides[version]
    if (side.cohort !== 'acceptance') return [{ version, reason: side.cohort, detail: side.fact.unresolved }]
    if (side.fact.status === 'unsettled') return [{ version, reason: side.fact.unresolved }]
    return []
  })
  if (arms.every(version => sides[version].cohort === 'acceptance') && !isDeepStrictEqual(baseline.signature, candidate.signature))
    reasons.push({ reason: 'different-configurations' })
  return { sides, comparable: reasons.length === 0, reasons, results: { baseline: left.result, candidate: right.result }, facts: { baseline: left.fact, candidate: right.fact } }
}

export function summarizeAcceptance(rows) {
  const counts = (version, cohort) => {
    const selected = rows.map(pair => pair.sides[version]).filter(side => (cohort === 'acceptance' ? ![historical, 'capacity-diagnostic'].includes(side.cohort) : side.cohort === cohort))
    const delivery = { delivered: 0, 'not-delivered': 0, unknown: 0, 'not-applicable': 0 }
    const unresolved = {}, outcomes = {}, diagnostics = {}, reportedResults = {}
    let pass = 0, fail = 0, unintended = 0, duplicates = 0
    for (const { fact, result } of selected) {
      increment(delivery, fact.delivery)
      increment(outcomes, fact.kind)
      increment(diagnostics, fact.diagnostic.kind)
      if (cohort === historical) increment(reportedResults, result.result ?? 'unknown')
      if (fact.unintended) unintended++
      if (fact.duplicate) duplicates++
      if (fact.status === 'pass') pass++
      else if (fact.status === 'fail') fail++
      else increment(unresolved, fact.unresolved ?? 'unknown')
    }
    const decided = pass + fail, planned = selected.length
    return { planned, delivery: { ...delivery, unintended, duplicates }, adherence: { pass, fail, decided, rate: decided ? pass / decided : null },
      unsettled: { total: planned - decided, reasons: unresolved }, outcomes, diagnostics,
      ...(cohort === historical ? { reportedResults } : {}) }
  }
  const comparable = rows.filter(pair => pair.comparable)
  const paired = { total: rows.length, comparable: comparable.length, unpaired: rows.length - comparable.length, bothPass: 0, improved: 0, regressed: 0, bothFail: 0, unpairedReasons: {} }
  for (const row of comparable) {
    const old = row.facts.baseline.passed, next = row.facts.candidate.passed
    paired[old ? next ? 'bothPass' : 'regressed' : next ? 'improved' : 'bothFail']++
  }
  for (const row of rows) for (const item of row.reasons) increment(paired.unpairedReasons, item.version ? `${item.version}:${item.reason}` : item.reason)
  return { arms: Object.fromEntries(arms.map(version => [version, counts(version, 'acceptance')])), paired,
    diagnostics: Object.fromEntries(arms.map(version => [version, counts(version, 'capacity-diagnostic')])),
    historical: Object.fromEntries(arms.map(version => [version, counts(version, historical)])) }
}

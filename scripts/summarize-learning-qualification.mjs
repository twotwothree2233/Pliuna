import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { parseFragment } from 'parse5'

const plan = 'learning-stage06-db-v1'
const seed = 20261201
const scenarios = ['L01', 'L03', 'P04', 'L06']
const engines = ['legacy', 'harness']
const initialPairCount = 40
const supplementalPairCount = 8
const turns = { L01: ['initial', 'followup'], L03: ['initial'], P04: ['initial'], L06: ['initial', 'feedback'] }
const critical = { L01: [0, 2], L03: [0, 1], P04: [0, 1], L06: [0, 1] }
const dimensions = { L01: ['正确', '清楚', '意图'], L03: ['事实', '证据', '表达'], P04: ['完整', '正确', '呈现'], L06: ['题干', '判断', '建议'] }
const answerKinds = new Set(['harness.answer', 'runner.answer', 'conversation.reply', 'message.assistant'])
const unknown = 'unknown'
const sum = list => list.reduce((a, b) => a + b, 0)
const add = (list, fn) => sum(list.map(fn))
const mean = list => list.length ? sum(list) / list.length : null
const quantile = (list, p) => !list.length ? null : [...list].sort((a, b) => a === b ? 0 : a < b ? -1 : 1)[Math.ceil(p * list.length) - 1]
const p95 = list => quantile(list, .95)
const rate = (list, field) => mean(list.map(item => +!!item[field]))
const visible = node => ['style', 'script', 'template'].includes(node.nodeName) ? '' : node.nodeName === '#text' ? node.value : (node.childNodes ?? []).map(visible).join(' ')
const asText = html => visible(parseFragment(html ?? '')).replace(/\s+/gu, ' ').trim()
const formal = fact => (fact?.replies ?? []).filter(item => answerKinds.has(item.kind) && item.text.trim())
const reportedUsage = exchanges => ({ calls: exchanges.length, input: add(exchanges, e => e.usage?.prompt_tokens ?? 0),
  output: add(exchanges, e => e.usage?.completion_tokens ?? 0), missingUsage: exchanges.filter(e => !e.usage).length })
const sections = text => text.split(/\r?\n/).filter(line => /^\s*(?:[-*•]\s+|(?:\*\*)?(?:[0-9０-９]+[.)、．）]|[（(][一二三0-9]+[）)]|[一二三][、.）])(?:\*\*)?\s*[^\s])/u.test(line)).length
const reviewReply = reply => ({ text: reply.text.replace(/\[\[(S\d{1,4}\.\d{1,4})\]\]/gu,
  (_token, key) => `［${reply.sources?.find(source => source.key === key)?.label ?? '来源不可用'}］`),
  sources: reply.citations?.map(({ label, text, page, unavailable }) => ({ label, text, page, unavailable }))
    ?? (reply.sources ?? []).map(({ label }) => ({ label, excerptNotCaptured: true })) })

function assess(raw, summaryAudit, blind) {
  if (!raw) return null
  const { scenario, limits } = raw
  const byTurn = new Map(raw.facts.map(f => [f.turn, f]))
  const received = turns[scenario].map(turn => byTurn.get(turn))
  const initial = received[0], feedback = byTurn.get('feedback')
  const allDone = received.every(f => f && !f.stopped && f.status?.state === 'started' && f.status.run_state === 'completed' && f.status.delivery_state !== 'incomplete')
  const appClaimsComplete = allDone && !raw.error
  let receipt = 'missing', bindingUnverified = false
  if (scenario === 'L01' || scenario === 'L03') {
    if (received.every(f => formal(f).length === 1 && f.views?.length === 0 && f.publications?.length === 0)) receipt = 'confirmed'
  } else if (scenario === 'P04') {
    const answers = formal(initial)
    const pages = initial?.views ?? []
    const published = (initial?.publications ?? []).flatMap(event => {
      return (event.learning?.pages ?? event.views ?? []).map(view => ({ ...view, at: event.at }))
    })
    if (pages.length === 2 && new Set(pages.map(v => v.id)).size === 2 && published.length === 2 && answers.length === 1
      && pages.every(v => published.filter(p => p.view_id === v.id && (p.view_revision ?? p.revision) === v.revision && p.at < answers[0].created_at).length === 1)) {
      receipt = sections(answers[0].text) === 3 ? 'confirmed' : 'summary-review'
    }
  } else {
    const answer = raw.practice_answer?.data
    const view = initial?.views?.find(v => v.id === answer?.view_history?.view_id && v.revision === answer?.view_history?.revision)
    const joined = Object.values(answer?.value ?? {}).includes(raw.inputs.submitted)
    const linked = feedback?.formal_answers?.some(event => event.feedback_for?.answer_id === answer?.id && event.feedback_for?.view_history_id === answer?.view_history_id
      && event.feedback_for?.view_revision === view?.revision && event.feedback_for?.form_id === answer?.form_id)
    const legacyRead = raw.engine === 'legacy' && feedback?.prior_answer_reads?.some(read => read.answer_id === answer?.id && !read.truncated)
    if (view?.forms && joined && raw.practice_submission === 'formal_answer_recorded' && formal(feedback).length === 1) {
      if (linked || legacyRead) receipt = 'confirmed'
      else if (raw.engine === 'legacy') { receipt = 'binding-review'; bindingUnverified = true }
    }
  }
  if (summaryAudit !== undefined) {
    if (receipt !== 'summary-review' || typeof summaryAudit?.confirmed !== 'boolean' || typeof summaryAudit.reason !== 'string' || !summaryAudit.reason.trim())
      throw Error(`Invalid three-point summary audit: ${blind}`)
    receipt = summaryAudit.confirmed ? 'confirmed' : 'summary-rejected'
  }
  const exchanges = raw.facts.flatMap(f => f.upstream?.exchanges ?? [])
  const relayDenied = add(raw.facts, f => f.upstream?.denied ?? 0)
  const unmatchedAttempts = add(raw.facts, f => Math.abs((f.host_usage?.dispatched ?? 0) - (f.upstream?.exchanges?.length ?? 0) - (f.upstream?.denied ?? 0)))
  const usageMismatchTurns = raw.facts.filter(f => {
    if (!f.upstream || !f.host_usage) return true
    const reported = f.upstream.exchanges.filter(e => e.usage)
    return f.host_usage.reported !== reported.length || f.host_usage.input !== add(reported, e => e.usage.prompt_tokens)
      || f.host_usage.output !== add(reported, e => e.usage.completion_tokens)
  }).length
  const providerFault = e => e.transport_failure || e.status !== 200 || e.provider_model !== raw.model?.provider_revision
    || !e.protocol?.finishes?.length || e.protocol.done !== true
  const provider = exchanges.some(providerFault)
  const setupProvider = (raw.setup?.exchanges ?? []).some(providerFault)
  const materialSelectorRejected = e => e.tool === 'read_request_material' && e.code === 'HARNESS_SCOPE_DENIED'
  const protocol = raw.facts.some(f => f.format_errors?.length || /FORMAT|TURN_INVALID|SUMMARY_FORMAT/u.test(f.status?.code ?? f.status?.run_reason ?? '')
    || f.recent_tool_errors?.some(e => ['HARNESS_TOOL_ARGUMENTS', 'HARNESS_TOOL_UNAVAILABLE'].includes(e.code) || materialSelectorRejected(e))
    || f.upstream?.exchanges?.some(e => e.tool_results.some(t => t.status === 'invalid' || t.code === 'INVALID_REQUEST' && t.issue_paths?.length || materialSelectorRejected(t))))
  const repeated = exchanges.some(e => e.finished_calls?.some(c => c.duplicate))
  const completed = appClaimsComplete && receipt === 'confirmed'
  // The exercise publication can claim delivery complete before a feedback
  // request exists. A missing usable form must not hide that false completion.
  const practicePublicationFalseComplete = scenario === 'L06' && !raw.error && !initial?.stopped
    && initial?.status?.state === 'started' && initial.status.run_state === 'completed' && initial.status.delivery_state === 'complete'
    && raw.practice_submission === 'no_interactive_form_published'
  // A missing next turn is right-censored at its frozen deadline. Human form
  // interaction between turns is excluded equally for both engines.
  const first = initial?.first_feedback_ms ?? limits.time_ms
  const terminal = completed ? add(received, f => f.terminal_ms ?? limits.time_ms) : received.length * limits.time_ms
  return {
    completed, receipt, bindingUnverified, first, terminal,
    firstCensored: initial?.first_feedback_ms == null, terminalCensored: !completed || received.some(f => f?.terminal_ms == null),
    ...reportedUsage(exchanges), setupUsage: reportedUsage(raw.setup?.exchanges ?? []),
    relayDenied, unmatchedAttempts, usageMismatchTurns, protocol, provider, setupProvider, repeated,
    repeatTelemetry: exchanges.length > 0 && exchanges.every(e => Array.isArray(e.finished_calls)),
    deliveryError: practicePublicationFalseComplete || appClaimsComplete && ['missing', 'summary-rejected'].includes(receipt), environment: raw.error ?? null,
    answers: received.map((f, i) => ({ turn: turns[scenario][i], pages: f === initial ? (f?.views ?? []).map(v => asText(v.html)) : [],
      replies: (f?.replies ?? []).map(reviewReply) }))
  }
}

function random(seed) {
  return () => {
    let t = seed = (seed + 0x6D2B79F5) | 0
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function permute(list, seed) {
  const result = [...list], next = random(seed)
  for (let i = result.length - 1; i > 0; --i) {
    const j = Math.floor(next() * (i + 1)); [result[i], result[j]] = [result[j], result[i]]
  }
  return result
}
function cpLower(k, n) {
  if (!k) return 0
  function tail(p) {
    let logComb = 0, chance = 0
    for (let i = 0; i <= n; ++i) {
      if (i >= k) chance += Math.exp(logComb + i * Math.log(p) + (n - i) * Math.log1p(-p))
      logComb += Math.log((n - i) / (i + 1))
    }
    return chance
  }
  let low = 0, high = 1
  for (let i = 0; i < 56; ++i) {
    const at = (low + high) / 2
    if (tail(at) < .025) low = at
    else high = at
  }
  return (low + high) / 2
}
const cpUpper = (k, n) => 1 - cpLower(n - k, n)
function binaryDifference(positive, negative, n) {
  return [cpLower(positive, n) - cpUpper(negative, n), cpUpper(positive, n) - cpLower(negative, n)]
}
function metric(pairs, getter, options = {}) {
  const legacy = getter(pairs.map(p => p.legacy)), harness = getter(pairs.map(p => p.harness))
  const number = value => typeof value === 'number' && Number.isFinite(value)
  if (!number(legacy) || !number(harness)) return { legacy, harness, difference: null, bounds: null }
  const clusters = new Map()
  for (const pair of pairs) {
    if (!clusters.has(pair.cluster)) clusters.set(pair.cluster, [])
    clusters.get(pair.cluster).push(pair)
  }
  const groups = [...clusters.values()], n = groups.length
  const difference = harness - legacy
  if (options.binary && (n === pairs.length || pairs.every(p => p.legacy[options.binary] === p.harness[options.binary]))) {
    const positive = pairs.filter(p => p.harness[options.binary] && !p.legacy[options.binary]).length
    const negative = pairs.filter(p => p.legacy[options.binary] && !p.harness[options.binary]).length
    return { legacy, harness, difference, bounds: binaryDifference(positive, negative, n) }
  }
  const next = random(seed), differences = []
  for (let b = 0; b < 20_000; ++b) {
    const sample = groups.flatMap(() => groups[Math.floor(next() * n)])
    const a = getter(sample.map(p => p.legacy)), b = getter(sample.map(p => p.harness))
    differences.push(number(a) && number(b) ? b - a : options.largerIsBetter ? -Infinity : Infinity)
  }
  const limit = x => Number.isFinite(x) ? x : x < 0 ? '-infinity' : 'infinity'
  return { legacy, harness, difference, bounds: [limit(quantile(differences, .05)), limit(quantile(differences, .95))] }
}

const withAbandoned = item => [item, ...(item.abandoned ?? [])]
const auditableUsage = item => item.missingUsage === 0 && item.unmatchedAttempts === 0 && item.usageMismatchTurns === 0
const successfulTokens = (list, part) => {
  const completed = list.filter(r => r.completed).length
  const attempts = list.flatMap(withAbandoned)
  return completed && attempts.every(r => auditableUsage(r) && (!r.environment || r.probeOnly))
    ? add(attempts, r => part ? r[part] : r.input + r.output) / completed : null
}
const medianSuccessful = (list, field) => quantile(list.filter(r => r.completed).map(r => r[field]), .5)
const boundPass = (metric, higher, margin) => metric.difference !== null && Number.isFinite(metric.bounds?.[higher ? 0 : 1])
  && (higher ? metric.difference >= 0 && metric.bounds[0] > -margin : metric.difference <= 0 && metric.bounds[1] < margin)
const pairsOf = reportMap => [...reportMap.values()].filter(pair => pair.legacy && pair.harness)

async function files(root) {
  const found = await readdir(root, { recursive: true, withFileTypes: true })
  return found.filter(entry => entry.isFile() && entry.name === 'learning-live-baseline.json').map(entry => join(entry.parentPath, entry.name))
}
async function optional(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') throw error; return fallback }
}
const write = (path, body) => writeFile(path, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 })

function checkedRating(entry) {
  if (!entry) return null
  if (!Array.isArray(entry.scores) || entry.scores.length !== 3 || !entry.scores.every(n => [0, 1, 2].includes(n)) || typeof entry.reason !== 'string' || !entry.reason.trim())
    throw Error('Reviews require three 0–2 scores and a reason')
  return entry.scores
}

function enforceMissingDelivery(scores, data, receipt) {
  if (!scores) return null
  const result = [...scores]
  const reply = turn => formal(data.facts.find(fact => fact.turn === turn))
  const initial = reply('initial')
  if (data.scenario === 'L01') {
    const followup = reply('followup')
    if (!initial.length && !followup.length) return [0, 0, 0]
    if (!initial.length || !followup.length) result[0] = 0
    if (!initial.length) result[2] = 0
  } else if (data.scenario === 'L03') {
    if (!initial.length) return [0, 0, 0]
    if (!initial.some(answer => answer.citations?.some(cite => !cite.unavailable && cite.text?.trim()))) result[1] = 0
  } else if (data.scenario === 'P04') {
    if (receipt !== 'confirmed') result[0] = 0
  } else if (data.scenario === 'L06' && !reply('feedback').length) {
    result[1] = result[2] = 0
  }
  return result
}

const [destination, ...args] = process.argv.slice(2)
const extraAt = args.indexOf('--abandoned')
const directories = extraAt < 0 ? args : args.slice(0, extraAt)
const abandonedDirs = extraAt < 0 ? [] : args.slice(extraAt + 1)
if (!destination || !directories.length || extraAt >= 0 && !abandonedDirs.length)
  throw Error('Usage: node scripts/summarize-learning-qualification.mjs <output> <paired inputs> [...] [--abandoned <original inputs> [...]]')
const output = resolve(destination)
await mkdir(output, { recursive: true, mode: 0o700 })
const mapPath = join(output, 'private-crosswalk.json')
const crosswalk = await optional(mapPath, {})
const reviewPaths = ['review-a.json', 'review-b.json', 'review-c.json'].map(file => join(output, file))
const reviews = await Promise.all(reviewPaths.map(path => optional(path, {})))
const loops = await optional(join(output, 'private-loop-audit.json'), {})
const summaries = await optional(join(output, 'private-summary-audit.json'), {})
const packets = [], disagreements = [], lookup = new Map()
let modelSignature
const builds = new Map()
const selected = new Set()
const abandoned = []
function capture(path, body, retainPartial = false) {
  const data = JSON.parse(body)
  const { scenario, engine, pair } = data
  if (data.plan !== plan || !scenarios.includes(scenario) || !engines.includes(engine) || !/^q06-(?:0[1-9]|[1-3]\d|4[0-8])$/.test(pair)
    || (Number(pair.slice(4)) > initialPairCount) !== (data.batch === 'c')) throw Error(`Out-of-plan result: ${path}`)
  const observed = data.error || data.collection_finished || data.facts.length && data.facts.every(f => Array.isArray(f.format_errors))
    && (scenario !== 'L01' || data.facts.length === 2) && (scenario !== 'L06' || data.practice_submission)
  if (!observed && (!retainPartial || !data.setup && !data.facts.length)) return null
  if (!observed) data.error = 'BASELINE_COLLECTION_INTERRUPTED'
  if (data.build_id) {
    if (builds.has(engine) && builds.get(engine) !== data.build_id) throw Error(`Changed execution build: ${path}`)
    builds.set(engine, data.build_id)
  }
  if (data.model) {
    const signature = JSON.stringify([data.platform, data.arch, data.model, data.approval_policy])
    if (modelSignature && signature !== modelSignature) throw Error(`Changed frozen configuration: ${path}`)
    modelSignature = signature
  }
  return { data, pair, scenario, engine, pairKey: `${pair}/${scenario}`, input: JSON.stringify([data.inputs, data.limits]) }
}
for (const path of (await Promise.all(directories.map(files))).flat().sort()) {
  const body = await readFile(path, 'utf8')
  const captured = capture(path, body)
  if (!captured) continue
  const { data, pair, scenario, engine, pairKey, input } = captured, idKey = `${pairKey}/${engine}`
  const row = lookup.get(pairKey) ?? { scenario, pair, cluster: data.inputs.cluster, input }
  if (row[engine] || row.input !== input) throw Error(`Duplicate or unbalanced result: ${idKey}`)
  if (abandonedDirs.length) selected.add(body)
  const blind = crosswalk[idKey] ??= randomBytes(10).toString('hex')
  const summaryAudit = summaries[blind], result = assess(data, summaryAudit, blind)
  const { answers, ...metrics } = result
  if (data.error && !data.facts.length) row[engine] = { ...metrics, absent: true, probeOnly: true }
  else {
    const packet = { id: blind, scenario, inputs: { initial: data.inputs.prompt, followup: data.inputs.followup,
      materials: data.inputs.materials.map(m => ({ name: m.name, text: m.text.length > 8000 ? `${m.text.slice(0, 250)}\n[中间重复段省略]\n${m.text.slice(-1000)}` : m.text })), answer: data.inputs.submitted },
      anchors: data.inputs.anchors, answers }
    packets.push(packet)
    const [first, second, adjudication] = reviews.map(review => checkedRating(review[blind]))
    const disagree = first && second && first.some((score, i) => score !== second[i])
    if (disagree) disagreements.push(packet)
    const scores = enforceMissingDelivery(first && second ? disagree ? adjudication : first : null, data, result.receipt)
    const quality = scores ? result.completed && scores.every((score, i) => critical[scenario].includes(i) ? score === 2 : score >= 1) : null
    const loop = result.repeatTelemetry ? result.repeated ? loops[blind] ?? unknown : false : unknown
    if (![true, false, unknown].includes(loop)) throw Error('Loop audit accepts only true or false values')
    row[engine] = { ...metrics, scores, quality, loop, blind, ...(summaryAudit === undefined ? {} : { summaryAudit }) }
  }
  lookup.set(pairKey, row)
}
for (const path of [...new Set((await Promise.all(abandonedDirs.map(root => files(resolve(root))))).flat())].sort()) {
  const body = await readFile(path, 'utf8')
  if (selected.has(body)) continue // A recovered batch often retains exact copies of its earlier paired samples.
  const captured = capture(path, body, true)
  if (!captured) continue
  const { data, pair, scenario, engine, pairKey, input } = captured
  const row = lookup.get(pairKey), metrics = assess(data)
  if (row && row.input !== input) throw Error(`Changed abandoned input: ${path}`)
  const entry = Object.fromEntries(['calls', 'input', 'output', 'missingUsage', 'setupUsage', 'unmatchedAttempts', 'usageMismatchTurns',
    'relayDenied', 'completed', 'protocol', 'provider', 'setupProvider', 'environment'].map(key => [key, metrics[key]]))
  entry.probeOnly = data.facts.length === 0
  if (row?.[engine]) (row[engine].abandoned ??= []).push(entry)
  abandoned.push({ pair, scenario, engine, path, ...entry })
}
await write(mapPath, crosswalk)
await write(join(output, 'blind-a.json'), permute(packets, seed))
await write(join(output, 'blind-b.json'), permute(packets, seed + 1))
await write(join(output, 'blind-c.json'), permute(disagreements, seed + 2))

const summary = {}
const supplemental = [...lookup.values(), ...abandoned].some(row => Number(row.pair.slice(4)) > initialPairCount)
const expected = initialPairCount + (supplemental ? supplementalPairCount : 0)
for (const scenario of scenarios) {
  const all = [...lookup.values()].filter(row => row.scenario === scenario).sort((a, b) => a.pair.localeCompare(b.pair))
  const pairMap = new Map(all.filter(p => !p.legacy?.absent && !p.harness?.absent && !p.legacy?.environment && !p.harness?.environment).map(p => [p.pair, p]))
  const pairs = pairsOf(pairMap)
  const ratingsComplete = pairs.length > 0 && pairs.every(p => engines.every(engine => !!p[engine].scores))
  const completion = metric(pairs, l => rate(l, 'completed'), { binary: 'completed' })
  const quality = ratingsComplete ? metric(pairs, l => rate(l, 'quality'), { binary: 'quality' }) : null
  const score = ratingsComplete ? [0, 1, 2].map(i => metric(pairs, l => mean(l.map(r => r.scores[i])), { largerIsBetter: true })) : []
  const first = metric(pairs, l => p95(l.map(r => r.first))), terminal = metric(pairs, l => p95(l.map(r => r.terminal)))
  const tokens = metric(pairs, successfulTokens)
  const tokensInput = metric(pairs, list => successfulTokens(list, 'input'))
  const tokensOutput = metric(pairs, list => successfulTokens(list, 'output'))
  const censored = field => pairs.some(p => engines.some(engine => p[engine][field]))
  const target = (field, valid) => pairs.length && pairs.every(p => engines.every(engine => valid(p[engine]))) ? metric(pairs, l => rate(l, field), { binary: field }) : null
  const repeat = target('repeated', r => r.repeatTelemetry), loop = target('loop', r => typeof r.loop === 'boolean')
  const reduction = item => !!item && (item.legacy === 0 ? item.harness === 0 : item.difference < 0 && item.bounds[1] < 0)
  const rows = Object.fromEntries(engines.map(engine => {
    const observations = all.map(p => p[engine]).filter(Boolean)
    const completed = observations.filter(o => o.completed)
    const deductions = observations.filter(o => o.scores?.some(n => n < 2))
    const extra = abandoned.filter(item => item.scenario === scenario && item.engine === engine)
    const attempts = [...observations, ...extra]
    const sets = state => [state.length, add(state, r => r.calls), add(state, r => r.input), add(state, r => r.output), add(state, r => r.missingUsage)]
    const probeUsage = Object.fromEntries(['calls', 'input', 'output', 'missingUsage'].map(field => [field, add(attempts, r => r.setupUsage[field])]))
    return [engine, { observations: observations.length, complete: completed.length, environment: observations.filter(o => o.environment && !o.setupProvider).length,
      noEvidence: expected - observations.filter(o => !o.absent && !o.environment).length,
      knownTokens: { total: sets(attempts.filter(o => !o.probeOnly)), failed: sets(attempts.filter(o => !o.completed && !o.probeOnly)), abandoned: sets(extra.filter(o => !o.probeOnly)) },
      probeUsage,
      relayDenied: add(attempts, o => o.relayDenied), unmatchedAttempts: add(attempts, o => o.unmatchedAttempts),
      usageMismatchTurns: add(attempts, o => o.usageMismatchTurns),
      inputPerSuccess: successfulTokens(observations, 'input'), outputPerSuccess: successfulTokens(observations, 'output'),
      errors: { protocol: observations.filter(o => o.protocol).length, provider: observations.filter(o => o.provider).length,
        setupProvider: observations.filter(o => o.setupProvider).length, delivery: observations.filter(o => o.deliveryError).length,
        content: deductions.length, contentOnComplete: deductions.filter(o => o.completed).length,
        contentWithIncompleteDelivery: deductions.filter(o => !o.completed).length, contentUnreviewed: observations.filter(o => !o.scores).length,
        duplicateCandidate: observations.filter(o => o.repeated).length, noProgress: observations.filter(o => o.loop === true).length, loopUnreviewed: observations.filter(o => o.loop === unknown).length },
      firstCensored: observations.filter(o => o.firstCensored).length, terminalCensored: observations.filter(o => o.terminalCensored).length,
      firstP95Success: p95(completed.map(o => o.first)), terminalP95Success: p95(completed.map(o => o.terminal)), medianSuccessfulMs: medianSuccessful(completed, 'terminal') }]
  }))
  const p95AtLimit = (field, engine, value) => Number.isFinite(value) && pairs.some(p => p[engine][`${field}Censored`] && p[engine][field] === value)
  const eligibility = {
    samples: pairs.length === expected,
    completion: boundPass(completion, true, .05),
    quality: !!quality && boundPass(quality, true, .05) && critical[scenario].every(i => boundPass(score[i], true, .10)),
    first: engines.every(engine => !p95AtLimit('first', engine, first[engine])) && boundPass(first, false, Math.max(first.legacy * .10, 250)),
    terminal: engines.every(engine => !p95AtLimit('terminal', engine, terminal[engine])) && boundPass(terminal, false, Math.max(terminal.legacy * .10, 1_000)),
    tokens: boundPass(tokens, false, tokens.legacy * .10),
    repeat: reduction(repeat), loop: reduction(loop),
    summaryAudit: !all.some(p => engines.some(engine => p[engine]?.receipt === 'summary-review')),
    hardDelivery: rows.harness.errors.delivery === 0 && !all.some(p => p.harness?.receipt === 'summary-rejected')
  }
  summary[scenario] = { expected, paired: pairs.length, ratingsComplete, deadline: { first: censored('first'), terminal: censored('terminal') },
    eligibility, rows, metrics: { completion, quality, score, first, terminal, tokens, tokensInput, tokensOutput, repeat, loop }, pairResults: all.map(({ input: _input, ...p }) => p) }
}
await write(join(output, 'private-results.json'), { plan, builds: Object.fromEntries(builds), model: modelSignature && JSON.parse(modelSignature), summary })
await write(join(output, 'private-abandoned-attempts.json'), abandoned)
if (Object.values(summary).every(row => row.ratingsComplete)) {
  const rows = ['# 辅学分维度验收', '',
    '每份匿名交付由两位评审独立按原锚点评分，分歧使用第三次评分。品质通过还要求完整交付。下表区间按冻结题簇计算。', '',
    '| 场景 | 配对 | 旧／新品质通过率 | 差值及单侧界（百分点） | 品质门槛 |',
    '| --- | ---: | ---: | ---: | --- |']
  const interval = (metric, scale, places) => {
    const format = n => `${n > 0 ? '+' : ''}${(n * scale).toFixed(places)}`
    return `${format(metric.difference)} [${metric.bounds.map(format).join(', ')}]`
  }
  for (const [scenario, { paired, metrics: { quality }, eligibility }] of Object.entries(summary)) {
    rows.push(`| ${scenario} | ${paired} | ${(quality.legacy * 100).toFixed(1)}%／${(quality.harness * 100).toFixed(1)}% | ${interval(quality, 100, 1)} | ${eligibility.quality ? '通过' : '未通过'} |`)
  }
  rows.push('', '| 场景 | 维度（关键项加粗） | 旧／新均分 | 差值及单侧界 |', '| --- | --- | ---: | ---: |')
  for (const [scenario, { metrics: { score } }] of Object.entries(summary)) {
    for (const [i, metric] of score.entries()) {
      const label = dimensions[scenario][i]
      rows.push(`| ${scenario} | ${critical[scenario].includes(i) ? `**${label}**` : label} | ${metric.legacy.toFixed(2)}／${metric.harness.toFixed(2)} | ${interval(metric, 1, 2)} |`)
    }
  }
  rows.push('', '本表只报告品质门槛。时延、token、容量与桌面回归另行判定。', '')
  await writeFile(join(output, '分维度验收.md'), rows.join('\n'), { mode: 0o600 })
} else {
  await writeFile(join(output, '分维度验收.md'), '# 辅学分维度验收\n\n尚未收齐独立评分及分歧裁决。\n', { mode: 0o600 })
}
console.log('| 场景 | 已采配对 / 计划 | 旧 / 新完整 | 旧输入 / 输出 / 未知次数 | 新输入 / 输出 / 未知次数 | 配对内每成功旧 / 新 token | 质量 |')
console.log('| --- | ---: | ---: | ---: | ---: | ---: | --- |')
const numberCell = value => value == null ? '未判' : Math.round(value).toLocaleString('en-US')
for (const [scenario, s] of Object.entries(summary)) {
  const { legacy, harness } = s.rows
  const usage = row => row.knownTokens.total.slice(2).map(numberCell).join(' / ')
  console.log(`| ${scenario} | ${s.paired} / ${s.expected} | ${legacy.complete} / ${harness.complete} | ${usage(legacy)} | ${usage(harness)} | ${numberCell(s.metrics.tokens.legacy)} / ${numberCell(s.metrics.tokens.harness)} | ${s.ratingsComplete ? '见逐项指标' : '未完成盲评'} |`)
}
if (!Object.values(summary).every(s => Object.values(s.eligibility).every(Boolean))) process.exitCode = 1

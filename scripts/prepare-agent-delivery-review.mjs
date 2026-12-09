import { randomInt, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { acceptanceBatch, acceptancePair, arms as versions, summarizeAcceptance } from './acceptance-summary.mjs'
import { classifyTurn } from './acceptance-evidence.mjs'

const [folder, mode] = process.argv.slice(2)
const declared = mode === '--turn-outcome'
if (!folder || mode && !declared) throw Error('Usage: node scripts/prepare-agent-delivery-review.mjs <acceptance-output-dir> [--turn-outcome]')
const read = async name => JSON.parse(await readFile(join(folder, name), 'utf8'))
const save = (name, value, flags = {}) => writeFile(join(folder, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, ...flags })
const cases = await read('cases.json')
// Read independently reviewed decisions from the output directory, never from model output.
const reviews = await read('content-reviews.json').catch(error => { if (error.code === 'ENOENT') return {}; throw error })
if (!reviews || typeof reviews !== 'object' || Array.isArray(reviews)) throw Error('content-reviews.json must be an object keyed by reviewId')
if (cases.length !== (declared ? 20 : 14) || new Set(cases.map(item => item.id)).size !== cases.length) throw Error('Invalid frozen case set')
const models = ['glm5.3-flash', 'deepseek-v4.1-flash'], rounds = [1, 2], paired = [], batchIssues = [], contentReviewQueue = []
const reviewId = (model, round, id, version) => `r${round}-${model}/${id}/${version}`
const optional = async (name, decode) => {
  try { return decode(await readFile(join(folder, name), 'utf8')) } catch { return undefined }
}
for (const round of rounds) for (const model of models) {
  const runs = Object.fromEntries(await Promise.all(versions.map(async version => {
    const stem = `${version}-r${round}-${model}`
    const artifact = await optional(`${stem}.json`, JSON.parse)
    const exitCode = await optional(`${stem}.exit`, value => /^\d+$/u.test(value.trim()) ? Number(value) : undefined)
    const timedOut = exitCode ? await optional(`${stem}.log`, value => /Test timed out|ERR_TEST_TIMEOUT|TimeoutError:.*test/iu.test(value)) : undefined
    const framework = { exitCode, timedOut: timedOut === true }
    const batch = acceptanceBatch(artifact, model, declared ? version === 'candidate' ? 'declared-v1' : 'baseline' : undefined, cases)
    if (batch.issue || batch.byId?.size !== cases.length || exitCode || batch.cohort !== 'acceptance')
      batchIssues.push({ stem, cohort: batch.cohort, problem: batch.issue ?? (exitCode ? 'framework-exit' : batch.byId?.size !== cases.length ? 'incomplete' : null),
        rows: batch.byId?.size ?? 0, configuration: batch.configuration, framework, collection: artifact?.collection })
    return [version, { batch, framework }]
  })))
  for (const [index, item] of cases.entries()) {
    const pair = acceptancePair({ item, baseline: runs.baseline.batch, candidate: runs.candidate.batch,
      framework: { baseline: runs.baseline.framework, candidate: runs.candidate.framework },
      contentReviews: Object.fromEntries(versions.map(version => [version, reviews[reviewId(model, round, item.id, version)]])) })
    for (const version of versions) {
      const fact = pair.facts[version]
      if (fact.unresolved === 'content-review') contentReviewQueue.push({ reviewId: reviewId(model, round, item.id, version), ...fact.contentReview })
    }
    paired.push({ model, round, item, suite: index < 8 ? 'original' : index < 14 ? 'holdout' : 'newHoldout', ...pair })
  }
}
const suites = Object.fromEntries((declared ? ['original', 'holdout', 'newHoldout'] : ['original', 'holdout']).map(suite => {
  const rows = paired.filter(pair => pair.suite === suite)
  return [suite, { ...summarizeAcceptance(rows), byModel: Object.fromEntries(models.map(model => [model, summarizeAcceptance(rows.filter(pair => pair.model === model))])) }]
}))
const pairedFacts = paired.map(({ model, round, item, suite, sides, comparable, reasons }) => ({ model, round, id: item.id, suite, comparable, reasons,
  facts: Object.fromEntries(versions.map(version => {
    const { result: row, fact, cohort } = sides[version]
    return [version, { cohort, ...fact, runState: row.request?.run_state, runReason: row.request?.run_reason, observation: row.observation,
      evidenceError: row.error, rejected: row.rejected, turns: row.turns?.map(turn => classifyTurn(turn)),
      confirmed: row.receipts?.filter(receipt => receipt.confirmed).map(receipt => receipt.result ?? { unavailable: true }) }]
  })) }))

const toHtml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const answer = (row, action) => {
  if (row.fullContentIssue || (['replace', 'insert', 'separate', 'create'].includes(action) && !row.fullMaterials?.length)) return
  const pages = [...(row.fullMaterials ?? []), ...(row.pages ?? [])], replies = (row.replies ?? [])
    .filter(reply => reply.delivery !== 'learning-material' && reply.text.trim()).map(reply => toHtml(reply.text))
  if (!pages.length && !replies.length) return
  return { id: randomUUID(), turns: [{ pages, replies }], quotes: [] }
}
// Keep the random split private and stable across reruns of the reviewers.
const decks = { a: { round: 'a', items: [] }, b: { round: 'b', items: [] } }, mapping = {}, exclusions = { withoutVisibleAnswer: 0, incompleteContent: 0 }
for (const { model, round, item, results, facts, comparable } of paired) {
  if (!comparable || !versions.every(version => facts[version].passed)) continue
  const answers = versions.map(version => answer(results[version], item.action))
  if (!answers.every(Boolean)) {
    exclusions[item.action === 'silent' ? 'withoutVisibleAnswer' : 'incompleteContent']++
    continue
  }
  const run = `r${round}-${model}`
  versions.forEach((version, i) => { mapping[`${run}/${item.id}/${version}`] = answers[i].id })
  if (randomInt(2)) answers.reverse()
  const blinded = { id: randomUUID(), turns: [item.prompt], materials: [...(item.blocks ?? []), ...(item.second ?? [])], anchors: [], answers }
  decks.a.items.push(blinded)
  decks.b.items.push({ ...blinded, answers: [...answers].reverse() })
}
const evidence = { version: 2, ...summarizeAcceptance(paired), suites, pairedFacts, batchIssues, pendingContentReviews: contentReviewQueue.length,
  blindEligible: decks.a.items.length, blindExclusions: exclusions }
await save('content-review-queue.json', contentReviewQueue)
await save('delivery-comparison.json', evidence)
// Freeze the blind decks only after content decisions can no longer change eligibility.
if (decks.a.items.length && !contentReviewQueue.length) {
  let alreadyFrozen = false
  try { await read('private-crosswalk.json'); alreadyFrozen = true } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (!alreadyFrozen) {
    await save('blind-a.json', decks.a, { flag: 'wx' })
    await save('blind-b.json', decks.b, { flag: 'wx' })
    await save('private-crosswalk.json', mapping, { flag: 'wx' })
  }
}
const { pairedFacts: _rows, ...summaryOutput } = evidence
console.log(JSON.stringify(summaryOutput, null, 2))

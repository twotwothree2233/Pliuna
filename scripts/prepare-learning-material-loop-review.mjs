import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const [caseFile, baseline, candidate, output] = process.argv.slice(2)
if (!caseFile || !baseline || !candidate || !output)
  throw Error('Usage: prepare-learning-material-loop-review.mjs <cases.json> <baseline-result> <candidate-result> <output-dir>')

const load = async file => JSON.parse(await readFile(file, 'utf8'))
const [cases, a, b] = await Promise.all([caseFile, baseline, candidate].map(load))
if (a.version !== 'baseline' || b.version !== 'candidate' || a.model !== b.model || a.revision !== b.revision
  || !/^learning-material-loop-holdout-v[1-5]$/u.test(a.revision)
  || JSON.stringify(a.configuration) !== JSON.stringify(b.configuration)
  || [a, b].some(report => report.cases.length !== cases.length)) throw Error('Incompatible holdout runs')

const rows = [], crosswalk = {}, evidence = []
for (const item of cases) {
  const inputs = { initial: item.initial, followup: item.followup,
    answer: item.answer && `实际提交的答案：${item.answer}\n本回合反馈要求：${item.instruction}`, materials: [] }
  const turns = ['initial', ...(item.followup ? ['followup'] : []), ...(item.answer ? ['feedback'] : [])]
  for (const report of [a, b]) {
    const matches = report.cases.filter(row => row.id === item.id && row.scenario === item.scenario)
    if (matches.length !== 1) throw Error(`Missing or duplicate case: ${item.id}`)
    const [seen] = matches, id = randomBytes(10).toString('hex')
    crosswalk[`${item.id}/${item.scenario}/${report.version}`] = id
    const answers = turns.map(turn => ({ turn, pages: [], replies: [], ...seen.turns.find(item => item.turn === turn) }))
    rows.push({ id, scenario: item.scenario, inputs, anchors: item.anchors, answers: answers.map(({ turn, pages, replies, practiceSubmission }) => ({ turn, pages, replies, ...(practiceSubmission ? { practiceSubmission } : {}) })) })
    evidence.push({ case: item.id, scenario: item.scenario, version: report.version, error: seen.error,
      turns: answers.map(({ pages, replies, ...rest }) => ({ ...rest, missing: !pages.some(text => text.trim()) && !replies.some(reply => reply.text.trim()) })) })
  }
}

await mkdir(output, { recursive: true, mode: 0o700 })
const files = { 'blind-a.json': rows, 'blind-b.json': rows, 'private-crosswalk.json': crosswalk,
  'collection-evidence.json': { revision: a.revision, model: a.model, configuration: a.configuration, evidence } }
for (const [name, body] of Object.entries(files))
  await writeFile(join(output, name), JSON.stringify(body, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
console.log(`保留 ${cases.length} 组同题对照，含缺答。`)

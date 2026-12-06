import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseFragment } from 'parse5'

const [baseline, candidate, output] = process.argv.slice(2)
if (!baseline || !candidate || !output) throw Error('Usage: prepare-learning-guidance-review.mjs <baseline-result> <candidate-result> <output-dir>')
const revision = 'learning-guidance-holdout-v1'
const load = async file => JSON.parse(await readFile(file, 'utf8'))
const cases = await load(new URL('../tests/holdout/guidance/cases.json', import.meta.url))
const reports = await Promise.all([baseline, candidate].map(load))
if (reports.some((report, i) => report.revision !== revision || report.version !== ['baseline', 'candidate'][i]
  || new Set(report.cases.map(item => item.id)).size !== report.cases.length || report.cases.some(row => !cases.some(item => item.id === row.id)))
  || reports[0].model !== reports[1].model || JSON.stringify(reports[0].configuration) !== JSON.stringify(reports[1].configuration)) throw Error('Incompatible holdout runs')

function text(node) {
  if (node.nodeName === '#text') return node.value
  return (node.childNodes ?? []).map(text).join(' ').replace(/\s+/gu, ' ').trim()
}
const turnNames = ['initial', 'followup', 'feedback']
const rows = [], crosswalk = {}, evidence = []
for (const item of cases) {
  if (item.turns.length > turnNames.length || !item.turns.length) throw Error('Invalid frozen turns')
  const [initial, followup, answer] = item.turns
  const inputs = { initial, followup, answer, materials: item.material ? [item.material] : [] }
  const ids = new Set()
  for (const { version, cases: collected } of reports) {
    const submitted = collected.find(row => row.id === item.id)
    const id = randomBytes(10).toString('hex')
    if (ids.has(id)) throw Error('Duplicate anonymous ID')
    ids.add(id)
    crosswalk[`${item.id}/${item.scenario}/${version}`] = id
    const turns = item.turns.map((_, index) => {
      const seen = submitted?.turns[index]
      return { turn: turnNames[index], pages: (seen?.pages ?? []).map(page => text(parseFragment(page.html))),
        replies: (seen?.replies ?? []).map(reply => ({ text: reply.text, sources: reply.citations })) }
    })
    rows.push({ id, scenario: item.scenario, inputs, anchors: item.anchors, answers: turns })
    evidence.push({ item: item.id, scenario: item.scenario, version, ...(submitted?.error ? { collectionError: submitted.error } : {}),
      turns: item.turns.map((_, index) => {
        const seen = submitted?.turns[index]
        return { state: seen?.state ?? 'not-collected', reason: seen?.reason, missingReply: !turns[index].replies.some(reply => reply.text.trim()),
          elapsedMs: seen?.elapsedMs, checks: seen?.expectations, usage: seen?.usage, toolErrors: seen?.toolErrors }
      }) })
  }
}

await mkdir(output, { recursive: true, mode: 0o700 })
const files = { 'private-crosswalk.json': crosswalk, 'blind-a.json': rows, 'blind-b.json': rows, 'collection-evidence.json': {
  revision, model: reports[0].model, configuration: reports[0].configuration, cases: evidence,
} }
for (const [name, body] of Object.entries(files)) {
  await writeFile(join(output, name), JSON.stringify(body, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
}
console.log(`保留 ${cases.length} 组同题对照，含缺答。`)

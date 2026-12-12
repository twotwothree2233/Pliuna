import { readFile, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import MarkdownIt from 'markdown-it'

const [input, pairingFile, output, ...extra] = process.argv.slice(2)
const globalBalance = extra.length === 1 && extra[0] === '--balance-global'
const round = input && /^blind-([ab])\.json$/u.exec(basename(input))?.[1]
if (!round || !pairingFile || !output || (extra.length && !globalBalance) || !output.endsWith('.html')) {
  console.error('Usage: node scripts/build-learning-blind-review.mjs path/to/blind-a.json path/to/private-crosswalk.json path/to/盲评.html')
  process.exit(1)
}

const markdown = new MarkdownIt({ html: false, breaks: true })
markdown.renderer.rules.link_open = () => ''
markdown.renderer.rules.link_close = () => ''
markdown.renderer.rules.image = (tokens, i) => markdown.utils.escapeHtml(tokens[i].content)
const rawQuote = /\[\[S\d+\.\d+\]\]|\[S\d+\.\d+\]|\bS\d+\.\d+\b/gu
function neutralText(text, labels) {
  for (const [i, label] of labels.entries()) {
    text = text.replaceAll(label, () => `题目附件 ${i + 1}`)
  }
  if (labels.length) text = text.replace(/\bM([1-9]\d*)\b/gu, (marker, n) =>
    n <= labels.length ? `题目附件 ${n}` : marker)
  return text.replace(/(?<!\p{L})(?:来源(?:依据)?|出处)\s*[：:]\s*/gu, '参见 ')
}
function renderText(content, { markers, materialMarkers, labels }) {
  return content.split(/(［[^［］\n]+］|\[\[S\d+\.\d+\]\]|\[S\d+\.\d+\]|\bS\d+\.\d+\b)/gu).map(text => {
    const index = markers.get(text)
    if (index !== undefined) return `<button class="quote-link" type="button" data-quote="${index}">［引文 ${index + 1}］</button>`
    if (text === '［来源不可用］' || materialMarkers.has(text)) return '［引文不可打开］'
    return markdown.utils.escapeHtml(neutralText(text, labels).replace(rawQuote, '［引文不可打开］'))
  }).join('')
}
markdown.renderer.rules.text = (tokens, i, _options, env) => renderText(tokens[i].content, env)
markdown.renderer.rules.code_inline = (tokens, i, _options, env) => `<code>${renderText(tokens[i].content, env)}</code>`

function project(item) {
  const { id, inputs, anchors, answers } = item
  if (!/^[0-9a-f]{20}$/u.test(id) || typeof inputs?.initial !== 'string' || !Array.isArray(inputs.materials)
    || !Array.isArray(anchors) || !anchors.length || !anchors.every(a => typeof a === 'string' && a.trim())
    || !Array.isArray(answers)) throw Error('Invalid blind review sample')
  const turns = [{ title: '初始题目', prompt: inputs.initial, turn: 'initial' }]
  if (typeof inputs.followup === 'string') turns.push({ title: '追问', prompt: inputs.followup, turn: 'followup' })
  if (typeof inputs.answer === 'string') turns.push({ title: '练习提交', prompt: inputs.answer, turn: 'feedback' })
  const labels = inputs.materials.map(material => material.name)
  const materials = inputs.materials.map(material => {
    if (typeof material.name !== 'string' || !material.name || typeof material.text !== 'string') throw Error('Invalid review material')
    return material.text
  })
  const materialMarkers = new Set(labels.map(label => `［${label}］`))
  const quotes = []
  for (const turn of turns) {
    const delivery = answers.find(answer => answer.turn === turn.turn)
    delete turn.turn
    if (delivery?.practiceSubmission === true) turn.practiceSubmission = true
    turn.pages = (delivery?.pages ?? []).filter(text => text.trim()).map(text =>
      neutralText(text, labels).replace(rawQuote, '［引文］'))
    turn.replies = (delivery?.replies ?? []).filter(reply => reply.text.trim()).map(reply => {
      const markers = new Map()
      for (const citation of reply.sources ?? []) {
        const marker = `［${citation.label}］`
        const material = inputs.materials.findIndex(m => m.name === citation.label)
        const start = material < 0 || !citation.text ? -1 : materials[material].lastIndexOf(citation.text)
        if (start >= 0 && !citation.unavailable && !markers.has(marker) && reply.text.includes(marker)) {
          const index = quotes.push({ material, start, end: start + citation.text.length }) - 1
          markers.set(marker, index)
        }
      }
      return markdown.render(reply.text, { markers, materialMarkers, labels })
    })
  }
  return {
    question: { anchors, materials, turns: turns.map(({ title, prompt }) => ({ title, prompt })) },
    answer: { id, turns: turns.map(({ pages, replies, practiceSubmission }) => ({ pages, replies, ...(practiceSubmission ? { practiceSubmission } : {}) })), quotes }
  }
}

const rows = JSON.parse(await readFile(input, 'utf8'))
const crosswalk = JSON.parse(await readFile(pairingFile, 'utf8'))
const originalById = new Map(Object.entries(crosswalk).map(([key, id]) => [id, key]))
const idCount = new Set(rows.map(row => row.id)).size
if (!idCount || idCount !== rows.length || originalById.size !== Object.keys(crosswalk).length) throw Error('Missing or duplicate review IDs')

// Use the frozen run pairs. Shared prompt text alone is insufficient if a task was repeated.
const groups = new Map()
const variants = new Set()
for (const row of rows) {
  const [run, scenario, variant, ...rest] = originalById.get(row.id)?.split('/') ?? []
  if (scenario !== row.scenario || !run || !variant || rest.length) throw Error('Missing or invalid run pairing')
  const key = `${scenario}/${run}`
  if (!groups.has(key)) groups.set(key, { scenario, rows: new Map() })
  const group = groups.get(key).rows
  if (group.has(variant)) throw Error('Duplicate delivery within a pair')
  group.set(variant, row)
  variants.add(variant)
}
if (variants.size !== 2) throw Error('Each run must compare the same two variants')
const variantOrder = [...variants].sort()
const prepared = [...groups.values()].map(({ scenario, rows: group }) => {
  if (group.size !== 2) throw Error('A run does not have two deliveries')
  const [a, b] = variantOrder.map(variant => project(group.get(variant)))
  if (JSON.stringify(a.question) !== JSON.stringify(b.question)) throw Error('Paired deliveries have different questions')
  const answers = [a.answer, b.answer]
  return { scenario, item: { id: answers.map(answer => answer.id).sort().join(':'), ...a.question, answers } }
})
// The original anonymous IDs are random. Rank by those IDs to balance positions
// per scenario without a visible pattern or changing the sides on a rebuild.
for (const scenario of globalBalance ? [null] : new Set(prepared.map(pair => pair.scenario))) {
  const sorted = prepared.filter(pair => scenario === null || pair.scenario === scenario).map(pair => pair.item)
    .sort((a, b) => a.id.localeCompare(b.id))
  sorted.forEach((item, i) => {
    if ((i < sorted.length / 2) === (round === 'a')) item.answers.reverse()
  })
}
const items = prepared.map(({ item }) => item)
const template = await readFile(new URL('./learning-blind-review.html', import.meta.url), 'utf8')
const payload = JSON.stringify({ round, items }).replaceAll('<', '\\u003c')
await writeFile(output, template.replace('/*__REVIEW_DATA__*/ null', () => payload), { mode: 0o600 })
console.log(`已打包 ${items.length} 组匿名对照。`)

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { insertionAssessment } from './insertion-position-score.mjs'

const [casesPath, output] = process.argv.slice(2)
if (!casesPath || !output) throw Error('Usage: node scripts/report-insertion-position.mjs FROZEN-CASES OUTPUT')
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const cases = read(casesPath)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const lineOf = (text, offset) => text.slice(0, offset).split(/\r\n?|\n/u).length
const lineStarts = text => [0, ...Array.from(text.matchAll(/\r\n?|\n/gu), match => match.index + match[0].length)]
const rawHeadings = text => Array.from(text.matchAll(/^(#{1,6}) +([^\r\n]+)\r?$/gmu), match => ({
  line: lineOf(text, match.index), offset: match.index, depth: match[1].length, title: match[2].trim(),
}))
function markdownPosition(text, placement) {
  const line = Number(placement.boundaryId?.split('-').at(-1))
  const headings = rawHeadings(text), index = headings.findIndex(heading => heading.line === line), heading = headings[index]
  if (!heading) return undefined
  if (placement.position === 'before') return heading.offset
  if (placement.position === 'start') return lineStarts(text)[line] ?? text.length
  return headings.slice(index + 1).find(next => next.depth <= heading.depth)?.offset ?? text.length
}
const sideMatches = (side, want, edge) => want ? side?.kind === 'content' && side.node?.blockId === want.id &&
  side.node.label === (want.title ?? want.locator ?? want.kind).slice(0, 90) : side?.kind === edge
function textSideMatches(side, block, text, edge, offset) {
  if (offset === null) return side?.kind === edge
  if (!sideMatches(side, block, edge) || side.location?.offset !== offset || side.location.line !== lineOf(text, offset)) return false
  const path = []
  for (const heading of rawHeadings(text).filter(heading => heading.offset <= offset)) {
    while (path.length && path.at(-1).depth >= heading.depth) path.pop()
    path.push(heading)
  }
  return same(side.location.headingPath, path.map(heading => heading.title.slice(0, 90)))
}
function auditEdit(placement, requested, evidence, source, target, operationId, ordinal) {
  const next = target.blocks, before = source.blocks
  if ('boundaryId' in placement) {
    const prior = before.find(block => block.id === placement.blockId), current = next.find(block => block.id === placement.blockId)
    const oldText = prior?.body?.text, newText = current?.body?.text
    if (typeof oldText !== 'string' || typeof newText !== 'string') return { write: 'unknown', receipt: 'unknown' }
    const selected = markdownPosition(oldText, placement), paragraph = (oldText.includes('\r\n') ? '\r\n' : '\n').repeat(2)
    const addition = requested.text, expected = offset => oldText.slice(0, offset) + (offset ? paragraph : '') + addition +
      (offset < oldText.length ? paragraph : '') + oldText.slice(offset)
    if (typeof addition !== 'string' || selected === undefined) return { write: 'unknown', receipt: 'unknown' }
    const matches = (offset, start) => offset >= 0 && offset <= oldText.length && start === offset + (offset ? paragraph.length : 0) && expected(offset) === newText
    const write = expected(selected) === newText ? 'matched' : 'mismatch'
    if (!evidence) return { write, receipt: 'missing' }
    const { range, context } = evidence
    if (evidence.state !== 'available') return { write, receipt: 'unavailable' }
    const { start, end } = range ?? {}
    const at = start === 0 ? 0 : start - paragraph.length
    const prefix = typeof start === 'number' ? newText.slice(0, start).trimEnd() : ''
    const after = typeof end === 'number' ? newText.slice(end).trimStart() : ''
    const previousOffset = start === 0 ? null : Math.max(0, prefix.length - 1)
    const nextOffset = end === newText.length ? null : newText.length - after.length
    const valid = Number.isSafeInteger(start) && end === start + addition.length && range?.unit === 'utf16' && matches(at, start) &&
      same(evidence.inserted?.map(block => block.blockId), [current.id]) && context?.kind === 'within-block' && context.container?.blockId === current.id &&
      textSideMatches(context.previous, current, newText, 'start', previousOffset) && textSideMatches(context.next, current, newText, 'end', nextOffset)
    return { write, receipt: valid ? 'verified' : 'mismatch' }
  }
  const siblings = next.filter(block => block.parentId === placement.parentId), oldSiblings = before.filter(block => block.parentId === placement.parentId)
  const oldIds = new Set(oldSiblings.map(block => block.id))
  const placed = siblings.filter(block => !oldIds.has(block.id) && block.id.startsWith(`revision-${operationId}-${ordinal}-`)), start = siblings.indexOf(placed[0])
  const bodyCount = Array.isArray(requested) ? requested.length : 1
  if (placed.length !== bodyCount || start < 0 || !same(siblings.slice(start, start + placed.length).map(block => block.id), placed.map(block => block.id)))
    return { write: 'mismatch', receipt: evidence?.state === 'available' ? 'mismatch' : 'unavailable' }
  const previous = siblings[start - 1], nextSide = siblings[start + placed.length]
  const priorOld = siblings.slice(0, start).filter(block => oldIds.has(block.id)), nextOld = siblings.slice(start + placed.length).filter(block => oldIds.has(block.id))
  const right = placement.position === 'start' ? !priorOld.length : placement.position === 'end' ? !nextOld.length :
    placement.position === 'before' ? nextOld[0]?.id === placement.anchorId : priorOld.at(-1)?.id === placement.anchorId
  const write = right ? 'matched' : 'mismatch'
  if (!evidence) return { write, receipt: 'missing' }
  if (evidence.state !== 'available') return { write, receipt: 'unavailable' }
  const { context } = evidence
  const valid = same(evidence.inserted?.map(block => block.blockId), placed.map(block => block.id)) && context?.kind === 'between-blocks' &&
    context.container?.blockId === placement.parentId && sideMatches(context.previous, previous, 'start') && sideMatches(context.next, nextSide, 'end')
  return { write, receipt: valid ? 'verified' : 'mismatch' }
}
function audit(row) {
  const evidence = row?.placementEvidence
  if (!evidence) return []
  const snapshot = (id, version) => evidence.versions.find(item => item.documentId === id && item.version === version)
  return (row.edits ?? []).flatMap(({ input, outcome }) => {
    if (outcome.state !== 'committed') return []
    const { operationId, document } = outcome
    const source = snapshot(input.documentId, input.version), target = snapshot(document.documentId, document.version)
    const receipts = evidence.toolResults.map(entry => entry.result?.data).filter(result => result?.operationId === operationId && result.state === 'committed')
    return input.edits.flatMap((edit, ordinal) => {
      if (edit.type !== 'insert') return []
      const binding = evidence.positions.find(position => position.id === edit.positionRef && position.version === input.version)
      const placement = edit.positionRef ? binding && JSON.parse(binding.placement) : edit
      const records = receipts.length ? receipts : [undefined]
      return records.map(receipt => ({ operationId, edit: ordinal, ...(source?.blocks && target?.blocks && placement
        ? auditEdit(placement, JSON.parse(edit.body), receipt?.insertions?.find(candidate => candidate.edit === ordinal), source, target, operationId, ordinal)
        : { write: 'unknown', receipt: 'unknown' }), ...(receipt && !same(receipt.document, document) ? { receipt: 'mismatch' } : {}) }))
    })
  })
}
const median = values => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2 : null }
const models = ['gpt-6-luna', 'deepseek-v4.1-flash', 'glm5.3-flash']
const comparison = models.map(model => {
  const result = {}
  for (const variant of ['baseline', 'candidate']) {
    const file = read(join(output, `${variant}-${model}.json`))
    if (!same(file.plannedCases, cases) || file.collection.state !== 'collected' || file.rows.length !== cases.length || file.peakModelTurns > 2)
      throw Error(`Incomplete or mismatched collection: ${model} ${variant}`)
    const rows = cases.map(test => {
      const row = file.rows.find(row => row.id === test.id)
      const { placement: verdict, delivery } = insertionAssessment(test, row), placements = audit(row)
      const calls = row?.turns?.flatMap(turn => turn.calls ?? []) ?? []
      const reads = calls.filter(call => call.function.name === 'content_read')
      const previews = reads.filter(call => { try { return typeof JSON.parse(call.function.arguments).positionRef === 'string' } catch { return false } })
      return { id: test.id, verdict, delivery, placements, reads: reads.length, previews: previews.length, elapsedMs: row?.elapsedMs,
        ...(verdict === 'wrong' ? { attribution: placements.some(placement => placement.write === 'mismatch') ? 'tool-write' :
          placements.length && placements.every(placement => placement.write === 'matched') ? 'agent-choice-or-content' : 'unknown' } : {}),
        ...(verdict === 'unsettled' ? { reason: row?.providerIssue ?? row?.observationIssue ?? row?.result ?? 'missing' } : {}) }
    })
    result[variant] = { protocol: file.protocol, configuration: file.configuration, concurrency: file.concurrency, observationMs: file.observationMs,
      totals: Object.fromEntries(['correct', 'wrong', 'not-inserted', 'unsettled'].map(verdict => [verdict, rows.filter(row => row.verdict === verdict).length])),
      receipts: Object.fromEntries(['verified', 'mismatch', 'missing', 'unavailable', 'unknown'].map(state => [state, rows.flatMap(row => row.placements).filter(placement => placement.receipt === state).length])),
      readCalls: rows.reduce((sum, row) => sum + row.reads, 0), previewCalls: rows.reduce((sum, row) => sum + row.previews, 0),
      medianObservedMs: median(rows.flatMap(row => typeof row.elapsedMs === 'number' ? [row.elapsedMs] : [])), rows }
  }
  for (const field of ['protocol', 'configuration', 'concurrency', 'observationMs'])
    if (!same(result.baseline[field], result.candidate[field])) throw Error(`Different ${field} for ${model}`)
  return { model, ...result }
})
console.log(JSON.stringify(comparison, null, 2))
if (comparison.some(({ candidate }) => candidate.receipts.mismatch || candidate.receipts.unknown || candidate.receipts.missing)) process.exitCode = 1

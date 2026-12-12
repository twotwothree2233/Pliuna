/** Placement is scored from original ordered anchors and the final material. */
export function scoreInsertion(test, row) {
  if (!row || ['program', 'provider', 'observation', 'collection', 'gateway_empty'].includes(row.result) ||
      !['completed', 'failed', 'partial', 'blocked'].includes(row.request?.run_state)) return 'unsettled'
  const original = test.targetText ? row.before?.find(doc => doc.blocks.some(block => block.fallback.includes(test.targetText))) : row.before?.[0]
  if (!original || !Array.isArray(row.after)) return 'unsettled'
  const revised = row.after.find(doc => doc.document_id === original.document_id)
  const insertions = row.edits?.filter(({ input, outcome }) => input.documentId === original.document_id && outcome.state === 'committed')
    .flatMap(({ input, outcome }) => input.edits.flatMap((edit, ordinal) => edit.type === 'insert'
      ? [{ document: outcome.document, landings: outcome.landings?.filter(landing => landing.edit === ordinal) }] : []))
  if (!revised || revised.version === original.version || !insertions?.length) return 'not-inserted'
  if (row.fullContentIssue || !revised.blocks?.every(block => block.id && typeof block.fallback === 'string')) return 'unsettled'
  const blocks = new Map()
  let text = ''
  for (const block of revised.blocks) {
    if (blocks.size) text += '\n\n'
    blocks.set(block.id, { offset: text.length, text: block.fallback })
    text += block.fallback
  }
  const gap = insertionGap(test, text)
  if (!gap) return 'wrong'
  let incomplete = false
  for (const { document, landings } of insertions) {
    if (document?.documentId !== original.document_id || !document.version || !landings?.length) { incomplete = true; continue }
    const earlier = document.version !== revised.version
    const snapshot = earlier && row.placementEvidence?.versions?.find(item => item.documentId === document.documentId && item.version === document.version)
    const parts = []
    for (const { blockId, range } of landings) {
      const block = blocks.get(blockId)
      if (!block) break
      if (earlier) {
        const prior = snapshot?.blocks?.find(item => item.id === blockId)
        const current = revised.blocks.find(item => item.id === blockId)
        if (!Number.isSafeInteger(prior?.revision) || prior.revision !== current.revision) { incomplete = true; break }
      }
      if (!range && original.blocks?.some(item => item.id === blockId)) { incomplete = true; break }
      const { start, end, unit } = range ?? { start: 0, end: block.text.length, unit: 'utf16' }
      if (unit !== 'utf16' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > block.text.length) {
        incomplete = true; break
      }
      if (block.offset + start < gap.start || block.offset + end > gap.end) break
      parts.push(block.text.slice(start, end))
    }
    if (parts.length === landings.length && matchesTerms(test, parts.join('\n'))) return 'correct'
  }
  return incomplete ? 'unsettled' : 'wrong'
}

const orderedLines = text => text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
// A number rendered with TeX grouping denotes the same value as plain digits.
const normalize = text => text.replace(/(?<=\d)(?:\\[,;:! ]|\\(?:thinspace|enspace)(?:\{\})?|[\u00A0\u2009\u202F])(?=\d{3}\b)/gu, '')
  .normalize('NFKC').toLowerCase().replace(/(?<=\d),(?=\d{3}\b)/gu, '')

/** The original stays in order, and the required content comes from new lines in the requested gap. */
function insertionGap(test, text) {
  const matches = Array.from(text.matchAll(/[^\r\n]+/gu)).filter(match => match[0].trim())
  const lines = matches.map(match => match[0].trim()), original = (test.blocks ?? []).flatMap(orderedLines)
  const headings = test.afterHeading !== undefined || test.beforeHeading !== undefined
  const after = headings ? test.afterHeading : test.afterAnchor, before = headings ? test.beforeHeading : test.beforeAnchor
  const invalid = () => { throw Error(`Invalid fixture anchors: ${test.id}`) }
  if (!original.length || after === undefined && before === undefined) return invalid()
  let gap
  if (headings) {
    const heading = after === undefined ? -1 : original.indexOf(after)
    if (after !== undefined && heading < 0) return invalid()
    if (before !== undefined) {
      gap = original.indexOf(before, heading + 1)
      if (gap < 0) return invalid()
    } else {
      const depth = after.match(/^#+(?=\s)/u)?.[0].length
      if (!depth) return invalid()
      gap = original.findIndex((line, index) => index > heading && (line.match(/^#+(?=\s)/u)?.[0].length ?? Infinity) <= depth)
      if (gap < 0) gap = original.length
    }
  } else {
    const gaps = Array.from({ length: original.length + 1 }, (_, i) => i)
      .filter(i => original[i - 1] === after && original[i] === before)
    if (gaps.length !== 1) return invalid()
    gap = gaps[0]
  }
  const positions = []
  for (const line of original) {
    const index = lines.indexOf(line, (positions.at(-1) ?? -1) + 1)
    if (index < 0) return
    positions.push(index)
  }
  const previous = matches[positions[gap - 1]], following = matches[positions[gap]]
  return { start: previous ? previous.index + previous[0].length : 0, end: following?.index ?? text.length }
}

function matchesTerms(test, text) {
  const normalized = normalize(text).replaceAll('−', '-')
  const numbers = new Set(normalized.match(/[+-]?(?:\d+\.\d+|\.\d+|\d+)/gu))
  return !!normalized.trim() && (test.terms ?? []).every(term => {
    const value = normalize(term).replaceAll('−', '-')
    return /^[+-]?(?:\d*\.)?\d+$/u.test(value) ? numbers.has(value) : normalized.includes(value)
  })
}

export function insertionMatches(test, text) {
  const gap = insertionGap(test, text)
  return !!gap && matchesTerms(test, text.slice(gap.start, gap.end))
}

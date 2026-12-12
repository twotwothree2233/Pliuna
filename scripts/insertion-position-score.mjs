/** Placement is scored from original ordered anchors and the final material. */
export function scoreInsertion(test, row) {
  if (!row || ['program', 'provider', 'observation', 'collection', 'gateway_empty'].includes(row.result) ||
      !['completed', 'failed', 'partial', 'blocked'].includes(row.request?.run_state)) return 'unsettled'
  const original = row.before?.[0]
  if (!original || !Array.isArray(row.after)) return 'unsettled'
  const revised = row.after.find(doc => doc.document_id === original.document_id)
  const insertions = row.edits?.filter(({ input, outcome }) => input.documentId === original.document_id && outcome.state === 'committed')
    .flatMap(({ input }) => input.edits.filter(edit => edit.type === 'insert'))
  if (!revised || revised.version === original.version || !insertions?.length) return 'not-inserted'
  const blocks = row.fullMaterials?.[0]?.blocks
  if (!blocks || row.fullContentIssue) return 'unsettled'
  const text = blocks.map(block => block.text ?? block.question ?? block.fallback ?? '').join('\n\n')
  return insertionMatches(test, text) ? 'correct' : 'wrong'
}

const orderedLines = text => text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
// A number rendered with TeX grouping denotes the same value as plain digits.
const normalize = text => text.replace(/(?<=\d)(?:\\[,;:! ]|\\(?:thinspace|enspace)(?:\{\})?|[\u00A0\u2009\u202F])(?=\d{3}\b)/gu, '')
  .normalize('NFKC').toLowerCase().replace(/(?<=\d),(?=\d{3}\b)/gu, '')

/** The original stays in order, and the required content comes from new lines in the requested gap. */
export function insertionMatches(test, text) {
  const lines = orderedLines(text), original = (test.blocks ?? []).flatMap(orderedLines)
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
    if (index < 0) return false
    positions.push(index)
  }
  const start = gap === 0 ? 0 : positions[gap - 1] + 1, end = gap === original.length ? lines.length : positions[gap]
  const added = lines.slice(start, end)
  const normalized = normalize(added.join('\n'))
  return added.length > 0 && (test.terms ?? []).every(term => normalized.includes(normalize(term)))
}

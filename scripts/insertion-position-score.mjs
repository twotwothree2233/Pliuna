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
  const lines = text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  const originalLines = test.blocks.flatMap(text => text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean))
  let cursor = 0
  const order = originalLines.map(line => {
    const index = lines.indexOf(line, cursor)
    if (index !== -1) cursor = index + 1
    return index
  })
  if (order.includes(-1)) return 'wrong'
  const lower = test.afterAnchor === undefined ? -1 : originalLines.indexOf(test.afterAnchor)
  const upper = test.beforeAnchor === undefined ? originalLines.length : originalLines.indexOf(test.beforeAnchor, lower + 1)
  if (lower === -1 && test.afterAnchor || upper !== lower + 1) throw Error(`Invalid fixture anchors: ${test.id}`)
  const insertedLines = lines.slice(lower === -1 ? 0 : order[lower] + 1, upper === order.length ? lines.length : order[upper])
  // A digit group rendered with TeX spacing denotes the same value as plain digits.
  const normalized = insertedLines.join('\n').replace(/(?<=\d)(?:\\[,;:! ]|\\(?:thinspace|enspace)(?:\{\})?|[\u00A0\u2009\u202F])(?=\d{3}\b)/gu, '')
    .normalize('NFKC').toLowerCase().replace(/(?<=\d),(?=\d{3}\b)/gu, '')
  return insertedLines.length && test.terms.every(term => normalized.includes(term.toLowerCase())) ? 'correct' : 'wrong'
}

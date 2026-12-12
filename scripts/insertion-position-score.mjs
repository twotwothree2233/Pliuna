function indexVersion(test, snapshot) {
  if (!Array.isArray(snapshot?.blocks)) return
  const blocks = new Map()
  let text = ''
  for (const block of snapshot.blocks) {
    const value = block.fallback ?? block.body?.text ?? block.body?.question ?? block.body?.fallback
    if (!block.id || blocks.has(block.id) || typeof value !== 'string') return
    if (blocks.size) text += '\n\n'
    blocks.set(block.id, { offset: text.length, text: value, revision: block.revision })
    text += value
  }
  return { blocks, gap: insertionGap(test, text) }
}

function inside(gap, block, start, length) {
  return gap && block.offset + start >= gap.start && block.offset + start + length <= gap.end
}

function readLanding(original, version, landing) {
  const block = version.blocks.get(landing.blockId)
  if (!block || !landing.range && original.blocks.some(item => item.id === landing.blockId)) return
  const { start, end, unit } = landing.range ?? { start: 0, end: block.text.length, unit: 'utf16' }
  if (unit !== 'utf16' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > block.text.length) return
  return { block, start, text: block.text.slice(start, end) }
}

function revisedAddition(part, landing, changes, current) {
  let { block, start, text } = part
  for (const change of changes) {
    const next = change.block
    if (!next || next.revision <= block.revision) continue
    if (next.revision !== block.revision + 1) return
    if (!landing.range) text = next.text
    else {
      const end = start + text.length
      const fragment = change.fragment
      if (fragment) {
        const { start: from, old_end, new_end } = fragment
        if (from < start || old_end > end || from >= old_end || from >= new_end ||
            block.text.slice(0, from) !== next.text.slice(0, from) || block.text.slice(old_end) !== next.text.slice(new_end)) return
      }
      const prefix = block.text.slice(0, start), suffix = block.text.slice(end)
      if (!next.text.startsWith(prefix) || !next.text.endsWith(suffix) || prefix.length + suffix.length >= next.text.length) return
      const replacement = next.text.slice(start, next.text.length - suffix.length)
      if (!fragment && replacement !== text && orderedLines(replacement).includes(text.trim())) return
      text = replacement
    }
    block = next
  }
  if (block.revision === current.revision && block.text === current.text) return { start, text }
}

function preservesOriginal(test, original, final) {
  const before = indexVersion(test, original)
  if (!before?.gap || !final.gap) return false
  const protectedBlocks = version => Array.from(version.blocks, ([id, block]) => {
    const start = Math.max(0, version.gap.start - block.offset)
    const end = Math.max(0, version.gap.end - block.offset)
    if (!before.blocks.has(id) && inside(version.gap, block, 0, block.text.length)) return null
    return [id, block.text.slice(0, start), block.text.slice(end)]
  }).filter(Boolean)
  return JSON.stringify(protectedBlocks(before)) === JSON.stringify(protectedBlocks(final))
}

export function insertionAssessment(test, row) {
  const unresolved = { placement: 'unsettled', delivery: 'unsettled' }
  if (!row || ['program', 'provider', 'observation', 'collection', 'gateway_empty'].includes(row.result) ||
      !['completed', 'failed', 'partial', 'blocked'].includes(row.request?.run_state)) return unresolved
  const original = test.targetText ? row.before?.find(doc => doc.blocks.some(block => block.fallback.includes(test.targetText))) : row.before?.[0]
  if (!original || !Array.isArray(row.after)) return unresolved
  const revised = row.after.find(doc => doc.document_id === original.document_id)
  const commits = row.edits?.filter(({ input, outcome }) => input.documentId === original.document_id && outcome.state === 'committed') ?? []
  const insertions = commits.flatMap(({ input, outcome }) => input.edits.flatMap((edit, ordinal) => edit.type === 'insert'
      ? [{ document: outcome.document, landings: outcome.landings?.filter(landing => landing.edit === ordinal) }] : []))
  if (!revised || revised.version === original.version || !insertions?.length) return { placement: 'not-inserted', delivery: 'not-inserted' }
  const final = indexVersion(test, revised)
  if (row.fullContentIssue || !final) return unresolved
  const versions = new Map([[revised.version, final]])
  const versionOf = version => {
    if (!versions.has(version)) {
      const snapshot = row.placementEvidence?.versions?.find(item => item.documentId === original.document_id && item.version === version)
      versions.set(version, indexVersion(test, snapshot))
    }
    return versions.get(version)
  }
  const changes = new Map()
  for (const { input, outcome } of commits) {
    if (outcome.document?.documentId !== original.document_id) continue
    for (const edit of input.edits) {
      if (!['replace', 'replace_fragment'].includes(edit.type)) continue
      const block = versionOf(outcome.document.version)?.blocks.get(edit.blockId)
      const fragment = row.placementEvidence?.fragmentChanges?.find(change => change.document_id === original.document_id &&
        change.block_id === edit.blockId && change.revision === block?.revision)
      if (!changes.has(edit.blockId)) changes.set(edit.blockId, [])
      changes.get(edit.blockId).push({ block, fragment })
    }
  }
  const placed = [], delivered = []
  let incomplete = false, ambiguous = false
  for (const { document, landings } of insertions) {
    if (document?.documentId !== original.document_id || !document.version || !landings?.length) { incomplete = true; continue }
    const committed = versionOf(document.version)
    if (!committed) { incomplete = true; continue }
    for (const landing of landings) {
      const part = readLanding(original, committed, landing)
      if (!part) { incomplete = true; continue }
      if (inside(committed.gap, part.block, part.start, part.text.length)) placed.push(part.text)
      const current = final.blocks.get(landing.blockId)
      if (!current) continue
      let { start, text } = part
      if (current.text !== part.block.text) {
        if (current.revision === part.block.revision) { ambiguous = true; continue }
        start = current.text.indexOf(text)
        if (start < 0) {
          const addition = revisedAddition(part, landing, changes.get(landing.blockId) ?? [], current)
          if (!addition) continue
          start = addition.start
          text = addition.text
        } else if (start !== current.text.lastIndexOf(text)) {
          ambiguous = true; continue
        }
      }
      if (inside(final.gap, current, start, text.length)) delivered.push({ offset: current.offset + start, text })
    }
  }
  const verdict = (parts, unknown) => matchesTerms(test, parts.join('\n')) ? 'correct' : unknown ? 'unsettled' : 'wrong'
  delivered.sort((left, right) => left.offset - right.offset)
  const placement = verdict(placed, incomplete), delivery = verdict(delivered.map(part => part.text), incomplete || ambiguous)
  if (delivery === 'correct' && !preservesOriginal(test, original, final)) return { placement, delivery: 'wrong', unintended: true }
  return { placement, delivery }
}

export function scoreInsertion(test, row) {
  return insertionAssessment(test, row).placement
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

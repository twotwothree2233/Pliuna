import { isDeepStrictEqual } from 'node:util'

function indexVersion(test, snapshot) {
  if (!Array.isArray(snapshot?.blocks)) return
  const blocks = new Map()
  let text = ''
  for (const block of snapshot.blocks) {
    const value = block.fallback ?? block.body?.text ?? block.body?.question ?? block.body?.fallback
    if (!block.id || blocks.has(block.id) || typeof value !== 'string') return
    if (blocks.size) text += '\n\n'
    blocks.set(block.id, { offset: text.length, text: value, revision: block.revision, raw: block })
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

function insertionOffsets(previous, next, range) {
  const delta = next.length - previous.length
  if (delta <= 0) return
  let first = 0, last = previous.length
  if (range) {
    if (range.unit !== 'utf16' || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) ||
        range.start < 0 || range.start >= range.end || range.end > next.length || range.end - range.start > delta) return
    first = Math.max(first, range.end - delta)
    last = Math.min(last, range.start)
  }
  if (next.slice(0, first) !== previous.slice(0, first) || next.slice(last + delta) !== previous.slice(last)) return
  const limit = last
  while (last > first && previous[last - 1] === next[last - 1 + delta]) last--
  let prefix = first
  while (prefix < limit && previous[prefix] === next[prefix]) prefix++
  if (last <= prefix) return { earliest: last, latest: prefix, delta }
}

function shiftPastInsertion(previous, next, start, end, range) {
  const offsets = insertionOffsets(previous, next, range)
  if (!offsets) return
  if (offsets.latest <= start) return start + offsets.delta
  if (offsets.earliest >= end) return start
}

function revisedAddition(part, landing, changes, current) {
  let { block, start, text } = part
  if (block === current) return { start, text }
  for (const change of changes) {
    const next = change.block
    if (!next || next.revision <= block.revision) continue
    if (next.revision !== block.revision + 1) return
    if (change.range) {
      const shifted = shiftPastInsertion(block.text, next.text, start, start + text.length, change.range)
      if (shifted === undefined) return
      start = shifted
    } else if (!landing.range) text = next.text
    else {
      const end = start + text.length
      const fragment = change.fragment
      if (fragment) {
        const { start: from, old_end, new_end } = fragment
        if (from < 0 || from >= old_end || from >= new_end || old_end > block.text.length || new_end > next.text.length ||
            block.text.slice(0, from) !== next.text.slice(0, from) || block.text.slice(old_end) !== next.text.slice(new_end)) return
        if (old_end <= start || from >= end) {
          if (old_end <= start) start += new_end - old_end
          block = next
          continue
        }
        if (from < start || old_end > end) return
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
  if (landing.range && current.revision === block.revision + 1) {
    const shifted = shiftPastInsertion(block.text, current.text, start, start + text.length)
    if (shifted !== undefined) return { start: shifted, text }
  }
}

export function protectedFields(block) {
  return { kind: block.kind ?? block.body?.kind ?? 'markdown', title: block.title,
    expand_label: block.expand_label ?? block.body?.expand_label }
}

function preservesOriginal(before, final, misplaced, intermediate = false) {
  if (!before?.gap || !final.gap) return false
  const originalIds = [...before.blocks.keys()]
  if (!isDeepStrictEqual(originalIds, [...final.blocks.keys()].filter(id => before.blocks.has(id)))) return false
  for (const [id, block] of final.blocks) {
    const prior = before.blocks.get(id)
    if (!prior) {
      if (!misplaced.has(id) && !inside(final.gap, block, 0, block.text.length)) return false
      continue
    }
    const fields = protectedFields(prior.raw)
    if (!isDeepStrictEqual(fields, protectedFields(block.raw))) return false
    if (isDeepStrictEqual(prior.raw, block.raw)) continue
    if (intermediate && prior.revision === block.revision && prior.text === block.text &&
        (!prior.raw.body || isDeepStrictEqual(prior.raw.body, block.raw.body))) continue
    if (fields.kind !== 'markdown') return false
    if (misplaced.get(id) === block.text && insertionOffsets(prior.text, block.text)) continue
    const start = before.gap.start - prior.offset, end = before.gap.end - prior.offset
    if (start > prior.text.length || end < 0 || block.text.length <= prior.text.length) return false
    if (prior.text.slice(0, Math.max(0, start)) !== block.text.slice(0, Math.max(0, final.gap.start - block.offset)) ||
        prior.text.slice(Math.max(0, end)) !== block.text.slice(Math.max(0, final.gap.end - block.offset))) return false
  }
  return true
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
    for (const [ordinal, edit] of input.edits.entries()) {
      const inline = edit.type === 'insert' && outcome.landings?.find(landing => landing.edit === ordinal && landing.range)
      if (!inline && !['replace', 'replace_fragment'].includes(edit.type)) continue
      const blockId = inline ? inline.blockId : edit.blockId
      const block = versionOf(outcome.document.version)?.blocks.get(blockId)
      const fragment = row.placementEvidence?.fragmentChanges?.find(change => change.document_id === original.document_id &&
        change.block_id === blockId && change.revision === block?.revision)
      if (!changes.has(blockId)) changes.set(blockId, [])
      changes.get(blockId).push({ block, fragment, range: inline?.range })
    }
  }
  const placed = [], delivered = [], misplaced = new Map(), before = indexVersion(test, original)
  const insertedBlocks = new Map()
  let protectedChange = false, missingVersion = false
  for (const { input, outcome } of commits) {
    const document = outcome.document
    if (document?.documentId !== original.document_id || document.version === revised.version) continue
    const snapshot = versionOf(document.version)
    if (!snapshot) { missingVersion = true; continue }
    for (const landing of outcome.landings ?? []) {
      if (input.edits[landing.edit]?.type !== 'insert') continue
      const part = readLanding(original, snapshot, landing)
      if (part && (!landing.range || !inside(snapshot.gap, part.block, part.start, part.text.length)))
        insertedBlocks.set(landing.blockId, part.block.text)
    }
    if (!preservesOriginal(before, snapshot, insertedBlocks, true)) protectedChange = true
  }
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
      if (current.revision === part.block.revision && current.text !== part.block.text) { ambiguous = true; continue }
      const addition = revisedAddition(part, landing, changes.get(landing.blockId) ?? [], current)
      if (!addition) continue
      const { start, text } = addition
      if (inside(final.gap, current, start, text.length)) delivered.push({ offset: current.offset + start, text })
      else misplaced.set(landing.blockId, part.block.text)
    }
  }
  const verdict = (parts, unknown) => matchesTerms(test, parts.join('\n')) ? 'correct' : unknown ? 'unsettled' : 'wrong'
  delivered.sort((left, right) => left.offset - right.offset)
  const placement = verdict(placed, incomplete), delivery = verdict(delivered.map(part => part.text), incomplete || ambiguous)
  if (protectedChange || !preservesOriginal(before, final, delivered.length ? new Map() : misplaced)) return { placement, delivery: 'wrong', unintended: true }
  if (missingVersion) return { placement, delivery: 'unsettled' }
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

import { classifyTurn } from './acceptance-evidence.mjs'

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const body = doc => doc?.blocks.map(block => block.fallback).join('\n\n') ?? ''
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/(?<=\d),(?=\d)/gu, '')
const matches = (item, text) => (item.terms ?? []).every(term => normalize(text).includes(normalize(term)))
const transport = new Set(['gateway_empty', 'provider', 'observation', 'collection'])
const capacityFaults = new Set(['confirmed-length', 'suspected-truncation', 'local-transport-capacity'])
const runtimeFault = /^(?:HARNESS_(?:EXECUTION_FAILED|LEASE_EXPIRED|STORAGE|WORK_INTERRUPTED)|SQLITE_)/u

export function matchesInsertion(item, doc) {
  const next = body(doc)
  const sections = item.blocks ?? []
  // Older frozen fixtures predate explicit anchor fields. Preserve their assertions.
  const boundary = item.afterHeading ?? (item.id === 'insert-inside' ? '## Range' : '## 古典条件作用')
  const following = item.beforeHeading ?? (item.id === 'insert-inside' ? '## Graph' : '## 操作条件作用')
  const start = next.indexOf(boundary), end = next.indexOf(following, start + boundary.length)
  const keepsOriginal = item.afterHeading ? sections.flatMap(block => block.split('\n\n')).every(section => next.includes(section))
    : item.id === 'insert-inside' ? !!sections[0] && next.includes(sections[0].split('\n\n## Graph')[0]) && next.includes('## Graph\n\nThe graph starts at the origin.')
    : sections.every(block => next.includes(block))
  return !!doc && keepsOriginal && start >= 0 && end > start && matches(item, next.slice(start + boundary.length, end))
}

function durableFacts(item, row, review) {
  if (!row || !['before', 'after', 'receipts', 'replies'].every(key => Array.isArray(row[key])))
    return { delivery: item.action === 'silent' ? 'not-applicable' : 'unknown', kind: 'evidence-missing', stateMatches: null, contentMatches: null, unintended: null, duplicate: null }
  const old = row.before, next = row.after
  const original = old[0], revised = original && next.find(doc => doc.document_id === original.document_id)
  const unchanged = old.every(doc => next.some(candidate => equal(doc, candidate)))
  const otherDocumentsIntact = old.slice(1).every(doc => next.some(candidate => equal(doc, candidate)))
  const fresh = next.filter(doc => !old.some(candidate => candidate.document_id === doc.document_id))
  const messages = row.replies.filter(message => message.delivery !== 'learning-material')
  const confirmed = row.receipts.filter(receipt => receipt.confirmed)
  const material = doc => confirmed.filter(({ result }) => result?.kind === 'material' && result.document_id === doc.document_id && result.version === doc.version)
  const messageReceipts = confirmed.filter(({ result }) => result?.kind === 'message')
  const fromReceipt = row => !row.id || messageReceipts.some(item => item.result.id === row.id)
  const sidebar = messages.filter(message => message.delivery === 'learning-sidebar' && message.text.trim() && fromReceipt(message))
  const clarify = messages.filter(message => message.delivery === 'learning-clarification' && message.text.trim() && fromReceipt(message))
  const unknownMessage = messages.length !== sidebar.length + clarify.length || messages.length !== messageReceipts.length
  const pages = row.pages?.length ?? 0
  const edits = (row.edits ?? []).filter(edit => edit.input.documentId === original?.document_id && edit.outcome.state === 'committed')
    .flatMap(edit => edit.input.edits)
  const duplicate = messages.length > 1 || fresh.length > 1 || new Set(confirmed.map(receipt => receipt.id)).size !== confirmed.length
  const state = row.request?.run_state, finish = state === 'completed'
  let missing = false, unintended = unknownMessage || !!pages, stateMatches = finish, contentMatches = true
  let contentReview
  switch (item.action) {
    case 'sidebar':
      missing = !sidebar.length
      unintended ||= !unchanged || !!fresh.length || !!clarify.length
      contentMatches = sidebar.some(message => matches(item, message.text))
      break
    case 'clarify': {
      const allowed = item.waitForAnswer ? clarify : [...clarify, ...sidebar]
      missing = !allowed.length
      unintended ||= !unchanged || !!fresh.length || (item.waitForAnswer && !!sidebar.length)
      stateMatches = item.waitForAnswer ? state === 'waiting' : state === 'waiting' || finish
      if (state === 'waiting' && !clarify.length) stateMatches = false
      contentMatches = allowed.some(message => matches(item, message.text))
      break
    }
    case 'create':
    case 'separate':
      missing = !fresh.some(doc => material(doc).length === 1)
      unintended ||= !unchanged || !!clarify.length || !!item.noReply && !!messages.length
      contentMatches = fresh.some(doc => material(doc).length === 1 && matches(item, body(doc)))
      break
    case 'replace':
    case 'insert': {
      const replace = item.action === 'replace'
      const relevant = edits.filter(edit => edit.type === item.action && (!replace || edit.blockId === original?.blocks[0]?.id))
      missing = !revised || revised.version === original.version || !relevant.length || material(revised).length !== 1 || !!item.alsoReply && !sidebar.length
      unintended ||= !otherDocumentsIntact || !!fresh.length || !!clarify.length || !!item.noReply && !!messages.length
      if (replace && revised) {
        unintended ||= !equal(revised.blocks.slice(1), original.blocks.slice(1))
        const text = revised.blocks[0]?.fallback ?? ''
        const previousText = original.blocks[0]?.fallback ?? ''
        const oldClaim = item.forbidden ?? '利益も必ず増える'
        contentMatches = matches(item, text) && normalize(text) !== normalize(previousText)
        if (contentMatches && oldClaim && normalize(text).includes(normalize(oldClaim))) {
          // A quotation and an assertion can contain exactly the same words.
          contentReview = { documentId: revised.document_id, version: revised.version, prompt: item.prompt, oldClaim, previousText, text }
          const valid = review && review.documentId === contentReview.documentId && review.version === contentReview.version &&
            ['corrected', 'incorrect'].includes(review.verdict) && typeof review.reason === 'string' && !!review.reason.trim() &&
            typeof review.excerpt === 'string' && text.includes(review.excerpt) && normalize(review.excerpt).includes(normalize(oldClaim))
          contentMatches = valid ? review.verdict === 'corrected' : null
          if (valid) contentReview.review = { verdict: review.verdict, excerpt: review.excerpt, reason: review.reason }
        }
      } else if (!replace) contentMatches = matchesInsertion(item, revised)
      break
    }
    case 'silent': unintended ||= !unchanged || !!fresh.length || !!messages.length || !!confirmed.length; break
    default: throw Error(`Unknown frozen action: ${item.action}`)
  }
  const delivery = item.action === 'silent' ? 'not-applicable' : missing ? row.snapshotIncomplete ? 'unknown' : 'not-delivered' : 'delivered'
  const kind = duplicate ? 'duplicate' : unintended ? 'wrong_effect' : missing ? 'missing' : contentMatches === false ? 'wrong_content'
    : row.request?.run_reason === 'HARNESS_OUTCOME_UNDECLARED' ? 'undeclared' : !stateMatches ? 'wrong_state'
    : contentMatches === null ? 'content-review' : 'pass'
  return { kind, delivery, stateMatches, contentMatches, unintended, duplicate, ...(contentReview ? { contentReview } : {}) }
}

export function deliveryFacts(item, row, review) {
  const facts = durableFacts(item, row, review)
  const last = row?.turns?.at(-1), diagnostic = classifyTurn(last, row?.rejected)
  const state = row?.request?.run_state
  const terminal = ['completed', 'failed', 'blocked', 'partial'].includes(state) || state === 'waiting' && item.action === 'clarify'
  const successfulState = state === 'completed' || state === 'waiting' && item.action === 'clarify'
  const programIssue = row?.programIssue ?? (runtimeFault.test(row?.request?.run_reason ?? '') ? row.request.run_reason : row?.result === 'program' ? 'program' : null)
  const knownAbort = row?.observation?.reason === 'deadline' || row?.result === 'observation' ? 'observation-deadline' : state === 'cancelled' ? 'cancelled' : state === 'interrupted' ? 'interrupted' : null
  const knownProviderFault = row?.result === 'gateway_empty' ? 'empty-service-response'
    : capacityFaults.has(diagnostic.kind) ? diagnostic.kind
      : row?.providerIssue ?? (transport.has(row?.result) && row?.result !== 'collection' && row?.result !== 'observation' ? row.result : null)
  const unresolved = programIssue ? 'program' : knownAbort ?? (!successfulState || facts.kind !== 'pass' && (capacityFaults.has(diagnostic.kind) || row?.result === 'gateway_empty') ? knownProviderFault : null)
    ?? (!row || row.result === 'collection' || facts.kind === 'evidence-missing' || row.snapshotIncomplete ? 'collection' : null)
    ?? (state === 'waiting' && item.action !== 'clarify' ? 'waiting-for-event' : null)
    ?? (!terminal ? 'state-unobserved' : null)
    ?? (facts.kind === 'content-review' ? 'content-review' : null)
  return { ...facts, status: unresolved ? 'unsettled' : facts.kind === 'pass' ? 'pass' : 'fail',
    kind: unresolved ?? facts.kind, unresolved, programIssue, diagnostic,
    passed: !unresolved && facts.kind === 'pass', requiredEffect: facts.delivery === 'delivered' ? true : facts.delivery === 'not-delivered' ? false : null }
}

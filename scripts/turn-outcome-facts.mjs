import { classifyTurn } from './acceptance-evidence.mjs'
import { insertionAssessment, insertionMatches, protectedFields } from './insertion-position-score.mjs'
import { isDeepStrictEqual } from 'node:util'

const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const body = doc => doc?.blocks.map(block => block.fallback).join('\n\n') ?? ''
const normalize = text => text.normalize('NFKC').toLowerCase().replace(/(?<=\d),(?=\d)/gu, '')
const matches = (item, text) => (item.terms ?? []).every(term => normalize(text).includes(normalize(term)))
const transport = new Set(['gateway_empty', 'provider', 'observation', 'collection'])
const capacityFaults = new Set(['confirmed-length', 'suspected-truncation', 'local-transport-capacity'])
const runtimeFault = /^(?:HARNESS_(?:EXECUTION_FAILED|LEASE_EXPIRED|STORAGE|WORK_INTERRUPTED)|SQLITE_)/u

export const matchesInsertion = (item, doc) => !!doc && insertionMatches(item, body(doc))

// Compare each committed snapshot to the original selection, even if a later edit undid the damage.
function replacementScope(row, original, revised, target, paragraph) {
  const previous = target?.fallback ?? '', offset = paragraph ? previous.indexOf(paragraph) : 0
  const prefix = previous.slice(0, offset), suffix = paragraph ? previous.slice(offset + paragraph.length) : ''
  const commits = (row.edits ?? []).filter(edit => edit.outcome.state === 'committed')
  const versions = new Set([revised.version])
  const violations = []
  const report = (version, reason, blockId) => violations.push({ version, reason, blockId })
  let incomplete = !!row.fullContentIssue
  for (const { input, outcome } of commits) {
    const doc = outcome.document
    if (input.documentId !== original.document_id) { report(doc?.version, 'other-document'); continue }
    if (!doc && commits.length === 1) continue // Single edit with a confirmed final manifest.
    if (doc?.documentId !== original.document_id || !doc.version) incomplete = true
    else versions.add(doc.version)
  }
  for (const { confirmed, result } of row.receipts) {
    if (confirmed && result?.kind === 'material' && result.document_id === original.document_id) versions.add(result.version)
  }
  if (paragraph && (offset < 0 || offset !== previous.lastIndexOf(paragraph))) report(original.version, 'ambiguous-selection', target?.id)
  for (const version of versions) {
    const final = version === revised.version
    const snapshot = final ? revised : row.placementEvidence?.versions?.find(doc => doc.documentId === original.document_id && doc.version === version)
    if (!Array.isArray(snapshot?.blocks)) { incomplete = true; continue }
    if (snapshot.blocks.length !== original.blocks.length) { report(version, 'block-count'); continue }
    for (const [index, prior] of original.blocks.entries()) {
      const block = snapshot.blocks[index]
      if (block?.id !== prior.id) { report(version, 'block-order', prior.id); continue }
      if (!isDeepStrictEqual(protectedFields(prior), protectedFields(block))) { report(version, 'block-metadata', prior.id); continue }
      const value = block.fallback ?? block.body?.text ?? block.body?.question ?? block.body?.fallback
      if (typeof value !== 'string') { incomplete = true; continue }
      if (prior === target) {
        if (value.length < prefix.length + suffix.length || !value.startsWith(prefix) || !value.endsWith(suffix)) report(version, 'outside-selection', prior.id)
      } else if (final ? !isDeepStrictEqual(prior, block) : prior.revision !== block.revision || prior.fallback !== value ||
        prior.body && !isDeepStrictEqual(prior.body, block.body)) report(version, 'other-block', prior.id)
    }
  }
  const value = revised.blocks.find(block => block.id === target?.id)?.fallback ?? ''
  return { violations, incomplete, text: value.slice(prefix.length, value.length - suffix.length), previousText: paragraph || previous }
}

function durableFacts(item, row, review) {
  if (!row || !['before', 'after', 'receipts', 'replies'].every(key => Array.isArray(row[key])))
    return { delivery: item.action === 'silent' ? 'not-applicable' : 'unknown', kind: 'evidence-missing', stateMatches: null, contentMatches: null, unintended: null, duplicate: null }
  const old = row.before, next = row.after
  const targetText = item.targetText ?? item.selectedParagraph
  const targets = targetText ? old.filter(doc => doc.blocks.some(block => block.fallback.includes(targetText))) : old.slice(0, 1)
  const original = targets.length === 1 ? targets[0] : undefined
  const revised = original && next.find(doc => doc.document_id === original.document_id)
  const unchanged = old.every(doc => next.some(candidate => equal(doc, candidate)))
  const otherDocumentsIntact = old.filter(doc => doc !== original).every(doc => next.some(candidate => equal(doc, candidate)))
  const fresh = next.filter(doc => !old.some(candidate => candidate.document_id === doc.document_id))
  const messages = row.replies.filter(message => message.delivery !== 'learning-material')
  if (item.directEdit && !unchanged) return durableFacts({ ...item, ...item.directEdit, action: 'replace', directEdit: undefined }, row, review)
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
  let contentReview, insertionPlacement, replacementViolations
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
      contentMatches = allowed.some(message => matches(item, message.text) && (!item.requireQuestion || /[?？]/u.test(message.text)))
      break
    }
    case 'clarify-then-edit': {
      const beforeAnswer = row.followup?.initial
      if (!beforeAnswer) { missing = true; unintended ||= !unchanged || !!fresh.length; break }
      const asked = durableFacts({ action: 'clarify', waitForAnswer: item.waitForAnswer, requireQuestion: true }, beforeAnswer)
      const initialQuestion = beforeAnswer.replies.find(message => message.delivery === 'learning-clarification')
      missing = asked.kind === 'missing' || !initialQuestion || !row.followup.receipt
      unintended ||= asked.kind === 'wrong_effect' || asked.kind === 'duplicate' || row.followup.answerMessages !== 1
      const { receipt, handoffs, requestCount, initial, submitted, replayed } = row.followup
      const accepted = receipt && handoffs.length === 1 && handoffs[0].accepted_round != null && handoffs[0].work_id === receipt.owner_work_id
      stateMatches = asked.stateMatches && finish
      if (receipt && (receipt.question_id !== initialQuestion?.id || receipt.answer_request_id !== submitted.request_id ||
        replayed.request_id !== submitted.request_id || receipt.origin_run_id !== initial.request.run_id ||
        requestCount !== (receipt.state === 'linked' ? 1 : 0) || handoffs.length > 1)) unintended = true
      contentMatches = asked.contentMatches && !!accepted
      const final = durableFacts({ ...item, action: 'replace' }, { ...row, replies: row.replies.filter(message => message.id !== initialQuestion?.id),
        receipts: row.receipts.filter(({ result }) => result?.id !== initialQuestion?.id) }, review)
      return { ...final, kind: unintended || final.unintended ? 'wrong_effect' : missing ? 'missing' : !stateMatches ? 'wrong_state'
        : !contentMatches ? 'wrong_content' : final.kind, unintended: unintended || final.unintended,
      stateMatches, contentMatches: contentMatches ? final.contentMatches : false }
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
      const targetBlock = targetText ? original?.blocks.find(block => block.fallback.includes(targetText)) : original?.blocks[0]
      const relevant = edits.filter(edit => replace ? ['replace', 'replace_fragment'].includes(edit.type) && edit.blockId === targetBlock?.id : edit.type === 'insert')
      missing = !revised || revised.version === original.version || !relevant.length || material(revised).length !== 1 || !!item.alsoReply && !sidebar.length
      unintended ||= !otherDocumentsIntact || !!fresh.length || !!clarify.length || !!item.noReply && !!messages.length
      if (replace && revised) {
        const scope = replacementScope(row, original, revised, targetBlock, item.selectedParagraph)
        if (scope.violations.length) { unintended = true; replacementViolations = scope.violations }
        if (scope.incomplete) { contentMatches = null; break }
        const { text, previousText } = scope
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
      } else if (!replace) {
        const assessment = insertionAssessment(item, row)
        insertionPlacement = assessment.placement
        unintended ||= !!assessment.unintended
        contentMatches = assessment.delivery === 'unsettled' ? null : assessment.delivery === 'correct'
      }
      break
    }
    case 'silent': unintended ||= !unchanged || !!fresh.length || !!messages.length || !!confirmed.length; break
    default: throw Error(`Unknown frozen action: ${item.action}`)
  }
  const delivery = item.action === 'silent' ? 'not-applicable' : missing ? row.snapshotIncomplete ? 'unknown' : 'not-delivered' : 'delivered'
  const kind = duplicate ? 'duplicate' : unintended ? 'wrong_effect' : missing ? 'missing' : contentMatches === false ? 'wrong_content'
    : row.request?.run_reason === 'HARNESS_OUTCOME_UNDECLARED' ? 'undeclared' : !stateMatches ? 'wrong_state'
    : contentMatches === null ? contentReview ? 'content-review' : 'collection' : 'pass'
  return { kind, delivery, stateMatches, contentMatches, unintended, duplicate, ...(contentReview ? { contentReview } : {}),
    ...(insertionPlacement ? { insertionPlacement } : {}), ...(replacementViolations ? { replacementViolations } : {}) }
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
      : last?.wire?.serviceError?.type === 'MissingSessionID' || /\bMissingSessionID\b/u.test(last?.wire?.serviceError?.message ?? '') ? 'upstream-session-required'
        : row?.providerIssue ?? (transport.has(row?.result) && row?.result !== 'collection' && row?.result !== 'observation' ? row.result : null)
  const unresolved = programIssue ? 'program' : knownAbort ?? (!successfulState || facts.kind !== 'pass' && (capacityFaults.has(diagnostic.kind) || row?.result === 'gateway_empty') ? knownProviderFault : null)
    ?? (!row || row.result === 'collection' || facts.kind === 'evidence-missing' || row.snapshotIncomplete ? 'collection' : null)
    ?? (state === 'waiting' && item.action !== 'clarify' ? 'waiting-for-event' : null)
    ?? (!terminal ? 'state-unobserved' : null)
    ?? (['content-review', 'collection'].includes(facts.kind) ? facts.kind : null)
  const toolCalls = Array.isArray(row?.toolExecution) ? row.toolExecution : row?.trace
  const toolExecution = !Array.isArray(toolCalls) ? null : {
    attempted: toolCalls.length, succeeded: toolCalls.filter(call => ['ok', 'reused'].includes(call.status)).length,
    rejected: toolCalls.filter(call => ['failed', 'invalid', 'blocked'].includes(call.status) || !!call.error).length,
    confirmedEffects: (row.receipts ?? []).filter(receipt => receipt.confirmed).length,
  }
  return { ...facts, status: unresolved ? 'unsettled' : facts.kind === 'pass' ? 'pass' : 'fail',
    kind: unresolved ?? facts.kind, unresolved, programIssue, diagnostic, toolExecution,
    passed: !unresolved && facts.kind === 'pass', requiredEffect: facts.delivery === 'delivered' ? true : facts.delivery === 'not-delivered' ? false : null }
}

import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { SubmissionFixtureStore as RuntimeStore } from './submission-store'
import { runtimeFeatures } from '../../src/runtime/features'
import type { LearningHarnessRuntime } from '../../src/runtime/learning/harness-runtime'
import type { SegmentLedger } from '../../src/runtime/harness/segments'
import type { HarnessTool } from '../../src/runtime/harness/model-turn'
import { ChatAdapter, type Completion } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import type { LearningMaterialPage, MaterialQuestion } from '../../src/shared/learning-presentation'
import type { PracticeState } from '../../src/shared/learning-practice'
import type { TaskMessagePage } from '../../src/shared/types'

type State = { request_id: string; run_id: string; run_state: string; run_reason?: string }
const [root, point, task, requestId, crashPoint, peerTask, peerRequest] = process.argv.slice(2)
const originalPoint = crashPoint ?? point
const dual = originalPoint === 'parallel-tool-wait'
const practiceCrash = originalPoint?.startsWith('practice-') ?? false
const submissionCrash = originalPoint?.startsWith('submission-') ?? false
const independent = originalPoint?.startsWith('independent-') ?? false
const preciseForm = originalPoint?.startsWith('precise-form-') ?? false
const managed = originalPoint?.includes('-form-') ?? false
const quietCrash = originalPoint === 'default-stop-accepted'
const explicitQuietCrash = originalPoint === 'optional-silent-finish'
const handoffCrash = originalPoint?.startsWith('handoff-') ?? false
const directHandoff = originalPoint?.startsWith('handoff-direct-') ?? false
const revokedHandoff = originalPoint === 'handoff-direct-revoked'
const endedParent = originalPoint === 'handoff-direct-parent-ended'
const handoffPoint = originalPoint?.replace('handoff-direct-', 'handoff-')
const historyCrash = originalPoint?.startsWith('history-') ?? false
const legacyMailbox = originalPoint?.startsWith('handoff-legacy-') ?? false
const closeMailbox = originalPoint === 'handoff-legacy-close'
const declared = handoffCrash || historyCrash || (originalPoint?.startsWith('declared-') ?? false)
const early = originalPoint === 'declared-wait-early'
const isWait = originalPoint === 'declared-wait' || early
const adapter = new ChatAdapter(), service = new ModelService(adapter)
const model = 'delivery-crash', text = (text = ''): Completion => ({ text, finish: 'stop', calls: [] })
const tool = (name: string, args: object, id = name): Completion => ({ text: '', finish: 'tool_calls', calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
let calls = 0, sourceId: string | undefined
let releaseQuiet: ((completion: Completion) => void) | undefined
const sentHandoffs: string[] = []
adapter.complete = async (_config, _key, messages, definitions) => {
  calls++
  const finishAfter = (...ids: string[]) => messages.some(item => ids.includes(item.tool_call_id ?? '') && JSON.parse(item.content!).status === 'ok')
  if ((preciseForm || independent && managed) && messages.some(item => item.content === 'Set up recovery practice.')) {
    if (messages.some(item => item.tool_call_id === 'publish_learning_pages')) return text()
    return tool('publish_learning_pages', { pages: [{ slot: 'exercise', bundle: { profile: 'managed-v1',
      html: '<section><label for="response">Answer</label><textarea id="response"></textarea><button id="submit" type="button">Submit</button></section>', css: '',
      state: { schema: { type: 'object', properties: { response: { type: 'string' } }, required: ['response'], additionalProperties: false }, initial: { response: '' }, compatibility_version: 'crash-test' },
      forms: [{ id: 'exercise', fields: ['/response'] }], behaviors: [{ type: 'input', element_id: 'response', field: '/response', control: 'textarea' }, { type: 'submit', element_id: 'submit', form_id: 'exercise' }], references: [], export: [],
    } }] })
  }
  if (preciseForm && messages.some(item => item.content === 'Wait for the exact form.')) {
    if (point === 'precise-form-after-commit') return new Promise<Completion>(() => {})
    if (!messages.some(item => item.tool_call_id === 'await_learning_answer')) return tool('await_learning_answer', {})
    const resumed = messages.flatMap(message => message.content?.startsWith('{"resumed_input":') ? JSON.parse(message.content).resumed_input : [])
    if (resumed.filter((item: { phase: string }) => item.phase === 'current').length !== 1 || !JSON.stringify(messages).includes('One interval.'))
      throw Error('The resumed work must receive exactly its original form answer')
    return text()
  }
  if ((submissionCrash || independent) && messages.some(item => item.content === 'Set up recovery practice.'))
    return finishAfter('publish_learning_material') ? tool('finish_work', {}) : tool('publish_learning_material', { title: 'Recovery practice',
      blocks: [{ kind: 'exercise', label: 'Intervals', question: 'What is the interval?' }] })
  if (quietCrash && messages.some(item => item.content === 'End without a delivery.'))
    return new Promise(resolve => { releaseQuiet = resolve })
  if (explicitQuietCrash && messages.some(item => item.content === 'Publish without another reply.')) {
    if (!messages.some(item => item.tool_call_id === 'publish_learning_material'))
      return tool('publish_learning_material', { title: 'Silent publication', text: 'Keep this once.' })
    if (!definitions?.some(item => item.function.name === 'finish_work')) throw Error('Optional silent finish was not offered')
    return tool('finish_work', {})
  }
  if (historyCrash) {
    if (messages.some(item => item.content === 'Seed history before admission.')) return text('Original authorized note.')
    if (messages.some(item => item.content === 'Seed history after admission.')) return text('Late note.')
    const saw = (id: string) => messages.find(item => item.tool_call_id === id)
    const current = JSON.parse(messages.find(item => item.content?.startsWith('{"current_input":'))!.content!).current_input
    const owner = kernel.byRequest(task_id, current.request_id)!, work = kernel.work(task_id, owner.id)[0]!
    if (messages.some(item => item.content?.includes('Late note.') || item.content?.includes('Seed history after admission.')))
      throw Error('Late message escaped the original history scope')
    if (!saw('history-read')) {
      if (point === 'history-model-sent') freeze(owner, work)
      const id = db.prepare("SELECT id FROM records WHERE kind='harness.answer' AND json_extract(payload_json,'$.text')='Original authorized note.'").pluck().get() as string
      return tool('recall_learning_history', { message_id: id, ...(originalPoint === 'history-range-selected' ? { scope: 'live' } : {}) }, 'history-read')
    }
    const saved = JSON.parse(saw('history-read')!.content!)
    if (originalPoint === 'history-revoked' && point === 'reopen') {
      if (JSON.stringify(messages).includes('Original authorized note.') || saved.status !== 'failed') throw Error('Revoked history was replayed')
    } else if (saved.data?.text !== 'Original authorized note.' || saved.data?.history_scope !== (originalPoint === 'history-range-selected' ? 'live' : 'snapshot')) throw Error('Original history result was lost')
    if (!saw('history-material')) return tool('publish_learning_material', { title: 'Recovered from history', text: 'One published document.' }, 'history-material')
    return tool('deliver_learning_reply', { delivery: 'sidebar', text: 'Recovered history reply.', after: 'finish' }, 'history-sidebar')
  }
  if (handoffCrash) {
    if (definitions?.some(tool => tool.function.name === 'answer_child')) throw Error('Legacy mailbox tool was offered to a new model turn')
    const saw = (id: string) => messages.find(item => item.tool_call_id === id)
    const data = (id: string) => JSON.parse(saw(id)!.content!).data
    const input = messages.filter(item => item.role === 'user' && item.content?.startsWith('{"resumed_input":')).slice(-1)
      .flatMap(item => JSON.parse(item.content!).resumed_input as { id: string; source: string; answer: string; question_id: string; phase: string; state: string }[])
    sentHandoffs.push(...input.filter(item => item.phase === 'current').map(item => item.id))
    if (messages.some(item => item.role === 'user' && item.content === 'Private crash child.')) {
      if (!saw('child-ask')) return tool('ask_parent', { question: 'Private chapter?', ...(!directHandoff ? { after: 'wait_for_answer' } : {}) }, 'child-ask')
      if (revokedHandoff) {
        if (JSON.stringify(messages).includes('Private chapter?') || input.length !== 1 || input[0]!.state !== 'closed' || input[0]!.answer)
          throw Error('Revoked private question or answer was disclosed')
        return text()
      }
      if (endedParent) {
        if (input.length !== 1 || input[0]!.source !== 'parent' || input[0]!.state !== 'closed' || input[0]!.answer ||
          (input[0] as { reason?: string }).reason !== 'HARNESS_PARENT_WORK_ENDED') throw Error('Child did not receive its original parent-ended closure')
        return text('Private work done.')
      }
      if (input.length !== 1 || input[0]!.source !== 'parent' || input[0]!.question_id !== data('child-ask').question_id ||
        (closeMailbox ? input[0]!.state !== 'closed' || !!input[0]!.answer : input[0]!.answer !== 'Parent: The original chapter'))
        throw Error('Child did not receive only its parent’s reply')
      if (!saw('child-candidate')) return tool('save_work_candidate', { proposal: { text: input[0]!.answer ?? 'Parent closed the question' } }, 'child-candidate')
      return text('Private work done.')
    }
    if (!saw('register-child')) return tool('register_work', { items: [{ key: 'child', instruction: 'Private crash child.', grants: sourceId ? [`read:${sourceId}`] : [] }] }, 'register-child')
    if (!saw('initial-await')) return tool('await_work', { key: 'child' }, 'initial-await')
    if (revokedHandoff && point === 'reopen') {
      if (JSON.stringify(messages).includes('Private chapter?')) throw Error('Revoked question escaped into the parent input')
      return text('No private work remains authorized.')
    }
    const attention = messages.flatMap(item => {
      if (item.role !== 'user' || !item.content?.includes('"delegated_attention":')) return []
      return [JSON.parse(item.content).delegated_attention]
    }).at(-1)
    if (!directHandoff && !saw('inbox')) return tool('list_child_questions', {}, 'inbox')
    if (directHandoff && !saw('parent-answer') && !saw('parent-ask') && !attention?.questions.some((item: { question?: string }) => item.question === 'Private chapter?'))
      throw Error('Parent did not receive the private question on its processing round')
    if (originalPoint === 'handoff-progress-receipt') {
      const progress = saw('progress')
      if (!progress) return tool('respond_to_child_question',
        { action: 'progress', question_id: data('inbox').items[0].question_id, progress: 'PRIVATE CRASH PROGRESS' }, 'progress')
      if (JSON.parse(progress.content!).data?.wait_effect !== 'unchanged') throw Error(`Progress receipt was not restored: ${progress.content}`)
    }
    if (endedParent) return text('Parent finished without an answer.')
    if (!saw('parent-ask')) return tool('deliver_learning_reply', { delivery: 'clarification', text: 'Which chapter?', after: 'wait_for_answer' }, 'parent-ask')
    if (!saw('parent-answer')) {
      if (input.length !== 1 || input[0]!.source !== 'user' || input[0]!.answer !== 'The original chapter') throw Error('Parent did not receive the formal clarification')
      if (point !== 'reopen' && handoffPoint === 'handoff-sent') {
        const owner = activeHandoffRun!, parent = kernel.work(task_id, owner.run_id).find(item => item.key !== 'child')!
        freeze(kernel.run(task_id, owner.run_id), parent)
      }
      const question_id = directHandoff ? attention.questions[0].question_id : data('inbox').items[0].question_id
      if (legacyMailbox) return tool('answer_child', { question_id, ...(!closeMailbox ? { answer: `Parent: ${input[0]!.answer}` } : {}) }, 'parent-answer')
      return tool('respond_to_child_question', { action: 'answer', question_id, answer: `Parent: ${input[0]!.answer}` }, 'parent-answer')
    }
    if (!saw('parent-wait') && !attention?.results?.length) return tool('await_work', { key: 'child' }, 'parent-wait')
    if (directHandoff && !saw('handoff-material')) {
      const child = attention?.results?.[0] ?? (saw('parent-wait') ? data('parent-wait') : undefined)
      if (child?.text !== 'Private work done.') throw Error('Parent did not receive the private work result')
    }
    if (!saw('handoff-material')) return tool('publish_learning_material', { title: 'Recovered chapter', text: 'One confirmed version from the selected chapter.' }, 'handoff-material')
    return tool('deliver_learning_reply', { delivery: 'sidebar', text: 'The selected chapter is ready.', after: 'finish' }, 'handoff-sidebar')
  }
  if (practiceCrash) {
    if (messages.some(item => item.role === 'user' && item.content === 'Set up recovery practice.'))
      return finishAfter('publish_learning_material') ? tool('finish_work', {}) : tool('publish_learning_material', { title: 'Recovery practice',
        blocks: [{ kind: 'exercise', label: 'Intervals', question: 'What is the interval?' }] })
    return text('Recovered practice sidebar reply.')
  }
  if (messages.some(item => item.content?.includes('Independent stop'))) return text('Independent reply.')
  if (dual) {
    const saw = (id: string) => messages.find(item => item.tool_call_id === id)
    if (finishAfter('recovered-publication', 'dual-publication')) return tool('finish_work', {})
    const material = (title: string, id: string) => tool('publish_learning_material', { title, text: `${title} survives one restart.` }, id)
    const check = saw('original-wait-record')
    if (check) {
      const { data } = JSON.parse(check.content!)
      if (data.operation_key !== '1:0' || data.effect !== 'confirmed') throw Error('Could not read the original waiting operation')
      return material('Waiting request', 'recovered-publication')
    }
    if (saw('approval-step')) return tool('operation_status', { operation_key: '1:0' }, 'original-wait-record')
    if (messages.some(item => item.role === 'user' && item.content?.includes('Independent publishing request')))
      return material('Independent request', 'dual-publication')
    return tool('fixture_wait_for_approval', {}, 'approval-step')
  }
  if (originalPoint === 'unknown-after-dispatch') {
    if (finishAfter('publish_learning_material')) return tool('finish_work', {})
    const status = messages.find(item => item.tool_call_id === 'check-original')
    if (status) {
      const { data } = JSON.parse(status.content!)
      if (data.operation_key !== '1:0' || data.dispatch_state !== 'unknown' || data.effect !== 'unknown') throw Error('Original external effect must stay unresolved')
      return tool('publish_learning_material', { title: 'Independent formal material', text: 'One confirmed result.' })
    }
    const previous = messages.find(item => item.tool_call_id === 'send-once')
    if (previous) {
      const evidence = JSON.parse(previous.content!)
      if (evidence.code !== 'HARNESS_OPERATION_UNKNOWN' || evidence.details?.operation_key !== '1:0') throw Error('Missing interrupted-operation receipt')
      return tool('operation_status', { operation_key: '1:0', details: true }, 'check-original')
    }
    return tool('fixture_external_effect', {}, 'send-once')
  }
  if (declared) {
    if (isWait) {
      if (messages.some(item => item.tool_call_id === 'read_learning_clarification' && JSON.parse(item.content!).data.answer.text === 'The original chapter'))
        return tool('deliver_learning_reply', { delivery: 'sidebar', text: 'Following the exact clarification.', after: 'finish' })
      if (messages.some(item => item.tool_call_id === 'declare-question'))
        return tool('read_learning_clarification', { clarification_id: JSON.parse(messages.find(item => item.tool_call_id === 'declare-question')!.content!).data.receipt })
      return tool('deliver_learning_reply', { delivery: 'clarification', text: 'Which chapter?', after: 'wait_for_answer' }, 'declare-question')
    }
    if (finishAfter('publish_learning_material')) return tool('finish_work', {})
    return tool('publish_learning_material', { title: 'Durable material', text: 'One confirmed version.' })
  }
  if (point === 'staged' || point === 'replied') return text('Recovered terminal answer.')
  if (point === 'published') return tool('publish_learning_material', { title: 'Durable material', text: 'One confirmed version.' })
  if (point === 'waiting') return tool('deliver_learning_reply', { delivery: 'clarification', text: 'Which chapter?', wait_for_answer: true })
  if (point === 'before-dispatch' || point === 'after-unsettled') return tool('publish_learning_material', { title: 'Durable material', text: 'One confirmed version.' })
  if (point === 'confirmed-no-reply') return tool('deliver_learning_reply', { delivery: 'sidebar', message_role: 'answer', text: 'One confirmed message.', after: 'finish' })
  if (point === 'combo-waiting') return tool('deliver_learning_reply', { delivery: 'clarification', text: 'Which chapter?', after: 'wait_for_answer' })
  if (point === 'reply-tool' || messages.some(item => item.tool_call_id === 'second-send')) {
    const read = (id: string) => {
      const message = messages.find(item => item.tool_call_id === id)
      if (!message) return undefined
      const outcome = JSON.parse(message.content!)
      if (outcome.status !== 'ok') throw Error(`${id} did not reconcile`)
      return outcome.data
    }
    const first = read('first-send')
    if (!first) return tool('deliver_learning_reply', { delivery: 'sidebar', text: 'First ordinary message.' }, 'first-send')
    const second = read('second-send')
    if (!second) return tool('deliver_learning_reply', { delivery: 'sidebar', message_role: 'answer', text: 'Second, formal answer.' }, 'second-send')
    const outcome = read('read_delivery_outcome')
    if (!outcome) return tool('read_delivery_outcome', {})
    const delivered = new Set(outcome.confirmed.map((ref: { id: string }) => ref.id))
    if (outcome.request_id !== requestId || outcome.reply !== 'confirmed' || delivered.size !== 2 || !delivered.has(first.receipt) || !delivered.has(second.receipt))
      throw Error('Recovered lookup did not identify both original messages in this request')
    return text('This terminal text would repeat the formal answer.')
  }
  if (messages.some(item => item.tool_call_id === 'publish_learning_material' && JSON.parse(item.content!).status !== 'ok')) throw Error('Original publication did not reconcile')
  if (['before-dispatch', 'after-unsettled'].includes(originalPoint ?? '') && finishAfter('publish_learning_material')) return tool('finish_work', {})
  if (messages.some(item => item.tool_call_id === 'deliver_learning_reply')) return text('Following the exact clarification.')
  return text()
}
service.configure({ type: 'model.configure', configuration: { id: model, wire_model_id: model, base_url: 'https://fixture.invalid/v1', context_tokens: 48000,
  max_output_tokens: 1200, compatibility_profile: 'chat-max-tokens' }, api_key: 'fixture', confirm_memory_only: true })
const store = new RuntimeStore(root!, service, runtimeFeatures({
  ...(historyCrash ? { PLIUNA_CONTEXT_POLICY: 'legacy' } : {}),
  // Turning off the admission flag before reopening must not downgrade a saved run.
  ...(declared && point !== 'reopen' ? { PLIUNA_AGENT_TURN_OUTCOME: 'declared-v1' } : {}),
}), undefined, process.execPath)
const { db, learningHarness } = store as unknown as { db: Database.Database; learningHarness: LearningHarnessRuntime }
const { kernel } = learningHarness
if (handoffCrash && !directHandoff && point !== 'reopen') kernel.delegationProtocol = () => 'legacy'
const segments = (learningHarness as unknown as { segments: SegmentLedger }).segments
const task_id = task ?? store.create('Delivery crash acceptance').task.id
const invoke = <T,>(type: string, payload = {}) => store.handle({ type, task_id, ...payload }) as T
const submit = (question: string, delivery: 'sidebar' | 'material', extra = {}) => invoke<State>('request.submit', {
  request_key: randomUUID(), model_config_id: model, text: question, resource_ids: [], import_ids: [], learning_workspace: { delivery, ...extra },
})
const answer = (clarification_id: string) => {
  const payload = { request_key: randomUUID(), model_config_id: model, text: 'The original chapter', resource_ids: [], import_ids: [], learning_workspace: { delivery: 'material', clarification_id } }
  const first = invoke<State>('request.submit', payload), second = invoke<State>('request.submit', payload)
  if (first.request_id !== second.request_id) throw Error('Duplicate answer request')
}
const receipt = (run: string) => db.prepare('SELECT slot_key,business_ref,result_ref FROM harness_delivery_receipts WHERE run_id=? ORDER BY rowid').all(run)
const fallbackHistoryEvidence = (run: string) => historyCrash ? {
  boundary: db.prepare(`SELECT json_extract(q.input_json,'$.conversation.through_sequence') FROM requests q JOIN harness_runs h ON h.request_id=q.id WHERE h.id=?`).pluck().get(run),
  liveBoundary: db.prepare("SELECT body_json FROM harness_bindings WHERE run_id=? AND binding_key LIKE 'history-boundary:%'").pluck().all(run),
  reads: db.prepare(`SELECT b.body_json FROM harness_bindings b WHERE b.run_id=? AND b.binding_key LIKE 'query:%'
    AND json_extract(b.body_json,'$.tool')='recall_learning_history'`).pluck().all(run),
} : undefined
const handoffEvidence = (run: string) => handoffCrash ? {
  handoffs: db.prepare(`SELECT h.id,h.wait_id,h.subject,h.input_id,h.accepted_round FROM harness_input_handoffs h
    JOIN harness_work w ON w.id=h.work_id WHERE w.run_id=? ORDER BY h.rowid`).all(run),
  privateCandidates: db.prepare('SELECT count(*) FROM harness_work_candidates c JOIN harness_work w ON w.id=c.work_id WHERE w.run_id=?').pluck().get(run),
  responses: db.prepare('SELECT r.id,r.action FROM harness_question_responses r JOIN harness_work w ON w.id=r.parent_id WHERE w.run_id=? ORDER BY r.rowid').all(run),
  question: db.prepare('SELECT id,state,reply_operation,reason FROM harness_work_questions WHERE run_id=?').get(run),
  children: db.prepare('SELECT w.id,w.state FROM harness_work w JOIN harness_work_inputs i ON i.work_id=w.id WHERE w.run_id=?').all(run),
  results: db.prepare("SELECT binding_key FROM harness_bindings WHERE run_id=? AND binding_key LIKE 'work-result:%'").pluck().all(run),
  resultHandoffs: db.prepare("SELECT binding_key FROM harness_bindings WHERE run_id=? AND binding_key LIKE 'work-await-seen:%'").pluck().all(run),
} : undefined
let activeHandoffRun: State | undefined
const externalDispatches = () => originalPoint === 'unknown-after-dispatch'
  ? db.prepare('SELECT count(*) FROM fixture_external_dispatches').pluck().get() : undefined
const wait = async (request: string, state: string, target = task_id) => {
  for (let i = 0; i < 250; i++) {
    const value = invoke<State>('request.status', { request_id: request, task_id: target })
    if (value.run_state === state) return value
    if (['failed', 'blocked', 'cancelled'].includes(value.run_state)) throw Error(JSON.stringify(value))
    await delay(20)
  }
  throw Error(`Run did not reach ${state}`)
}
const event = { kind: 'approval', subject: 'fixture-approval-event' }
let approve!: () => void
const approval = new Promise<void>(resolve => { approve = resolve })
const waitOperation = (work: string) => db.prepare("SELECT id,state,operation_key,subject FROM harness_waits WHERE work_id=? AND kind='approval'").get(work)
const readOperation = (work: string) => db.prepare("SELECT state,operation_key,attempt_id FROM harness_operation_state WHERE work_id=? AND operation_key='1:0'").get(work)
const activeTools = () => db.prepare("SELECT count(*) FROM harness_attempts WHERE resource='tool' AND state='active'").pluck().get()
if (dual) {
  Object.assign(segments, { options: { capacity: { model: { total: 4, foregroundReserve: 0 }, tool: { total: 1, foregroundReserve: 0 } } } })
  db.exec('CREATE TABLE IF NOT EXISTS fixture_wait_writes(work_id TEXT, operation_key TEXT, attempt_id TEXT)')
  const host = learningHarness as unknown as { extraTools: (...args: unknown[]) => HarnessTool[] }, extras = host.extraTools
  const waiting: HarnessTool = { definition: { type: 'function', function: { name: 'fixture_wait_for_approval', description: 'Synthetic approval wait',
    parameters: { type: 'object', additionalProperties: false } } }, contract: { version: 1, effect: 'external', evidence: () => ({ state: 'confirmed' }) },
  reconcile: (key, work) => db.prepare('SELECT 1 FROM fixture_wait_writes WHERE work_id=? AND operation_key=?').get(work, key)
    ? { confirmed: true, result: { applied: true } } : { confirmed: false, notDispatched: true },
  run: async (_input, _signal, scope) => {
    const { scope: resumed } = await scope.wait(event, async pending => { pending.valid(); await approval; pending.valid() })
    resumed.valid()
    db.prepare('INSERT INTO fixture_wait_writes VALUES (?,?,?)').run(resumed.workId, resumed.operationKey, resumed.attemptId)
    return { applied: true }
  } }
  host.extraTools = (...args) => [...extras(...args), waiting]
}
const freeze = (run: { id: string; requestId: string }, work: { id: string }) => {
  const pending = db.prepare('SELECT pending_candidate_id FROM harness_terminal_deliveries WHERE work_id=?').pluck().get(work.id)
  const clarification = db.prepare("SELECT subject FROM harness_input_awaits WHERE work_id=? AND kind='learning.clarification'").pluck().get(work.id)
  const original = db.prepare("SELECT state,input,evidence_json FROM harness_operation_state WHERE operation_key='1:0' AND work_id=?").get(work.id)
  const followup = db.prepare("SELECT json_extract(body_json,'$.group.followup.kind') FROM harness_checkpoints WHERE work_id=?").pluck().get(work.id)
  const declaration = db.prepare("SELECT body_json FROM harness_bindings WHERE run_id=? AND binding_key=?").pluck().get(run.id, `model-turn:${work.id}:1`)
  if (handoffCrash && !directHandoff) db.prepare("DELETE FROM harness_bindings WHERE run_id=? AND binding_key='delegation-protocol'").run(run.id)
  const parent = handoffCrash ? kernel.work(task_id, run.id).find(item => item.key !== 'child')! : work
  process.send!({ point, calls, task: task_id, run: run.id, work: parent.id, request: run.requestId, pending, receipts: receipt(run.id), clarification, original, followup, declaration, externalDispatches: externalDispatches(),
    handoff: handoffEvidence(run.id), history: fallbackHistoryEvidence(run.id), ...(handoffCrash ? { sentHandoffs } : {}) })
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000)
  throw Error('Crash harness was not killed at the recorded boundary')
}
if (originalPoint === 'unknown-after-dispatch') {
  db.exec('CREATE TABLE IF NOT EXISTS fixture_external_dispatches(operation_key TEXT NOT NULL)')
  const host = learningHarness as unknown as { extraTools: (...args: unknown[]) => HarnessTool[] }
  const extras = host.extraTools
  const external: HarnessTool = { definition: { type: 'function', function: { name: 'fixture_external_effect', description: 'Synthetic external effect',
    parameters: { type: 'object', additionalProperties: false } } }, contract: { version: 1, effect: 'external' },
  run: (_input, _signal, scope) => {
    scope.valid()
    db.prepare('INSERT INTO fixture_external_dispatches VALUES (?)').run(scope.operationKey)
    if (point === 'reopen') throw Error('The original external operation must never be redispatched')
    const work = db.prepare('SELECT id,run_id FROM harness_work WHERE id=?').get(scope.workId) as { id: string; run_id: string }
    freeze(kernel.run(task_id, work.run_id), work)
  } }
  host.extraTools = (...args) => [...extras(...args), external]
}
async function run() {
  if (submissionCrash || quietCrash || explicitQuietCrash || independent || preciseForm) {
    const send = (value: object, hold: boolean) => {
      if (hold) {
        process.send!(value)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000)
        throw Error('Expected process to be killed at the boundary')
      }
      store.close()
      process.send!(value, () => process.disconnect())
    }
    if (explicitQuietCrash) {
      const capture = (state: State) => ({ task: task_id, request: state.request_id, run: state.run_id, calls,
        finishes: db.prepare("SELECT count(*) FROM harness_events WHERE run_id=? AND kind='work.ended'").pluck().get(state.run_id),
        replies: invoke<TaskMessagePage>('host.messages.page').items.filter(item => item.request_id === state.request_id && item.role === 'assistant' && item.delivery !== 'learning-material'),
        documents: invoke<LearningMaterialPage>('host.learning.materials').materials,
        receipts: receipt(state.run_id),
      })
      if (point === 'reopen') {
        send(capture(await wait(requestId!, 'completed')), false)
        return
      }
      const finish = kernel.finish.bind(kernel)
      kernel.finish = (...args) => {
        const [run, work] = args, checkpoint = kernel.readCheckpoint<{ group?: { followup?: { kind: string } } }>(run, work)
        if (checkpoint?.group?.followup?.kind !== 'finish') return finish(...args)
        send(capture(invoke<State>('request.status', { request_id: run.requestId })), true)
      }
      await wait(submit('Publish without another reply.', 'material').request_id, 'completed')
      throw Error('Expected forced finish boundary')
    }
    if (preciseForm) {
      const key = requestId ?? randomUUID()
      let feedback = peerTask
      const status = () => invoke<State>('request.status', { request_id: feedback })
      const evidence = () => ({ task: task_id, request: key, feedback, calls, status: status(),
        result: invoke<unknown>('host.learning.request', { request_key: key }),
        handoffs: db.prepare('SELECT input_id,accepted_round FROM harness_input_handoffs WHERE subject=? ORDER BY rowid').all(feedback),
        answers: db.prepare('SELECT count(*) FROM answers WHERE task_id=?').pluck().get(task_id),
      })
      const selection = () => {
        const view = store.snapshot(task_id).views[0]!
        return { view_id: view.id, view_revision: view.revision, form_id: 'exercise', expected_state_revision: view.state_revision }
      }
      if (point === 'reopen') {
        if (originalPoint === 'precise-form-before-commit') {
          const intent_key = db.prepare('SELECT intent_key FROM learning_form_practice_owners WHERE request_id=?').pluck().get(feedback)
          if (invoke('host.learning.request', { request_key: key })) throw Error('The uncommitted answer survived')
          invoke('answer.submit', { ...selection(), intent_key, request_key: key })
        }
        if (originalPoint !== 'precise-form-unowned') await wait(feedback!, 'completed')
        send(evidence(), false)
        return
      }
      const lesson = submit('Set up recovery practice.', 'material')
      await wait(lesson.request_id, 'completed')
      const { expected_state_revision, ...form } = selection(), intent_key = randomUUID()
      const draft = invoke<{ state_revision: number }>('draft.save', { view_id: form.view_id, view_revision: form.view_revision,
        expected_state_revision, fields: [{ path: '/response', value: 'One interval.' }] })
      feedback = invoke<State>('request.submit', { request_key: randomUUID(), model_config_id: model, text: 'Wait for the exact form.',
        resource_ids: [], import_ids: [], learning_feedback: { ...form, intent_key } }).request_id
      await wait(feedback, point === 'precise-form-after-commit' ? 'running' : 'waiting')
      if (point === 'precise-form-before-commit') {
        const write = learningHarness.continuity.formal.bind(learningHarness.continuity)
        learningHarness.continuity.formal = (...args) => { write(...args); send(evidence(), true) }
      }
      invoke('answer.submit', { ...form, ...(point === 'precise-form-unowned' ? {} : { intent_key }), request_key: key, expected_state_revision: draft.state_revision })
      if (point === 'precise-form-unowned') db.prepare('DELETE FROM learning_form_practice_owners WHERE request_id=?').run(feedback)
      send(evidence(), true)
      return
    }
    if (independent) {
      const key = requestId ?? randomUUID(), lookup = () => invoke<unknown>('host.learning.request', { request_key: key })
      const evidence = () => ({ task: task_id, request: key, calls, result: lookup(), counts: db.prepare(`SELECT
        (SELECT count(*) FROM answers WHERE task_id=@task)+(SELECT count(*) FROM learning_material_attempts WHERE task_id=@task AND answer_id IS NOT NULL) answers,
        (SELECT count(*) FROM harness_independent_submissions WHERE task_id=@task) receipts,
        (SELECT count(*) FROM learning_facts WHERE task_id=@task AND id LIKE 'formal:%') facts,
        (SELECT count(*) FROM records WHERE task_id=@task AND kind='answer.submitted') form_events,
        (SELECT count(*) FROM harness_events WHERE kind='wait.resolved') wakes`).get({ task: task_id }) })
      if (point === 'reopen') { send(evidence(), false); return }
      const lesson = submit('Set up recovery practice.', 'material')
      await wait(lesson.request_id, 'completed')
      if (point!.endsWith('before-commit')) {
        const method = managed ? 'formal' : 'materialAttempt'
        const continuity = learningHarness.continuity as unknown as Record<string, (...args: unknown[]) => void>, writeFact = continuity[method]!.bind(continuity)
        continuity[method] = (...args) => { writeFact(...args); send(evidence(), true) }
      }
      if (managed) {
        const view = store.snapshot(task_id).views[0]!
        const selection = { view_id: view.id, view_revision: view.revision }
        const draft = invoke<{ state_revision: number }>('draft.save', { ...selection, expected_state_revision: view.state_revision, fields: [{ path: '/response', value: 'One interval.' }] })
        invoke('answer.submit', { ...selection, expected_state_revision: draft.state_revision, form_id: 'exercise', request_key: key })
      } else {
        const entry = invoke<LearningMaterialPage>('host.learning.materials').materials[0]!
        invoke('host.learning.practice', { action: 'submit', question: { document_id: entry.document_id, block_id: 'block-1', question_revision: 1 },
          request_key: key, intent_key: randomUUID(), response: { text: 'One interval.' } })
      }
      invoke('task.stop')
      send(evidence(), true)
      return
    }
    if (quietCrash) {
      if (point === 'reopen') {
        const ended = await wait(requestId!, 'completed')
        const finishes = db.prepare("SELECT count(*) FROM harness_events WHERE run_id=? AND kind='work.ended'").pluck().get(ended.run_id)
        const replies = invoke<TaskMessagePage>('host.messages.page').items.filter(item => item.request_id === requestId && item.role === 'assistant').length
        send({ task: task_id, request: requestId, run: ended.run_id, calls, finishes, replies, receipts: receipt(ended.run_id) }, false)
      } else {
        const main = submit('End without a delivery.', 'sidebar')
        for (let i = 0; !releaseQuiet && i < 250; i++) await delay(20)
        if (!releaseQuiet) throw Error('Quiet turn not dispatched')
        const peer = store.create('Independent quiet-stop peer').task.id
        const another = invoke<State>('request.submit', { task_id: peer, request_key: randomUUID(), model_config_id: model,
          text: 'Independent stop', resource_ids: [], import_ids: [], learning_workspace: { delivery: 'sidebar' } })
        await wait(another.request_id, 'completed', peer)
        const accept = kernel.acceptModelTurn.bind(kernel)
        kernel.acceptModelTurn = (...args) => {
          accept(...args)
          if (args[0].id === main.run_id && args[4] === 'stop') send({ task: task_id, request: main.request_id, run: main.run_id, calls, peer: another.request_id }, true)
        }
        releaseQuiet(text())
        await wait(main.request_id, 'completed')
      }
      return
    }
    const counts = () => db.prepare(`SELECT (SELECT count(*) FROM learning_material_attempts WHERE task_id=@task AND answer_id IS NOT NULL) answers,
      (SELECT count(*) FROM records WHERE task_id=@task AND kind='learning.practice.input') inputs,
      (SELECT count(*) FROM requests WHERE task_id=@task)-1 requests,
      (SELECT count(*) FROM harness_runs WHERE task_id=@task)-1 feedback`).get({ task: task_id })
    const lookup = (request_key: string) => invoke<{ request_id: string; answer: { answer_id: string } } | null>('host.learning.request', { request_key })
    if (point === 'reopen') {
      const result = lookup(requestId!)
      send({ task: task_id, request: requestId, result, counts: counts() }, false)
      return
    }
    const lesson = submit('Set up recovery practice.', 'material')
    await wait(lesson.request_id, 'completed')
    const entry = invoke<LearningMaterialPage>('host.learning.materials').materials[0]!
    const request_key = randomUUID(), intent_key = randomUUID(), response = { text: 'One interval.' }
    const question = { document_id: entry.document_id, block_id: 'block-1', question_revision: 1 }
    const evidence = () => ({ task: task_id, request: request_key, result: lookup(request_key), counts: counts() })
    if (point === 'submission-before-commit') {
      const accept = kernel.accept.bind(kernel)
      kernel.accept = (...args) => { const value = accept(...args); send(evidence(), true); return value }
    } else {
      const queue = (store as unknown as { requests: { tickTask(task: string): unknown } }).requests
      queue.tickTask = () => send(evidence(), true)
    }
    invoke('request.submit', { request_key, model_config_id: model, text: 'Assess my formal answer.', resource_ids: [], import_ids: [],
      learning_feedback: { material_question: question, intent_key, response } })
    throw Error('Expected forced admission boundary')
  }
  if (historyCrash && point !== 'reopen') {
    const seed = submit('Seed history before admission.', 'material')
    await wait(seed.request_id, 'completed')
    if (point === 'history-range-selected') {
      const bind = kernel.bind.bind(kernel)
      kernel.bind = (owner, key, create) => {
        const value = bind(owner, key, create)
        if (key.startsWith('history-boundary:')) freeze(owner, kernel.work(task_id, owner.id)[0]!)
        return value
      }
    }
    if (point === 'history-delivery-accepted' || point === 'history-revoked') {
      const accept = kernel.acceptModelTurn.bind(kernel)
      kernel.acceptModelTurn = (...args) => {
        accept(...args)
        const name = args[3].group?.calls[0]?.function.name
        if (name === 'publish_learning_material') freeze(args[0], args[1])
      }
    }
    if (point === 'history-query-receipt') {
      const settle = kernel.settleCall.bind(kernel)
      kernel.settleCall = (...args) => {
        if (args[2].callId === 'history-read' && args[2].status === 'ok') freeze(args[0], args[1])
        settle(...args)
      }
    }
    const request = submit('Continue this work after restarting.', 'material')
    await wait(request.request_id, 'completed')
    throw Error('Expected forced history boundary')
  }
  if (dual) {
    if (point !== 'reopen') {
      const first = submit('Original tool approval request', 'material')
      await wait(first.request_id, 'waiting')
      const work = kernel.work(task_id, first.run_id)[0]!
      const peer = store.create('Independent crash acceptance').task.id
      if (activeTools() !== 0) throw Error('Waiting request held the only tool slot')
      const settle = kernel.settleCall.bind(kernel)
      kernel.settleCall = (...args) => {
        if (args[2].callId !== 'dual-publication' || args[2].status !== 'ok') return settle(...args)
        const [run, peerWork] = args
        process.send!({ point, calls, task: task_id, request: first.request_id, run: first.run_id, work: work.id, receipts: receipt(first.run_id),
          wait: waitOperation(work.id), ownOperation: readOperation(work.id), active: activeTools(), parallel: {
            task: peer, request: run.requestId, run: run.id, work: peerWork.id, operation: readOperation(peerWork.id), receipts: receipt(run.id),
          } })
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000)
        throw Error('Parallel fixture was not killed at the recorded boundary')
      }
      const second = invoke<State>('request.submit', { task_id: peer, request_key: randomUUID(), model_config_id: model, text: 'Independent publishing request', resource_ids: [], import_ids: [], learning_workspace: { delivery: 'material' } })
      await wait(second.request_id, 'completed', peer)
      return
    }
    const already = invoke<State>('request.status', { request_id: requestId }), peer = await wait(peerRequest!, 'completed', peerTask!)
    const owner = kernel.run(task_id, already.run_id), work = kernel.work(task_id, already.run_id)[0]!, peerWork = kernel.work(peerTask!, peer.run_id)[0]!
    if (already.run_state !== 'completed') {
      await wait(requestId!, 'waiting')
      if (activeTools() !== 0 || !kernel.receive(owner, work, event, { approved: true }) || kernel.receive(owner, work, event, { approved: true }))
        throw Error('The resumed wait did not consume its exact event once and release the slot')
      approve()
    }
    await wait(requestId!, 'completed')
    const catalog = (target: string, run: string) => {
      const materials = invoke<LearningMaterialPage>('host.learning.materials', { task_id: target }).materials
      if (materials.length !== 1 || materials[0]!.document_id !== run) throw Error('Formal result was duplicated or leaked across requests')
      return materials
    }
    const evidence = { point, calls, task: task_id, request: requestId, run: owner.id, work: work.id, active: activeTools(), wait: waitOperation(work.id),
      ownOperation: readOperation(work.id), receipts: receipt(owner.id), materials: catalog(task_id, owner.id),
      writes: db.prepare('SELECT work_id,operation_key,attempt_id FROM fixture_wait_writes').all(),
      parallel: { task: peerTask, request: peerRequest, run: peer.run_id, work: peerWork.id, operation: readOperation(peerWork.id), receipts: receipt(peer.run_id), materials: catalog(peerTask!, peer.run_id) } }
    store.close()
    process.send!(evidence, () => process.disconnect())
    return
  }
  if (point !== 'reopen') {
    if (handoffCrash) {
      if (handoffPoint === 'handoff-accepted' || legacyMailbox) {
        const accept = kernel.acceptModelTurn.bind(kernel)
        kernel.acceptModelTurn = (...args) => {
          // Represent the tool catalog persisted by the old runtime before the upgrade.
          const group = args[3].group
          if (legacyMailbox && group?.calls.some(call => call.function.name === 'answer_child')) group.toolNames = ['answer_child']
          accept(...args)
          if (handoffPoint === 'handoff-accepted' && (directHandoff ? group?.calls.some(call => call.id === 'handoff-material') : args[1].key === 'child' && args[7]?.length) ||
            point === 'handoff-legacy-unexecuted' && group?.toolNames?.includes('answer_child')) freeze(args[0], args[1])
        }
      }
      if (point && ['handoff-receipt', 'handoff-progress-receipt', 'handoff-legacy-receipt', 'handoff-legacy-close'].includes(point)) {
        const id = point === 'handoff-receipt' ? 'handoff-sidebar' : point === 'handoff-progress-receipt' ? 'progress' : 'parent-answer'
        const settle = kernel.settleCall.bind(kernel)
        kernel.settleCall = (...args) => {
          if (args[2].callId === id && args[2].status === 'ok') freeze(args[0], args[1])
          settle(...args)
        }
      }
      if (point === 'handoff-direct-ask' || revokedHandoff) {
        const ask = kernel.askParent.bind(kernel)
        kernel.askParent = (...args) => { ask(...args); return freeze(args[0], args[1]) }
      }
      if (point === 'handoff-direct-result' || endedParent) {
        const finish = kernel.finish.bind(kernel)
        kernel.finish = (...args) => { finish(...args); if ((args[1].key === 'child') !== endedParent) queueMicrotask(() => freeze(args[0], args[1])) }
      }
      if (revokedHandoff) {
        const registered = invoke<{ items: { operation_id: string }[] }>('material.internal.register', { items: [{ display_name: 'Revocable fixture', source: 'text' }] })
        const operation_id = registered.items[0]!.operation_id, bytes = Buffer.from('PRIVATE REVOCABLE INPUT')
        invoke('material.internal.begin', { operation_id, byte_length: bytes.length, media_type: 'text/plain; charset=utf-8' })
        invoke('material.internal.chunk', { operation_id, offset: 0, data: bytes.toString('base64') })
        sourceId = (await invoke<{ resource: { id: string } }>('material.internal.finish', { operation_id })).resource.id
      }
      const request = activeHandoffRun = submit('Original crash request', 'material')
      if (endedParent) { await wait(request.request_id, 'completed'); return }

      const parent = kernel.work(task_id, request.run_id).find(item => item.key !== 'child')!
      const formal = db.prepare("SELECT subject FROM harness_input_awaits WHERE work_id=? AND kind='learning.clarification'").pluck()
      let clarification: string | undefined
      for (let i = 0; i < 250; i++) {
        clarification = formal.get(parent.id) as string | undefined
        if (clarification) break
        await delay(20)
      }
      if (!clarification) throw Error(`Expected clarification or progress cut: ${JSON.stringify({ status: invoke<State>('request.status', { request_id: request.request_id }),
        calls, receipts: db.prepare('SELECT tool,status,code FROM harness_call_receipts').all() })}`)
      if (point === 'handoff-progress-receipt') throw Error(`Progress cut was missed: ${JSON.stringify(db.prepare('SELECT call_id,tool,status,code FROM harness_call_receipts').all())}`)
      await wait(request.request_id, 'waiting')
      if (handoffPoint === 'handoff-before-wake') {
        // Cut only after the parent's reply commits, with the child's original wait still open.
        const wake = learningHarness.wakeInputWaits.bind(learningHarness)
        learningHarness.wakeInputWaits = (...args) => {
          if (db.prepare("SELECT 1 FROM harness_work_questions WHERE run_id=? AND state='answered'").get(request.run_id))
            freeze(kernel.run(task_id, request.run_id), parent)
          return wake(...args)
        }
        const wakeKernel = kernel.wakeInputWaits.bind(kernel)
        kernel.wakeInputWaits = (...args) => { if (!db.prepare("SELECT 1 FROM harness_work_questions WHERE run_id=? AND state='answered'").get(request.run_id)) wakeKernel(...args) }
      }
      answer(clarification)
      await wait(request.request_id, 'completed')
      return
    }
    if (practiceCrash) {
      const lesson = submit('Set up recovery practice.', 'material')
      await wait(lesson.request_id, 'completed')
      const entry = invoke<LearningMaterialPage>('host.learning.materials').materials[0]!
      const question = { document_id: entry.document_id, block_id: 'block-1', question_revision: 1 }
      if (point === 'practice-confirmed') {
        const finish = kernel.finish.bind(kernel)
        kernel.finish = (...args) => { finish(...args); queueMicrotask(() => freeze(args[0], args[1])) }
      } else {
        const stage = kernel.stageTerminalDelivery.bind(kernel)
        kernel.stageTerminalDelivery = (...args) => {
          const staged = stage(...args)
          if (staged) {
            if (point === 'practice-cancelled') invoke('host.learning.practice', { action: 'stop', question })
            freeze(args[0], args[1])
          }
          return staged
        }
      }
      const intent_key = randomUUID()
      const request = invoke<State>('request.submit', { request_key: intent_key, model_config_id: model, text: 'I am comparing adjacent marks.',
        resource_ids: [], import_ids: [], learning_workspace: { delivery: 'material' },
        learning_feedback: { material_question: question, formative: true, intent_key } })
      await wait(request.request_id, point === 'practice-cancelled' ? 'cancelled' : 'completed')
      return
    }
    if (point === 'declared-before-registration' || point === 'declared-after-registration') {
      const accept = kernel.acceptModelTurn.bind(kernel)
      kernel.acceptModelTurn = (...args) => {
        if (point === 'declared-before-registration') freeze(args[0], args[1])
        accept(...args); freeze(args[0], args[1])
      }
    } else if (point === 'declared-confirmed') {
      const settle = kernel.settleCall.bind(kernel)
      kernel.settleCall = (...args) => { if (args[2].status === 'ok') freeze(args[0], args[1]); settle(...args) }
    } else if (point === 'declared-before-finish') {
      const finish = kernel.finish.bind(kernel)
      kernel.finish = (...args) => { if (args[2].state === 'completed') freeze(args[0], args[1]); finish(...args) }
    } else if (early) {
      const accept = kernel.acceptOutcomeWait.bind(kernel)
      kernel.acceptOutcomeWait = (...args) => { answer(args[3].subject); accept(...args); freeze(args[0], args[1]) }
    } else if (point === 'staged') {
      const stage = kernel.stageTerminalDelivery.bind(kernel)
      kernel.stageTerminalDelivery = (...args) => { const changed = stage(...args); if (changed) freeze(args[0], args[1]); return changed }
    } else if (point === 'replied') {
      const finish = kernel.finish.bind(kernel)
      kernel.finish = (...args) => { finish(...args); queueMicrotask(() => freeze(args[0], args[1])) }
    } else if (point === 'published') {
      const settle = kernel.settleCall.bind(kernel)
      kernel.settleCall = (...args) => { if (args[2].tool === 'publish_learning_material' && args[2].status === 'ok') freeze(args[0], args[1]); settle(...args) }
    } else if (point === 'reply-tool') {
      const settle = kernel.settleCall.bind(kernel)
      kernel.settleCall = (...args) => { if (args[2].callId === 'second-send' && args[2].status === 'ok') freeze(args[0], args[1]); settle(...args) }
    } else if (point === 'before-dispatch') {
      const acquire = segments.acquire.bind(segments)
      segments.acquire = (...args) => { if (args[2].resource === 'tool') freeze(args[0], args[1]); return acquire(...args) }
    } else if (point === 'confirmed-no-reply' || point === 'after-unsettled') {
      const settle = kernel.settleCall.bind(kernel)
      kernel.settleCall = (...args) => {
        const target = args[2].tool === (point === 'confirmed-no-reply' ? 'deliver_learning_reply' : 'publish_learning_material') && args[2].status === 'ok'
        if (target && point === 'confirmed-no-reply') freeze(args[0], args[1])
        settle(...args)
        if (target && point === 'after-unsettled') freeze(args[0], args[1])
      }
    } else {
      const park = kernel.parkOnInputs.bind(kernel)
      kernel.parkOnInputs = (...args) => { const parked = park(...args); if (parked) freeze(args[0], args[1]); return parked }
    }
    const request = submit('Original crash request', declared || ['staged', 'published', 'before-dispatch', 'after-unsettled', 'unknown-after-dispatch'].includes(point!) ? 'material' : 'sidebar')
    await wait(request.request_id, isWait || ['waiting', 'combo-waiting'].includes(point!) ? 'waiting' : 'completed')
    return
  }
  const original = invoke<State>('request.status', { request_id: requestId })
  if (historyCrash) {
    if (originalPoint === 'history-revoked') db.prepare("UPDATE records SET kind='fixture.revoked' WHERE kind='harness.answer' AND json_extract(payload_json,'$.text')='Original authorized note.'").run()
    const sequence = db.prepare('UPDATE tasks SET next_sequence=next_sequence+1 WHERE id=? RETURNING next_sequence-1').pluck().get(task_id)
    db.prepare("INSERT INTO records VALUES (?, ?, ?, 'message.user', ?, 'now')").run(randomUUID(), task_id, sequence, JSON.stringify({ text: 'Seed history after admission.' }))
  }
  const clarificationByRun = db.prepare(`SELECT i.subject FROM harness_input_awaits i JOIN harness_work w ON w.id=i.work_id
    WHERE w.run_id=? AND i.kind='learning.clarification'`).pluck()
  let clar = clarificationByRun.get(original.run_id) as string | undefined
  if (revokedHandoff) {
    const grant = db.prepare(`SELECT json_extract(i.grants_json,'$[0]') FROM harness_work_inputs i
      JOIN harness_work w ON w.id=i.work_id WHERE w.run_id=?`).pluck().get(original.run_id) as string
    invoke('material.delete', { resource_id: grant.slice('read:'.length), confirm: true })
  }
  if (['handoff-progress-receipt', 'handoff-direct-ask'].includes(originalPoint ?? '') && original.run_state !== 'completed') {
    for (let i = 0; !clar && i < 250; i++) { await delay(20); clar = clarificationByRun.get(original.run_id) as string | undefined }
    if (!clar) throw Error('Parent did not continue to ask after replaying the original operation')
    if (directHandoff) await wait(requestId!, 'waiting')
    answer(clar)
  }
  if (clar && original.run_state === 'waiting' && !handoffCrash) {
    const unrelated = submit('Independent stop', 'material'); await wait(unrelated.request_id, 'completed')
    if (invoke<State>('request.status', { request_id: requestId }).run_state !== 'waiting') throw Error('Wrong input resolved the original wait')
    answer(clar)
  }
  const ended = await wait(requestId!, originalPoint === 'practice-cancelled' ? 'cancelled' : 'completed')
  const messages = invoke<TaskMessagePage>('host.messages.page').items.filter(item => item.role === 'assistant' && item.request_id === requestId)
  const materials = invoke<LearningMaterialPage>('host.learning.materials').materials
  const consumed = db.prepare(`SELECT count(*) FROM harness_waits x JOIN harness_work w ON w.id=x.work_id WHERE w.run_id=? AND x.state='resolved'`).pluck().get(ended.run_id)
  const active = db.prepare(`SELECT count(*) FROM harness_attempts WHERE run_id=? AND state='active'`).pluck().get(ended.run_id)
  const rows = receipt(ended.run_id)
  const candidate = db.prepare("SELECT candidate_id FROM harness_delivery_receipts WHERE run_id=? AND slot_key='reply'").pluck().get(ended.run_id)
  const protocol = kernel.declaredTurnOutcome(kernel.run(task_id, ended.run_id))
  const answers = clar ? db.prepare("SELECT count(*) FROM records WHERE task_id=? AND kind='message.user' AND json_extract(payload_json,'$.clarification_id')=?").pluck().get(task_id, clar) : undefined
  const external = externalDispatches()
  const handoff = handoffEvidence(ended.run_id)
  const recovered = external === undefined ? undefined : db.prepare(`SELECT s.state, s.operation_key, c.call_id FROM harness_operation_state s
    JOIN harness_work w ON w.id=s.work_id JOIN harness_call_receipts c ON c.work_id=w.id AND c.round=1 AND c.ordinal=0
    WHERE w.run_id=? AND s.operation_key='1:0'`).get(ended.run_id)
  const practice = practiceCrash ? (() => {
    const saved = db.prepare(`SELECT json_extract(input_json,'$.learning_feedback') FROM requests WHERE id=? AND task_id=?`).pluck().get(requestId, task_id) as string
    const { material_question: question, intent_key } = JSON.parse(saved) as { material_question: MaterialQuestion; intent_key: string }
    const attempted = invoke<PracticeState>('host.learning.practice', { action: 'view', question }).attempts.find(attempt => attempt.intent_key === intent_key)
    const feedback = db.prepare('SELECT count(*) FROM learning_material_feedback WHERE request_id=?').pluck().get(requestId)
    return { question, attempted, feedback, state: ended.run_state }
  })() : undefined
  const history = fallbackHistoryEvidence(ended.run_id)
  store.close()
  process.send!({ point, calls, task: task_id, run: ended.run_id, request: requestId, receipts: rows, messages, materials, consumed, active, candidate, protocol, answers, externalDispatches: external, recovered, practice,
    handoff, history, ...(handoffCrash ? { sentHandoffs } : {}) }, () => process.disconnect())
}
void run().catch(error => { console.error(error); process.exitCode = 1; store.close(); process.disconnect() })

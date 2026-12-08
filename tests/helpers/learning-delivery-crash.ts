import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { RuntimeStore } from '../../src/runtime/store'
import { runtimeFeatures } from '../../src/runtime/features'
import type { LearningHarnessRuntime } from '../../src/runtime/learning/harness-runtime'
import { ChatAdapter, type Completion } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import type { LearningMaterialPage } from '../../src/shared/learning-presentation'
import type { TaskMessagePage } from '../../src/shared/types'

type State = { request_id: string; run_id: string; run_state: string }
const [root, point, task, requestId] = process.argv.slice(2)
const adapter = new ChatAdapter(), service = new ModelService(adapter)
const model = 'delivery-crash', text = (text = ''): Completion => ({ text, finish: 'stop', calls: [] })
const tool = (name: string, args: object, id = name): Completion => ({ text: '', finish: 'tool_calls', calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
let calls = 0
adapter.complete = async (_config, _key, messages) => {
  calls++
  if (point === 'staged' || point === 'replied') return text('Recovered terminal answer.')
  if (point === 'published') return tool('publish_learning_material', { title: 'Durable material', text: 'One confirmed version.' })
  if (point === 'waiting') return tool('deliver_learning_reply', { delivery: 'clarification', text: 'Which chapter?', wait_for_answer: true })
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
  if (messages.some(item => item.tool_call_id === 'deliver_learning_reply')) return text('Following the exact clarification.')
  if (messages.some(item => item.content?.includes('Independent conversation'))) return text('An independent reply.')
  return text()
}
service.configure({ type: 'model.configure', configuration: { id: model, wire_model_id: model, base_url: 'https://fixture.invalid/v1', context_tokens: 48000,
  max_output_tokens: 1200, compatibility_profile: 'chat-max-tokens' }, api_key: 'fixture', confirm_memory_only: true })
const store = new RuntimeStore(root!, service, runtimeFeatures({ PLIUNA_LEARNING_ENTRY: 'agent-authority' }), undefined, process.execPath)
const { db, learningHarness } = store as unknown as { db: Database.Database; learningHarness: LearningHarnessRuntime }
const { kernel } = learningHarness
const task_id = task ?? store.create('Delivery crash acceptance').task.id
const invoke = <T,>(type: string, payload = {}) => store.handle({ type, task_id, ...payload }) as T
const submit = (question: string, delivery: 'sidebar' | 'material', extra = {}) => invoke<State>('request.submit', {
  request_key: randomUUID(), model_config_id: model, text: question, resource_ids: [], import_ids: [], learning_workspace: { delivery, ...extra },
})
const receipt = (run: string) => db.prepare('SELECT slot_key,business_ref,result_ref FROM harness_delivery_receipts WHERE run_id=? ORDER BY rowid').all(run)
const wait = async (request: string, state: string) => {
  for (let i = 0; i < 250; i++) {
    const value = invoke<State>('request.status', { request_id: request })
    if (value.run_state === state) return value
    if (['failed', 'blocked', 'cancelled'].includes(value.run_state)) throw Error(JSON.stringify(value))
    await delay(20)
  }
  throw Error(`Run did not reach ${state}`)
}
const freeze = (run: { id: string; requestId: string }, work: { id: string }) => {
  const pending = db.prepare('SELECT pending_candidate_id FROM harness_terminal_deliveries WHERE work_id=?').pluck().get(work.id)
  const clarification = point === 'waiting' ? db.prepare("SELECT subject FROM harness_input_awaits WHERE work_id=? AND kind='learning.clarification'").pluck().get(work.id) : undefined
  process.send!({ point, calls, task: task_id, run: run.id, work: work.id, request: run.requestId, pending, receipts: receipt(run.id), clarification })
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000)
  throw Error('Crash harness was not killed at the recorded boundary')
}
async function run() {
  if (point !== 'reopen') {
    if (point === 'staged') {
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
    } else {
      const park = kernel.parkOnInputs.bind(kernel)
      kernel.parkOnInputs = (...args) => { const parked = park(...args); if (parked) freeze(args[0], args[1]); return parked }
    }
    const request = submit('Original crash request', point === 'published' || point === 'staged' ? 'material' : 'sidebar')
    await wait(request.request_id, point === 'waiting' ? 'waiting' : 'completed')
    return
  }
  const original = invoke<State>('request.status', { request_id: requestId })
  const clar = db.prepare(`SELECT i.subject FROM harness_input_awaits i JOIN harness_work w ON w.id=i.work_id
    WHERE w.run_id=? AND i.kind='learning.clarification'`).pluck().get(original.run_id) as string | undefined
  if (clar && original.run_state === 'waiting') {
    const unrelated = submit('Independent conversation', 'material'); await wait(unrelated.request_id, 'completed')
    if (invoke<State>('request.status', { request_id: requestId }).run_state !== 'waiting') throw Error('Wrong input resolved the original wait')
    const request_key = randomUUID()
    const answer = { request_key, model_config_id: model, text: 'The original chapter', resource_ids: [], import_ids: [], learning_workspace: { delivery: 'material', clarification_id: clar } }
    const first = invoke<State>('request.submit', answer), second = invoke<State>('request.submit', answer)
    if (first.request_id !== second.request_id) throw Error('Duplicate answer request')
  }
  const ended = await wait(requestId!, 'completed')
  const messages = invoke<TaskMessagePage>('host.messages.page').items.filter(item => item.role === 'assistant' && item.request_id === requestId)
  const materials = invoke<LearningMaterialPage>('host.learning.materials').materials
  const consumed = db.prepare(`SELECT count(*) FROM harness_waits x JOIN harness_work w ON w.id=x.work_id WHERE w.run_id=? AND x.state='resolved'`).pluck().get(ended.run_id)
  const active = db.prepare(`SELECT count(*) FROM harness_attempts WHERE run_id=? AND state='active'`).pluck().get(ended.run_id)
  const rows = receipt(ended.run_id)
  const candidate = db.prepare("SELECT candidate_id FROM harness_delivery_receipts WHERE run_id=? AND slot_key='reply'").pluck().get(ended.run_id)
  store.close()
  process.send!({ point, calls, task: task_id, run: ended.run_id, request: requestId, receipts: rows, messages, materials, consumed, active, candidate }, () => process.disconnect())
}
void run().catch(error => { console.error(error); process.exitCode = 1; store.close(); process.disconnect() })

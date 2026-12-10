import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import type Database from 'better-sqlite3'
import { ChatAdapter, type Completion } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import { PluginControl } from '../../src/runtime/plugins/control'
import { pluginCapabilityId } from '../../src/runtime/plugins/directory'
import type { PluginCalls } from '../../src/runtime/plugins/calls'
import type { LearningHarnessRuntime } from '../../src/runtime/learning/harness-runtime'
import { SubmissionFixtureStore as RuntimeStore } from './submission-store'
import { pluginReceiptFixture } from './plugin-receipt-fixture'

type Admission = { request_id: string; run_id: string }
type Identity = Admission & { task_id: string; operation_id: string; package_digest: string }
const [root, phase, boundary, saved] = process.argv.slice(2) as [string, 'initial' | 'restore', string, string?]
const original = saved ? JSON.parse(saved) as Identity : undefined
const fixture = await pluginReceiptFixture(root, phase === 'restore')
const control = new PluginControl(root)
const copy = original ? control.get(original.package_digest) : await control.install(fixture.source)
if (!original) await control.grant(copy.digest, { local_code: true, cross_task: false })
const binding = { package_digest: copy.digest, capability: 'write' }, cap = pluginCapabilityId(copy.digest, 'write')
if (original && boundary === 'revoked') control.disable(copy.digest, original.task_id)
control.close()

const model = 'receipt-crash', adapter = new ChatAdapter(), models = new ModelService(adapter)
models.configure({ type: 'model.configure', configuration: { id: model, base_url: 'https://fixture.invalid/v1', wire_model_id: model,
  context_tokens: 48_000, compatibility_profile: 'chat-max-tokens' }, api_key: 'fixture', confirm_memory_only: true })
const tool = (name: string, args: object): Completion => ({ text: '', finish: 'tool_calls', calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
let operation_id = original?.operation_id, calls = 0, visible: unknown
adapter.complete = async (_config, _key, history) => {
  calls++
  const result = (id: string) => {
    const content = [...history].reverse().find(item => item.tool_call_id === id)?.content
    return content && JSON.parse(content)
  }
  const receipt = result('plugin_status')
  if (receipt) { visible = receipt; return { text: '', finish: 'stop', calls: [] } }
  if (result('continue_plugin')) return tool('plugin_status', { operation_id })
  if (result('await_plugin_approval')) return tool('continue_plugin', { operation_id })
  const staged = result('invoke_plugin')
  if (staged) { operation_id = staged.data.operation_id; return tool('await_plugin_approval', { operation_id }) }
  return tool('invoke_plugin', { capability: cap, arguments: { value: 'durable original only', hold: true } })
}

const store = new RuntimeStore(root, models, { viewReplacement: true, monty: false, pluginReceiptProviders: JSON.stringify([binding]) }, undefined, process.execPath)
const { db, learningHarness, pluginCalls } = store as unknown as { db: Database.Database; learningHarness: LearningHarnessRuntime; pluginCalls: PluginCalls }
const task_id = original?.task_id ?? store.create('Real interrupted receipt check').task.id
const call = (type: string, fields: object = {}) => store.handle({ type, task_id, ...fields }) as any
const until = async <T>(read: () => T | Promise<T>): Promise<NonNullable<T>> => {
  for (let tick = 0; tick < 600; tick++) {
    const value = await read()
    if (value) return value as NonNullable<T>
    await delay(15)
  }
  throw Error('Expected receipt crash boundary was not reached')
}
const counts = (operation: string) => db.prepare(`SELECT c.execution, (SELECT count(*) FROM records r
  WHERE kind='plugin.call.reconciled' AND json_extract(r.payload_json,'$.call_id')=c.id) settlements FROM calls c WHERE c.id=?`).get(operation)
const pause = (admission: Admission, operation: string, stage: string) => {
  process.send!({ identity: { request_id: admission.request_id, run_id: admission.run_id, task_id, operation_id: operation, package_digest: copy.digest }, stage, calls, counts: counts(operation),
    waits: learningHarness.kernel.openHostToolWaits().map(wait => wait.id) })
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000)
  throw Error('Expected SIGKILL at the recorded boundary')
}

if (phase === 'restore') {
  const state = await until(() => {
    const value = call('request.status', { request_id: original!.request_id }).run_state as string
    return ['completed', 'failed', 'cancelled'].includes(value) ? value : false
  })
  const result = { state, calls, visible, counts: counts(original!.operation_id),
    lookups: (await fixture.trace()).filter(row => row.type === 'lookup' && row.operation === original!.operation_id).length,
    executions: (await fixture.trace()).filter(row => row.type === 'execute' && row.operation === original!.operation_id).length,
    pending: learningHarness.kernel.openHostToolWaits().length }
  await store.shutdown()
  process.send!(result, () => process.disconnect())
} else {
  const plan = await call('plugin.plan', { digest: copy.digest })
  await call('plugin.enable', { digest: copy.digest, fingerprint: plan.fingerprint, confirm_cross_task: false })
  if (boundary === 'queued') {
    // Four already-interrupted operations occupy the real process pool ahead of the Agent.
    const peer = store.create('Provider queue holders').task.id
    const peerPlan = await call('plugin.plan', { digest: copy.digest, task_id: peer })
    await call('plugin.enable', { digest: copy.digest, fingerprint: peerPlan.fingerprint, confirm_cross_task: false, task_id: peer })
    const filler: Admission = call('request.submit', { task_id: peer, request_key: randomUUID(), model_config_id: model, text: 'Filler owner', resource_ids: [], import_ids: [] })
    await until(() => store.snapshot(peer).approvals.find(item => item.run_id === filler.run_id && item.decision === 'pending'))
    call('run.cancel', { task_id: peer, run_id: filler.run_id })
    const fillers = await Promise.all(Array.from({ length: 4 }, async () => {
      const operation: string = randomUUID()
      await writeFile(fixture.gate(operation), '')
      db.prepare(`INSERT INTO calls (id,task_id,capability_id,state,dispatch,execution,delivery,input_json,limits_json,commit_valid,created_at)
        VALUES (?,?,?,'ended','sent','unknown','delivered','{"arguments":{}}',?,0,'now')`).run(operation, peer, cap,
        JSON.stringify({ ...binding, effect: 'task-write', harness: { run_id: filler.run_id, request_id: filler.request_id } }))
      void (call('plugin.operation.status', { task_id: peer, operation_id: operation }) as Promise<unknown>).catch(() => {})
      return operation
    }))
    await until(async () => (await fixture.trace()).filter(row => row.type === 'callback' && fillers.includes(row.operation)).length === 4)
  }
  const admission: Admission = call('request.submit', { request_key: randomUUID(), model_config_id: model, text: 'Recover the same plugin operation', resource_ids: [], import_ids: [] })
  const approval = await until(() => store.snapshot(task_id).approvals.find(item => item.run_id === admission.run_id && item.decision === 'pending'))
  call('approval.decide', { approval_id: approval.id, decision: 'approve' })
  const persisted = await until(async () => (await fixture.trace()).find(item => item.type === 'persist' && item.operation === operation_id))
  const operation = persisted.operation
  await writeFile(fixture.gate(operation), '')
  await fixture.publish(operation, await fixture.durable(operation))
  const confirm = pluginCalls.confirmOriginal.bind(pluginCalls)
  pluginCalls.confirmOriginal = (...args) => {
    if (boundary === 'returned' || boundary === 'revoked') pause(admission, operation, 'returned')
    const result = confirm(...args)
    if (boundary === 'settled') pause(admission, operation, 'settled')
    return result
  }
  process.kill(persisted.pid!, 'SIGKILL')
  await until(() => learningHarness.kernel.openHostToolWaits().some(wait => wait.runId === admission.run_id))
  if (boundary === 'queued') {
    const started = (await fixture.trace()).filter(item => item.type === 'lookup' && item.operation === operation)
    if (started.length) throw Error('The query reached the provider before a capacity slot opened')
    await rm(fixture.gate(operation))
    pause(admission, operation, 'queued')
  }
  await until(async () => (await fixture.trace()).some(item => item.type === 'callback' && item.operation === operation))
  await rm(fixture.gate(operation))
  await until(() => visible)
  throw Error('The tool receipt reached the model before the test cut')
}

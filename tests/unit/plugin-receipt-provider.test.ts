import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { pluginReceiptFixture } from '../helpers/plugin-receipt-fixture'
import { PluginControl } from '../../src/runtime/plugins/control'
import { PluginProcesses } from '../../src/runtime/plugins/process'
import { PluginReceiptLookup, PluginReceiptProviders } from '../../src/runtime/plugins/receipt-provider'
import { pluginCapabilityId } from '../../src/runtime/plugins/directory'
import { RuntimeStore } from '../../src/runtime/store'
import type Database from 'better-sqlite3'
import type { ManagedProcessTree } from '../../src/platform/process-tree'
import { ChatAdapter, type Completion } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import type { LearningHarnessRuntime } from '../../src/runtime/learning/harness-runtime'
import { SubmissionFixtureStore } from '../helpers/submission-store'

it('only sends original identity to registered receipt providers and rejects their host callbacks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pliuna-plugin-receipt-provider-')), authority = new PluginControl(root)
  const callback = vi.fn()
  const processes = new PluginProcesses(root, async copy => { await authority.executable(copy.digest) }, callback, () => {}, process.execPath)
  try {
    const fixture = await pluginReceiptFixture(root), copy = await authority.install(fixture.source)
    await authority.grant(copy.digest, { local_code: true, cross_task: false })
    const binding = { package_digest: copy.digest, capability: 'write' }, identity = { ...binding, task_id: 'task', operation_id: 'operation' }
    const id = pluginCapabilityId(copy.digest, 'write')
    const ordinary = new PluginReceiptLookup(new PluginReceiptProviders(JSON.stringify([{ ...binding, capability: 'read' }])), processes)
    expect(await ordinary.lookup(copy, identity, id)).toEqual({ kind: 'not_registered' })
    expect(await fixture.trace()).toEqual([])
    const registered = new PluginReceiptLookup(new PluginReceiptProviders(JSON.stringify([binding])), processes)
    expect(await registered.lookup(copy, identity, id)).toEqual({ kind: 'no_receipt' })
    await fixture.publish(identity.operation_id, { ...identity, execution: 'success', data: { value: 'verified' } })
    expect(await registered.lookup(copy, identity, id)).toMatchObject({ kind: 'confirmed', receipt: { operationId: identity.operation_id, task: identity.task_id, capability: id, data: { value: 'verified' } } })
    expect(await fixture.trace()).toMatchObject(Array.from({ length: 2 }, () => [
      { type: 'lookup', operation: identity.operation_id, fields: ['capability', 'operation_id', 'package_digest', 'task_id'] },
      { type: 'callback', operation: identity.operation_id, accepted: false, diagnostic: 'PLUGIN_RECEIPT_CALLBACK_DENIED' },
    ]).flat())
    expect(callback).not.toHaveBeenCalled()
  } finally { await processes.shutdown(); authority.close(); await rm(root, { recursive: true, force: true }) }
}, 20_000)

it('parks 32 Agent queries while unrelated formal material still writes and reads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pliuna-agent-receipt-load-')), fixture = await pluginReceiptFixture(root)
  const authority = new PluginControl(root), copy = await authority.install(fixture.source)
  await authority.grant(copy.digest, { local_code: true, cross_task: false }); authority.close()
  const adapter = new ChatAdapter(), models = new ModelService(adapter), model = 'receipt-load'
  models.configure({ type: 'model.configure', configuration: { id: model, base_url: 'https://fixture.invalid/v1', wire_model_id: model,
    context_tokens: 48_000, compatibility_profile: 'chat-max-tokens' }, api_key: 'fixture', confirm_memory_only: true })
  const binding = { package_digest: copy.digest, capability: 'write' }, cap = pluginCapabilityId(copy.digest, 'write')
  const store = new SubmissionFixtureStore(root, models, { viewReplacement: true, monty: false, pluginReceiptProviders: JSON.stringify([binding]) }, undefined, process.execPath)
  const { db, learningHarness } = store as unknown as { db: Database.Database; learningHarness: LearningHarnessRuntime }
  const active = (learningHarness as unknown as { active: Map<string, unknown> }).active
  const call = (type: string, fields: object = {}) => store.handle({ type, ...fields }) as any
  const send = (task_id: string, text: string) => call('request.submit', { task_id, text, model_config_id: model, resource_ids: [], import_ids: [], learning_workspace: { delivery: 'material' } }) as { run_id: string; request_id: string }
  const state = (task_id: string, request_id: string) => call('request.status', { task_id, request_id }).run_state
  const tool = (name: string, args: object, id = name) => ({ id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } })
  const tools = (...calls: Completion['calls']): Completion => ({ text: '', calls, finish: 'tool_calls' })
  const finish: Completion = { text: '', calls: [], finish: 'stop' }
  const seed: { task_id: string; operation_id: string; gate: string; request_id?: string }[] = [], received = new Map<string, unknown>()
  const requests = new Map<string, number>()
  const priorResults = new Map<string, { state: string; keys: string[] }>()
  const peer = store.create('Independent formal material').task.id
  let published = '', reads = 0
  adapter.complete = async (_config, _key, messages) => {
    const goal = [...messages].reverse().find(message => message.role === 'user' && /park:|publish peer|read peer/.test(message.content ?? ''))?.content ?? ''
    requests.set(goal, (requests.get(goal) ?? 0) + 1)
    const result = (id: string) => JSON.parse(messages.find(message => message.tool_call_id === id)?.content ?? 'null')
    if (goal === 'publish peer') return result('publish_learning_material') ? tools(tool('finish_work', {}))
      : tools(tool('publish_learning_material', { title: 'Peer receipt load', text: 'The peer wrote while every gate was closed.' }))
    if (goal === 'read peer') {
      if (!result('catalog')) return tools(tool('content_list', {}, 'catalog'))
      reads = result('catalog').data.items.filter((item: { documentId: string }) => item.documentId === published).length
      return finish
    }
    const operation = goal.slice('park:'.length), before = result('before'), receipt = result('receipt'), after = result('after')
    if (!receipt) return tools(tool('content_list', {}, 'before'), tool('plugin_status', { operation_id: operation }, 'receipt'), tool('content_list', {}, 'after'))
    received.set(operation, receipt)
    priorResults.set(operation, { state: before?.status, keys: [before?.status, receipt?.status, after?.status] })
    return finish
  }
  const sql = `INSERT INTO calls(id,task_id,capability_id,state,dispatch,execution,delivery,input_json,limits_json,commit_valid,created_at)
    VALUES (?,?,?,'ended','sent','unknown','delivered','{"arguments":{}}',?,0,'now')`
  try {
    for (let index = 0; index < 32; index++) {
      const task_id = store.create(`Receipt load ${index}`).task.id, operation_id = randomUUID(), gate = fixture.gate(operation_id)
      const plan = await call('plugin.plan', { task_id, digest: copy.digest })
      await call('plugin.enable', { task_id, digest: copy.digest, fingerprint: plan.fingerprint, confirm_cross_task: false })
      await writeFile(gate, '')
      await fixture.publish(operation_id, { ...binding, task_id, operation_id, execution: 'success', data: { value: operation_id } })
      seed.push({ task_id, operation_id, gate })
    }
    // Recreate the durable state of a previously dispatched uncertain write for each owner.
    // The Agent, tool and plugin receipt transport below are real; only those original writes are fixtures.
    for (const entry of seed) {
      const { run_id, request_id } = send(entry.task_id, `park:${entry.operation_id}`)
      const work = learningHarness.kernel.work(entry.task_id, run_id)[0]!
      db.prepare(sql).run(entry.operation_id, entry.task_id, cap, JSON.stringify({ ...binding, effect: 'task-write', harness: { run_id, request_id, work_id: work.id } }))
      entry.request_id = request_id
    }
    const lookups = async () => (await fixture.trace()).filter(row => row.type === 'lookup')
    await vi.waitFor(async () => {
      expect(learningHarness.kernel.openHostToolWaits()).toHaveLength(32)
      expect(active.size).toBe(0)
      expect(await lookups()).toHaveLength(4)
    }, { timeout: 15_000 })
    expect([...requests.values()]).toEqual(Array.from({ length: 32 }, () => 1))
    const before = db.prepare(`SELECT count(*) FROM harness_operation_state o JOIN harness_waits v ON v.work_id=o.work_id
      WHERE v.kind='harness.host-tool' AND o.operation_key='1:0' AND o.state='confirmed'`).pluck().get()
    const after = db.prepare(`SELECT count(*) FROM harness_operation_state o JOIN harness_waits v ON v.work_id=o.work_id
      WHERE v.kind='harness.host-tool' AND o.operation_key='1:2'`).pluck().get()
    expect([before, after]).toEqual([32, 0])
    const write = send(peer, 'publish peer'); published = write.run_id
    await vi.waitFor(() => expect(state(peer, write.request_id)).toBe('completed'))
    expect(db.prepare('SELECT count(*) FROM harness_delivery_receipts WHERE run_id=?').pluck().get(published)).toBe(1)
    const read = send(peer, 'read peer')
    await vi.waitFor(() => expect(state(peer, read.request_id)).toBe('completed'))
    expect(reads).toBe(1)
    expect(await lookups()).toHaveLength(4)
    expect(received.size).toBe(0)
    await Promise.all(seed.map(entry => rm(entry.gate)))
    await vi.waitFor(() => expect(seed.every(entry => state(entry.task_id, entry.request_id!) === 'completed')).toBe(true), { timeout: 18_000 })
    const trace = await fixture.trace()
    expect(trace.filter(event => event.type === 'execute')).toEqual([])
    expect(await lookups()).toHaveLength(32)
    for (const entry of seed) {
      expect(requests.get(`park:${entry.operation_id}`)).toBe(2)
      expect(received.get(entry.operation_id)).toMatchObject({ status: 'ok', data: { operation_id: entry.operation_id, data: { value: entry.operation_id } } })
      expect(priorResults.get(entry.operation_id)).toEqual({ state: 'ok', keys: ['ok', 'ok', 'ok'] })
    }
    console.info(JSON.stringify({ parked: 32, activeWhileParked: 0, providerSlots: 4, batchedBefore: before, batchedAfter: after, formalWrite: published, formalReads: reads, lookups: 32 }))
  } finally {
    await store.shutdown()
    await rm(root, { recursive: true, force: true })
  }
}, 45_000)

it('shares receipt checks, cancels callers independently and holds a process slot until exit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pliuna-receipt-capacity-')), authority = new PluginControl(root)
  const processes = new PluginProcesses(root, async copy => { await authority.executable(copy.digest) }, () => { throw Error('host callback') },
    undefined, process.execPath, undefined, { capacity: 1, cleanupMs: 70 })
  const active = processes as unknown as { children: Set<{ receiptOnly: boolean; tree: ManagedProcessTree; exited: Promise<void> }> }
  let restoreTermination: (() => void) | undefined
  try {
    const fixture = await pluginReceiptFixture(root), copy = await authority.install(fixture.source)
    await authority.grant(copy.digest, { local_code: true, cross_task: false })
    const binding = { package_digest: copy.digest, capability: 'write' }, task_id = 'fixture-task'
    const lookup = new PluginReceiptLookup(new PluginReceiptProviders(JSON.stringify([binding])), processes)
    const identity = (operation_id: string) => ({ ...binding, task_id, operation_id })
    const original = identity('original'), second = identity('queued'), withdrawn = identity('withdrawn'), final = identity('last-caller')
    const id = pluginCapabilityId(copy.digest, 'write')
    await fixture.publish(original.operation_id, { ...original, execution: 'success', data: { value: 'original result' } })
    await writeFile(fixture.gate(original.operation_id), '')
    const agent = new AbortController(), desktop = new AbortController(), leaving = new AbortController()
    const cancelled = expect(lookup.lookup(copy, original, id, agent.signal)).rejects.toThrow('agent cancelled')
    const remaining = lookup.lookup(copy, original, id, desktop.signal)
    await vi.waitFor(async () => expect((await fixture.trace()).map(item => item.operation)).toContain(original.operation_id))
    const running = [...active.children].find(item => item.receiptOnly)!
    const terminate = vi.spyOn(running.tree, 'terminate').mockReturnValue(false)
    restoreTermination = () => terminate.mockRestore()
    const next = lookup.lookup(copy, second, id)
    const dropped = expect(lookup.lookup(copy, withdrawn, id, leaving.signal)).rejects.toThrow('queued caller left')
    leaving.abort(Error('queued caller left')); await dropped
    agent.abort(Error('agent cancelled')); await cancelled
    await rm(fixture.gate(original.operation_id))
    await expect(remaining).resolves.toMatchObject({ kind: 'confirmed' })
    expect([...active.children].filter(item => item.receiptOnly)).toHaveLength(1)
    await expect(processes.execute(copy, task_id, { call_id: 'independent-read', capability: 'read', arguments: {}, references: [],
      signal: new AbortController().signal, valid() {}, dispatch() {} })).resolves.toEqual({ value: 'independent read' })
    expect((await fixture.trace()).filter(item => item.type === 'lookup').map(item => item.operation)).toEqual(['original'])
    await expect(processes.stopForRebind()).rejects.toMatchObject({ code: 'PLUGIN_RECEIPT_CLEANUP_UNCONFIRMED' })
    await expect(next).resolves.toEqual({ kind: 'provider_unavailable' })
    expect([...active.children].filter(item => item.receiptOnly)).toHaveLength(1)
    restoreTermination(); restoreTermination = undefined
    processes.retryCleanup(); await running.exited
    await expect(processes.stopForRebind()).resolves.toBeUndefined()
    await writeFile(fixture.gate(final.operation_id), '')
    const last = new AbortController(), lastResult = expect(lookup.lookup(copy, final, id, last.signal)).rejects.toThrow('last caller left')
    await vi.waitFor(async () => expect((await fixture.trace()).map(item => item.operation)).toContain(final.operation_id))
    const lastTree = [...active.children].find(item => item.receiptOnly)!
    last.abort(Error('last caller left')); await lastResult; await lastTree.exited
    expect((await fixture.trace()).filter(item => item.type === 'lookup').map(item => item.operation)).toEqual(['original', 'last-caller'])
  } finally { restoreTermination?.(); await processes.shutdown(); authority.close(); await rm(root, { recursive: true, force: true }) }
}, 20_000)

it('settles a verified original only once and rejects stale authority, wrong identities and v1 calls', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pliuna-reconcile-original-')), fixture = await pluginReceiptFixture(root)
  const authority = new PluginControl(root), copy = await authority.install(fixture.source)
  await authority.grant(copy.digest, { local_code: true, cross_task: false }); authority.close()
  const binding = { package_digest: copy.digest, capability: 'write' }
  const store = new RuntimeStore(root, undefined, { viewReplacement: true, monty: false, pluginReceiptProviders: JSON.stringify([binding]) }, undefined, process.execPath)
  const state = store as unknown as { db: Database.Database; epoch: string; pluginProcesses: PluginProcesses }
  const task_id = store.create('Write owner').task.id, other = store.create('Independent task').task.id
  const host = async (type: string, fields: object = {}) => store.handle({ type, ...(type.startsWith('maintenance.') ? {} : { task_id }), ...fields }) as any
  const cap = pluginCapabilityId(copy.digest, binding.capability)
  const seed = (variant = 2) => {
    const operation_id = randomUUID(), request = randomUUID(), run = randomUUID(), input = randomUUID(), db = state.db
    const sequence = db.prepare('UPDATE tasks SET next_sequence=next_sequence+1 WHERE id=? RETURNING next_sequence-1').pluck().get(task_id)
    db.prepare("INSERT INTO records VALUES (?,?,?,'message.user','{}','now')").run(input, task_id, sequence)
    db.prepare("INSERT INTO requests VALUES (?,?,'started','{}','{}','now')").run(request, task_id)
    db.prepare("INSERT INTO harness_runs VALUES (?,?,?,?,?,'harness',?,1,'learning',?,'completed',NULL,1)").run(run, task_id, request, input, run, run, variant)
    db.prepare(`INSERT INTO calls(id,task_id,capability_id,state,dispatch,execution,delivery,input_json,limits_json,commit_valid,created_at)
      VALUES (?,?,?,'ended','sent','unknown','delivered','{}',?,0,'now')`).run(operation_id, task_id, cap,
      JSON.stringify({ package_digest: copy.digest, effect: 'task-write', harness: { run_id: run, request_id: request } }))
    return { operation_id, task_id, ...binding }
  }
  const lookup = (operation_id: string, task = task_id) => host('plugin.operation.status', { operation_id, task_id: task })
  const withoutCleanup = ({ receipt_cleanup: _cleanup, ...receipt }: Record<string, unknown>) => receipt
  const count = (operation_id: string) => state.db.prepare("SELECT count(*) FROM records WHERE task_id=? AND kind='plugin.call.reconciled' AND json_extract(payload_json,'$.call_id')=?").pluck().get(task_id, operation_id)
  const entered = (id: string) => vi.waitFor(async () => expect((await fixture.trace()).some(item => item.operation === id && item.type === 'callback')).toBe(true))
  const unavailable = expect.objectContaining({ code: 'PLUGIN_CALL_UNAVAILABLE' })
  try {
    const plan = await host('plugin.plan', { digest: copy.digest })
    await host('plugin.enable', { digest: copy.digest, fingerprint: plan.fingerprint, confirm_cross_task: false })
    const original = seed(), old = seed(1)
    await expect(lookup(original.operation_id, other)).rejects.toMatchObject(unavailable)
    await expect(lookup(old.operation_id)).rejects.toMatchObject(unavailable)
    await expect(lookup(original.operation_id)).resolves.toMatchObject({ state: 'unknown', receipt_lookup: 'no_receipt' })
    const receipt = { ...original, execution: 'success', data: { value: 'original result' } }
    for (const change of [{ task_id: other }, { package_digest: 'f'.repeat(64) }, { capability: 'read' }, { operation_id: old.operation_id }, { data: { value: 1 } }]) {
      await fixture.publish(original.operation_id, { ...receipt, ...change })
      await expect(lookup(original.operation_id)).resolves.toMatchObject({ state: 'unknown', receipt_lookup: 'invalid_receipt' })
      expect(count(original.operation_id)).toBe(0)
    }
    await fixture.publish(original.operation_id, receipt)
    const outcomes = await Promise.all([lookup(original.operation_id), lookup(original.operation_id)])
    expect(withoutCleanup(outcomes[0])).toEqual(withoutCleanup(outcomes[1]))
    expect(outcomes[0]).toMatchObject({ operation_id: original.operation_id, execution: 'success', data: receipt.data })
    expect(count(original.operation_id)).toBe(1)
    await fixture.publish(original.operation_id, { ...original, execution: 'not_executed' })
    expect(withoutCleanup(await lookup(original.operation_id))).toEqual(withoutCleanup(outcomes[0]))
    expect(count(original.operation_id)).toBe(1)

    const notRun = seed()
    await fixture.publish(notRun.operation_id, { ...notRun, execution: 'not_executed' })
    await expect(lookup(notRun.operation_id)).resolves.toMatchObject({ operation_id: notRun.operation_id, execution: 'not_executed' })
    expect(count(notRun.operation_id)).toBe(1)

    const processes = state.pluginProcesses as unknown as { receiptLimits: { cleanupMs: number }; children: Set<{ receiptOnly: boolean; invalid: boolean; tree: ManagedProcessTree; exited: Promise<void> }> }
    processes.receiptLimits.cleanupMs = 100
    const slow = seed(), slowReceipt = { ...slow, execution: 'success', data: { value: 'saved before database switch' } }
    await fixture.publish(slow.operation_id, slowReceipt)
    await writeFile(fixture.gate(slow.operation_id), '')
    const inFlight = lookup(slow.operation_id)
    await entered(slow.operation_id)
    const process = [...processes.children].find(child => child.receiptOnly && !child.invalid)!
    const termination = vi.spyOn(process.tree, 'terminate').mockReturnValue(false)
    const begin = async () => (await host('maintenance.begin')).reservation.token as string
    try {
      await rm(fixture.gate(slow.operation_id))
      const result = await inFlight
      expect(result).toMatchObject({ execution: 'success', data: slowReceipt.data, receipt_cleanup: 'unconfirmed' })
      expect(count(slow.operation_id)).toBe(1)
      const { active: point } = await host('maintenance.create', { token: await begin(), inputs_saved: true, replace_id: null })
      const restore = async () => host('maintenance.restore', { token: await begin(), point_id: point.id, database_sha256: point.database_sha256,
        inputs_saved: true, confirm_replace_newer_data: true })
      const oldEpoch = state.epoch
      await expect(restore()).rejects.toMatchObject({ code: 'PLUGIN_RECEIPT_CLEANUP_UNCONFIRMED' })
      expect((await host('maintenance.status')).phase).toBe('idle')
      expect(state.epoch).toBe(oldEpoch)
      expect(processes.children.has(process)).toBe(true)
      termination.mockRestore()
      await expect(restore()).resolves.toMatchObject({ restore: { last: { point_id: point.id } } })
      expect(state.epoch).not.toBe(oldEpoch)
      expect(await lookup(slow.operation_id)).toEqual(withoutCleanup(result))
      expect(count(slow.operation_id)).toBe(1)
      expect((await fixture.trace()).filter(row => row.operation === slow.operation_id && (row.type === 'execute' || row.type === 'lookup'))).toMatchObject([{ type: 'lookup' }])
    } finally { termination.mockRestore(); state.pluginProcesses.retryCleanup() }

    for (const invalidate of ['epoch', 'revoke'] as const) {
      const pending = seed()
      await fixture.publish(pending.operation_id, { ...pending, execution: 'success', data: { value: 'stale proof' } })
      await writeFile(fixture.gate(pending.operation_id), '')
      const denied = expect(lookup(pending.operation_id)).rejects.toMatchObject(unavailable)
      await entered(pending.operation_id)
      if (invalidate === 'revoke') await store.handle({ type: 'plugin.revoke', digest: copy.digest })
      else state.epoch = randomUUID() // Fence the in-flight authority at the same boundary used by database rebind.
      await rm(fixture.gate(pending.operation_id))
      await denied
      expect(count(pending.operation_id)).toBe(0)
      expect(state.db.prepare('SELECT execution FROM calls WHERE id=?').pluck().get(pending.operation_id)).toBe('unknown')
    }
    expect((await fixture.trace()).filter(item => item.type === 'execute' || item.operation === old.operation_id)).toEqual([])
  } finally { await store.shutdown(); await rm(root, { recursive: true, force: true }) }
}, 30_000)

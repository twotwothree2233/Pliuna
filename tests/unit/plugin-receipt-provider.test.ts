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
    expect(await fixture.trace()).toEqual(Array.from({ length: 2 }, () => [
      { type: 'lookup', operation: identity.operation_id, fields: ['capability', 'operation_id', 'package_digest', 'task_id'] },
      { type: 'callback', operation: identity.operation_id, accepted: false, diagnostic: 'PLUGIN_RECEIPT_CALLBACK_DENIED' },
    ]).flat())
    expect(callback).not.toHaveBeenCalled()
  } finally { await processes.shutdown(); authority.close(); await rm(root, { recursive: true, force: true }) }
}, 20_000)

it('settles a verified original only once and rejects stale authority, wrong identities and v1 calls', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pliuna-reconcile-original-')), fixture = await pluginReceiptFixture(root)
  const authority = new PluginControl(root), copy = await authority.install(fixture.source)
  await authority.grant(copy.digest, { local_code: true, cross_task: false }); authority.close()
  const binding = { package_digest: copy.digest, capability: 'write' }
  const store = new RuntimeStore(root, undefined, { viewReplacement: true, monty: false, pluginReceiptProviders: JSON.stringify([binding]) }, undefined, process.execPath)
  const state = store as unknown as { db: Database.Database; epoch: string }
  const task_id = store.create('Write owner').task.id, other = store.create('Independent task').task.id
  const host = async (type: string, fields: object = {}) => store.handle({ type, task_id, ...fields }) as any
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
    expect(outcomes[0]).toEqual(outcomes[1])
    expect(outcomes[0]).toMatchObject({ operation_id: original.operation_id, execution: 'success', data: receipt.data })
    expect(count(original.operation_id)).toBe(1)
    await fixture.publish(original.operation_id, { ...original, execution: 'not_executed' })
    expect(await lookup(original.operation_id)).toEqual(outcomes[0])
    expect(count(original.operation_id)).toBe(1)

    const notRun = seed()
    await fixture.publish(notRun.operation_id, { ...notRun, execution: 'not_executed' })
    await expect(lookup(notRun.operation_id)).resolves.toMatchObject({ operation_id: notRun.operation_id, execution: 'not_executed' })
    expect(count(notRun.operation_id)).toBe(1)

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

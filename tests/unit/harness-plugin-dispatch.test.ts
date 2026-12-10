import Database from 'better-sqlite3'
import { expect, it, vi } from 'vitest'
import { PluginCalls, type CallSource } from '../../src/runtime/plugins/calls'
import type { PluginControl } from '../../src/runtime/plugins/control'
import type { PluginDirectory } from '../../src/runtime/plugins/directory'
import type { PluginExecution, PluginProcesses } from '../../src/runtime/plugins/process'
import { upgradeCandidate } from '../../src/runtime/schema-upgrade'
import coreSql from '../../src/shared/contracts/001-core.sql?raw'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { resolve, promise }
}
function fixture() {
  const db = new Database(':memory:')
  db.exec(coreSql); upgradeCandidate(db, null)
  for (const task of ['a', 'b']) {
    db.prepare("INSERT INTO tasks(id,title,state,revision) VALUES (?,?,'active',1)").run(task, task)
    db.prepare("INSERT INTO requests VALUES (?,?,'started','{}','{}','now')").run(`q:${task}`, task)
    db.prepare("INSERT INTO records VALUES (?,?,1,'message.user','{}','now')").run(`r:${task}`, task)
    db.prepare("INSERT INTO harness_runs VALUES (?,?,?,?,?,'harness',?,1,'learning',2,'running',NULL,1)")
      .run(`h:${task}`, task, `q:${task}`, `r:${task}`, `key:${task}`, task)
  }
  const directory = { capability: async (_task: string, id: string) => ({ digest: id.split('/')[0], capability: { id, effect: id.endsWith('/read') ? 'read' : 'task-write', errors: [] } }), validateArguments: async () => {} }
  const control = { get: (digest: string) => ({ manifest: { access_level: digest.startsWith('shared') ? 'global' : 'task', version: '1.0.0' } }), available: () => true }
  const sent = vi.fn()
  const execute = vi.fn(async (_copy: unknown, task: string, call: PluginExecution) => {
    call.beforeDispatch?.(); call.dispatch('sent'); sent(task, call.capability, call.call_id)
    return call.settle?.({ value: task })
  })
  const open = () => new PluginCalls(db, 'epoch', control as unknown as PluginControl, directory as unknown as PluginDirectory, { execute } as unknown as PluginProcesses, () => {}, () => {})
  let sequence = 0
  const source = (task: string, canInspect?: CallSource['canInspect']): CallSource => ({ run_id: null, chain: [], signal: new AbortController().signal,
    harness: { run_id: `h:${task}`, request_id: `q:${task}`, operation_key: `operation:${++sequence}`, work_id: `w:${task}` }, valid() {}, async approve() {}, checkApproval() {}, canInspect })
  return { db, open, execute, sent, source }
}

it('claims a shared write atomically and leaves reads and independent targets available', async () => {
  const s = fixture(), calls = s.open(), entered = deferred(), release = deferred(), inTransport = deferred(), firstOnly = deferred()
  let original = '', count = 0
  s.execute.mockImplementation(async (_copy, task, call) => {
    if (call.capability === 'shared/write') {
      if (++count === 2) entered.resolve()
      await entered.promise
      if (task === 'b') await firstOnly.promise
    }
    call.beforeDispatch?.(); call.dispatch('sent'); s.sent(task, call.capability, call.call_id)
    if (call.capability === 'shared/write' && task === 'a') { inTransport.resolve(); firstOnly.resolve(); await release.promise; throw Error('receipt lost') }
    return call.settle?.({ value: task })
  })
  try {
    const first = calls.call('a', 'shared/write', {}, [], s.source('a'), id => { original = id })
    const second = calls.call('b', 'shared/write', {}, [], s.source('b'))
    await inTransport.promise
    expect(await second).toMatchObject({ execution: 'not_executed', error: { code: 'PLUGIN_OPERATION_PENDING', details: {} } })
    expect(s.sent.mock.calls.filter(([, cap]) => cap === 'shared/write')).toEqual([['a', 'shared/write', original]])
    const peers = await Promise.all([calls.call('a', 'shared/read', {}, [], s.source('a')),
      calls.call('a', 'local/write', {}, [], s.source('a')), calls.call('b', 'local/write', {}, [], s.source('b'))])
    expect(peers.map(result => (result as { execution: string }).execution)).toEqual(['success', 'success', 'success'])
    release.resolve()
    expect(await first).toMatchObject({ execution: 'unknown', operation_id: original })
    await expect(calls.call('a', 'shared/write', {}, [], s.source('a', id => id === original))).rejects.toMatchObject({ code: 'PLUGIN_OPERATION_PENDING', details: {
      operation_id: original, scope: 'shared plugin instance', query_tool: 'plugin_status',
    } })
    await expect(calls.call('b', 'shared/write', {}, [], s.source('b'))).rejects.toMatchObject({ details: {} })
    expect(s.sent).toHaveBeenCalledTimes(4)
    console.info('concurrent plugins', JSON.stringify({ original, shared_write_dispatches: 1, independent_dispatches: s.sent.mock.calls.slice(1).map(([task, capability, id]) => ({ task, capability, id })), successful_results: peers.length }))
  } finally { release.resolve(); calls.close(); await calls.drain(); s.db.close() }
})

it('keeps the original outcome unknown after restart until trusted evidence settles it', async () => {
  const s = fixture(), firstHost = s.open(), claimed = deferred(), transport = deferred()
  let id = ''
  s.execute.mockImplementationOnce(async (_copy, task, call) => {
    call.beforeDispatch?.(); call.dispatch('sent'); s.sent(task, call.capability, call.call_id)
    claimed.resolve(); await transport.promise; throw Error('host disconnected')
  })
  const interrupted = firstHost.call('a', 'shared/write', {}, [], s.source('a'), operation => { id = operation })
  const ended = interrupted.catch(error => error)
  try {
    await claimed.promise
    firstHost.close(); transport.resolve(); await ended; await firstHost.drain()
    // The host's startup transition settles the executable state, not the business effect.
    s.db.prepare("UPDATE calls SET state='ended',execution='unknown',commit_valid=0 WHERE id=? AND dispatch='sent'").run(id)
    const reopened = s.open()
    try {
      const query = () => reopened.status(id)
      expect(query()).toMatchObject({ call_id: id, dispatch: 'sent', execution: 'unknown' })
      expect(query()).toMatchObject({ call_id: id, execution: 'unknown' })
      const evidence = { operationId: id, task: 'a', packageDigest: 'shared', capability: 'shared/write', execution: 'success', data: { original: 'trusted result' } } as const
      expect(() => reopened.confirmOriginal({ ...evidence, task: 'b' })).toThrow(expect.objectContaining({ code: 'PLUGIN_CALL_UNAVAILABLE' }))
      expect(s.sent).toHaveBeenCalledTimes(1)
      expect(reopened.confirmOriginal(evidence)).toMatchObject({ operation_id: id, execution: 'success', data: evidence.data })
      expect(reopened.confirmOriginal(evidence)).toEqual((query() as { result: unknown }).result)
      expect(s.sent).toHaveBeenCalledTimes(1)
      expect(await reopened.call('b', 'shared/write', {}, [], s.source('b'))).toMatchObject({ execution: 'success' })
      expect(s.sent).toHaveBeenCalledTimes(2)
    } finally { reopened.close(); await reopened.drain() }
  } finally { transport.resolve(); firstHost.close(); await firstHost.drain(); s.db.close() }
})

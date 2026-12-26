import Database from 'better-sqlite3'
import { expect, it, vi } from 'vitest'
import { PluginCalls, type CallSource } from '../../src/runtime/plugins/calls'
import type { PluginControl } from '../../src/runtime/plugins/control'
import type { PluginDirectory } from '../../src/runtime/plugins/directory'
import type { PluginExecution, PluginProcesses } from '../../src/runtime/plugins/process'
import { upgradeCandidate } from '../../src/runtime/storage/schema-upgrade'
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
  const control = { get: (digest: string) => ({ manifest: { access_level: digest.endsWith('shared') ? 'global' : 'task', version: '1.0.0' } }), available: () => true }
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

it.each(['harness', 'independent'] as const)('claims a shared %s write against the other entry point and leaves unrelated calls available', async firstOwner => {
  const s = fixture(), calls = s.open(), entered = deferred(), release = deferred(), inTransport = deferred(), firstOnly = deferred()
  const write = 'plugin:shared/write'
  const source = (task: string, independent: boolean) => {
    const source = s.source(task)
    if (independent) delete source.harness
    return source
  }
  let original = '', count = 0
  s.execute.mockImplementation(async (_copy, task, call) => {
    if (call.capability === write) {
      if (++count === 2) entered.resolve()
      await entered.promise
      if (task === 'b') await firstOnly.promise
    }
    call.beforeDispatch?.(); call.dispatch('sent'); s.sent(task, call.capability, call.call_id)
    if (call.capability === write && task === 'a') { inTransport.resolve(); firstOnly.resolve(); await release.promise; throw Error('receipt lost') }
    return call.settle?.({ value: task })
  })
  try {
    const first = calls.call('a', write, {}, [], source('a', firstOwner === 'independent'), id => { original = id })
    const second = calls.call('b', write, {}, [], source('b', firstOwner === 'harness'))
    await inTransport.promise
    expect(await second).toMatchObject({ execution: 'not_executed', error: { code: 'PLUGIN_OPERATION_PENDING', details: {} } })
    expect(s.sent.mock.calls.filter(([, cap]) => cap === write)).toEqual([['a', write, original]])
    const peers = await Promise.all([calls.call('a', 'plugin:shared/read', {}, [], s.source('a')),
      calls.call('a', 'local/write', {}, [], s.source('a')), calls.call('b', 'local/write', {}, [], s.source('b'))])
    expect(peers.map(result => (result as { execution: string }).execution)).toEqual(['success', 'success', 'success'])
    release.resolve()
    expect(await first).toMatchObject({ execution: 'unknown', operation_id: original })
    await expect(calls.call('a', write, {}, [], s.source('a', id => firstOwner === 'harness' && id === original))).rejects.toMatchObject({ code: 'PLUGIN_OPERATION_PENDING', details: firstOwner === 'harness' ? {
      operation_id: original, scope: 'shared plugin instance', query_tool: 'plugin_status',
    } : {} })
    await expect(calls.call('b', write, {}, [], source('b', firstOwner === 'harness'))).rejects.toMatchObject({ details: {} })
    expect(s.sent).toHaveBeenCalledTimes(4)
    console.info('concurrent plugins', JSON.stringify({ original, shared_write_dispatches: 1, independent_dispatches: s.sent.mock.calls.slice(1).map(([task, capability, id]) => ({ task, capability, id })), successful_results: peers.length }))
  } finally { release.resolve(); calls.close(); await calls.drain(); s.db.close() }
})

it.each(['harness', 'independent'] as const)('keeps a %s write unknown after restart until trusted evidence settles it', async owner => {
  const s = fixture(), firstHost = s.open(), claimed = deferred(), transport = deferred()
  const write = 'plugin:shared/write', source = s.source('a')
  if (owner === 'independent') delete source.harness
  let id = ''
  s.execute.mockImplementationOnce(async (_copy, task, call) => {
    call.beforeDispatch?.(); s.sent(task, call.capability, call.call_id)
    claimed.resolve(); await transport.promise; throw Error('host disconnected')
  })
  const interrupted = firstHost.call('a', write, {}, [], source, operation => { id = operation })
  const ended = interrupted.catch(error => error)
  try {
    await claimed.promise
    firstHost.close(); transport.resolve(); await ended; await firstHost.drain()
    // The host's startup transition settles the executable state, not the business effect.
    expect(s.db.prepare("SELECT dispatch,json_extract(limits_json,'$.dispatch_claim') claim FROM calls WHERE id=?").get(id)).toEqual({ dispatch: 'not_sent', claim: 1 })
    s.db.prepare("UPDATE calls SET state='ended',execution='unknown',commit_valid=0 WHERE id=?").run(id)
    const reopened = s.open()
    try {
      const query = () => reopened.status(id)
      expect(query()).toMatchObject({ call_id: id, dispatch: 'not_sent', execution: 'unknown' })
      expect(reopened.original('a', id)).toMatchObject({ id, execution: 'unknown', may_have_dispatched: 1 })
      expect(reopened.original('b', id)).toBeUndefined()
      await expect(reopened.call('b', write, {}, [], s.source('b'))).rejects.toMatchObject({ code: 'PLUGIN_OPERATION_PENDING' })
      const evidence = { operationId: id, task: 'a', packageDigest: 'plugin:shared', capability: write, execution: 'success', data: { original: 'trusted result' } } as const
      expect(() => reopened.confirmOriginal({ ...evidence, task: 'b' })).toThrow(expect.objectContaining({ code: 'PLUGIN_CALL_UNAVAILABLE' }))
      expect(s.sent).toHaveBeenCalledTimes(1)
      expect(reopened.confirmOriginal(evidence)).toMatchObject({ operation_id: id, execution: 'success', data: evidence.data })
      expect(reopened.confirmOriginal(evidence)).toEqual((query() as { result: unknown }).result)
      expect(s.sent).toHaveBeenCalledTimes(1)
      expect(await reopened.call('b', write, {}, [], s.source('b'))).toMatchObject({ execution: 'success' })
      expect(s.sent).toHaveBeenCalledTimes(2)
    } finally { reopened.close(); await reopened.drain() }
  } finally { transport.resolve(); firstHost.close(); await firstHost.drain(); s.db.close() }
})

it.each(['independent', 'nested'] as const)('reconciles a sent %s write after the caller stops waiting', async owner => {
  const s = fixture(), calls = s.open(), sent = deferred(), controller = new AbortController()
  const write = 'plugin:shared/write', read = 'plugin:shared/read', source = s.source('a')
  delete source.harness
  source.signal = controller.signal
  if (owner === 'nested') {
    source.parent_call_id = 'parent'
    s.db.prepare(`INSERT INTO calls(id,task_id,capability_id,state,dispatch,delivery,input_json,limits_json,commit_valid,created_at)
      VALUES ('parent','a','plugin:parent/read','executing','sent','pending','{}','{}',1,'now')`).run()
  }
  let original = ''
  s.execute.mockImplementationOnce(async (_copy, task, call) => {
    call.beforeDispatch?.(); call.dispatch('sent'); s.sent(task, call.capability, call.call_id)
    await new Promise<void>(resolve => { call.signal.addEventListener('abort', () => resolve(), { once: true }); sent.resolve() })
    throw Error('transport stopped before a reply arrived')
  })
  const first = calls.call('a', write, {}, [], source, id => { original = id })
  try {
    await sent.promise
    controller.abort()
    expect(await first).toMatchObject({ execution: 'unknown', operation_id: original, dispatch: 'sent' })
    expect(calls.original('a', original)).toMatchObject({ execution: 'unknown', may_have_dispatched: 1 })
    await expect(calls.call('b', write, {}, [], s.source('b'))).rejects.toMatchObject({ code: 'PLUGIN_OPERATION_PENDING' })
    expect(await calls.call('b', read, {}, [], s.source('b'))).toMatchObject({ execution: 'success' })
    expect(s.sent.mock.calls.filter(([, capability]) => capability === write)).toEqual([['a', write, original]])
    expect(calls.confirmOriginal({ operationId: original, task: 'a', packageDigest: 'plugin:shared', capability: write,
      execution: 'success', data: { original: true } })).toMatchObject({ execution: 'success', operation_id: original })
    expect(await calls.call('b', write, {}, [], s.source('b'))).toMatchObject({ execution: 'success' })
  } finally { controller.abort(); calls.close(); await calls.drain(); s.db.close() }
})

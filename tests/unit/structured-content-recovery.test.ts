import { fork } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { ContractError } from '../../src/shared/validation'
import { ContentService } from '../../src/runtime/harness/content-service'
import { recordSnapshot, storedRecord } from '../helpers/structured-record'
import type { ContentConfirmation } from '../../src/runtime/harness/structured-content'

it.each(['registered', 'committed', 'waiting'])('recovers the original operation and receipt after SIGKILL at %s', async point => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-restart-')), path = join(dir, 'test.sqlite')
  const require = createRequire(import.meta.url)
  const jiti = createRequire(require.resolve('vite/package.json')).resolve('jiti/package.json')
  const start = (stage: string) => fork(join(dirname(jiti), 'lib/jiti-cli.mjs'), [resolve('tests/helpers/structured-record-crash.ts'), path, stage], { execArgv: [] })
  const run = async (stage: string, kill = false) => {
    const worker = start(stage)
    try {
      const exit = once(worker, 'exit')
      const [message] = await Promise.race([once(worker, 'message'), exit.then(value => { throw new Error(`Worker exited without a message: ${value}`) })])
      if (kill) worker.kill('SIGKILL')
      expect(await exit).toEqual(kill ? [null, 'SIGKILL'] : [0, null])
      return message
    } finally { if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL') }
  }
  try {
    const interrupted = await run(point, true)
    expect(interrupted).toMatchObject({ point })
    const recovered = await run('reconnect')
    expect(recovered).toMatchObject({ before: { confirmed: point === 'committed' }, outcome: { state: 'committed', document: { version: '2' } }, body: { first: 'after', second: 'kept' }, versions: 2, decisions: 1, receipts: 1 })
    expect(recovered.status).toEqual(recovered.outcome)
    expect(recovered.outcome.operationId).toBe(interrupted.operationId)
    expect(await run('repeat')).toMatchObject({ before: { confirmed: true, result: recovered.outcome }, outcome: recovered.outcome, status: recovered.outcome, versions: 2, decisions: 1, receipts: 1 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
}, 15_000)

it('keeps uncertainty scoped and checks the original key without re-dispatching the effect', async () => {
  const db = new Database(':memory:')
  try {
    let proof: ContentConfirmation = 'unknown', dispatches = 0
    const record = storedRecord(db, { committed(intent) { if (intent.submission.edits[0]?.type === 'replace' && intent.submission.edits[0].body === 'uncertain') {
      dispatches++; throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'Lost the original outcome')
    } } }), confirmed: string[] = []
    const adapter = { ...record.adapter, confirm(input: { operationId: string }) { confirmed.push(input.operationId); return proof } }
    const service = new ContentService(db, [adapter]), snapshot = recordSnapshot()
    service.index.install(snapshot, null); record.seed(snapshot, { first: 'first', second: 'second' })
    const owner = { taskId: 'task', principal: 'owner', valid() {}, allows: () => true }
    const attempt = (blockId: string, body: string, principal: string, key: string) => {
      const authority = { ...owner, principal }, read = service.read(authority, { documentId: 'notes', blockId })
      const input = { documentId: 'notes', version: read.source.version, readRefs: [read.readRef!], edits: [{ type: 'replace' as const, blockId, body }] }
      return { input, invoke: () => service.submit(authority, input, { operationKey: key, signal: new AbortController().signal, valid() {} }) }
    }
    const original = attempt('first', 'uncertain', 'owner', 'original'), result = await original.invoke()
    expect(result).toMatchObject({ state: 'unknown', code: 'HARNESS_OPERATION_UNKNOWN', message: expect.stringContaining('content_status') })
    const reopened = new ContentService(db, [adapter])
    expect(reopened.status(owner, result.operationId)).toEqual(result)
    expect(() => reopened.assertWholeDocumentAvailable('task', 'notes')).toThrow(expect.objectContaining({ code: 'CONTENT_OPERATION_PENDING' }))
    expect(() => reopened.checkHostEdits(snapshot, [{ type: 'replace', blockId: 'first', body: 'legacy conflict' }], ['first'])).toThrow(expect.objectContaining({ code: 'CONTENT_OPERATION_PENDING' }))
    expect(() => reopened.checkHostEdits(snapshot, [{ type: 'replace', blockId: 'second', body: 'legacy independent' }], ['second'])).not.toThrow()
    expect(reopened.reconcileKey(owner, 'original')).toEqual({ confirmed: true, result })
    expect(await original.invoke()).toEqual(result)
    expect(dispatches).toBe(1)
    expect(await attempt('first', 'conflicting', 'other', 'blocked').invoke()).toMatchObject({ state: 'not_applied', code: 'CONTENT_OPERATION_PENDING' })
    expect(await attempt('second', 'independent', 'other', 'second').invoke()).toMatchObject({ state: 'committed' })
    proof = 'not_applied'
    expect(reopened.status(owner, result.operationId)).toMatchObject({ state: 'not_applied', code: 'CONTENT_NOT_APPLIED', operationId: result.operationId })
    expect(() => reopened.assertWholeDocumentAvailable('task', 'notes')).not.toThrow()
    expect(await attempt('first', 'confirmed', 'other', 'fresh').invoke()).toMatchObject({ state: 'committed' })
    expect(new Set(confirmed)).toEqual(new Set([result.operationId]))
    expect(record.readBody(service.index.get(snapshot)!)).toEqual({ first: 'confirmed', second: 'independent' })
  } finally { db.close() }
})

it.each(['applied', 'not applied', 'unknown'] as const)('recovers persistent cross-system proof: %s', async outcome => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-remote-proof-')), path = join(dir, 'local.sqlite'), remotePath = join(dir, 'remote.sqlite')
  let db = new Database(path), remote = new Database(remotePath), allowed = true
  const owner = { taskId: 'task', principal: 'original', valid() {}, allows: () => allowed }
  const original = recordSnapshot()
  const open = () => {
    const record = storedRecord(db)
    remote.exec('CREATE TABLE IF NOT EXISTS effects (operation TEXT PRIMARY KEY, applied INTEGER NOT NULL, body TEXT)')
    const service = new ContentService(db, [{ ...record.adapter,
      async publish(intent, callbacks) {
        const edit = intent.submission.edits[0]
        if (edit?.type !== 'replace') throw new Error('Unexpected edit')
        db.transaction(callbacks.committing).immediate()
        if (edit.blockId === 'second') {
          db.transaction(() => callbacks.committed(record.adapter.commit!(intent, null))).immediate()
          return
        }
        remote.prepare('INSERT INTO effects VALUES (?,?,?)').run(intent.operationId, Number(outcome === 'applied'), edit.body)
        throw new Error('Response lost after dispatch')
      },
      confirm({ operationId, current }) {
        const effect = remote.prepare('SELECT applied,body FROM effects WHERE operation=?').get(operationId) as { applied: number; body: string } | undefined
        if (!effect || outcome === 'unknown') return 'unknown'
        if (!effect.applied) return 'not_applied'
        const version = String(Number(current.version) + 1)
        const snapshot = { ...current, version, blocks: current.blocks.map(block => block.id === 'first' ? { ...block, revision: block.revision + 1 } : block) }
        // This adapter's reader fetches remote data by the confirmed snapshot.
        return { version, businessRef: operationId, snapshot }
      },
      read(snapshot, block) {
        if (block.id === 'first' && block.revision > 1) return { format: 'text/plain', body: String(remote.prepare('SELECT body FROM effects WHERE applied=1').pluck().get()) }
        return record.adapter.read(snapshot, block)
      },
    }])
    return { service, record }
  }
  const input = (service: ContentService, authority: typeof owner, blockId: string, body: string) => {
    const read = service.read(authority, { documentId: original.documentId, blockId })
    return { documentId: original.documentId, version: read.source.version, readRefs: [read.readRef!], edits: [{ type: 'replace' as const, blockId, body }] }
  }
  const run = (operationKey: string) => ({ operationKey, signal: new AbortController().signal, valid() {} })
  try {
    const { service, record } = open()
    record.seed(original, { first: 'before', second: 'before' }); service.index.install(original, null)
    const submitted = input(service, owner, 'first', 'remote change'), result = await service.submit(owner, submitted, run('original key'))
    expect(result.state).toBe('unknown')
    db.close(); remote.close(); db = new Database(path); remote = new Database(remotePath)
    const reopened = open().service, sibling = { ...owner, principal: 'sibling' }
    allowed = false
    expect(() => reopened.status(owner, result.operationId)).toThrow(expect.objectContaining({ code: 'CONTENT_ACCESS_DENIED' }))
    expect(db.prepare('SELECT state FROM harness_content_operations WHERE id=?').pluck().get(result.operationId)).toBe('unknown')
    allowed = true
    const proof = reopened.status(owner, result.operationId)
    expect(proof).toMatchObject({ operationId: result.operationId, state: outcome === 'applied' ? 'committed' : outcome === 'not applied' ? 'not_applied' : 'unknown' })
    expect(await reopened.submit(owner, submitted, run('original key'))).toEqual(proof)
    expect(remote.prepare('SELECT COUNT(*) FROM effects').pluck().get()).toBe(1)
    if (outcome === 'applied') expect(reopened.read(owner, { documentId: 'notes', blockId: 'first' }).body).toBe('remote change')
    if (outcome === 'unknown') {
      expect(() => reopened.assertWholeDocumentAvailable('task', 'notes')).toThrow(expect.objectContaining({ code: 'CONTENT_OPERATION_PENDING' }))
      const current = input(reopened, sibling, 'second', 'independent change')
      expect(await reopened.submit(sibling, current, run('independent'))).toMatchObject({ state: 'committed' })
    }
  } finally { db.close(); remote.close(); rmSync(dir, { recursive: true, force: true }) }
})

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

it.each(['registered', 'committed'])('recovers the original operation and receipt after SIGKILL at %s', async point => {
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
    if (point === 'committed') expect(recovered.outcome.operationId).toBe(interrupted.operationId)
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

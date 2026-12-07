import Database from 'better-sqlite3'
import { ContentService } from '../../src/runtime/harness/content-service'
import { recordSnapshot, storedRecord } from './structured-record'

const [path, stopAt] = process.argv.slice(2), db = new Database(path!)
const authority = { taskId: 'task', principal: 'original work', valid() {}, allows: () => true }
const key = '1:0', address = { taskId: 'task', documentId: 'notes' }
db.exec('CREATE TABLE IF NOT EXISTS fixture_request (input TEXT); CREATE TABLE IF NOT EXISTS fixture_decision (operation_id TEXT PRIMARY KEY)')
const hold = () => new Promise<void>(() => {})
const record = storedRecord(db, { async prepare(intent) {
  db.prepare('INSERT OR IGNORE INTO fixture_decision VALUES (?)').run(intent.operationId)
  if (stopAt === 'registered') { process.send!({ point: 'registered', operationId: intent.operationId }); await hold() }
  if (stopAt === 'waiting') await intent.wait!('original answer', async () => { process.send!({ point: 'waiting', operationId: intent.operationId }); await hold() })
} })
const service = new ContentService(db, [record.adapter])
async function run() {
  if (!service.index.get(address)) {
    const current = recordSnapshot()
    record.seed(current, { first: 'before', second: 'kept' }); service.index.install(current, null)
    const read = service.read(authority, { documentId: 'notes', blockId: 'first' })
    db.prepare('INSERT INTO fixture_request VALUES (?)').run(JSON.stringify({ documentId: 'notes', version: '1', readRefs: [read.readRef], edits: [{ type: 'replace', blockId: 'first', body: 'after' }] }))
  }
  const input = JSON.parse((db.prepare('SELECT input FROM fixture_request').get() as { input: string }).input)
  const before = service.reconcileKey(authority, key)
  const outcome = await service.submit(authority, input, { operationKey: key, signal: new AbortController().signal, valid() {} })
  if (stopAt === 'committed') { process.send!({ point: 'committed', operationId: outcome.operationId }); await hold() }
  process.send!({ before, outcome, status: service.status(authority, outcome.operationId), body: record.readBody(service.index.get(address)!),
    versions: db.prepare('SELECT COUNT(*) AS count FROM test_content_notes').pluck().get(), decisions: db.prepare('SELECT COUNT(*) AS count FROM fixture_decision').pluck().get(),
    receipts: db.prepare("SELECT COUNT(*) AS count FROM harness_content_operations WHERE state='committed'").pluck().get() }, () => { db.close(); process.disconnect() })
}
const timer = setInterval(() => {}, 10_000)
void run().finally(() => clearInterval(timer))

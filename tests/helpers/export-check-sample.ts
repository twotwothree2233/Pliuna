import { currentPageFixture } from './harness-page-fixture'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Bundle } from '../../src/shared/contracts.generated'

export async function exportCheckSample() {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-async-export-sample-'))
  const { store, task, publish } = currentPageFixture(root, 'Async export acceptance synthetic'), views: string[] = []
  const bundle: Bundle = { profile: 'managed-v1', html: '<section id="lesson"><h2>LONG_TABLE</h2><table>' + Array.from({ length: 1800 }, (_, i) => `<tr><td>ROW-${i}</td><td>${i}</td></tr>`).join('') + '</table><label for="draft">Saved draft</label><input id="draft"><button id="send">Submit</button></section>', css: 'table{border-collapse:collapse}td{padding:4px}', state: { schema: { type: 'object', properties: { draft: { type: 'string' } }, required: ['draft'], additionalProperties: false }, initial: { draft: '' }, compatibility_version: 'async-1' }, forms: [{ id: 'form', fields: ['/draft'] }], behaviors: [{ type: 'input', element_id: 'draft', field: '/draft', control: 'text' }, { type: 'submit', element_id: 'send', form_id: 'form' }], references: [], export: [{ id: 'lesson', category: 'learning', source: { type: 'element', element_id: 'lesson' } }] }
  try {
    for (let i = 0; i < 10; i++) views.push(...await publish(Array.from({ length: 5 }, () => bundle)))
    return { root, task, views, bundle_bytes: Buffer.byteLength(JSON.stringify(bundle)) }
  } finally { await store.shutdown() }
}

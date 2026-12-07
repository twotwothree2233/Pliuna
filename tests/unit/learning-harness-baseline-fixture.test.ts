import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it, vi } from 'vitest'
import { saveExport } from '../../src/main/export-save'
import { runtimeFeatures } from '../../src/runtime/features'
import { RuntimeStore } from '../../src/runtime/store'
import { RuntimeStore as FrozenLegacyStore } from 'legacy-trellis-runtime'
import Database from 'better-sqlite3'
import type { Bundle, ModelRequestViewOp } from '../../src/shared/contracts.generated'
import { baselineCases, baselineRevision, practice, publication } from '../fixtures/learning-harness/baseline-cases'
import { ModelService } from '../../src/runtime/model/service'
import { ChatAdapter } from '../../src/runtime/model/adapter'
import { randomUUID } from 'node:crypto'

it.each(['baseline', 'frozen_old_application'] as const)('reopens a synthetic learning profile from %s', async fixture => {
  const retainedAt = process.env.PLIUNA_RETAIN_LEARNING_BASELINE_FIXTURE
  const root = mkdtempSync(join(retainedAt ? resolve(retainedAt) : tmpdir(), 'pliuna-learning-baseline-'))
  const directory = join(root, 'profile'), target = join(root, 'lesson.html')
  const adapter = new ChatAdapter()
  const model = 'compatibility-fixture'
  const open = (pilot = false) => {
    const models = new ModelService(adapter)
    models.configure({ type: 'model.configure', configuration: { id: model, base_url: 'https://example.invalid/v1', wire_model_id: 'synthetic', context_tokens: 20000, max_output_tokens: 2000, compatibility_profile: 'chat-max-tokens' }, api_key: 'isolated', confirm_memory_only: true })
    return new RuntimeStore(directory, models, runtimeFeatures({ PLIUNA_TEST_DATA: directory, PLIUNA_TEST_LEARNING_BASELINE: '1', ...(fixture === 'baseline' ? { PLIUNA_TEST_RUNNER: 'legacy' } : { PLIUNA_ALLOW_LEGACY_DATA_UPGRADE: '1' }),
      ...(pilot ? { PLIUNA_LEARNING_ENTRY: 'agent-authority' } : { PLIUNA_ENABLE_LEARNING_HARNESS: '0', PLIUNA_ENABLE_LEARNING_MATERIAL_WORKSPACE: '0' }) }))
  }
  let store = fixture === 'baseline' ? open() : new FrozenLegacyStore(directory), completed = false
  try {
    const task_id = store.create('Synthetic learning baseline').task.id
    const snapshot = () => store.snapshot(task_id)
    const call = <T = unknown>(type: string, fields: Record<string, unknown> = {}) => store.handle({ type, ...fields, task_id }) as T
    const source = publication.materials[0]
    const { items: [{ operation_id }] } = call<{ items: [{ operation_id: string }] }>('material.internal.register', { items: [{ display_name: source.name, source: 'text' }] })
    const body = Buffer.from(source.text)
    call('material.internal.begin', { operation_id, byte_length: body.length, media_type: 'text/plain; charset=utf-8' })
    call('material.internal.chunk', { operation_id, offset: 0, data: body.toString('base64') })
    const { resource: { id: resource_id } } = call<{ resource: { id: string } }>('material.internal.finish', { operation_id })

    const conversation = store.start(task_id, '保留历史对话样本', 'fixture', [])
    await vi.waitFor(() => expect(snapshot().runs.find(run => run.id === conversation)).toMatchObject({ state: 'completed' }))

    const run = store.start(task_id, practice.prompt, 'fixture', [])
    const publish = (operation: ModelRequestViewOp) => {
      const surface = snapshot().surface
      return store.modelTool(task_id, run, { type: 'write', input: { type: 'surface.update', surface_id: surface.id, expected_revision: surface.revision, operations: [operation] } })
    }
    const handout: Bundle = {
      profile: 'managed-v1', html: '<section id="lesson"><h2>BASELINE_HANDOUT</h2></section>', css: '',
      state: { schema: { type: 'object', properties: {}, additionalProperties: false }, initial: {}, compatibility_version: 'baseline-static-v1' },
      forms: [], behaviors: [], references: [{ name: 'source-note', target: { kind: 'resource', id: resource_id } }],
      export: [{ id: 'lesson', category: 'learning', source: { type: 'element', element_id: 'lesson' } }]
    }
    const exercise: Bundle = {
      profile: 'managed-v1', html: `<label for="response">${practice.question}</label><textarea id="response"></textarea><button type="button" id="submit">提交</button>`, css: '',
      state: { schema: { type: 'object', properties: { response: { type: 'string' } }, required: ['response'], additionalProperties: false }, initial: { response: '' }, compatibility_version: 'baseline-practice-v1' },
      forms: [{ id: practice.formId, fields: [practice.field] }],
      behaviors: [{ type: 'input', element_id: 'response', field: practice.field, control: 'textarea' }, { type: 'submit', element_id: 'submit', form_id: practice.formId }],
      references: [], export: []
    }
    const create = (client_ref: string, bundle: Bundle) => {
      const receipt = publish({ type: 'view.create', client_ref, slot_id: 'main', bundle: { type: 'inline', bundle } }) as { views: { client_ref: string; view_id: string }[] }
      expect(receipt).toMatchObject({ views: [{ client_ref, view_id: expect.any(String) }] })
      return receipt.views[0]!.view_id
    }
    const handoutId = create('handout', handout)
    create('exercise', exercise)
    const view = snapshot().views.find(view => view.bundle.forms.some(form => form.id === practice.formId))!
    const active = () => snapshot().views.find(item => item.id === view.id)!
    const key = () => ({ view_id: view.id, view_revision: active().revision, expected_state_revision: active().state_revision })
    const draft = (value: string) => call('draft.save', { ...key(), fields: [{ path: practice.field, value }] })
    draft(practice.submitted)
    call('answer.submit', { ...key(), form_id: practice.formId })
    const answer = snapshot().answers[0]!
    draft(practice.draft)
    call('run.cancel', { run_id: run })
    const job = call<{ id: string }>('export.prepare', { answer_ids: [], view_ids: [handoutId], expected_revision: snapshot().surface.revision })
    const exportRequest = <T = unknown>(action: string, fields: Record<string, unknown> = {}) => call<T>('export.internal.' + action, { operation_id: job.id, ...fields })
    expect(await saveExport(target, null, {
      begin: async temporary => exportRequest<{ html: string }>('begin', { target, temporary, partial: false }),
      created: async identity => exportRequest('created', { identity }),
      valid: async () => exportRequest('valid'), finish: async (phase, reason) => exportRequest('finish', { phase, reason })
    })).toMatchObject({ phase: 'saved' })
    if (fixture === 'baseline') call('material.delete', { resource_id, confirm: true })
    const { reservation: { token } } = store.handle({ type: 'maintenance.begin' }) as { reservation: { token: string } }
    const { active: point } = await store.handle({ type: 'maintenance.create', token, inputs_saved: true, replace_id: null }) as { active: { id: string; database_sha256: string; schema_version: number } }

    const historyIds = () => call<{ items: { id: string }[] }>('task.query', { query: { type: 'list', input: { kind: 'view_history' } } }).items.map(entry => entry.id).sort()
    const beforeHistory = historyIds(), oldConversation = snapshot().records.find(record => record.kind === 'message.assistant')!.id
    store.close()
    if (fixture === 'frozen_old_application') {
      const exec = Database.prototype.exec
      const fault = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
        if (this.name.endsWith('-target.sqlite') && sql.includes('CREATE TABLE IF NOT EXISTS learning_feedback_receipts')) throw Error('fixture interrupted execution schema')
        return exec.call(this, sql)
      })
      try { expect(() => open(true)).toThrow(expect.objectContaining({ code: 'SCHEMA_UPGRADE_FAILED' })) }
      finally { fault.mockRestore() }
      const old = new Database(join(directory, 'trellis.sqlite'), { readonly: true, fileMustExist: true })
      try {
        expect(old.prepare('SELECT version FROM schema_version').pluck().get()).toBe(1)
        expect(old.prepare("SELECT name FROM sqlite_master WHERE name='harness_runs'").get()).toBeUndefined()
      } finally { old.close() }
    }
    store = open(true)
    expect(store.handle({ type: 'model.list' })).toMatchObject({ features: { learning_harness: true } })
    expect(historyIds()).toEqual(beforeHistory)
    expect(call<{ items: { id: string }[] }>('host.messages.page').items.some(record => record.id === oldConversation)).toBe(true)
    expect(snapshot().records).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'answer.submitted' })]))
    expect(snapshot().runs.some(item => item.id === conversation)).toBe(false)
    expect(active().draft).toEqual({ response: practice.draft })
    expect(snapshot().answers).toMatchObject([{ id: answer.id, value: { response: practice.submitted } }])
    expect(call('material.list')).toMatchObject({ items: [{ ...(fixture === 'baseline' ? { removed: true } : {}), resource: { id: resource_id } }] })
    expect(await call('material.read', { resource_id })).toMatchObject({ text: source.text })
    const history = (kind: string) => call<{ items: { id: string }[] }>('task.query', { query: { type: 'list', input: { kind } } }).items
    expect(history('view_history').length).toBeGreaterThanOrEqual(2)
    expect(call('export.status', { operation_id: job.id })).toMatchObject({ phase: 'saved', pinned: false })
    expect(readFileSync(target, 'utf8')).toContain('BASELINE_HANDOUT')
    expect(readFileSync(target, 'utf8')).not.toContain(practice.submitted)
    expect(store.handle({ type: 'maintenance.status' })).toMatchObject({ active: { id: point.id } })
    if (fixture === 'frozen_old_application') {
      expect(point.schema_version).toBe(1)
      draft('after migration draft')
      expect(active().draft).toEqual({ response: 'after migration draft' })
      const newExercise = { ...exercise, html: `<article id="original">${exercise.html.replace(practice.question, '新版练习问题')}</article>`, export: [{ id: 'question', category: 'learning' as const, source: { type: 'element' as const, element_id: 'original' } }] }
      const complete = vi.spyOn(adapter, 'complete').mockResolvedValueOnce({ text: '', calls: [{ id: 'compat-read', type: 'function', function: { name: 'read_request_material', arguments: JSON.stringify({ resource_id }) } }], finish: 'tool_calls', usage: { prompt_tokens: 50, completion_tokens: 15 } })
        .mockResolvedValueOnce({ text: '', calls: [{ id: 'compat-new-exercise', type: 'function', function: { name: 'publish_learning_pages', arguments: JSON.stringify({ pages: [{ slot: 'page/a', bundle: newExercise, source_keys: ['S1.1'] }] }) } }], finish: 'tool_calls', usage: { prompt_tokens: 100, completion_tokens: 300 } })
        .mockResolvedValueOnce({ text: '', calls: [], finish: 'stop', usage: { prompt_tokens: 120, completion_tokens: 10 } })
      const { request_id } = call<{ request_id: string }>('request.submit', { request_key: randomUUID(), text: practice.prompt, model_config_id: model, resource_ids: [], import_ids: [] })
      await vi.waitFor(() => expect(call('request.status', { request_id }), JSON.stringify(complete.mock.calls[2]?.[2].filter(message => message.role === 'tool'))).toMatchObject({ engine: 'harness', run_state: 'completed', run_reason: null }))
      const newView = snapshot().views.find(entry => entry.bundle.html.includes('新版练习问题'))!
      const newKey = { view_id: newView.id, view_revision: newView.revision, expected_state_revision: newView.state_revision }
      const newDraft = call<{ state_revision: number }>('draft.save', { ...newKey, fields: [{ path: practice.field, value: 'new formal answer' }] })
      const newAnswer = call<{ answer_id: string }>('answer.submit', { ...newKey, expected_state_revision: newDraft.state_revision, form_id: practice.formId })
      store.close(); store = open(true)
      expect(snapshot().answers.map(item => item.id)).toEqual([answer.id, newAnswer.answer_id])
      expect(snapshot().views.map(item => item.id)).toContain(newView.id)
      const after = call<{ html: string; id: string }>('export.prepare', { answer_ids: [newAnswer.answer_id], view_ids: [newView.id] })
      expect(after.html).toContain('new formal answer')
      call('export.cancel', { operation_id: after.id })
      const { reservation } = store.handle({ type: 'maintenance.begin' }) as { reservation: { token: string } }
      expect(await store.handle({ type: 'maintenance.restore', token: reservation.token, point_id: point.id, database_sha256: point.database_sha256,
        inputs_saved: true, confirm_replace_newer_data: true })).toMatchObject({ phase: 'idle', restore: { last: { phase: 'completed' } } })
      expect(historyIds()).toEqual(beforeHistory)
      expect(active().draft).toEqual({ response: practice.draft })
      expect(snapshot().answers).toMatchObject([{ id: answer.id, value: { response: practice.submitted } }])
      expect(call('export.status', { operation_id: job.id })).toMatchObject({ phase: 'saved', pinned: false })
    }
    writeFileSync(join(root, 'fixture.json'), JSON.stringify({ revision: baselineRevision, fixture, synthetic: true, task_id, resource_id, view_id: view.id, answer_id: answer.id, export_id: job.id, recovery_id: point.id, cases: baselineCases.map(test => test.id) }, null, 2), { mode: 0o600 })
    completed = true
    if (retainedAt) console.info(`Baseline fixture retained: ${root}`)
  } finally {
    store.close()
    if (!retainedAt || !completed) rmSync(root, { recursive: true, force: true })
  }
})

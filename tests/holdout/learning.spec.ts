import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { acceptanceCapacity } from '../helpers/acceptance-capacity'
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'
import type { FlowDetail } from '../../src/shared/execution-flow'
import type { LearningSource, RunActivity, RunUsageSummary, Snapshot, TaskMessagePage, TaskMessageText } from '../../src/shared/types'
import { holdoutRevisionV3, learningHoldoutV3 } from './learning-cases-v3'
import { developmentCases } from '../fixtures/learning-harness/prompt-development-cases'
import type { LearningEvaluationCase } from '../helpers/learning-evaluation-case'

const baseline = process.env.PLIUNA_HOLDOUT_BASELINE
const candidate = process.env.PLIUNA_HOLDOUT_CANDIDATE
const key = process.env.PLIUNA_REVIEW_GATEWAY_KEY
const guidance = process.env.PLIUNA_LEARNING_HOLDOUT === 'guidance'
const live = process.env.PLIUNA_LEARNING_HOLDOUT === '1' || guidance
const development = process.env.PLIUNA_LEARNING_HOLDOUT === 'development'
const devCase = development ? process.env.PLIUNA_HOLDOUT_DEV_CASE : undefined
const devRelay = development ? process.env.PLIUNA_HOLDOUT_DEV_RELAY : undefined
const guidanceCases = guidance ? JSON.parse(await readFile(new URL('./guidance/cases.json', import.meta.url), 'utf8')) as {
  id: string; material?: { name: string; text: string }; turns: string[]; anchors: string[]
}[] : []
if (devCase && !developmentCases.some(item => item.id === devCase)) throw Error('Unknown prompt development case')
if (devRelay && !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(devRelay)) throw Error('The development relay must use loopback')
const suite = development ? { revision: 'learning-development-v1', scenarios: developmentCases.filter(item => !devCase || item.id === devCase) }
  : guidance ? { revision: 'learning-guidance-holdout-v1', scenarios: guidanceCases.map((item): LearningEvaluationCase => ({
    id: item.id, anchors: item.anchors, materials: item.material ? [item.material] : [],
    turns: item.turns.map((text, i) => ({ text, ...(item.id === 'G01-Q01' && i === 0 ? { referencedMaterial: 0 } : {}) })),
  })) } : { revision: holdoutRevisionV3, scenarios: learningHoldoutV3 }
const model = process.env.PLIUNA_HOLDOUT_MODEL ?? 'gettokens/deepseek-v4.1-flash'
const base = devRelay ?? 'http://127.0.0.1:3425/v1'
const terminal = new Set(['completed', 'partial', 'blocked', 'failed', 'cancelled', 'interrupted'])
const observationMs = 110_000
const statusType = { engine: 'harness', request_id: '', run_id: '', run_state: '' } as { engine: string; request_id: string; run_id: string; run_state: string; run_reason?: string; missing_requirement_ids?: string[] }
const containsSvg = (node: DefaultTreeAdapterMap['node']): boolean =>
  ('tagName' in node && node.tagName === 'svg' && node.namespaceURI === 'http://www.w3.org/2000/svg') ||
  ('childNodes' in node && node.childNodes.some(containsSvg))
const pages = (snapshot: Snapshot) => snapshot.views.map(({ id, revision, bundle }) => ({ id, revision, html: bundle.html, forms: bundle.forms.length,
  formControls: bundle.forms.map(form => ({
    fields: [...new Map(bundle.behaviors.flatMap(item => (item.type === 'input' || item.type === 'toggle') && form.fields.includes(item.field)
      ? [[item.field, item.type === 'input' ? item.control : 'toggle'] as const] : [])).values()],
    submit: bundle.behaviors.some(item => item.type === 'submit' && item.form_id === form.id),
  })),
}))
const changed = (before: ReturnType<typeof pages>, after: ReturnType<typeof pages>) => {
  const versions = new Map(before.map(item => [item.id, item.revision]))
  return {
    added: after.filter(item => !versions.has(item.id)),
    edited: after.filter(item => versions.has(item.id) && versions.get(item.id) !== item.revision),
    removed: before.filter(item => !after.some(other => other.id === item.id)),
  }
}

// Two isolated builds of the same Harness. Development diagnostics and scored
// holdout cases have distinct revisions; do not retry individual scored cases.
test.describe.configure({ mode: 'parallel' })
for (const version of ['baseline', 'candidate'] as const) test(`${development ? 'development' : 'holdout'} ${version}`, async ({}, info) => {
  test.skip(!live && !development, 'Explicit opt-in for real inference')
  if (!baseline || !candidate || resolve(baseline) === resolve(candidate) || !key) throw Error('Set two distinct built app roots and PLIUNA_REVIEW_GATEWAY_KEY')
  const appRoot = resolve(version === 'baseline' ? baseline : candidate)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-holdout-'))
  const { configuration, group: capacityGroup, sources: capacitySources } = acceptanceCapacity()
  const cases: unknown[] = [], report = { revision: suite.revision, version, model, configuration, capacityGroup, capacitySources, cases }
  const save = () => writeFile(info.outputPath('result.json'), JSON.stringify(report, null, 2), { mode: 0o600 })
  let app: ElectronApplication | undefined
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => value !== undefined && !/^(?:PLIUNA|TRELLIS)_(?:TEST_|ENABLE_|WEB|HOLDOUT|REVIEW_GATEWAY_KEY)/u.test(name))) as Record<string, string>
    app = await electron.launch({ cwd: appRoot, executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: { ...env,
      ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root, PLIUNA_ENABLE_LEARNING_HARNESS: '1', PLIUNA_ENABLE_VIEW_REPLACEMENT: '1', PLIUNA_TEST_RUNNER: 'legacy',
    } })
    const desktop = await app.firstWindow()
    const call = async <T = unknown>(request: HostRequest): Promise<T> => {
      const result = await desktop.evaluate(sendTestRequest, request)
      if (!result.ok) throw Error(result.error.code)
      return result.data as T
    }
    await call({ type: 'model.configure', configuration: { id: 'learning-holdout', base_url: base, wire_model_id: model, ...report.configuration }, api_key: key, confirm_memory_only: true })
    await save()
    for (const scenario of suite.scenarios) {
      const turns: unknown[] = [], row: { id: string; turns: unknown[]; error?: string } = { id: scenario.id, turns }
      cases.push(row)
      try {
        const { task: { id: task_id } } = await call<{ task: { id: string } }>({ type: 'task.create', title: `Holdout ${scenario.id}` })
        const snapshot = () => call<Snapshot>({ type: 'task.snapshot', task_id })
        const materialIds: string[] = []
        for (const material of scenario.materials) {
          const { items: [{ operation_id }] } = await call<{ items: [{ operation_id: string }] }>({ type: 'material.text', task_id, display_name: material.name, text: material.text })
          const status = () => call<{ state: string; resource?: { id: string } }>({ type: 'material.status', task_id, operation_id })
          await expect.poll(async () => (await status()).state, { timeout: 20_000 }).toBe('success')
          materialIds.push((await status()).resource!.id)
        }
        for (const [index, turn] of scenario.turns.entries()) {
          const before = pages(await snapshot()), started = Date.now(), seen = new Set<string>()
          const interventions: { kind: string; allowed: boolean; operations: string[] }[] = []
          const accepted = await call<typeof statusType>({ type: 'request.submit', task_id, text: turn.text, model_config_id: 'learning-holdout',
            request_key: randomUUID(), import_ids: [], resource_ids: (turn.attachments ?? (index === 0 ? materialIds.map((_, i) => i) : [])).map(i => materialIds[i]!) })
          if (accepted.engine !== 'harness') throw Error('HOLDOUT_ENGINE_MISMATCH')
          const status = () => call<typeof statusType>({ type: 'request.status', task_id, request_id: accepted.request_id })
          let final = accepted, timedOut = false
          const permits = (ops: string[]) => ops.length > 0 && (turn.edit ? ops.every(op => op === 'view.replace') : (turn.newViews ?? 0) > 0 && ops.every(op => ['view.create', 'layout.set'].includes(op)))
          for (;;) {
            final = await status()
            if (terminal.has(final.run_state)) break
            if ((final as typeof final & { state?: string }).state === 'rejected') break
            if (Date.now() - started > observationMs) {
              timedOut = true
              break
            }
            const current = await snapshot()
            for (const pending of current.approvals.filter(item => !seen.has(item.id) && item.validity === 'valid' && item.decision === 'pending' && item.handling === 'awaiting_human')) {
              seen.add(pending.id)
              const operations = pending.summary?.operations ?? [], allowed = pending.run_id === final.run_id && permits(operations)
              interventions.push({ kind: 'approval', allowed, operations })
              await call({ type: 'approval.decide', task_id, approval_id: pending.id, decision: allowed ? 'approve' : 'deny' })
            }
            for (const pending of current.surface_updates.filter(item => !seen.has(item.action_id))) {
              seen.add(pending.action_id)
              const operations = (pending.request as { input?: { operations?: { type: string }[] } }).input?.operations?.map(op => op.type) ?? []
              const allowed = !pending.reset_requires_confirmation && permits(operations)
              interventions.push({ kind: 'surface', allowed, operations })
              await call({ type: 'surface.respond', task_id, action_id: pending.action_id, proceed: allowed, confirm_discard: false })
            }
            await delay(350)
          }
          const current = await snapshot(), after = pages(current), delta = changed(before, after)
          const replies = await Promise.all((await call<TaskMessagePage>({ type: 'host.messages.page', task_id })).items
            .filter(item => item.role === 'assistant' && item.request_id === accepted.request_id).map(async item => {
              let text = item.truncated ? '' : item.text, cursor: string | null = null
              if (item.truncated) do {
                const part: TaskMessageText = await call({ type: 'host.messages.read', task_id, message_id: item.id, ...(cursor ? { cursor } : {}) })
                text += part.text; cursor = part.next_cursor
              } while (cursor)
              const citations = await Promise.all((item.sources ?? []).map(({ key, label }) => call<LearningSource>({ type: 'host.learning.source', task_id, message_id: item.id, source_key: key }).catch(() => ({ label, unavailable: true }))))
              const event = current.records.find(record => record.id === item.id)
              const published = event?.payload.published_pages as { history_id: string; view_revision: number }[] | undefined
              return { text, citations, published }
            }))
          const flow = final.run_id ? await call<FlowDetail>({ type: 'host.execution.flow', task_id, mode: 'locate', target: { kind: 'run', id: final.run_id } }).catch(() => null) : null
          const usage = final.run_id && await call<RunUsageSummary>({ type: 'host.run.usage', task_id, run_id: final.run_id }).catch(() => null)
          const activity = final.run_id && await call<RunActivity>({ type: 'host.run.activity', task_id, run_id: final.run_id }).catch(() => null)
          const deliveries = flow?.delivery.items ?? []
          const receipts = deliveries.flatMap(item => item.confirmed && item.result?.kind === 'history' ? [item.result] : [])
          const summary = deliveries.find(item => item.id === 'summary')
          const expectations = {
            finished: !timedOut && final.run_state === 'completed' && !final.missing_requirement_ids?.length,
            pageCount: delta.added.length === (turn.newViews ?? 0) && delta.added.length === receipts.length && new Set(receipts.map(receipt => receipt.view_id)).size === receipts.length && delta.added.every(page => receipts.some(receipt => receipt.view_id === page.id)),
            exerciseCount: delta.added.filter(item => item.forms > 0).length === (turn.exercises ?? 0),
            svgForm: !turn.svgForm || delta.added.some(page => containsSvg(parseFragment(page.html)) && page.formControls.some(form =>
              form.submit && form.fields.length >= turn.svgForm!.minFields && (turn.svgForm!.controls ?? []).every(control => form.fields.includes(control)))),
            editCount: delta.edited.length === (turn.edit ? 1 : 0) && delta.removed.length === 0,
            reply: replies.length === 1 && !!replies[0]?.text.trim(),
            summaryReceipts: turn.summary ? !!summary?.required && summary.confirmed && summary.result?.kind === 'message' &&
              replies[0]?.published?.length === receipts.length && receipts.length > 0 && receipts.every(receipt => replies[0]?.published?.some(page => page.history_id === receipt.id && page.view_revision === receipt.version)) : !summary,
            sourceOpens: turn.referencedMaterial === undefined || replies.some(reply => reply.citations.some(source => 'text' in source && source.label === scenario.materials[turn.referencedMaterial!]?.name)),
            noUnexpectedWriteAttempt: interventions.every(item => item.allowed) && delta.added.length <= (turn.newViews ?? 0) && delta.edited.length <= (turn.edit ? 1 : 0) && delta.removed.length === 0,
          }
          turns.push({ state: final.run_state, reason: final.run_reason, timedOut, elapsedMs: Date.now() - started, expectations, interventions, usage: usage && {
            calls: usage.dispatched_requests, reported: usage.reported_requests, input: usage.input_tokens, output: usage.output_tokens, unknown: usage.dispatched_requests - usage.reported_requests,
          }, deliverySlots: deliveries.map(({ id, required, confirmed }) => ({ id, required, confirmed })),
          toolErrors: activity ? activity.items.filter(item => item.type === 'tool' && item.error).map(({ name, label, error }) => ({ name: label ?? name, error })) : null,
          replies, pages: [...delta.added, ...delta.edited].map(({ html, forms, formControls }) => ({ html, forms, formControls })), editBefore: turn.edit ? before.map(({ html }) => html) : undefined })
          await save()
        }
      } catch (error) { row.error = error instanceof Error ? error.message : String(error) }
      await save()
      console.log(`${suite.revision} ${version} ${scenario.id}: ${row.error ? 'collection error' : `${turns.length} turn(s) recorded`}`)
    }
    expect(cases).toHaveLength(suite.scenarios.length)
    expect(cases).not.toContainEqual(expect.objectContaining({ error: expect.any(String) }))
  } finally {
    if (app) await app.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})

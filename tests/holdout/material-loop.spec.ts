import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { acceptanceCapacity } from '../helpers/acceptance-capacity'
import { _electron as electron, expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { RunActivity, RunUsageSummary, Snapshot, TaskMessagePage, TaskMessageText } from '../../src/shared/types'
import type { LearningFragment, LearningMaterialPage, MaterialQuestion } from '../../src/shared/learning-presentation'
import type { PracticeState } from '../../src/shared/learning-practice'
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'

type Case = { id: string; scenario: 'explanation' | 'rewrite' | 'feedback' | 'failure'; initial: string; followup?: string; section?: string; answer?: string; instruction?: string; anchors: string[] }
const batch = process.env.PLIUNA_MATERIAL_LOOP_SUITE ?? 'v1'
if (!['v1', 'v2', 'v3', 'v4', 'v5'].includes(batch)) throw Error('Unknown material-loop holdout suite')
const suite = batch === 'v1' ? 'cases.json' : `cases-${batch}.json`
const allCases = JSON.parse(await readFile(new URL(`./material-loop/${suite}`, import.meta.url), 'utf8')) as Case[]
const cases = allCases.filter(item => !process.env.PLIUNA_MATERIAL_LOOP_DIAGNOSE || item.id === process.env.PLIUNA_MATERIAL_LOOP_DIAGNOSE)
const revision = `learning-material-loop-holdout-${batch}`, model = 'gettokens/deepseek-v4.1-flash', model_config_id = 'material-loop-holdout'
const done = new Set(['completed', 'failed', 'blocked', 'cancelled', 'partial', 'interrupted'])
const html = (source: string) => {
  const visit = (node: DefaultTreeAdapterMap['node']): string => 'value' in node ? node.value : 'childNodes' in node ? node.childNodes.map(visit).join(' ') : ''
  return visit(parseFragment(source)).replace(/\s+/gu, ' ').trim()
}
type Status = { request_id: string; run_id: string; run_state: string; run_reason?: string; code?: string; state?: string }
type Turn = { turn: 'initial' | 'followup' | 'feedback'; pages: string[]; replies: { text: string }[]; practiceSubmission?: true; state: string; reason?: string; elapsedMs: number; requestId?: string; usage?: Pick<RunUsageSummary, 'dispatched_requests' | 'reported_requests' | 'input_tokens' | 'output_tokens'>; toolErrors?: { name: string; error: string }[]; materialChecks?: { sameDocument: boolean; targetChanged: boolean; otherBlocksUnchanged: boolean } }

test.describe.configure({ mode: 'parallel' })
for (const variant of ['baseline', 'candidate'] as const) test(`${variant} material-loop holdout`, async ({}, info) => {
  test.skip(process.env.PLIUNA_LEARNING_HOLDOUT !== 'material-loop', 'Explicit opt-in for real inference')
  test.setTimeout(720_000)
  const frozen = process.env.PLIUNA_MATERIAL_LOOP_FROZEN, key = process.env.PLIUNA_REVIEW_GATEWAY_KEY
  if (!frozen || !key) throw new Error('Set the frozen builds path and gateway credential.')
  expect(cases.length).toBeGreaterThan(0)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-material-loop-eval-')), env = { ...process.env }
  for (const name of Object.keys(env)) if (/^(?:PLIUNA|TRELLIS)_(?:TEST_|ENABLE_|WEB|MATERIAL_LOOP|REVIEW_GATEWAY_KEY)/u.test(name)) delete env[name]
  const app = await electron.launch({ cwd: resolve(frozen, variant), executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: { ...env,
    ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root, PLIUNA_ENABLE_LEARNING_HARNESS: '1', PLIUNA_ENABLE_VIEW_REPLACEMENT: '1',
    PLIUNA_ENABLE_LEARNING_MATERIAL_WORKSPACE: variant === 'candidate' ? '1' : '0', PLIUNA_TEST_RUNNER: 'legacy',
  } })
  const { configuration, group: capacityGroup, sources: capacitySources } = acceptanceCapacity()
  const report = { revision, version: variant, model, configuration, capacityGroup, capacitySources, cases: [] as { id: string; scenario: string; turns: Turn[]; error?: string }[] }
  const save = () => writeFile(info.outputPath('result.json'), JSON.stringify(report, null, 2), { mode: 0o600 })
  try {
    const desktop = await app.firstWindow()
    const call = async <T,>(request: HostRequest): Promise<T> => {
      const result = await desktop.evaluate(sendTestRequest, request)
      if (!result.ok) throw Error(result.error.code)
      return result.data as T
    }
    await call({ type: 'model.configure', configuration: { id: model_config_id, wire_model_id: model, base_url: 'http://127.0.0.1:3425/v1', ...configuration }, api_key: key, confirm_memory_only: true })
    for (const scenario of cases) {
      const row: typeof report.cases[number] = { id: scenario.id, scenario: scenario.scenario, turns: [] }
      report.cases.push(row)
      try {
        const { task: { id: task_id } } = await call<Snapshot>({ type: 'task.create', title: `Material loop ${scenario.id}` })
        const snapshot = () => call<Snapshot>({ type: 'task.snapshot', task_id })
        const list = () => call<LearningMaterialPage>({ type: 'host.learning.materials', task_id })
        const fragment = (material_id: string) => call<LearningFragment>({ type: 'host.learning.fragment', task_id, material_id })
        const send = (text: string, fields: Partial<Extract<HostRequest, { type: 'request.submit' }>> = {}) => call<Status>({ type: 'request.submit', task_id, model_config_id, text, request_key: randomUUID(), resource_ids: [], import_ids: [],
          ...(variant === 'candidate' && !fields.learning_feedback ? { learning_workspace: { delivery: 'material' } } : {}), ...fields })
        const awaitTurn = async (initial: Status, turn: Turn['turn'], before: Snapshot, approved: string[]) => {
          const started = Date.now(), seen = new Set<string>()
          let result = initial
          while (!done.has(result.run_state) && result.state !== 'confirmation_required' && Date.now() - started < 95_000) {
            const current = await snapshot()
            const permit = (ops: string[]) => ops.length > 0 && ops.every(op => approved.includes(op))
            for (const approval of current.approvals.filter(item => item.validity === 'valid' && item.decision === 'pending' && item.handling === 'awaiting_human' && !seen.has(item.id))) {
              seen.add(approval.id); await call({ type: 'approval.decide', task_id, approval_id: approval.id, decision: permit(approval.summary?.operations?.map(String) ?? []) ? 'approve' : 'deny' })
            }
            for (const pending of current.surface_updates.filter(item => !seen.has(item.action_id))) {
              seen.add(pending.action_id)
              const ops = (pending.request as { input?: { operations?: { type: string }[] } }).input?.operations?.map(op => op.type) ?? []
              await call({ type: 'surface.respond', task_id, action_id: pending.action_id, proceed: !pending.reset_requires_confirmation && permit(ops), confirm_discard: false })
            }
            await delay(400); result = await call<Status>({ type: 'request.status', task_id, request_id: initial.request_id })
          }
          const current = await snapshot(), old = new Map(before.views.map(view => [view.id, view.revision]))
          const pages = current.views.filter(view => view.revision !== old.get(view.id)).map(view => html(view.bundle.html))
          if (variant === 'candidate') {
            const { materials } = await call<LearningMaterialPage>({ type: 'host.learning.materials', task_id, request_id: initial.request_id })
            for (const { document_id } of materials) pages.push((await fragment(document_id)).blocks.map(block => block.fallback).join('\n\n'))
          }
          const replies: Turn['replies'] = []
          for (const item of (await call<TaskMessagePage>({ type: 'host.messages.page', task_id })).items.filter(message => message.role === 'assistant' && message.request_id === initial.request_id && !['learning-material', 'learning-artifact'].includes(message.delivery ?? ''))) {
            let text = item.truncated ? '' : item.text, cursor: string | null = null
            if (item.truncated) do {
              const part: TaskMessageText = await call({ type: 'host.messages.read', task_id, message_id: item.id, ...(cursor ? { cursor } : {}) })
              text += part.text; cursor = part.next_cursor
            } while (cursor)
            replies.push({ text })
          }
          const usage = result.run_id ? await call<RunUsageSummary>({ type: 'host.run.usage', task_id, run_id: result.run_id }).catch(() => undefined) : undefined
          const activity = result.run_id ? await call<RunActivity>({ type: 'host.run.activity', task_id, run_id: result.run_id }).catch(() => undefined) : undefined
          const { dispatched_requests, reported_requests, input_tokens, output_tokens } = usage ?? {}
          const value: Turn = { turn, pages, replies, state: result.run_state, reason: result.run_reason ?? result.code, requestId: result.request_id, elapsedMs: Date.now() - started,
            ...(usage ? { usage: { dispatched_requests: dispatched_requests!, reported_requests: reported_requests!, input_tokens: input_tokens!, output_tokens: output_tokens! } } : {}),
            ...(activity ? { toolErrors: activity.items.flatMap(item => item.type === 'tool' && item.error ? [{ name: item.label ?? item.name, error: item.error }] : []) } : {}) }
          row.turns.push(value); await save(); return current
        }
        const before = await snapshot()
        const initial = await awaitTurn(await send(scenario.initial), 'initial', before, scenario.scenario === 'failure' ? [] : ['view.create', 'layout.set'])
        if (scenario.followup) {
          const material = variant === 'candidate' ? (await list()).materials[0] : undefined
          const beforeEdit = material && await fragment(material.document_id)
          const block = beforeEdit?.blocks.find(item => item.kind === 'markdown' && (item.title?.includes(scenario.section!) || item.locator?.includes(scenario.section!) || item.fallback.split('\n')[0]!.includes(scenario.section!)))
          const revisionRequest = await send(scenario.followup, material && block ? { learning_workspace: { delivery: 'material', focus: { document_id: material.document_id, version: material.version, block_id: block.id } } } : {})
          await awaitTurn(revisionRequest, 'followup', initial, ['view.replace'])
          if (beforeEdit && material) {
            const afterEdit = await fragment(material.document_id), after = new Map(afterEdit.blocks.map(item => [item.id, item]))
            const released = (await call<LearningMaterialPage>({ type: 'host.learning.materials', task_id, request_id: revisionRequest.request_id })).materials
            row.turns.at(-1)!.materialChecks = { sameDocument: released.length === 1 && released[0]?.document_id === material.document_id,
              targetChanged: !!block && (after.get(block.id)?.revision ?? 0) > block.revision,
              otherBlocksUnchanged: beforeEdit.blocks.filter(item => item.id !== block?.id).every(item => after.get(item.id)?.revision === item.revision && after.get(item.id)?.fallback === item.fallback) }
          }
        }
        if (scenario.answer && scenario.instruction) {
          const intent_key = randomUUID(), answer = scenario.answer
          if (variant === 'candidate') {
            const material = (await list()).materials[0], block = material && (await fragment(material.document_id)).blocks.find(item => item.kind === 'exercise')
            if (!block || !material) throw Error('MISSING_INTERACTIVE_EXERCISE')
            const question: MaterialQuestion = { document_id: material.document_id, block_id: block.id, question_revision: block.revision }
            await call({ type: 'host.learning.practice', task_id, question, action: 'submit', intent_key, response: { text: answer } })
            row.turns[0]!.practiceSubmission = true
            await awaitTurn(await send(scenario.instruction, { learning_feedback: { material_question: question, intent_key } }), 'feedback', initial, [])
            const attempt = (await call<PracticeState>({ type: 'host.learning.practice', task_id, question, action: 'view' })).attempts.find(item => item.intent_key === intent_key)
            if (attempt?.feedback) row.turns.at(-1)!.replies.push({ text: attempt.feedback })
          } else {
            const view = initial.views.find(item => item.bundle.forms.some(form => form.fields.length === 1)), form = view?.bundle?.forms.find(item => item.fields.length === 1)
            if (!view || !form) throw Error('MISSING_INTERACTIVE_EXERCISE')
            const selected = { view_id: view.id, view_revision: view.revision }
            const { state_revision } = await call<{ state_revision: number }>({ type: 'draft.save', task_id, ...selected, expected_state_revision: view.state_revision, fields: [{ path: form.fields[0]!, value: answer }] })
            const { answer_id } = await call<{ answer_id: string }>({ type: 'answer.submit', task_id, ...selected, form_id: form.id, expected_state_revision: state_revision, intent_key })
            row.turns[0]!.practiceSubmission = true
            await awaitTurn(await send(scenario.instruction, { learning_feedback: { answer_id } }), 'feedback', initial, [])
          }
        }
      } catch (error) { row.error = error instanceof Error ? error.message : 'COLLECTION_ERROR' }
      await save()
      console.log(`${variant} ${scenario.id}: ${row.error ?? row.turns.map(turn => turn.state).join(', ')}`)
    }
    expect(report.cases).toHaveLength(cases.length)
  } finally {
    await app.close()
    if (process.env.PLIUNA_MATERIAL_LOOP_DIAGNOSE) console.log(`local synthetic diagnosis database: ${root}`)
    else await rm(root, { recursive: true, force: true })
  }
})

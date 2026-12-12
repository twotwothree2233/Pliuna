import { sendTestRequest, type TestHostRequest as HostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import type { LearningSource, RunActivity, RunUsageSummary, Snapshot, TaskMessage, TaskMessagePage, TaskMessageText } from '../../src/shared/types'
import type { LearningBlock, LearningFragment, LearningMaterialPage, MaterialQuestion } from '../../src/shared/learning-presentation'
import type { PracticeState } from '../../src/shared/learning-practice'
import type { FlowDetail } from '../../src/shared/execution-flow'
import { modelServer } from '../helpers/model-server'
import { acceptanceCapacity } from '../helpers/acceptance-capacity'

type Input = { id: string; kind: 'question' | 'sources' | 'publication' | 'feedback'; cluster: number; prompt: string; anchors: string[];
  materials?: { name: string; text: string }[]; question?: string; answer?: string; feedback?: string }
type Wire = { status?: number; model: string[]; finish: string[]; error?: string; ms?: number }
type Official = { pages: { title?: string; blocks?: unknown[]; html?: string }[]; replies: string[]; citations: { label: string; text?: string; page?: number }[]; clarifications?: string[] }
type Status = { engine: string; request_id: string; run_id?: string; run_state?: string; state: string; run_reason?: string; code?: string }
type Turn = { state: string; reason?: string; firstMs: number | null; elapsedMs: number; censored: boolean; output: Official;
  wire: Wire[]; usage?: RunUsageSummary | null; errors: { tool?: string; code: unknown }[]; denied: number; summariesAfterPages?: boolean }
type Row = { id: string; kind: Input['kind']; cluster: number; turns: Turn[]; submitted?: boolean; error?: string }
const mode = process.env.PLIUNA_LEARNING_HOLDOUT === 'agent-authority'
const model = 'gettokens/deepseek-v4.1-flash'
const ended = new Set(['completed', 'partial', 'blocked', 'failed', 'cancelled', 'interrupted'])
const empty = (): Official => ({ pages: [], replies: [], citations: [] })

test.describe.configure({ mode: 'parallel' })
for (const arm of ['baseline', 'candidate'] as const) test(`agent authority frozen ${arm}`, async () => {
  test.skip(!mode, 'Run the independently frozen agent authority suite explicitly')
  test.setTimeout(21_600_000)
  const suitePath = process.env.PLIUNA_AUTHORITY_HOLDOUT, recordDir = process.env.PLIUNA_AUTHORITY_RESULTS
  const cwd = process.env[arm === 'baseline' ? 'PLIUNA_AUTHORITY_BEFORE' : 'PLIUNA_AUTHORITY_AFTER'], key = process.env.PLIUNA_REVIEW_GATEWAY_KEY
  if (!suitePath || !recordDir || !cwd || !key) throw Error('Configure the frozen suite, two build roots, result directory, and gateway credential')
  const { version, rows } = JSON.parse(await readFile(suitePath, 'utf8')) as { version: string; rows: Input[] }
  const ids = new Set(rows.map(row => row.id))
  if (ids.size !== rows.length || new Set(rows.map(row => row.kind)).size !== 4) throw Error('Invalid frozen suite')
  await mkdir(recordDir, { recursive: true, mode: 0o700 })
  const file = join(recordDir, `${arm}.json`)
  const { configuration, group: capacityGroup, sources: capacitySources } = acceptanceCapacity()
  const report = { version, arm, model, configuration, capacityGroup, capacitySources, rows: [] as Row[] }
  try {
    const saved = JSON.parse(await readFile(file, 'utf8')) as typeof report
    if (saved.version !== version || saved.arm !== arm || saved.model !== model || saved.capacityGroup !== capacityGroup || JSON.stringify(saved.configuration) !== JSON.stringify(configuration) ||
      saved.rows.some(row => !ids.has(row.id)) || new Set(saved.rows.map(row => row.id)).size !== saved.rows.length) throw Error('Existing result belongs to a different suite')
    report.rows = saved.rows
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const save = async () => { await writeFile(`${file}.new`, JSON.stringify(report), { mode: 0o600 }); await rename(`${file}.new`, file) }
  const completed = new Set(report.rows.map(row => row.id))
  const profile = await mkdtemp(join(tmpdir(), 'pliuna-agent-authority-holdout-'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => value !== undefined && !/^(?:PLIUNA|TRELLIS)_(?:TEST_|ENABLE_|WEB|LEARNING_ENTRY|(?:AUTHORITY_|REVIEW_GATEWAY_KEY))/u.test(name))) as Record<string, string>
  let trace: Wire[] = [], tail: Promise<unknown> = Promise.resolve()
  // One upstream slot per arm, two total. Persist provider facts, never raw wire inputs or credentials.
  const relay = await modelServer(({ body, url }, response) => {
    const send = async () => {
      if (response.destroyed) return
      if (url !== '/v1/chat/completions' || body?.model !== model) { response.writeHead(400).end(); return }
      const wire: Wire = { model: [], finish: [] }, controller = new AbortController(), start = performance.now()
      trace.push(wire)
      response.once('close', () => controller.abort())
      const models = new Set<string>(), finishes = new Set<string>()
      try {
        const upstream = await fetch('http://127.0.0.1:3425/v1/chat/completions', { method: 'POST', redirect: 'error', headers: {
          Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
        }, body: JSON.stringify(body), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]) })
        wire.status = upstream.status
        response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' })
        if (!upstream.body) { response.end(); return }
        let buffer = ''
        const decode = new TextDecoder()
        const parse = (line: string) => {
          if (!line.startsWith('data:')) return
          try {
            const event = JSON.parse(line.slice(5).trim())
            if (typeof event.model === 'string') models.add(event.model)
            for (const choice of event.choices ?? []) if (choice.finish_reason) finishes.add(choice.finish_reason)
            if (event.error) wire.error = 'provider_event_error'
          } catch { /* Terminal markers and malformed frames still reach the original adapter. */ }
        }
        const reader = upstream.body.getReader()
        for (;;) {
          const { value: bytes, done } = await reader.read()
          if (done) break
          const lines = (buffer + decode.decode(bytes, { stream: true })).split('\n')
          buffer = lines.pop() ?? ''
          lines.forEach(parse)
          if (!response.write(bytes) && !controller.signal.aborted) await once(response, 'drain', { signal: controller.signal })
        }
        parse(buffer + decode.decode())
        response.end()
      } catch (error) {
        wire.error = controller.signal.aborted ? 'client_disconnected' : (error as Error).name === 'TimeoutError' ? 'upstream_timeout' : 'upstream_transport'
        if (response.headersSent) response.destroy()
        else if (!response.destroyed) response.writeHead(502).end()
      } finally {
        wire.ms = Math.round(performance.now() - start)
        wire.model = [...models]; wire.finish = [...finishes]
      }
    }
    const next = tail.then(send); tail = next.catch(() => {}); return next
  })
  const app = await electron.launch({ cwd, executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: { ...env,
    ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: profile, ...(arm === 'candidate' ? { PLIUNA_LEARNING_ENTRY: 'agent-authority' } : {}),
  } })
  try {
    const desktop = await app.firstWindow()
    const call = async <T,>(request: HostRequest): Promise<T> => {
      const result = await desktop.evaluate(sendTestRequest, request)
      if (!result.ok) throw Error(result.error.code)
      return result.data as T
    }
    const model_config_id = 'authority-holdout'
    await call({ type: 'model.configure', configuration: { id: model_config_id, wire_model_id: model, base_url: relay.url, ...configuration }, api_key: 'isolated-forwarder', confirm_memory_only: true })
    await call({ type: 'model.test', model_id: model_config_id, role: 'main', confirm_cost: true })
    for (const input of rows) {
      if (completed.has(input.id)) continue
      const row: Row = { id: input.id, kind: input.kind, cluster: input.cluster, turns: [] }
      try {
        const { task: { id: task_id } } = await call<Snapshot>({ type: 'task.create', title: `Holdout ${input.id}` })
        const snapshot = () => call<Snapshot>({ type: 'task.snapshot', task_id })
        const materialIds: string[] = []
        for (const material of input.materials ?? []) {
          const { items: [{ operation_id }] } = await call<{ items: [{ operation_id: string }] }>({ type: 'material.text', task_id, display_name: material.name, text: material.text })
          const status = () => call<{ state: string; resource?: { id: string } }>({ type: 'material.status', task_id, operation_id })
          await expect.poll(async () => (await status()).state, { timeout: 20_000 }).toBe('success')
          materialIds.push((await status()).resource!.id)
        }
        const materials = (request_id: string) => call<LearningMaterialPage>({ type: 'host.learning.materials', task_id, request_id }).then(page => page.materials)
        const fragment = (material_id: string) => call<LearningFragment>({ type: 'host.learning.fragment', task_id, material_id })
        const block = (material_id: string, { document_id, version }: LearningFragment, block_id: string) => call<LearningBlock>({ type: 'host.learning.block', task_id, material_id, document_id, version, block_id })
        const messagesFor = (request_id: string) => call<TaskMessagePage>({ type: 'host.messages.page', task_id }).then(page => page.items.filter(item => item.role === 'assistant' && item.request_id === request_id))
        const formalReplies = (items: TaskMessage[]) => items.filter(item => !['learning-material', 'learning-artifact', 'learning-action', 'learning-coordination', 'learning-clarification'].includes(item.delivery ?? ''))
        const readReply = async (item: TaskMessage) => {
          if (!item.truncated) return item.text
          let text = '', cursor: string | null = null
          do {
            const part: TaskMessageText = await call({ type: 'host.messages.read', task_id, message_id: item.id, ...(cursor ? { cursor } : {}) })
            text += part.text; cursor = part.next_cursor
          } while (cursor)
          return text
        }
        const turn = async (text: string, learning_feedback?: Extract<HostRequest, { type: 'request.submit' }>['learning_feedback']) => {
          await tail; trace = []
          const before = new Map((await snapshot()).views.map(view => [view.id, view.revision])), start = performance.now()
          const result = await call<Status>({ type: 'request.submit', task_id, model_config_id, text, request_key: randomUUID(), resource_ids: materialIds, import_ids: [],
            ...(!learning_feedback ? { learning_workspace: { delivery: 'material' } } : { learning_feedback }) })
          if (result.engine !== 'harness') throw Error('HOLDOUT_ENGINE_MISMATCH')
          const poll = () => call<Status>({ type: 'request.status', task_id, request_id: result.request_id })
          let final = result, firstMs: number | null = null, censored = false, denied = 0, pagesReady = false, summaryAfterPages = false, awaitingClarification = false
          const seen = new Set<string>()
          const changed = (current: Snapshot) => current.views.filter(view => view.revision !== before.get(view.id))
          const allowed = (ops: readonly string[]) => !learning_feedback && ops.length > 0 && ops.every(op => ['view.create', 'layout.set'].includes(op))
          for (;;) {
            const current = await snapshot(), publications = changed(current).length + (await materials(result.request_id)).length
            const items = await messagesFor(result.request_id), messages = formalReplies(items)
            if (firstMs === null && (publications || messages.some(message => message.text.trim()))) firstMs = Math.round(performance.now() - start)
            if (input.kind === 'publication') {
              if (pagesReady && (messages.length || publications > 2)) summaryAfterPages = true
              pagesReady ||= publications >= 2
            }
            final = await poll()
            if (ended.has(final.run_state ?? '') || ['confirmation_required', 'rejected', 'cancelled'].includes(final.state)) break
            // These frozen prompts only provide the listed user turns. Do not invent a learner reply.
            if (final.run_state === 'waiting' && final.run_id && items.some(item => item.delivery === 'learning-clarification')) {
              const flow = await call<FlowDetail>({ type: 'host.execution.flow', task_id, mode: 'detail', target: { kind: 'run', id: final.run_id } }).catch(() => null)
              if (flow?.request.state === 'waiting' && flow.request.running === 0 && flow.todo.items.some(item => item.kind === 'clarification')) {
                awaitingClarification = true
                censored = true
                break
              }
            }
            if (performance.now() - start > 3_600_000) {
              censored = true
              break
            }
            for (const pending of current.approvals.filter(item => !seen.has(item.id) && item.validity === 'valid' && item.decision === 'pending' && item.handling === 'awaiting_human')) {
              seen.add(pending.id); const permit = pending.run_id === final.run_id && allowed(pending.summary?.operations ?? [])
              if (!permit) denied++
              await call({ type: 'approval.decide', task_id, approval_id: pending.id, decision: permit ? 'approve' : 'deny' })
            }
            for (const pending of current.surface_updates.filter(item => !seen.has(item.action_id))) {
              seen.add(pending.action_id)
              const ops = (pending.request as { input?: { operations?: { type: string }[] } }).input?.operations?.map(op => op.type) ?? []
              const permit = !pending.reset_requires_confirmation && allowed(ops)
              if (!permit) denied++
              try { await call({ type: 'surface.respond', task_id, action_id: pending.action_id, proceed: permit, confirm_discard: false }) }
              catch (error) {
                if ((error as Error).message !== 'SOURCE_INVALID' || (await snapshot()).surface_updates.some(item => item.action_id === pending.action_id)) throw error
              }
            }
            await delay(300)
          }
          const elapsedMs = Math.round(performance.now() - start), output = empty(), current = await snapshot()
          const documents = await materials(result.request_id), views = changed(current)
          output.pages.push(...views.map(view => ({ html: view.bundle.html })))
          const reference = async (name: { label: string; page?: number }, request: HostRequest) => {
            try { const result = await call<LearningSource>(request); output.citations.push({ ...name, text: result.text }) }
            catch { output.citations.push(name) }
          }
          for (const { document_id: material_id, title, sources } of documents) {
            const doc = await fragment(material_id)
            output.pages.push({ title, blocks: await Promise.all(doc.blocks.map(value => block(material_id, doc, value.id).catch(() => ({ fallback: value.fallback, kind: value.kind })))) })
            for (const source of sources) await reference({ label: source.label, page: source.page }, { type: 'host.learning.material.source', task_id, material_id, source_key: source.key })
          }
          const items = await messagesFor(result.request_id)
          const clarifications = items.filter(item => item.delivery === 'learning-clarification')
          if (clarifications.length) output.clarifications = await Promise.all(clarifications.map(readReply))
          for (const item of formalReplies(items)) {
            output.replies.push(await readReply(item))
            for (const source of item.sources ?? []) await reference({ label: source.label, page: source.page }, { type: 'host.learning.source', task_id, message_id: item.id, source_key: source.key })
          }
          if (firstMs === null && (output.pages.length || output.replies.some(text => text.trim()))) firstMs = elapsedMs
          const usage = final.run_id ? await call<RunUsageSummary>({ type: 'host.run.usage', task_id, run_id: final.run_id }).catch(() => null) : null
          const activity = final.run_id ? await call<RunActivity>({ type: 'host.run.activity', task_id, run_id: final.run_id }).catch(() => null) : null
          const errors = activity?.items.flatMap(item => item.type === 'tool' && item.error ? [{ tool: item.name, code: item.error }] : []) ?? []
          await tail
          const record: Turn = { state: final.run_state ?? final.state, reason: awaitingClarification ? 'HOLDOUT_AWAITING_CLARIFICATION' : final.run_reason ?? final.code, firstMs, elapsedMs, censored, output, wire: trace, usage, errors, denied,
            ...(input.kind === 'publication' ? { summariesAfterPages: summaryAfterPages } : {}) }
          row.turns.push(record)
          return { record, documents, views, request_id: final.request_id }
        }
        const initial = await turn(input.prompt)
        if (input.kind === 'feedback' && input.answer && input.feedback) {
          const intent_key = randomUUID()
          const legacy = initial.views.flatMap(view => view.bundle.forms.filter(form => form.fields.length === 1).map(form => ({ view, form })))[0]
          if (legacy) {
            const { view, form } = legacy, selected = { view_id: view.id, view_revision: view.revision }
            const { state_revision } = await call<{ state_revision: number }>({ type: 'draft.save', task_id, ...selected, expected_state_revision: view.state_revision, fields: [{ path: form.fields[0]!, value: input.answer }] })
            const { answer_id } = await call<{ answer_id: string }>({ type: 'answer.submit', task_id, ...selected, form_id: form.id, expected_state_revision: state_revision, intent_key })
            row.submitted = true
            await turn(input.feedback, { answer_id })
          } else {
            let question: MaterialQuestion | undefined
            for (const { document_id } of initial.documents) {
              const doc = await fragment(document_id)
              for (const entry of doc.blocks.filter(entry => entry.kind === 'exercise')) {
                const item = await block(document_id, doc, entry.id)
                if (item.kind === 'exercise' && !item.choices) { question = { document_id, block_id: entry.id, question_revision: entry.revision }; break }
              }
              if (question) break
            }
            if (!question) throw Error('MISSING_INTERACTIVE_EXERCISE')
            await call({ type: 'host.learning.practice', task_id, question, action: 'submit', intent_key, response: { text: input.answer } })
            row.submitted = true
            const feedback = await turn(input.feedback, { material_question: question, intent_key })
            const attempt = (await call<PracticeState>({ type: 'host.learning.practice', task_id, question, action: 'view' })).attempts.find(item => item.intent_key === intent_key)
            if (attempt?.feedback) {
              feedback.record.output.replies.push(attempt.feedback)
              feedback.record.firstMs ??= feedback.record.elapsedMs
            }
          }
        }
      } catch (error) { row.error = (error as Error).message }
      report.rows.push(row); await save()
      console.log(`${arm} ${row.id}: ${row.error ?? row.turns.map(turn => turn.state).join(', ')}`)
    }
    expect(report.rows).toHaveLength(rows.length)
  } finally {
    await app.close(); await relay.close(); await rm(profile, { recursive: true, force: true })
  }
})

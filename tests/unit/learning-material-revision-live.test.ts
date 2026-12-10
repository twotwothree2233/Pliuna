import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { expect, it } from 'vitest'
import type Database from 'better-sqlite3'
import { SubmissionFixtureStore as RuntimeStore } from '../helpers/submission-store'
import { runtimeFeatures } from '../../src/runtime/features'
import { ChatAdapter, ModelError, type Completion } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import type { LearningBlock, LearningFragment, LearningMaterialPage } from '../../src/shared/learning-presentation'
import type { RunActivity, TaskMessagePage, TaskMessageText } from '../../src/shared/types'
import type { FlowDetail } from '../../src/shared/execution-flow'
import { acceptanceCapacity, requiresExplicitContext } from '../helpers/acceptance-capacity'
import { observeAcceptance } from '../helpers/acceptance-observation'
import { collectWireParameters, type ParameterShape } from '../helpers/acceptance-wire'

// Opt in explicitly. The frozen prompts and scoring are not prompt-development fixtures.
const key = process.env.PLIUNA_REVIEW_GATEWAY_KEY, output = process.env.PLIUNA_REVISION_HOLDOUT_RESULT
const live = process.env.PLIUNA_REVISION_HOLDOUT === '1' && typeof key === 'string' && typeof output === 'string'
const model = process.env.PLIUNA_REVISION_HOLDOUT_MODEL ?? 'gettokens/deepseek-v4.1-flash'
const protocol = process.env.PLIUNA_AGENT_TURN_OUTCOME === 'declared-v1' ? 'declared-v1' : 'baseline'
const insertionAcceptance = process.env.PLIUNA_INSERTION_ACCEPTANCE === '1'
const observationMs = insertionAcceptance ? 180_000 : 95_000
type Case = { id: string; action: string; prompt: string; blocks?: string[]; second?: string[]; terms: string[]; forbidden?: string; alsoReply?: boolean; noReply?: boolean; waitForAnswer?: boolean; afterHeading?: string; beforeHeading?: string }
type Status = { request_id: string; run_id: string; run_state: string; run_reason?: string; state: string }
type Wire = { http?: number; frames: number; nonblankChars: number; reasoningChars: number; toolFragments: number; finishes: string[]; done: boolean; promptOnWire?: boolean; requestIdOnWire?: boolean;
  capacity?: { max_tokens: number | null; max_completion_tokens: number | null }; usage?: Completion['usage']; arguments?: { index: number; bytes: number; shape: ParameterShape }[] }
type ModelTurnEvidence = { wire?: Wire; calls?: Completion['calls']; callIssues?: Completion['callIssues']; toolNames?: string[]; adapterChars?: number; finalText?: string; startedMs: number; endedMs?: number; finish?: Completion['finish']; nonemptyFinal?: boolean; toolCalls?: number; fault?: string; usage?: Completion['usage']; localCapacity?: ModelError['capacity'] }
type RequestEvidence = { start: number; turns: ModelTurnEvidence[]; prompt: string; requestId?: string }
const cases = JSON.parse(readFileSync(process.env.PLIUNA_REVISION_HOLDOUT_CASES ?? new URL('../holdout/material-revision-cases.json', import.meta.url), 'utf8')) as Case[]
const complete = new Set(['completed', 'failed', 'blocked', 'partial', 'cancelled', 'interrupted'])
const stopped = (): Completion => ({ text: '', calls: [], finish: 'stop' })

it.skipIf(!live)('records tool choices and actual document outcomes on the frozen material revision holdout', async () => {
  const capacity = acceptanceCapacity()
  const configuration = { base_url: 'http://127.0.0.1:3425/v1', ...capacity.configuration }
  const rows: object[] = []
  const cleanup: { id: string; state: 'closed' | 'failed'; atMs: number; pendingModelTurns: number; error?: string }[] = []
  const concurrency = 2
  let activeModelTurns = 0, peakModelTurns = 0
  let collection: { state: string; reason?: string; cleanup?: string; atMs?: number } = { state: 'collecting' }
  const save = () => writeFileSync(output!, JSON.stringify({ version: 2, model, protocol, configuration, capacityGroup: capacity.group, capacitySources: capacity.sources, concurrency, peakModelTurns, observationMs, plannedCases: cases, replyText: 'full-records', collection, rows, cleanup }, null, 2), { mode: 0o600 })
  mkdirSync(dirname(output!), { recursive: true })
  const schema = JSON.parse(readFileSync(new URL('../../src/shared/contracts/core.schema.json', import.meta.url), 'utf8'))
  if (requiresExplicitContext(schema, configuration)) {
    collection = { state: 'unavailable', reason: 'baseline-requires-context' }
    save()
    return
  }
  const auditTurn = new AsyncLocalStorage<{ turn: ModelTurnEvidence; parameters: ReturnType<typeof collectWireParameters>; prompt?: string; requestId?: string }>()
  const auditFetch: typeof fetch = async (input, init) => {
    const context = auditTurn.getStore()
    if (!context) return fetch(input, init)
    const wire = context.turn.wire = { frames: 0, nonblankChars: 0, reasoningChars: 0, toolFragments: 0, finishes: [], done: false } as Wire
    try {
      const request = JSON.parse(String(init?.body))
      wire.capacity = { max_tokens: request.max_tokens ?? null, max_completion_tokens: request.max_completion_tokens ?? null }
      const messages: {content: string | null}[] = request.messages
      if (context.prompt) wire.promptOnWire = messages.some(message => message.content?.includes(context.prompt!))
      if (context.requestId) wire.requestIdOnWire = messages.some(message => message.content?.includes(context.requestId!))
    } catch { /* A diagnostic must not change the request. */ }
    const response = await fetch(input, init)
    wire.http = response.status
    if (!response.ok || !response.body || !response.headers.get('content-type')?.includes('text/event-stream')) return response
    let pending = ''; const decoder = new TextDecoder()
    const inspect = (line: string) => {
      if (!line.startsWith('data:')) return
      const raw = line.slice(5).trim()
      if (raw === '[DONE]') { wire.done = true; return }
      try {
        const payload = JSON.parse(raw); wire.frames += 1
        const choice = payload.choices?.[0], delta = choice?.delta
        if (typeof delta?.content === 'string') wire.nonblankChars += delta.content.replace(/\s/gu, '').length
        const reasoning = delta?.reasoning_content ?? delta?.reasoning
        if (typeof reasoning === 'string') wire.reasoningChars += reasoning.length
        if (Array.isArray(delta?.tool_calls)) { wire.toolFragments += delta.tool_calls.length; context.parameters.add(delta.tool_calls) }
        if (typeof choice?.finish_reason === 'string') wire.finishes.push(choice.finish_reason)
        if (Number.isSafeInteger(payload.usage?.prompt_tokens) && Number.isSafeInteger(payload.usage?.completion_tokens))
          wire.usage = { prompt_tokens: payload.usage.prompt_tokens, completion_tokens: payload.usage.completion_tokens }
      } catch { /* The stream is forwarded verbatim. */ }
    }
    const trace = new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) {
      pending += decoder.decode(chunk, {stream: true}); const lines = pending.split('\n'); pending = lines.pop()!; lines.forEach(inspect); controller.enqueue(chunk)
    }, flush() { pending += decoder.decode(); if (pending) inspect(pending) } })
    return new Response(response.body.pipeThrough(trace), {status: response.status, statusText: response.statusText, headers: response.headers})
  }
  save()
  async function run(scenario: Case) {
    // Do not share a scheduler with samples still active after their observation window.
    const root = mkdtempSync(join(tmpdir(), 'pliuna-revision-holdout-')), adapter = new ChatAdapter(auditFetch), gateway = adapter.complete.bind(adapter), modelService = new ModelService(adapter)
    const seeds = new Map<string, string[]>(), pending = new Set<Promise<Completion>>()
    const modelId = `revision-live-${scenario.id}`
    let modelEvidence: RequestEvidence | undefined
    let store: RuntimeStore | undefined
    const completeTurn: ChatAdapter['complete'] = async (...args) => {
      if (args[0].id === 'revision-seed') {
        const input = args[2].filter(message => message.role === 'user').at(-1)?.content ?? ''
        const blocks = seeds.get(input)
        if (!blocks) return stopped()
        const dedicated = args[3]?.some(tool => tool.function.name === 'publish_learning_material')
        const call: Completion = { ...stopped(), finish: 'tool_calls', calls: [{ id: 'seed', type: 'function', function: { name: dedicated ? 'publish_learning_material' : 'deliver_learning_reply', arguments: JSON.stringify({
          ...(dedicated ? {} : { delivery: 'new_material' }), title: 'Study notes', blocks: blocks.map(text => ({ kind: 'markdown', text })),
          ...(protocol === 'declared-v1' ? { after: 'finish' } : { finish: true }),
        }) } }] }
        return call
      }
      const evidence = modelEvidence!
      const turn: ModelTurnEvidence = { startedMs: Date.now() - evidence.start }, parameters = collectWireParameters()
      evidence.turns.push(turn)
      try {
        const response = await auditTurn.run({ turn, parameters, prompt: evidence.prompt, requestId: evidence.requestId }, () => gateway(...args))
        turn.adapterChars = response.text.length; turn.toolNames = response.calls.map(call => call.function.name); turn.calls = response.calls
        turn.callIssues = response.callIssues
        turn.finish = response.finish; turn.toolCalls = response.calls.length; turn.usage = response.usage
        if (response.finish === 'stop' && !response.calls.length) { turn.nonemptyFinal = !!response.text.trim(); turn.finalText = response.text }
        return response
      } catch (error) {
        turn.fault = error instanceof ModelError ? error.code : 'UNEXPECTED_ADAPTER_FAILURE'
        if (error instanceof ModelError) { turn.usage = error.usage; turn.localCapacity = error.capacity }
        throw error
      } finally { if (turn.wire) turn.wire.arguments = parameters.finish(); turn.endedMs = Date.now() - evidence.start }
    }
    adapter.complete = (...args) => {
      if (args[0].id === 'revision-seed') return completeTurn(...args)
      activeModelTurns++
      peakModelTurns = Math.max(peakModelTurns, activeModelTurns)
      const turn = completeTurn(...args)
      pending.add(turn)
      const settled = () => { pending.delete(turn); activeModelTurns-- }
      void turn.then(settled, settled)
      return turn
    }
    try {
      for (const id of ['revision-seed', modelId]) modelService.configure({ type: 'model.configure', configuration: { ...configuration, id, wire_model_id: model }, api_key: key!, confirm_memory_only: true })
      const runtime = store = new RuntimeStore(root, modelService, runtimeFeatures({ PLIUNA_LEARNING_ENTRY: 'agent-authority',
        ...(protocol === 'declared-v1' ? { PLIUNA_AGENT_TURN_OUTCOME: protocol } : {}),
      }), undefined, process.execPath)
      const db = (runtime as unknown as { db: Database.Database }).db
      const task_id = runtime.create(`Holdout ${scenario.id}`).task.id
      const call = <T,>(type: string, data: object = {}) => runtime.handle({ type, task_id, ...data }) as T
      const submit = (text: string, model_config_id: string, current_material?: { document_id: string; version: string }, delivery = 'material') => call<Status>('request.submit', {
        request_key: randomUUID(), text, model_config_id, resource_ids: [], import_ids: [], learning_workspace: { delivery, ...(current_material ? { current_material } : {}) },
      })
      const status = (request_id: string) => call<Status>('request.status', { request_id })
      const catalog = () => call<LearningMaterialPage>('host.learning.materials').materials
      const contents = (material_id: string) => call<LearningFragment>('host.learning.fragment', { material_id })
      const observe = <T>(id: string, durationMs: number, capture: (state: Status) => T) => observeAcceptance({
        read: () => status(id), complete: state => complete.has(state.run_state) || state.run_state === 'waiting',
        capture, durationMs, clock: Date.now, pause,
      })
      for (const blocks of [scenario.blocks, scenario.second]) if (blocks) {
        const identity = `seed ${randomUUID()}`
        seeds.set(identity, blocks)
        const { snapshot: seed } = await observe(submit(identity, 'revision-seed').request_id, 8_000, state => state)
        expect(seed.run_state).toBe('completed')
      }
      const before = catalog().map(row => contents(row.document_id))
      expect(before).toHaveLength(scenario.second ? 2 : scenario.blocks ? 1 : 0)
      const original = before[0]
      const current = original && before.length === 1 ? { document_id: original.document_id, version: original.version } : undefined
      const start = Date.now(), turns: ModelTurnEvidence[] = []
      const evidence: RequestEvidence = modelEvidence = { start, turns, prompt: scenario.prompt }
      const submitted = submit(scenario.prompt, modelId, current, scenario.action === 'sidebar' ? 'sidebar' : 'material')
      evidence.requestId = submitted.request_id
      const observed = await observe(submitted.request_id, observationMs, request => {
        const catalogAfter = catalog()
        const after = catalogAfter.map(row => contents(row.document_id))
        const flow = call<FlowDetail>('host.execution.flow', { mode: 'locate', target: { kind: 'request', id: request.request_id } })
        const pages = flow.delivery.items.flatMap(({ result }) => result?.kind === 'history' ? [call<{ html: string }>('host.learning.view', {
          history_id: result.id, revision: result.version,
        }).html] : [])
        const outcome = original && after.find(row => row.document_id === original.document_id)
        const replies = call<TaskMessagePage>('host.messages.page').items.filter(item => item.request_id === request.request_id && item.role === 'assistant').map(item => {
          if (!item.truncated) return { id: item.id, delivery: item.delivery, text: item.text }
          // The timeline page only previews long replies. Judge the full visible message.
          let text = '', cursor: string | null = null
          do {
            const part: TaskMessageText = call<TaskMessageText>('host.messages.read', { message_id: item.id, ...(cursor ? { cursor } : {}) })
            text += part.text; cursor = part.next_cursor
          } while (cursor)
          return { id: item.id, delivery: item.delivery, text }
        })
        const operations = db.prepare(`SELECT o.input,o.outcome FROM harness_content_operations o WHERE o.task_id=? AND (
          o.principal=? OR o.principal IN (SELECT id FROM harness_work WHERE run_id=?)) ORDER BY o.rowid`).all(task_id, request.run_id, request.run_id) as { input: string; outcome: string }[]
        const edits = operations.map(row => ({ input: JSON.parse(row.input), outcome: JSON.parse(row.outcome) }))
        const placementEvidence = insertionAcceptance ? {
          positions: db.prepare('SELECT id,version,placement FROM harness_content_positions WHERE task_id=?').all(task_id),
          toolResults: (db.prepare(`SELECT o.tool, s.result_json FROM harness_operation_state s JOIN harness_operations o USING(work_id,operation_key)
            JOIN harness_work w ON w.id=o.work_id WHERE w.run_id=? AND o.tool IN ('content_submit','content_status') AND s.result_json IS NOT NULL`)
            .all(request.run_id) as { tool: string; result_json: string }[]).map(({ tool, result_json }) => ({ tool, result: JSON.parse(result_json) })),
          versions: edits.flatMap(({ input, outcome }) => [input.version, ...(outcome.state === 'committed' ? [outcome.document.version] : [])].map(version => {
            const snapshot = db.prepare('SELECT body FROM harness_content_versions WHERE task_id=? AND document_id=? AND version=?')
              .pluck().get(task_id, input.documentId, version) as string | undefined
            if (!snapshot) return { version, documentId: input.documentId }
            const { blocks, rootId } = JSON.parse(snapshot) as { blocks: { id: string; parentId: string | null; revision: number }[]; rootId: string }
            return { version, documentId: input.documentId, rootId, blocks: blocks.filter(block => block.id !== rootId).map(block => ({ ...block,
              body: call<LearningBlock>('host.learning.block', { material_id: input.documentId, document_id: input.documentId, version, block_id: block.id }),
            })) }
          })),
        } : undefined
        const trace = call<RunActivity>('host.run.activity', { run_id: request.run_id }).items.filter(item => item.type === 'tool')
        const fresh = after.filter(row => !before.some(item => item.document_id === row.document_id))
        let programIssue: string | undefined
        for (const { input, outcome } of edits) if (outcome.state === 'committed' && (input.documentId !== outcome.document.documentId || !after.some(item => item.document_id === input.documentId))) programIssue = 'COMMITTED_TARGET_MISMATCH'
        if (!programIssue && scenario.action === 'sidebar' && request.run_state === 'completed' && !replies.some(reply => ['learning-sidebar', 'learning-clarification'].includes(reply.delivery ?? '')) && turns.at(-1)?.nonemptyFinal === true)
          programIssue = 'BOUND_TERMINAL_TEXT_WITHOUT_REPLY'
        const observationIssue = ['running', 'queued'].includes(request.run_state) ? 'TEST_OBSERVATION_TIMEOUT' : undefined
        const providerIssue = [request.run_reason, turns.at(-1)?.fault].find(code => /MODEL_(?:NETWORK|PROVIDER|AUTHENTICATION|UNAVAILABLE|TEMPORARY|HTTP|TIMEOUT|REQUEST_TIMEOUT|RATE_LIMIT|CONTEXT_LENGTH|OUTPUT_LIMIT_REQUIRED|STREAM_(?:INTERRUPTED|MISSING))/u.test(code ?? ''))
        const rejected = trace.flatMap(item => item.error ? [{ tool: item.label, error: item.error }] : [])
        const last = turns.at(-1)
        const wireEmpty = scenario.action !== 'silent' && last?.wire?.finishes.includes('stop') && !last.wire.nonblankChars && !last.wire.toolFragments
        const result = programIssue ? 'program' : providerIssue ? 'provider' : observationIssue ? 'observation' : turns.length === 1 && wireEmpty ? 'gateway_empty' : 'collected'
        let fullMaterials: { title: string; blocks: LearningBlock[] }[] | undefined
        let fullContentIssue: string | undefined
        if (!['silent', 'sidebar', 'clarify'].includes(scenario.action) && (fresh.length || outcome && outcome.version !== original?.version)) {
          // Preserve the complete visible representation; manifests carry only fallbacks.
          try {
            fullMaterials = (fresh.length ? fresh : outcome ? [outcome] : []).map(document => ({
              title: catalogAfter.find(row => row.document_id === document.document_id)!.title,
              blocks: document.blocks.map(block => call<LearningBlock>('host.learning.block', { material_id: document.document_id,
                document_id: document.document_id, version: document.version, block_id: block.id })),
            }))
          } catch (error) { fullContentIssue = String(error) }
        }
        return { id: scenario.id, expected: scenario.action, result, programIssue, providerIssue, observationIssue, rejected, snapshotIncomplete: flow.delivery.next_cursor != null,
          elapsedMs: Date.now() - start, request, turns: structuredClone(turns), edits, trace, receipts: flow.delivery.items, before, after, pages, replies, fullMaterials, fullContentIssue, placementEvidence }
      })
      const { snapshot, ...observation } = observed
      rows.push({ ...snapshot, observation }); save()
      console.log(`${scenario.id}: ${snapshot.result} (${snapshot.request.run_state})`)
    } catch (error) { rows.push({ id: scenario.id, result: 'collection', error: String(error) }); save(); console.error(`${scenario.id}: ${error}`) }
    finally {
      // The row is already persisted. Environment shutdown cannot alter the observation.
      const pendingModelTurns = pending.size
      try {
        try { store?.close() } finally { modelService.close(); await Promise.allSettled(pending) }
        rmSync(root, { recursive: true, force: true })
        cleanup.push({ id: scenario.id, state: 'closed', atMs: Date.now(), pendingModelTurns })
      } catch (error) {
        cleanup.push({ id: scenario.id, state: 'failed', atMs: Date.now(), pendingModelTurns, error: String(error) })
      } finally { save() }
    }
  }
  try {
    await Promise.all(Array.from({ length: concurrency }, async (_, index) => { for (let i = index; i < cases.length; i += concurrency) await run(cases[i]!) }))
    expect(rows).toHaveLength(cases.length)
    expect(peakModelTurns).toBeLessThanOrEqual(concurrency)
    expect(cleanup.filter(item => item.state === 'closed')).toHaveLength(cases.length)
    collection = { state: 'collected' }
  } finally {
    collection = { ...collection, cleanup: 'per-sample-isolated-store-close', atMs: Date.now() }; save()
  }
}, Math.max(340_000, Math.ceil(cases.length / 2) * (observationMs + 10_000) + 20_000))

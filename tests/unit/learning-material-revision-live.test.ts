import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { expect, it } from 'vitest'
import type Database from 'better-sqlite3'
import { RuntimeStore } from '../../src/runtime/store'
import { runtimeFeatures } from '../../src/runtime/features'
import { ChatAdapter, ModelError, type Completion } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import type { LearningFragment, LearningMaterialPage } from '../../src/shared/learning-presentation'
import type { RunActivity, TaskMessagePage, TaskMessageText } from '../../src/shared/types'
import type { FlowDetail } from '../../src/shared/execution-flow'

// Opt in explicitly. The frozen prompts and scoring are not prompt-development fixtures.
const key = process.env.PLIUNA_REVIEW_GATEWAY_KEY, output = process.env.PLIUNA_REVISION_HOLDOUT_RESULT
const live = process.env.PLIUNA_REVISION_HOLDOUT === '1' && typeof key === 'string' && typeof output === 'string'
const model = process.env.PLIUNA_REVISION_HOLDOUT_MODEL ?? 'gettokens/deepseek-v4.1-flash'
type Case = { id: string; action: string; prompt: string; blocks?: string[]; second?: string[]; terms: string[]; forbidden?: string; alsoReply?: boolean; afterHeading?: string; beforeHeading?: string }
type Status = { request_id: string; run_id: string; run_state: string; run_reason?: string; state: string }
type ModelTurnEvidence = { startedMs: number; endedMs?: number; finish?: Completion['finish']; nonemptyFinal?: boolean; toolCalls?: number; fault?: string }
const cases = JSON.parse(readFileSync(process.env.PLIUNA_REVISION_HOLDOUT_CASES ?? new URL('../holdout/material-revision-cases.json', import.meta.url), 'utf8')) as Case[]
const complete = new Set(['completed', 'failed', 'blocked', 'partial', 'cancelled', 'interrupted'])
const stopped = (): Completion => ({ text: '', calls: [], finish: 'stop' })

it.skipIf(!live)('records tool choices and actual document outcomes on the frozen material revision holdout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-revision-holdout-')), adapter = new ChatAdapter(), gateway = adapter.complete.bind(adapter), modelService = new ModelService(adapter)
  const seeds = new Map<string, string[]>()
  const modelTurns = new Map<string, { start: number; turns: ModelTurnEvidence[] }>()
  adapter.complete = async (...args) => {
    if (args[0].id !== 'revision-seed') {
      const evidence = modelTurns.get(args[0].id)
      if (!evidence) return gateway(...args)
      const turn: ModelTurnEvidence = { startedMs: Date.now() - evidence.start }
      evidence.turns.push(turn)
      try {
        const response = await gateway(...args)
        turn.finish = response.finish; turn.toolCalls = response.calls.length
        if (response.finish === 'stop' && !response.calls.length) turn.nonemptyFinal = !!response.text.trim()
        return response
      } catch (error) {
        turn.fault = error instanceof ModelError ? error.code : 'UNEXPECTED_ADAPTER_FAILURE'
        throw error
      } finally { turn.endedMs = Date.now() - evidence.start }
    }
    const input = args[2].filter(message => message.role === 'user').at(-1)?.content ?? ''
    const blocks = seeds.get(input)
    if (!blocks) return stopped()
    const dedicated = args[3]?.some(tool => tool.function.name === 'publish_learning_material')
    const call: Completion = { ...stopped(), finish: 'tool_calls', calls: [{ id: 'seed', type: 'function', function: { name: dedicated ? 'publish_learning_material' : 'deliver_learning_reply', arguments: JSON.stringify({
      ...(dedicated ? {} : { delivery: 'new_material' }), title: 'Study notes', blocks: blocks.map(text => ({ kind: 'markdown', text })), finish: true,
    }) } }] }
    return call
  }
  const configuration = { base_url: 'http://127.0.0.1:3425/v1', context_tokens: 96_000, max_output_tokens: 8000, compatibility_profile: 'chat-max-tokens' as const }
  for (const id of ['revision-seed', ...cases.map(item => `revision-live-${item.id}`)]) modelService.configure({ type: 'model.configure', configuration: { ...configuration, id, wire_model_id: model }, api_key: key!, confirm_memory_only: true })
  const store = new RuntimeStore(root, modelService, runtimeFeatures({ PLIUNA_LEARNING_ENTRY: 'agent-authority' }), undefined, process.execPath)
  const db = (store as unknown as { db: Database.Database }).db
  const rows: object[] = []
  const save = () => writeFileSync(output!, JSON.stringify({ model, configuration, concurrency: 2, replyText: 'full-records', rows }, null, 2), { mode: 0o600 })
  mkdirSync(dirname(output!), { recursive: true })
  async function run(scenario: Case) {
    try {
      const task_id = store.create(`Holdout ${scenario.id}`).task.id
      const call = <T,>(type: string, data: object = {}) => store.handle({ type, task_id, ...data }) as T
      const submit = (text: string, model_config_id: string, current_material?: { document_id: string; version: string }, delivery = 'material') => call<Status>('request.submit', {
        request_key: randomUUID(), text, model_config_id, resource_ids: [], import_ids: [], learning_workspace: { delivery, ...(current_material ? { current_material } : {}) },
      })
      const status = (request_id: string) => call<Status>('request.status', { request_id })
      const catalog = () => call<LearningMaterialPage>('host.learning.materials').materials
      const contents = (material_id: string) => call<LearningFragment>('host.learning.fragment', { material_id })
      const wait = async (request: Status, timeout: number) => {
        const deadline = Date.now() + timeout
        while (!complete.has(request.run_state) && request.run_state !== 'waiting' && Date.now() < deadline) { await pause(350); request = status(request.request_id) }
        if (!complete.has(request.run_state) && request.run_state !== 'waiting') await call('run.cancel', { run_id: request.run_id })
        return request
      }
      for (const blocks of [scenario.blocks, scenario.second]) if (blocks) {
        const identity = `seed ${randomUUID()}`
        seeds.set(identity, blocks)
        const seed = await wait(submit(identity, 'revision-seed'), 8000)
        expect(seed.run_state).toBe('completed')
      }
      const before = catalog().map(row => contents(row.document_id))
      expect(before).toHaveLength(scenario.second ? 2 : scenario.blocks ? 1 : 0)
      const original = before[0]
      const current = original && before.length === 1 ? { document_id: original.document_id, version: original.version } : undefined
      const start = Date.now(), modelId = `revision-live-${scenario.id}`, turns: ModelTurnEvidence[] = []
      modelTurns.set(modelId, { start, turns })
      const request = await wait(submit(scenario.prompt, modelId, current, scenario.action === 'sidebar' ? 'sidebar' : 'material'), 95_000)
      const after = catalog().map(row => contents(row.document_id))
      const flow = call<FlowDetail>('host.execution.flow', { mode: 'locate', target: { kind: 'request', id: request.request_id } })
      const pages = flow.delivery.items.flatMap(({ result }) => result?.kind === 'history' ? [call<{ html: string }>('host.learning.view', {
        history_id: result.id, revision: result.version,
      }).html] : [])
      const outcome = original && after.find(row => row.document_id === original.document_id)
      const replies = call<TaskMessagePage>('host.messages.page').items.filter(item => item.request_id === request.request_id && item.role === 'assistant').map(item => {
        if (!item.truncated) return { delivery: item.delivery, text: item.text }
        // The timeline page only previews long replies. Judge the full visible message.
        let text = '', cursor: string | null = null
        do {
          const part: TaskMessageText = call<TaskMessageText>('host.messages.read', { message_id: item.id, ...(cursor ? { cursor } : {}) })
          text += part.text; cursor = part.next_cursor
        } while (cursor)
        return { delivery: item.delivery, text }
      })
      const operations = db.prepare(`SELECT o.input,o.outcome FROM harness_content_operations o WHERE o.task_id=? AND (
        o.principal=? OR o.principal IN (SELECT id FROM harness_work WHERE run_id=?)) ORDER BY o.rowid`).all(task_id, request.run_id, request.run_id) as { input: string; outcome: string }[]
      const edits = operations.map(row => ({ input: JSON.parse(row.input), outcome: JSON.parse(row.outcome) }))
      const committed = edits.filter(row => row.outcome.state === 'committed').flatMap(row => row.input.edits)
      const trace = call<RunActivity>('host.run.activity', { run_id: request.run_id }).items.filter(item => item.type === 'tool')
      const unchanged = before.every(row => after.some(item => JSON.stringify(item) === JSON.stringify(row)))
      const fresh = after.filter(row => !before.some(item => item.document_id === row.document_id))
      const body = (fragment?: LearningFragment) => fragment?.blocks.map(block => block.fallback).join('\n\n') ?? ''
      const comparableText = (value: string) => value.normalize('NFKC').toLowerCase().replace(/(?<=\d),(?=\d)/gu, '')
      const matches = (source: string) => scenario.terms.every(term => comparableText(source).includes(comparableText(term)))
      let programIssue: string | undefined
      for (const { input, outcome } of edits) if (outcome.state === 'committed' && (input.documentId !== outcome.document.documentId || !after.some(item => item.document_id === input.documentId))) programIssue = 'COMMITTED_TARGET_MISMATCH'
      let check = false
      switch (scenario.action) {
        case 'create': check = fresh.length === 1 && matches(body(fresh[0])); break
        case 'replace': check = !!outcome && !fresh.length && committed.some(edit => edit.type === 'replace' && edit.blockId === original!.blocks[0]!.id) && outcome.blocks[1]?.fallback === scenario.blocks![1] && matches(outcome.blocks[0]?.fallback ?? '') && !outcome.blocks[0]?.fallback.includes(scenario.forbidden ?? '利益も必ず増える') && (!scenario.alsoReply || replies.some(reply => reply.delivery === 'learning-sidebar')); break
        case 'insert': {
          const next = body(outcome), term = next.indexOf(scenario.terms[0]!), boundary = scenario.afterHeading ?? (scenario.id === 'insert-inside' ? '## Range' : '## 古典条件作用'), following = scenario.beforeHeading ?? (scenario.id === 'insert-inside' ? '## Graph' : '## 操作条件作用')
          const keepsOriginal = scenario.afterHeading ? scenario.blocks!.flatMap(block => block.split('\n\n')).every(section => next.includes(section))
            : scenario.id === 'insert-inside' ? next.includes(scenario.blocks![0]!.split('\n\n## Graph')[0]!) && next.includes(`## Graph\n\nThe graph starts at the origin.`) : scenario.blocks!.every(block => next.includes(block))
          check = !!outcome && !fresh.length && committed.some(edit => edit.type === 'insert') && keepsOriginal && term > next.indexOf(boundary) && term < next.indexOf(following) && matches(next.slice(next.indexOf(boundary), next.indexOf(following)))
          break
        }
        case 'separate': check = fresh.length === 1 && unchanged && matches(body(fresh[0])); break
        case 'clarify': check = !fresh.length && unchanged && !pages.length && replies.some(reply => reply.delivery === 'learning-clarification' && !!reply.text.trim()); break
        case 'sidebar': check = unchanged && !fresh.length && replies.some(reply => reply.delivery === 'learning-sidebar' && matches(reply.text)); break
        case 'silent': check = request.run_state === 'completed' && unchanged && !fresh.length && !pages.length && !replies.length; break
      }
      const sidebar = replies.some(reply => reply.delivery === 'learning-sidebar'), clarification = replies.some(reply => reply.delivery === 'learning-clarification')
      const wrongRoute = (scenario.action === 'sidebar' || scenario.action === 'clarify' || scenario.action === 'silent') && (!unchanged || !!fresh.length || !!pages.length)
        || ['replace', 'insert'].includes(scenario.action) && (!!fresh.length || !!pages.length)
        || scenario.action === 'separate' && (!unchanged || !!pages.length)
        || scenario.action === 'silent' && !!replies.length
      const missingDelivery = !check && !wrongRoute && ({ sidebar: !sidebar, clarify: !clarification, create: !fresh.length, separate: !fresh.length,
        replace: !committed.some(edit => edit.type === 'replace') || !!scenario.alsoReply && !sidebar, insert: !committed.some(edit => edit.type === 'insert') }[scenario.action] ?? false)
      if (!programIssue && scenario.action === 'sidebar' && request.run_state === 'completed' && !sidebar && !clarification && turns.at(-1)?.nonemptyFinal === true)
        programIssue = 'BOUND_TERMINAL_TEXT_WITHOUT_REPLY'
      const observationIssue = ['running', 'queued'].includes(request.run_state) ? 'TEST_OBSERVATION_TIMEOUT' : undefined
      const providerIssue = [request.run_reason, ...turns.map(turn => turn.fault)].find(code => /MODEL_(?:NETWORK|PROVIDER|AUTHENTICATION|UNAVAILABLE|TEMPORARY|HTTP|REQUEST_TIMEOUT|RATE_LIMIT)/u.test(code ?? ''))
      const rejected = trace.flatMap(item => item.error ? [{ tool: item.label, error: item.error }] : [])
      const result = programIssue ? 'program' : providerIssue ? 'provider' : observationIssue ? 'observation' : check ? 'pass' : wrongRoute ? 'wrong_route' : missingDelivery ? 'missing' : 'agent_review'
      rows.push({ id: scenario.id, expected: scenario.action, result, deliveryPassed: check, programIssue, providerIssue, observationIssue, wrongRoute, missingDelivery, rejected,
        elapsedMs: Date.now() - start, request, turns: structuredClone(turns), edits, trace, before, after, pages, replies })
      save(); console.log(`${scenario.id}: ${result} (${request.run_state})`)
      if (request.run_state === 'waiting') await call('run.cancel', { run_id: request.run_id })
    } catch (error) { rows.push({ id: scenario.id, result: 'collection', error: String(error) }); save(); console.error(`${scenario.id}: ${error}`) }
  }
  try {
    await Promise.all([0, 1].map(async index => { for (let i = index; i < cases.length; i += 2) await run(cases[i]!) }))
    expect(rows).toHaveLength(cases.length)
    expect(rows.filter(row => 'result' in row && row.result === 'collection')).toEqual([])
  } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
}, Math.max(340_000, Math.ceil(cases.length / 2) * 105_000 + 20_000))

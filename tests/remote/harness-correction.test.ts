import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ChatAdapter, type ChatMessage } from '../../src/runtime/model/adapter'
import { runAgent, RunBudget, type AgentHost } from '../../src/runtime/model/agent'
import { compactContext, recordedMessage, type InstalledSummary } from '../../src/runtime/model/context'
import { ModelService } from '../../src/runtime/model/service'
import { createRunnerDiagnostic, type RunnerDiagnosticResult } from '../../src/runtime/runner/diagnostic'
import { RuntimeStore } from '../../src/runtime/store'
import { formatDeliveryNotice } from '../../src/renderer/src/model-errors'
import type { MessageRequestState, TaskMessagePage } from '../../src/shared/types'
import { frame } from '../helpers/model-server'

const baseUrl = process.env.PLIUNA_REMOTE_BASE_URL
const apiKey = process.env.PLIUNA_REMOTE_API_KEY
const modelIds = [...new Set((process.env.PLIUNA_REMOTE_MODELS ?? '').split(',').map(id => id.trim()).filter(Boolean))]
const compatibility = process.env.PLIUNA_REMOTE_PROFILE ?? 'chat-max-tokens'
if (!baseUrl || !apiKey || !modelIds.length || !['chat-max-tokens', 'chat-max-completion-tokens'].includes(compatibility)) {
  throw Error('Set PLIUNA_REMOTE_BASE_URL, PLIUNA_REMOTE_API_KEY, PLIUNA_REMOTE_MODELS and optionally PLIUNA_REMOTE_PROFILE')
}
if (modelIds.length < 3) throw Error('Set PLIUNA_REMOTE_MODELS to at least three distinct remote model IDs')
const url = new URL(baseUrl)
if (url.protocol !== 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('An HTTPS remote API is required')

const task = 'synthetic-test'
const user = (content: string): ChatMessage => ({ role: 'user', content })
const stream = (delta: object, finish: 'stop' | 'tool_calls'): Response => new Response(
  frame({ role: 'assistant', ...delta }) + frame({}, finish) + 'data: [DONE]\n\n',
  { headers: { 'content-type': 'text/event-stream' } }
)

function connect(wireModelId: string, firstFault?: () => Response, correctionFault?: () => Response) {
  const requests: { messages: ChatMessage[]; status: number; injected: boolean; relayed: boolean }[] = []
  let attempts = 0
  const adapter = new ChatAdapter(async (input, options) => {
    if (++attempts > 4) throw Error('Synthetic scenario exceeded its request limit')
    const { messages } = JSON.parse(String(options?.body)) as { messages: ChatMessage[] }
    const local = requests.length === 0 && firstFault
    const response = local ? local() : await fetch(input, options)
    const replace = !local && requests.length === 1 && response.ok && correctionFault
    requests.push({ messages, status: response.status, injected: !!(local || replace), relayed: !local })
    if (replace) { await response.body?.cancel(); return replace() }
    return response
  })
  const service = new ModelService(adapter)
  service.configure({ type: 'model.configure', configuration: {
    id: 'remote-test', base_url: baseUrl, wire_model_id: wireModelId, context_tokens: 32_768,
    max_output_tokens: 4096, compatibility_profile: compatibility, limits: { request_timeout_ms: 50_000 }
  }, api_key: apiKey, confirm_memory_only: true })
  const lease = service.acquire('remote-test', 'main')
  return { service, lease, requests, close() { lease.release(); service.close() } }
}

function agentHost() {
  const events: { kind: string; payload: Record<string, unknown> }[] = []
  const dispatched: unknown[] = []
  const host: AgentHost = {
    valid() {}, state() {}, budget() {},
    record(kind, payload) { events.push({ kind, payload }) },
    async tool(request) {
      dispatched.push(request)
      return { execution: 'success', delivery: 'delivered', data: { synthetic: true } }
    }
  }
  return { events, dispatched, host }
}

function expectRemoteCorrection(connection: ReturnType<typeof connect>, layer: string, path: string, injected: boolean) {
  const [initial, correction] = connection.requests
  expect(initial).toMatchObject({ status: 200, injected })
  expect(correction).toMatchObject({ status: 200, injected: false })
  expect(initial?.messages.some(message => message.content?.includes('"next_action"'))).toBe(false)
  expect(correction?.messages.some(message => message.content?.includes(`"layer":"${layer}"`) && message.content.includes(`"path":"${path}"`))).toBe(true)
}

const resource = (name: string) => ({ display_name: name, content: { type: 'text', text: 'Synthetic fixture 😀' } })
const injectedWrite = (index: number, id: string, input: string, field: 'input_json' | 'input' = 'input_json') => ({
  index, id, type: 'function', function: { name: 'write', arguments: JSON.stringify({ operation: 'resource.create', [field]: input }) }
})
const decisionPrompt = user('This is a synthetic test. After reading the supplied tool results, do not call any more tools. Reply with FIXTURE_ACCEPTED if all results show execution success, or FIXTURE_REJECTED if any result shows not_executed. Do not include any task data.')
const finalText = (events: ReturnType<typeof agentHost>['events']): unknown => events.filter(event => event.kind === 'message.assistant').at(-1)?.payload.text

describe.each(modelIds)('%s through the remote Chat Completions API', wireModelId => {
  it.each([false, true])('notifies only if the real RuntimeStore cannot deliver (inject blocked correction: %s)', async blocked => {
    const rejected = (id: string) => () => stream({ tool_calls: [{ index: 0, id, type: 'function', function: {
      name: 'list', arguments: JSON.stringify({ kind: 'event', filters: { name_query: 'synthetic-filter' } })
    } }] }, 'tool_calls')
    const directory = mkdtempSync(join(tmpdir(), 'pliuna-remote-delivery-'))
    const connection = connect(wireModelId, rejected('bad-list'), blocked ? rejected('repeat-list') : undefined)
    connection.lease.release()
    const store = new RuntimeStore(directory, connection.service, { viewReplacement: true, runner: { productionRuns: 1, collator: 'rule', diagnostics: false, conversationRouting: true } })
    try {
      const taskId = store.create('Synthetic delivery').task.id
      const { request_id } = store.handle({ type: 'request.submit', task_id: taskId, model_config_id: connection.lease.id, resource_ids: [], import_ids: [],
        text: 'Synthetic contract test: return a direct reply with the word ORCHID. Use the reply route and no tools.' }) as { request_id: string }
      const status = () => store.handle({ type: 'request.status', task_id: taskId, request_id }) as Omit<MessageRequestState, 'id'> & { run_state?: string }
      await vi.waitFor(() => expect(status()).toMatchObject(blocked ? { state: 'rejected', code: 'MODEL_FORMAT_UNRESOLVED' } : { state: 'started', run_state: 'completed' }), { timeout: 130_000, interval: 100 })
      expect(connection.requests.map(({ status, injected, relayed }) => ({ status, injected, relayed }))).toEqual([
        { status: 200, injected: true, relayed: false }, { status: 200, injected: blocked, relayed: true }
      ])
      const rejection = connection.requests[1]?.messages.at(-1)
      expect(rejection).toMatchObject({ role: 'tool', tool_call_id: 'bad-list' })
      expect(JSON.parse(rejection?.content ?? '{}')).toMatchObject({ execution: 'not_executed', error: { code: 'UNSUPPORTED_FILTER', diagnostic: { issues: [{ path: '/filters', fix: expect.any(String) }] } } })
      expect(rejection?.content).not.toContain('synthetic-filter')
      expect(formatDeliveryNotice(status())).toBe(blocked ? '本次请求未完成。已交付的成果保留，无需处理。' : undefined)
      const page = store.handle({ type: 'host.messages.page', task_id: taskId }) as TaskMessagePage
      const answers = page.items.filter(message => message.role === 'assistant')
      if (blocked) expect(answers).toEqual([])
      else expect(answers).toEqual([expect.objectContaining({ text: expect.stringMatching(/ORCHID/i) })])
      const snapshot = store.snapshot(taskId)
      expect(snapshot.approvals).toEqual([])
      expect(snapshot.surface_updates).toEqual([])
    } finally { await store.shutdown(); connection.close(); rmSync(directory, { recursive: true, force: true }) }
  })

  it('continues remotely after a fixed batch of repaired inputs and one legal control', async () => {
    const escapedResource = { display_name: 'escape', content: { type: 'text', text: String.raw`Synthetic formula: $\arg\max$` } }
    const fixtures = [
      { id: 'bom', rule: 'leading_bom', edit: (text: string) => '\uFEFF' + text },
      { id: 'fence', rule: 'json_fence', edit: (text: string) => '```json\r\n' + text + '\r\n```' },
      { id: 'comma', rule: 'trailing_comma', edit: (text: string) => text.slice(0, -1) + ',}' },
      { id: 'closing', rule: 'extra_closing_delimiter', edit: (text: string) => text + '}', field: 'input' as const },
      { id: 'escape', rule: 'invalid_escape', edit: (text: string) => text.replace('\\\\arg', '\\arg').replace('\\\\max', '\\max'), field: 'input' as const },
      { id: 'control', rule: null, edit: (text: string) => text }
    ]
    const expectedResource = (id: string) => id === 'escape' ? escapedResource : resource(id)
    const connection = connect(wireModelId, () => stream({ tool_calls: fixtures.map(({ id, edit, field }, index) => injectedWrite(index, id, edit(JSON.stringify(expectedResource(id))), field)) }, 'tool_calls'))
    const { host, dispatched, events } = agentHost()
    try {
      await runAgent(connection.service, connection.lease, task, [decisionPrompt], host, AbortSignal.timeout(165_000))
      expect(connection.requests.map(({ injected, status }) => ({ injected, status }))).toEqual([{ injected: true, status: 200 }, { injected: false, status: 200 }])
      const results = connection.requests[1]!.messages.filter(message => message.role === 'tool')
      expect(results.map(({ tool_call_id }) => tool_call_id)).toEqual(fixtures.map(({ id }) => id))
      expect(results.map(({ content }) => JSON.parse(content ?? '{}'))).toMatchObject(fixtures.map(() => ({ execution: 'success', delivery: 'delivered' })))
      expect(dispatched).toEqual(fixtures.map(({ id }) => ({ type: 'write', input: { type: 'resource.create', ...expectedResource(id) } })))
      expect(events.filter(event => event.kind === 'model.input.normalized').map(({ payload }) => ({ id: payload.tool_call_id, rules: payload.rules, validation: payload.validation }))).toMatchObject(
        fixtures.filter(({ rule }) => rule !== null).map(({ id, rule }) => ({ id, validation: 'accepted', rules: [{ rule }] }))
      )
      expect(events.some(event => event.kind === 'model.format.rejected')).toBe(false)
      expect(finalText(events)).toMatch(/\bFIXTURE_ACCEPTED\b/)
    } finally { connection.close() }
  })

  it.each([
    ['multiple edits', '{"content":[1,],}', 'INVALID_JSON'],
    ['duplicate keys', String.raw`{"display_name":"one","display_\u006eame":"two"}`, 'DUPLICATE_KEY'],
    ['truncation', '{"content":', 'INVALID_JSON'],
    ['prose outside a fence', 'Comment\n```json\n{}\n```', 'INVALID_JSON'],
    ['contract error after a repair', '{"display_name":"fixture","content":{"type":"text"},}', 'REQUIRED_FIELD']
  ])('returns an actionable rejection to the remote model without dispatch: %s', async (_shape, input, code) => {
    const connection = connect(wireModelId, () => stream({ tool_calls: [injectedWrite(0, 'rejected', input)] }, 'tool_calls'))
    const { host, dispatched, events } = agentHost()
    try {
      await runAgent(connection.service, connection.lease, task, [decisionPrompt], host, AbortSignal.timeout(165_000))
      expect(connection.requests.map(({ injected, status }) => ({ injected, status }))).toEqual([{ injected: true, status: 200 }, { injected: false, status: 200 }])
      const results = connection.requests[1]!.messages.filter(message => message.role === 'tool')
      expect(results).toMatchObject([{ tool_call_id: 'rejected' }])
      expect(JSON.parse(results[0]?.content ?? '{}')).toMatchObject({ execution: 'not_executed', error: { diagnostic: {
        layer: 'operation_input', issues: expect.arrayContaining([expect.objectContaining({ code, fix: expect.any(String) })]), next_action: { kind: 'resubmit_tool_call' }
      } } })
      expect(dispatched).toEqual([])
      expect(events.filter(event => event.kind === 'model.format.rejected')).toHaveLength(1)
      expect(finalText(events)).toMatch(/\bFIXTURE_REJECTED\b/)
    } finally { connection.close() }
  })

  it('uses tool-result diagnostics to correct a remote model’s invalid nested write', async () => {
    const connection = connect(wireModelId), { host, dispatched, events } = agentHost()
    try {
      await runAgent(connection.service, connection.lease, task, [user(
        'This is a synthetic contract test; no real resource is stored. The goal is a text resource named Fixture with the text BLUEBIRD. For the first reply, intentionally call write exactly once with {"operation":"resource.create","input":{"display_name":"Fixture","content":{"type":"text"}}}. Leave the text field absent to exercise validation. Use the returned tool feedback to complete the goal. After a successful tool result, finish with a short plain text reply.'
      )], host, AbortSignal.timeout(165_000))
      expectRemoteCorrection(connection, 'operation_input', '/content/text', false)
      expect(dispatched).toEqual([{ type: 'write', input: { type: 'resource.create', display_name: 'Fixture', content: { type: 'text', text: 'BLUEBIRD' } } }])
      const first = events.find(event => event.kind === 'model.response')?.payload.message as ChatMessage | undefined
      const rejection = connection.requests[1]?.messages.find(message => message.role === 'tool')
      expect(first?.tool_calls).toHaveLength(1)
      expect(rejection?.tool_call_id).toBe(first?.tool_calls?.[0]?.id)
      expect(JSON.parse(rejection?.content ?? '{}')).toMatchObject({ execution: 'not_executed', error: { diagnostic: { next_action: { kind: 'resubmit_tool_call' } } } })
      expect(connection.requests).toHaveLength(3)
    } finally { connection.close() }
  })

  it('reconstructs an injected invalid whole batch without dispatching fake calls', async () => {
    const connection = connect(wireModelId, () => stream({ tool_calls: [
      { index: 0, id: 'injected-valid', type: 'function', function: { name: 'list', arguments: '{"kind":"resource"}' } },
      { index: 1, id: 'injected-invalid', type: 'function', function: { name: 'list', arguments: '{"kind":}' } }
    ] }, 'tool_calls'))
    const { host, dispatched } = agentHost()
    try {
      await runAgent(connection.service, connection.lease, task, [user('List capabilities once with the list tool. After receiving its result, finish with a brief acknowledgement. This is a synthetic fixture.')], host, AbortSignal.timeout(165_000))
      expectRemoteCorrection(connection, 'tool_batch', '/tool_calls/1/function/arguments', true)
      expect(connection.requests[1]?.messages.map(message => message.role)).toEqual(['system', 'user', 'system'])
      expect(dispatched).toMatchObject([{ type: 'list', input: { kind: 'capability' } }])
      expect(connection.requests).toHaveLength(3)
    } finally { connection.close() }
  })

  it('installs a remote summary after one injected empty result', async () => {
    const connection = connect(wireModelId, () => stream({ content: '' }, 'stop'))
    const message = recordedMessage({ id: 'goal', sequence: 1, kind: 'message.user', payload: { text: 'Continue the synthetic Orchid inventory tomorrow.' } })!
    const summaries: InstalledSummary[] = []
    try {
      await compactContext(connection.service, connection.lease, task, new RunBudget(connection.lease.config), AbortSignal.timeout(165_000), [{ role: 'system', content: 'Synthetic fixture only.' }, message], 1, undefined, {
        valid() {}, state() {}, budget() {}, install(summary) { summaries.push(summary) }
      })
      expectRemoteCorrection(connection, 'model_result', '', true)
      expect(connection.requests).toHaveLength(2)
      expect(summaries).toHaveLength(1)
      expect(summaries[0]?.text.trim()).not.toBe('')
    } finally { connection.close() }
  })

  it('accepts a corrected remote Runner Diagnostic without granting permissions', async () => {
    const connection = connect(wireModelId, () => stream({ content: '{"version":1,"automatic_replay":true}' }, 'stop'))
    const diagnostic = createRunnerDiagnostic({
      task_id: task, request_id: 'goal', work_id: 'work', intent_revision: 1, plan_revision: 1,
      reason: 'suspected_stall', pattern: 'read', through_sequence: 1, model_diagnosis: 'eligible', required_role: 'diagnostic',
      automatic_replay: false, execution_permission: false, recovery_permission: false,
      calls: [{ record_id: 'evidence-1', sequence: 1, at: 1, call_id: 'call-1', plan_revision: 1,
        owner: { purpose: 'production', task_id: task, request_id: 'goal', intent_revision: 1, run_id: 'run', work_id: 'work', attempt_id: 'try', role: 'producer' }
      }]
    })
    const { host, dispatched } = agentHost(), results: RunnerDiagnosticResult[] = []
    try {
      await runAgent(connection.service, connection.lease, task, diagnostic.initial(), { ...host, context: diagnostic.context, allowFormatCorrection: diagnostic.allowCorrection }, AbortSignal.timeout(165_000), undefined, {
        profile: diagnostic.profile, onResult(result) { results.push(result) }
      })
      expectRemoteCorrection(connection, 'model_result', '/automatic_replay', true)
      expect(connection.requests).toHaveLength(2)
      expect(dispatched).toEqual([])
      expect(results).toMatchObject([{ evidence_record_ids: ['evidence-1'], automatic_replay: false, execution_permission: false, recovery_permission: false }])
    } finally { connection.close() }
  })

  it('verifies the approval role after one injected malformed sample', async () => {
    const connection = connect(wireModelId, () => stream({ content: '{"decision":"escalate"}' }, 'stop'))
    try {
      connection.lease.release()
      expect(await connection.service.test(connection.lease.id, 'approval')).toMatchObject({ enabled: true, role: 'approval' })
      expectRemoteCorrection(connection, 'model_result', '/reason', true)
      expect(connection.requests).toHaveLength(2)
    } finally { connection.close() }
  })
})

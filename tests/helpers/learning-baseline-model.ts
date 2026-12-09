import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { learningBaselineToolTrace } from './learning-baseline-tool-trace'

const model = 'deepseek-v4.1-flash'
const providerRevision = 'deepseek-v4-1-flash-1017'
const modelId = 'learning-baseline-main'
const authorization = 'Bearer isolated-learning-baseline'

interface Usage { prompt_tokens: number; completion_tokens: number }
interface Exchange {
  status: number | null; provider_model: string | null; usage: Usage | null
  estimated_input: number; reserved_output: number | null; settled: boolean; started_ms: number; ended_ms?: number
  protocol: { finishes: string[]; call_delta: boolean; reasoning_delta: boolean; done: boolean }; transport_failure?: string
  tool_results: (ReturnType<ReturnType<typeof learningBaselineToolTrace>['receipts']>[number]['observation'] & { issue_paths?: string[] })[]
  call_frames: { index: number; tool?: string; argument_bytes: number }[]
  finished_calls: { tool: string; identity: number; occurrence: number; duplicate: boolean }[]
}
const knownFinishes = new Set(['stop', 'tool_calls', 'function_call', 'length', 'content_filter'])
const publicationFields = new Set(['arguments', 'pages', 'slot', 'source_keys', 'title', 'paragraphs', 'question', 'bundle', 'profile', 'html', 'css', 'state', 'schema', 'initial', 'compatibility_version', 'forms', 'behaviors', 'references', 'export'])
function publicationIssuePaths(fields: unknown): string[] | undefined {
  if (!Array.isArray(fields)) return undefined
  const paths = fields.slice(0, 8).flatMap(entry => {
    const path = entry?.path
    if (typeof path !== 'string' || !path.startsWith('/arguments') || path.length > 256) return []
    return [path.split('/').slice(1, 10).map(part => publicationFields.has(part) ? part : /^\d{1,3}$/.test(part) ? '#' : '*').join('/')]
  })
  return paths.length ? [...new Set(paths)] : undefined
}
function transportCode(error: unknown) {
  if (!(error instanceof Error)) return 'UnknownError'
  if (['TimeoutError', 'AbortError'].includes(error.name)) return error.name
  const cause = error.cause as { code?: string } | undefined
  return cause?.code && /^[A-Z][A-Z0-9_]{1,47}$/.test(cause.code) ? cause.code : 'TransportError'
}

export function approvedLearningBaselineUpstream(base: string, approvedOrigin: string | undefined) {
  const upstream = new URL(base)
  if (upstream.protocol !== 'https:' || upstream.username || upstream.password || upstream.search || upstream.hash || upstream.origin !== approvedOrigin) {
    throw Error('BASELINE_UPSTREAM_NOT_APPROVED')
  }
  upstream.pathname = upstream.pathname.replace(/\/$/, '') + '/chat/completions'
  return upstream
}

export async function learningBaselineModel(profile: string) {
  // Read only the explicitly chosen connection. Neither the credential nor its
  // upstream URL is sent to Electron, copied to a fixture, or logged.
  const settings = JSON.parse(await readFile(join(profile, 'settings.json'), 'utf8'))
  const saved = settings.connections?.find((item: { configuration: { id: string; wire_model_id: string } }) =>
    item.configuration.id === 'test' && item.configuration.wire_model_id === model)
  const config = saved?.configuration
  if (!config || config.compatibility_profile !== 'chat-max-tokens') throw Error('BASELINE_CONFIGURATION_CHANGED')
  const upstream = approvedLearningBaselineUpstream(config.base_url, process.env.PLIUNA_LEARNING_BASELINE_APPROVED_ORIGIN)
  const auth = JSON.parse(await readFile(join(profile, 'auth.json'), 'utf8'))
  const key: unknown = auth.credentials?.[(settings.channels?.find((item: { id: string }) => item.id === config.channel_id) ?? saved)?.credential]
  if (typeof key !== 'string' || !key) throw Error('BASELINE_CONNECTION_INVALID')
  let active: ReturnType<typeof group> | undefined
  const server = createServer(async (request, response) => {
    const current = active
    if (!current || request.method !== 'POST' || request.url !== '/v1/chat/completions' || request.headers.authorization !== authorization) {
      response.writeHead(403).end(); return
    }
    const abort = new AbortController()
    response.once('close', () => abort.abort())
    let item: Exchange | undefined
    try {
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of request) {
        bytes += chunk.length
        if (bytes > 1024 * 1024) { response.writeHead(413).end(); return }
        chunks.push(chunk)
      }
      const raw = Buffer.concat(chunks), body = JSON.parse(raw.toString('utf8'))
      const reserved_output = body.max_tokens ?? null
      if (body.model !== model || body.stream !== true || !Array.isArray(body.messages)
        || reserved_output !== null && (!Number.isSafeInteger(reserved_output) || reserved_output < 1)) {
        response.writeHead(400).end(); return
      }
      // Use the legacy host's conservative UTF-8 bytes + envelope estimate as
      // the admission reserve until the provider reports actual usage.
      const estimated_input = raw.length + 256
      if (active !== current || !current.admit(estimated_input, reserved_output ?? 0)) {
        current.denied++
        response.writeHead(429).end(); return
      }
      // Keep only wire shape and contract codes, never tool arguments or bodies.
      const offered = new Set(Array.isArray(body.tools) ? body.tools.map((tool: any) => tool.function?.name) : [])
      for (const name of offered) if (typeof name === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(name)) current.knownTools.add(name)
      const toolName = (name: unknown) => typeof name === 'string' && current.knownTools.has(name) ? name : 'other'
      const tool_results = current.trace.receipts(body.messages, toolName).map(({ fields, observation }) => {
        const issuePaths = ['publish_learning_pages', 'publish_learning_content'].includes(observation.tool) && publicationIssuePaths(fields)
        return { ...observation, ...(issuePaths ? { issue_paths: issuePaths } : {}) }
      })
      item = { status: null, provider_model: null, usage: null, estimated_input, reserved_output, settled: false,
        started_ms: Math.round(performance.now() - current.started),
        protocol: { finishes: [], call_delta: false, reasoning_delta: false, done: false }, tool_results, call_frames: [], finished_calls: [] }
      current.exchanges.push(item)
      const upstreamResponse = await fetch(upstream, {
        method: 'POST', redirect: 'error', signal: abort.signal,
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: raw
      })
      item.status = upstreamResponse.status
      if (!upstreamResponse.ok || !upstreamResponse.body) {
        await upstreamResponse.body?.cancel(); response.writeHead(upstreamResponse.status).end(); return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const reader = upstreamResponse.body.getReader(), decoder = new TextDecoder()
      let pending = ''
      const argumentsByIndex = new Map<number, string>()
      const namesByIndex = new Map<number, string>()
      const providerIds = new Map<number, string>()
      let recorded = false
      const recordFinishedCalls = () => {
        if (recorded || !item!.protocol.finishes.some(finish => finish === 'tool_calls' || finish === 'function_call')) return
        recorded = true
        for (const frame of item!.call_frames) {
          const args = argumentsByIndex.get(frame.index), name = namesByIndex.get(frame.index)
          if (!name || args === undefined) continue
          const identity = current.trace.finish(name, args, providerIds.get(frame.index))
          item!.finished_calls.push({ tool: toolName(name), ...identity })
        }
      }
      const parse = (line: string) => {
        if (!line.startsWith('data:')) return
        try {
          const raw = line.slice(5).trim()
          if (raw === '[DONE]') { item!.protocol.done = true; recordFinishedCalls(); return }
          const event = JSON.parse(raw)
          for (const choice of Array.isArray(event.choices) ? event.choices : []) {
            if (choice?.index !== 0) continue
            if (Array.isArray(choice.delta?.tool_calls) && choice.delta.tool_calls.length) {
              item!.protocol.call_delta = true
              for (const call of choice.delta.tool_calls) {
                if (!Number.isSafeInteger(call?.index) || call.index < 0 || call.index > 32) continue
                if (typeof call.id === 'string' && call.id.length <= 256) providerIds.set(call.index, call.id)
                let seen = item!.call_frames.find(value => value.index === call.index)
                if (!seen) { seen = { index: call.index, argument_bytes: 0 }; item!.call_frames.push(seen) }
                if (typeof call.function?.name === 'string' && call.function.name.length <= 128) {
                  const name = (namesByIndex.get(call.index) ?? '') + call.function.name
                  if (name.length <= 128) { namesByIndex.set(call.index, name); seen.tool = toolName(name) }
                }
                if (typeof call.function?.arguments === 'string') {
                  seen.argument_bytes += Buffer.byteLength(call.function.arguments)
                  if (seen.argument_bytes <= 256 * 1024) argumentsByIndex.set(call.index, (argumentsByIndex.get(call.index) ?? '') + call.function.arguments)
                  else argumentsByIndex.delete(call.index)
                }
              }
            }
            if (typeof choice.delta?.reasoning_content === 'string' && choice.delta.reasoning_content.length) item!.protocol.reasoning_delta = true
            if (choice.finish_reason != null && item!.protocol.finishes.length < 8)
              item!.protocol.finishes.push(knownFinishes.has(choice.finish_reason) ? choice.finish_reason : 'other')
          }
          if (typeof event.model === 'string' && item!.provider_model !== 'unexpected') item!.provider_model = event.model === providerRevision ? providerRevision : 'unexpected'
          if (Number.isSafeInteger(event.usage?.prompt_tokens) && event.usage.prompt_tokens >= 0
            && Number.isSafeInteger(event.usage?.completion_tokens) && event.usage.completion_tokens >= 0) {
            item!.usage = { prompt_tokens: event.usage.prompt_tokens, completion_tokens: event.usage.completion_tokens }
          }
        } catch { /* The host still receives the original stream for validation. */ }
      }
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        pending += decoder.decode(value, { stream: true })
        const lines = pending.split('\n')
        pending = lines.pop()!
        lines.forEach(parse)
        if (pending.length > 1024 * 1024) throw Error('BASELINE_FRAME_TOO_LARGE')
        response.write(value)
      }
      parse(pending + decoder.decode())
      recordFinishedCalls()
      item.settled = true
      response.end()
    } catch (error) {
      if (item?.protocol.done && item.usage) item.settled = true
      else if (item) item.transport_failure = transportCode(error)
      abort.abort()
      if (!response.headersSent) response.writeHead(502)
      response.end()
    } finally {
      if (item) item.ended_ms = Math.round(performance.now() - current.started)
    }
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as { port: number }).port
  return {
    configuration: { id: modelId, base_url: `http://127.0.0.1:${port}/v1`, wire_model_id: model, ...(config.context_tokens === undefined ? {} : { context_tokens: config.context_tokens as number }),
      ...(config.max_output_tokens === undefined ? {} : { max_output_tokens: config.max_output_tokens as number }), compatibility_profile: 'chat-max-tokens' as const, ...(config.limits === undefined ? {} : { limits: config.limits }) },
    apiKey: 'isolated-learning-baseline', providerRevision,
    begin(maxCalls: number, maxTokens: number, started = performance.now()) { active = group(maxCalls, maxTokens, started); return active },
    end() { active = undefined },
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) })
  }
}

function group(maxCalls: number, maxTokens: number, started: number) {
  const exchanges: Exchange[] = []
  const trace = learningBaselineToolTrace()
  return {
    started, exchanges, knownTools: new Set<string>(), denied: 0, trace,
    snapshot() { return { maxCalls, maxTokens, exchanges, denied: this.denied } },
    admit(input: number, output: number) {
      const committed = exchanges.reduce((sum, item) => sum + (item.settled && item.usage
        ? item.usage.prompt_tokens + item.usage.completion_tokens : item.estimated_input + (item.reserved_output ?? 0)), 0)
      return exchanges.length < maxCalls && committed + input + output <= maxTokens
        && !exchanges.some(item => item.provider_model === 'unexpected')
    }
  }
}

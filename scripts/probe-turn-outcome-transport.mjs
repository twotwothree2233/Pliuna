import { writeFile } from 'node:fs/promises'

const [output, mode = 'tools', filter] = process.argv.slice(2)
const key = process.env.PLIUNA_REVIEW_GATEWAY_KEY
if (!output || !key || !['tools', 'schema'].includes(mode)) throw Error('Set PLIUNA_REVIEW_GATEWAY_KEY; pass evidence path [tools|schema]')
const rawLimit = process.env.PLIUNA_ACCEPTANCE_OUTPUT_TOKENS
const outputLimit = rawLimit === undefined ? undefined : Number(rawLimit)
if (rawLimit !== undefined && (!/^\d+$/u.test(rawLimit) || !Number.isSafeInteger(outputLimit) || outputLimit < 1)) throw Error('Invalid PLIUNA_ACCEPTANCE_OUTPUT_TOKENS')
const headers = { 'content-type': 'application/json', authorization: `Bearer ${key}` }
const define = (name, properties = {}, required = Object.keys(properties)) => ({ type: 'function', function: { name,
  description: `Probe fixture: ${name}`, parameters: { type: 'object', properties, required, additionalProperties: false } } })
const tools = [define('record_note', { label: { type: 'string' }, after: { type: 'string', enum: ['finish', 'continue'] } }),
  define('read_marker', { label: { type: 'string' } }), define('finish_work')]
const select = name => ({ type: 'function', function: { name } })
const probes = [
  ['constraint', 'Write the word blue as plain text without calling any tool.', 'required'],
  ['select', 'Use read_marker with label amber; do not use any other tool.', 'required'],
  ['combined', 'Use record_note with label cobalt and after finish. Use one call.', 'required'],
  ['batch', 'In this single response, call read_marker with label lime and also call record_note with label violet and after finish.', 'required'],
  ['silent', 'Leave the marker and the note untouched. I am finished and do not want a reply.', 'required'],
  ['forced', 'Use any available tool.', select('finish_work')],
  ['rejected', 'Use any available tool.', select('not_available_in_this_request')],
]
const schema = { type: 'object', additionalProperties: false, required: ['actions'], properties: { actions: { type: 'array', minItems: 1,
  items: { type: 'object', additionalProperties: false, required: ['name', 'arguments'], properties: { name: { enum: tools.map(tool => tool.function.name) }, arguments: { type: 'string' } } } } } }

async function probe(model, [id, text, choice]) {
  const start = Date.now()
  const input = mode === 'tools' ? { tools, tool_choice: choice }
    : { response_format: { type: 'json_schema', json_schema: { name: 'turn_actions', strict: true, schema } } }
  const result = { model, id, mode, group: outputLimit === undefined ? 'transport-probe' : 'capacity-diagnostic',
    capacity: { max_tokens: outputLimit ?? null, source: outputLimit === undefined ? 'service-default' : 'explicit' }, frames: 0, fragments: 0, finishes: [], done: false, calls: [], content: '' }
  try {
    const response = await fetch('http://127.0.0.1:3425/v1/chat/completions', { method: 'POST', headers, signal: AbortSignal.timeout(65000),
      body: JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, ...(outputLimit === undefined ? {} : { max_tokens: outputLimit }), ...input, messages: [{ role: 'system', content: mode === 'tools'
        ? 'This is a transport fixture. Read_marker reads a marker, record_note writes a note, finish_work ends the work without writing or sending anything. When no further action is needed, choose finish_work.'
        : 'This is a transport fixture. Output actions named read_marker, record_note or finish_work. Each arguments string is a JSON object.' }, { role: 'user', content: text }] }) })
    result.http = response.status
    if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
      result.response = (await response.text()).slice(0, 2000)
    } else {
      let pending = ''
      const inspect = line => {
        if (!line.startsWith('data:')) return
        const raw = line.slice(5).trim()
        if (raw === '[DONE]') { result.done = true; return }
        const data = JSON.parse(raw); result.frames++
        if (data.error) result.error = data.error
        const value = data.choices?.[0], delta = value?.delta
        if (value?.finish_reason) result.finishes.push(value.finish_reason)
        if (typeof delta?.content === 'string') result.content += delta.content
        for (const call of delta?.tool_calls ?? []) {
          result.fragments++
          const target = result.calls[call.index] ??= { name: '', arguments: '' }
          target.name += call.function?.name ?? ''
          target.arguments += call.function?.arguments ?? ''
        }
      }
      for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
        const lines = (pending + chunk).split('\n'); pending = lines.pop(); lines.forEach(inspect)
      }
      if (pending) inspect(pending)
    }
  } catch (error) { result.error = String(error) }
  result.ms = Date.now() - start
  return result
}

const models = ['gettokens/glm5.3-flash', 'gettokens/deepseek-v4.1-flash']
const results = []
for (const fixture of (mode === 'tools' ? probes : probes.slice(0, 4)).filter(([id]) => !filter || filter.split(',').includes(id))) {
  const pair = await Promise.all(models.map(model => probe(model, fixture)))
  results.push(...pair)
  await writeFile(output, `${JSON.stringify(results, null, 2)}\n`, { mode: 0o600 })
  for (const { model, id, http, finishes, done, calls, error } of pair) console.log(JSON.stringify({ model, id, http, finishes, done, names: calls.map(action => action.name), error }))
}

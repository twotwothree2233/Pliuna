import type { ChatMessage, ToolDefinition } from './adapter'

export function messagesBody(messages: ChatMessage[], tools: ToolDefinition[] | undefined) {
  const system: string[] = []
  const turns: { role: 'user' | 'assistant'; content: object[] }[] = []
  for (const message of messages) {
    if (message.role === 'system') { if (message.content) system.push(message.content); continue }
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const blocks: object[] = []
    if (message.role === 'tool') blocks.push({ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content ?? '' })
    else if (message.content) blocks.push({ type: 'text', text: message.content })
    for (const call of message.tool_calls ?? []) {
      const input: unknown = JSON.parse(call.function.arguments)
      blocks.push({ type: 'tool_use', id: call.id, name: call.function.name, input })
    }
    if (!blocks.length) continue
    const last = turns.at(-1)
    if (last?.role === role) last.content.push(...blocks)
    else turns.push({ role, content: blocks })
  }
  return { messages: turns, ...(system.length ? { system: system.join('\n\n') } : {}),
    ...(tools?.length ? { tools: tools.map(({ function: tool }) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })) } : {}) }
}

type Event = Record<string, any>
export function messagesStream(invalid: () => never) {
  let phase: 'start' | 'content' | 'stop' = 'start'
  let index = 0, toolCount = 0, block: 'text' | 'tool_use' | 'thinking' | 'redacted_thinking' | undefined, hasInput = false
  let input: number | undefined, cached: number | undefined
  const chunk = (delta: object, finish_reason?: string) => ({ choices: [{ index: 0, delta, finish_reason }] })
  const toolChunk = (args: string) => chunk({ tool_calls: [{ index: toolCount - 1, function: { arguments: args } }] })
  return (event: Event) => {
    if (event.type === 'ping') return null
    if (event.type === 'error') return { error: event.error ?? {} }
    if (phase === 'start') {
      if (event.type !== 'message_start' || event.message?.role !== 'assistant') return invalid()
      const usage = event.message.usage
      if (usage) {
        cached = usage.cache_read_input_tokens ?? undefined
        const created = usage.cache_creation_input_tokens ?? 0
        if (![usage.input_tokens, cached ?? 0, created].every(value => Number.isSafeInteger(value) && value >= 0)) return invalid()
        input = usage.input_tokens + (cached ?? 0) + created
      }
      phase = 'content'; return chunk({ role: 'assistant' })
    }
    if (phase === 'stop') return event.type === 'message_stop' ? 'done' : invalid()
    if (event.type === 'message_delta') {
      if (block) return invalid()
      const reason = event.delta?.stop_reason
      const finish = reason === 'tool_use' ? 'tool_calls' : reason === 'end_turn' || reason === 'stop_sequence' ? 'stop' : reason === 'max_tokens' ? 'length' : reason === 'refusal' ? 'content_filter' : undefined
      if (!finish) return invalid()
      phase = 'stop'
      return { ...chunk({}, finish), ...(input !== undefined && event.usage ? { usage: { prompt_tokens: input, completion_tokens: event.usage.output_tokens,
        ...(cached !== undefined ? { prompt_tokens_details: { cached_tokens: cached } } : {}) } } : {}) }
    }
    if (event.index !== index) return invalid()
    if (event.type === 'content_block_start' && !block) {
      const content = event.content_block
      if (content?.type === 'thinking' || content?.type === 'redacted_thinking') { block = content.type; return null }
      if (content?.type === 'text' && typeof content.text === 'string') { block = 'text'; return chunk({ content: content.text }) }
      if (content?.type !== 'tool_use' || typeof content.name !== 'string' || typeof content.id !== 'string' || !content.input || typeof content.input !== 'object' || Array.isArray(content.input) || Object.keys(content.input).length) return invalid()
      block = 'tool_use'; hasInput = false
      return chunk({ tool_calls: [{ index: toolCount++, type: 'function', id: content.id, function: { name: content.name, arguments: '' } }] })
    }
    if (event.type === 'content_block_delta') {
      const delta = event.delta
      if (block === 'thinking' && (delta?.type === 'thinking_delta' || delta?.type === 'signature_delta')) return null
      if (block === 'text' && delta?.type === 'text_delta' && typeof delta.text === 'string') return chunk({ content: delta.text })
      if (block !== 'tool_use' || delta?.type !== 'input_json_delta' || typeof delta.partial_json !== 'string') return invalid()
      hasInput ||= !!delta.partial_json
      return toolChunk(delta.partial_json)
    }
    if (event.type !== 'content_block_stop' || !block) return invalid()
    const empty = block === 'tool_use' && !hasInput
    index++; block = undefined
    return empty ? toolChunk('{}') : null
  }
}

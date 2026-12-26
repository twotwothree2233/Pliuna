import type { ChatMessage } from '../model/adapter'
import type { HarnessTool } from './model-turn'
import { ContractError } from '../../shared/validation'

function groups(history: readonly ChatMessage[]) {
  const result: { start: number; messages: ChatMessage[] }[] = []
  for (const [index, message] of history.entries()) {
    if (message.role === 'tool' && result.at(-1)?.messages[0]?.tool_calls?.length) result.at(-1)!.messages.push(message)
    else result.push({ start: index, messages: [message] })
  }
  return result
}

// The caller supplies the currently authorized view of the original checkpoint.
// Offsets are stable within a work because the unprojected log is append-only.
export function workHistoryTool(read: () => readonly ChatMessage[]): HarnessTool {
  const lookup = (input: Readonly<Record<string, unknown>>) => {
    const history = read(), cursor = Number(input.cursor ?? 0), offset = Number(input.offset ?? 0)
    const group = groups(history).find(item => item.start === cursor)
    if (!group) throw new ContractError('HARNESS_HISTORY_UNAVAILABLE', 'Use a recorded checkpoint cursor.')
    const calls = group.messages[0]!.tool_calls?.map(call => ({ id: call.id, tool: call.function.name })) ?? []
    // Never re-emit raw tool arguments, which may contain protected write data.
    const receipts = JSON.stringify(group.messages.flatMap(item => {
      if (item.role === 'tool') return [{ id: item.tool_call_id, result: JSON.parse(item.content ?? 'null') }]
      if (item.role !== 'user') return []
      try {
        const batch = JSON.parse(item.content ?? 'null')?.harness_tool_batch
        return batch ? [{ id: undefined, result: batch }] : []
      } catch { return [] }
    }))
    const characters = Array.from(receipts)
    if (offset > characters.length) throw new ContractError('HARNESS_HISTORY_UNAVAILABLE', 'This offset is past the recorded receipt. Use next_offset or omit offset to start this cursor again.')
    const page = characters.slice(offset, offset + 2048)
    return { cursor, calls, receipts: page.join(''), next_offset: offset + page.length < characters.length ? offset + page.length : null,
      next_cursor: cursor + group.messages.length < history.length ? cursor + group.messages.length : null }
  }
  return {
    definition: { type: 'function', function: { name: 'read_work_history', description: 'Read authorized receipts from an earlier turn in this work. Use the checkpoint cursor and continue with next_offset or next_cursor.',
      parameters: { type: 'object', additionalProperties: false, properties: { cursor: { type: 'integer', minimum: 0 }, offset: { type: 'integer', minimum: 0 } } } } },
    interruptibleRead: true, refreshResult: true, run: lookup,
    validateReplay: (input, previous) => {
      const current = lookup(input), saved = previous as Partial<typeof current> | undefined
      if (saved && (saved.receipts !== current.receipts || saved.cursor !== current.cursor))
        throw new ContractError('HARNESS_HISTORY_UNAVAILABLE', 'Read the currently authorized checkpoint page.')
    },
  }
}

export function completedBoundary(history: readonly ChatMessage[]) {
  for (const { start, messages } of groups(history)) {
    const calls = messages[0]?.tool_calls ?? []
    if (calls.length !== messages.length - 1 || calls.some((call,index) => messages[index+1]?.tool_call_id !== call.id)) return start
  }
  return history.length
}

import type Database from 'better-sqlite3'
import { ContractError } from '../../shared/validation'
import { conversationBoundary, type ConversationBinding } from '../runner/conversation'
import { authorizedHistoryIdentity, conversationHistoryIndex, readLearningHistory, recentConversationTurns, type HistorySelection } from '../runner/conversation-query'
import type { HarnessTool, ToolScope } from './model-turn'
import { QueryCursors } from './query-cursors'

type Position = { version?: 2; through: number; selection: HistorySelection; before?: number; anchor?: string; scope?: 'snapshot' | 'live' }
export type HistoryReader = {
  continuous?: ReturnType<import('../runner/thread-context').ThreadContext['continuous']>
  progressive?: boolean
  work: string
  guard(): void
  pinLive(operation: string, boundary: () => number): number
  legacyOperation?(operation: string): boolean
}
const unavailable = () => new ContractError('LEARNING_HISTORY_UNAVAILABLE', 'This history is outside the authorized selection. Use an available message or start a new history query.')

/** Shared conversation navigation. Variants authorize the reader before using it. */
export function harnessConversation(db: Database.Database, task: string, binding: ConversationBinding, reader: HistoryReader, toolName = 'recall_learning_history') {
  const cursors = new QueryCursors(db, reader.work, 'formal-history')
  const restore = (cursor: string) => {
    const position = cursors.load<Position>(cursor)
    const anchor = position.anchor ?? position.selection.message_id
    if (anchor && !authorizedHistoryIdentity(db, task, position.through, anchor)) throw unavailable()
    return position
  }
  const exact = (id: string, through: number, offset = 0, scope: 'snapshot' | 'live' = 'snapshot', issueCursor = true) => {
    const origin = authorizedHistoryIdentity(db, task, through, id)
    if (!origin) throw unavailable()
    const result = readLearningHistory(db, task, through, { message_id: id, offset }, {})
    if (!('message_id' in result)) throw unavailable()
    const { next_offset, ...body } = result
    return { ...body, ...origin, history_scope: scope, ...(issueCursor ? { next_cursor: next_offset == null ? null :
      cursors.save<Position>({ version: 2, through, scope, selection: { message_id: id, offset: next_offset } }) } : { more: next_offset !== null }) }
  }
  const read = (args: Readonly<Record<string, unknown>>, _signal: AbortSignal, execution: ToolScope) => {
    reader.guard()
    const checkpoint = typeof args.cursor === 'string' ? restore(args.cursor) : undefined
    if (checkpoint && Object.keys(args).length !== 1) throw new ContractError('HARNESS_CURSOR_INVALID', 'Pass the history cursor by itself.')
    if (!checkpoint && (args.message_id !== undefined && args.query !== undefined || args.offset !== undefined && args.message_id === undefined))
      throw new ContractError('LEARNING_HISTORY_QUERY', 'Choose query or message_id. An offset can only continue a message.')
    const legacy = checkpoint ? checkpoint.version !== 2 : !!reader.legacyOperation?.(execution.operationKey)
    const prior = reader.continuous?.()
    const scope = prior ? 'snapshot' : checkpoint?.scope ?? (legacy || args.scope === 'live' ? 'live' : 'snapshot')
    const through = prior?.through ?? checkpoint?.through ?? (scope === 'live' ? reader.pinLive(execution.operationKey, () => conversationBoundary(db, task)) : binding.through_sequence)
    const selection: HistorySelection = checkpoint?.selection ?? args
    if (prior && selection.message_id && !prior.ids.has(selection.message_id)) throw unavailable()
    const save = (selection: HistorySelection, before?: number, anchor?: string) => cursors.save<Position>(legacy
      ? { through, selection, before } : { version: 2, through, scope, selection, before, anchor })
    if (!legacy && selection.message_id) return exact(selection.message_id, through, selection.offset, scope)
    if (!legacy && !selection.query) {
      const eligible = prior?.turns.filter(turn => turn.messages[0]!.sequence < (checkpoint?.before ?? Infinity))
      const latest = eligible?.at(-1)
      const recent = eligible ? { items:latest?.messages.filter(row => row.body.trim()).map(row => row.id) ?? [],
        next_before:eligible.length > 1 ? latest!.messages[0]!.sequence : null } : recentConversationTurns(db, task, through, checkpoint?.before)
      const items = recent.items.map(id => exact(id, through, 0, scope))
      const next_cursor = recent.next_before == null ? null : save({}, recent.next_before, recent.items[0])
      if (!reader.progressive || !items.length) return { items, history_scope: scope, next_cursor }
      const messages_complete = items.every(item => 'next_cursor' in item && item.next_cursor === null)
      const turn = checkpoint ? 'older' : 'latest'
      if (!messages_complete || next_cursor !== null) return { items, history_scope: scope, turn, messages_complete, next_cursor }
      const complete = items.map(item => {
        if (!('next_cursor' in item)) return item
        const { next_cursor: _cursor, ...message } = item
        return message
      })
      return { items: complete, history_scope: scope, turn, messages_complete, older_turns: false }
    }
    const result = readLearningHistory(db, task, through, selection, { before: checkpoint?.before, allowed:prior && [...prior.ids] })
    const { next_offset, ...page } = result
    if ('items' in page) {
      const { next_before, items } = page
      const next_cursor = next_before == null ? null : save({ query: selection.query }, next_before, items.at(-1)?.message_id)
      return legacy ? { items, next_cursor } : { items: items.map(item => ({ ...item,
        ...authorizedHistoryIdentity(db, task, through, item.message_id) })), history_scope: scope, next_cursor }
    }
    return { ...page, next_cursor: next_offset === null ? null : save({ message_id: selection.message_id, offset: next_offset }) }
  }
  const tool: HarnessTool = {
    definition: { type: 'function', function: { name: toolName,
      description: reader.continuous ? 'Earlier turns are already included. Retrieve source metadata or search this fixed conversation branch with query, message_id or {} for the previous turn. Pass next_cursor alone for more.' : reader.progressive
        ? 'For the previous question or answer call {} once. Use items by role; do not re-fetch complete messages. Outer next_cursor goes to older turns; item.next_cursor continues that message. For exact reads use message_id, not request_id. Default snapshot; live for newer messages.'
        : 'Read conversation history when relevant: omit selectors for the latest turn, use query to search, or use message_id to read an exact message. History defaults to this request’s snapshot. Set scope to live for newer messages. Pass next_cursor alone to continue.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        message_id: { type: 'string', minLength: 1, maxLength: 200 }, query: { type: 'string', pattern: '\\S' },
        offset: { type: 'integer', minimum: 0 }, cursor: { type: 'string', minLength: 1, maxLength: 200 }, scope: { enum: ['snapshot', 'live'] },
      } },
    } },
    interruptibleRead: true, refreshResult: true, run: read,
    validateReplay: (input, previous) => {
      reader.guard()
      const saved = previous as { message_id?: string; sequence?: number; history_scope?: 'snapshot' | 'live'; items?: { message_id: string; sequence?: number }[] } | undefined
      const position = typeof input.cursor === 'string' ? restore(input.cursor) : undefined
      const prior = reader.continuous?.()
      const through = prior?.through ?? position?.through ?? (saved?.history_scope === 'snapshot' || input.scope === 'snapshot' ? binding.through_sequence : Number.MAX_SAFE_INTEGER)
      const verify = (id: string, sequence?: number) => {
        if (prior && !prior.ids.has(id)) throw unavailable()
        const live = authorizedHistoryIdentity(db, task, through, id)
        if (!live || sequence !== undefined && sequence !== live.sequence) throw unavailable()
      }
      if (saved?.message_id) verify(saved.message_id, saved.sequence)
      for (const item of saved?.items ?? []) verify(item.message_id, item.sequence)
    },
  }
  const parameters = tool.definition.function.parameters as { properties: { cursor: object } }
  const offered = reader.progressive ? { ...tool, offerParameters: { ...parameters, properties: { ...parameters.properties,
    cursor: { ...parameters.properties.cursor, description: 'Only pass a returned non-null next_cursor, alone. Never use a message ID.' } } } } : tool
  return { tool: offered, index: () => { reader.guard(); return conversationHistoryIndex(db, task, binding.through_sequence) },
    reference: () => {
      reader.guard()
      const selected = binding.reference
      if (!selected) return undefined
      const identity = authorizedHistoryIdentity(db, task, binding.through_sequence, selected.message_id)
      if (!identity || identity.request_id !== selected.request_id) return { message_id: selected.message_id, state: 'unavailable' }
      return exact(identity.message_id, binding.through_sequence, 0, 'snapshot', false)
    },
  }
}

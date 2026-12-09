import type Database from 'better-sqlite3'
import { ContractError } from '../../shared/validation'
import { conversationBoundary, type ConversationBinding } from '../runner/conversation'
import { authorizedHistoryIdentity, conversationHistoryIndex, readLearningHistory, recentConversationTurns, type HistorySelection } from '../runner/conversation-query'
import type { HarnessTool, ToolScope } from './model-turn'
import { QueryCursors } from './query-cursors'

type Position = { version?: 2; through: number; selection: HistorySelection; before?: number; anchor?: string; scope?: 'snapshot' | 'live' }
export type HistoryReader = {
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
    const scope = checkpoint?.scope ?? (legacy || args.scope === 'live' ? 'live' : 'snapshot')
    const through = checkpoint?.through ?? (scope === 'live' ? reader.pinLive(execution.operationKey, () => conversationBoundary(db, task)) : binding.through_sequence)
    const selection: HistorySelection = checkpoint?.selection ?? args
    const save = (selection: HistorySelection, before?: number, anchor?: string) => cursors.save<Position>(legacy
      ? { through, selection, before } : { version: 2, through, scope, selection, before, anchor })
    if (!legacy && selection.message_id) return exact(selection.message_id, through, selection.offset, scope)
    if (!legacy && !selection.query) {
      const recent = recentConversationTurns(db, task, through, checkpoint?.before)
      return { items: recent.items.map(id => exact(id, through, 0, scope)), history_scope: scope,
        next_cursor: recent.next_before == null ? null : save({}, recent.next_before, recent.items[0]) }
    }
    const result = readLearningHistory(db, task, through, selection, { before: checkpoint?.before })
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
      description: 'Read conversation history when relevant: omit selectors for the latest turn, use query to search, or use message_id to read an exact message. History defaults to this request’s snapshot. Set scope to live for newer messages. Pass next_cursor alone to continue.',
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
      const through = position?.through ?? (saved?.history_scope === 'snapshot' || input.scope === 'snapshot' ? binding.through_sequence : Number.MAX_SAFE_INTEGER)
      const verify = (id: string, sequence?: number) => {
        const live = authorizedHistoryIdentity(db, task, through, id)
        if (!live || sequence !== undefined && sequence !== live.sequence) throw unavailable()
      }
      if (saved?.message_id) verify(saved.message_id, saved.sequence)
      for (const item of saved?.items ?? []) verify(item.message_id, item.sequence)
    },
  }
  return { tool, index: () => { reader.guard(); return conversationHistoryIndex(db, task, binding.through_sequence) },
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

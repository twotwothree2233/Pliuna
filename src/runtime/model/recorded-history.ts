import { ModelError, type ChatMessage } from './adapter'
import { attachEvidence, captureExecutionScope, type RequestLink } from './request-evidence'
import type { ExecutionScope } from '../../shared/contracts.generated'
import { ContractError } from '../../shared/validation'

// Interpretation of existing records; this module never starts a model call.
export interface HistoryRecord { id: string; sequence: number; kind: string; payload: Record<string, any> }
export interface InstalledSummary {
  version: 2
  text: string
  through_sequence: number
  latest_user_id: string | null
  retained_interactions: string[][]
  template: 'summary-v0.1'
  model_id: string
  model_revision: number
  installed_at: string
  request_link?: RequestLink
  owner?: ExecutionScope
}

export function recordedMessage(record: HistoryRecord): ChatMessage | undefined {
  const { payload, kind } = record
  const message: ChatMessage | undefined = kind === 'message.user' || kind === 'worker.input'
    ? { role: 'user', content: JSON.stringify({ request: payload.text, ...(payload.materials ? { request_materials: payload.materials } : {}), ...(payload.bound === undefined ? {} : { bound: payload.bound }), ...(payload.preceding_result ? { preceding_result: payload.preceding_result } : {}), ...(payload.conversation_history ? { conversation_history: payload.conversation_history } : {}) }) }
    : kind === 'model.response' || kind === 'model.tool_result' || kind === 'worker.conversation' ? payload.message
    : kind === 'message.assistant' && payload.model_config_id === 'fixture' ? { role: 'assistant', content: payload.text } : undefined
  if (!message) return
  const owner = captureExecutionScope(payload.owner, payload.task_id)
  if (owner && payload.run_id !== undefined && owner.run_id !== payload.run_id) throw new ContractError('RUNNER_OWNERSHIP_INVALID', 'Recorded message belongs to another Run')
  return attachEvidence(message, { kind: kind === 'worker.input' ? 'host-state' : kind, representation: 'recorded-message', source: { kind: kind.startsWith('message.') ? 'message' : 'event', id: record.id }, recorded_sequence: record.sequence, ...(typeof payload.run_id === 'string' ? { owner_run_id: payload.run_id } : owner ? { owner_run_id: owner.run_id } : {}), ...(owner ? { owner } : {}), ...(kind === 'worker.conversation' ? { conversation_source: payload.conversation_source } : {}), ...(payload.request_link ? { response_request: payload.request_link } : {}) })
}

// One response and every result of its tool batch form an indivisible interaction.
export function interactions(messages: ChatMessage[]): ChatMessage[][] {
  const result: ChatMessage[][] = []
  let pending: ChatMessage[] = [], calls = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      if (calls.size) throw new ModelError('CONTEXT_NO_SAFE_GROUP')
      pending = [message]; calls = new Set(message.tool_calls?.map(call => call.id))
      if (!calls.size) { result.push(pending); pending = [] }
    } else if (message.role === 'tool') {
      if (!pending.length || !calls.delete(message.tool_call_id!)) throw new ModelError('CONTEXT_NO_SAFE_GROUP')
      pending.push(message)
      if (!calls.size) { result.push(pending); pending = [] }
    } else if (calls.size) throw new ModelError('CONTEXT_NO_SAFE_GROUP')
  }
  if (calls.size) throw new ModelError('CONTEXT_NO_SAFE_GROUP')
  return result
}

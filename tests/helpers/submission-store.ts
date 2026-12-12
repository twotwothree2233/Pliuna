import { materialRegistration } from './material-registration'
import { randomUUID } from 'node:crypto'
import { RuntimeStore } from '../../src/runtime/store'

/** Supplies a live client identity for fixtures that exercise unrelated behavior. */
export class SubmissionFixtureStore extends RuntimeStore {
  override handle(raw: unknown): unknown {
    if (!raw || typeof raw !== 'object') return super.handle(raw)
    const input = raw as Record<string, unknown>
    const type = input.type, action = input.action
    if (type === 'request.submit' || type === 'answer.submit' || type === 'answer.status'
      || type === 'host.learning.request' || type === 'host.learning.request.abandon'
      || type === 'host.learning.practice' && (action === 'submit' || action === 'receipt')
      || type === 'host.learning.continuity' && 'operation_key' in input) {
      return super.handle({
        expected_epoch: this.epoch,
        ...(type === 'answer.submit' || type === 'answer.status' ? { protocol: 'managed-answer/v2' } : {}),
        ...(type === 'request.submit' || type === 'answer.submit' ? { request_key: randomUUID() } : {}),
        ...(type === 'host.learning.practice' && action === 'submit' ? { request_key: input.intent_key } : {}),
        ...input,
      })
    }
    if (type === 'material.internal.register' && typeof input.task_id === 'string' && !input.registration)
      return super.handle({ ...input, registration: materialRegistration(this, input.task_id) })
    return super.handle(raw)
  }

  handleWire(input: unknown): unknown { return super.handle(input) }
}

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
      || type === 'host.learning.practice' && (action === 'submit' || action === 'receipt')) {
      return super.handle({
        expected_epoch: this.epoch,
        ...(type === 'request.submit' ? { request_key: randomUUID() } : {}),
        ...(type === 'answer.submit' ? { intent_key: randomUUID() } : {}),
        ...(type === 'host.learning.practice' && action === 'submit' ? { request_key: input.intent_key } : {}),
        ...input,
      })
    }
    return super.handle(raw)
  }

  handleWire(input: unknown): unknown { return super.handle(input) }
}

import type { HostRequest } from '../../src/shared/types'

type IntentFields = 'expected_epoch' | 'request_key' | 'intent_key'
type FixtureRequest<T> = T extends { expected_epoch: string }
  ? Omit<T, Extract<keyof T, IntentFields>> & Partial<Pick<T, Extract<keyof T, IntentFields>>>
  : T

export type TestHostRequest = FixtureRequest<HostRequest>

// The fixture is serialized into Electron and Web by Playwright.
export async function sendTestRequest(input: TestHostRequest) {
  if (input.type === 'request.submit' || input.type === 'answer.submit' || input.type === 'answer.status'
    || input.type === 'host.learning.request' || input.type === 'host.learning.request.abandon'
    || input.type === 'host.learning.practice' && (input.action === 'submit' || input.action === 'receipt')) {
    let epoch = input.expected_epoch
    if (epoch === undefined) {
      const state = await window.pliuna.request({ type: 'task.snapshot', task_id: input.task_id })
      if (!state.ok) return state
      epoch = (state.data as { runtime_epoch: string }).runtime_epoch
    }
    return window.pliuna.request({ ...input, expected_epoch: epoch,
      ...(input.type === 'request.submit' ? { request_key: input.request_key ?? crypto.randomUUID() } : {}),
      ...(input.type === 'host.learning.practice' && input.action === 'submit' ? { request_key: input.request_key ?? input.intent_key ?? crypto.randomUUID() } : {}),
      ...(input.type === 'answer.submit' ? { intent_key: input.intent_key ?? crypto.randomUUID() } : {}),
    } as HostRequest)
  }
  return window.pliuna.request(input as HostRequest)
}

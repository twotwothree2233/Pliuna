import type { HostRequest } from '../../src/shared/types'

type IntentFields = 'expected_epoch' | 'request_key' | 'intent_key' | 'protocol'
type FixtureRequest<T> = T extends { expected_epoch: string }
  ? Omit<T, Extract<keyof T, IntentFields>> & Partial<Pick<T, Extract<keyof T, IntentFields>>>
  : T extends { type: 'material.pick' | 'material.text'; registration: infer R } ? Omit<T, 'registration'> & { registration?: R } : T

export type TestHostRequest = FixtureRequest<HostRequest>

// The fixture is serialized into Electron and Web by Playwright.
export async function sendTestRequest(input: TestHostRequest) {
  if ((input.type === 'material.pick' || input.type === 'material.text') && !input.registration) {
    const state = await window.pliuna.request({ type: 'task.snapshot', task_id: input.task_id })
    if (!state.ok) return state
    const snapshot = state.data as { runtime_epoch: string; workspace_generation: string }
    return window.pliuna.request({ ...input, registration: { batch_id: `material-v2:${crypto.randomUUID()}`, expected_epoch: snapshot.runtime_epoch, workspace_generation: snapshot.workspace_generation } })
  }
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
      ...(input.type === 'answer.submit' || input.type === 'answer.status' ? { protocol: input.protocol ?? 'managed-answer/v2' } : {}),
      ...(input.type === 'request.submit' || input.type === 'answer.submit' ? { request_key: input.request_key ?? crypto.randomUUID() } : {}),
      ...(input.type === 'host.learning.practice' && input.action === 'submit' ? { request_key: input.request_key ?? input.intent_key ?? crypto.randomUUID() } : {}),
    } as HostRequest)
  }
  return window.pliuna.request(input as HostRequest)
}

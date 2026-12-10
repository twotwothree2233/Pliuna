import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ChatAdapter } from '../../src/runtime/model/adapter'
import { ModelService } from '../../src/runtime/model/service'
import { SubmissionFixtureStore as RuntimeStore } from './submission-store'
import type { Bundle } from '../../src/shared/contracts.generated'

export function currentPageFixture(root: string, title: string) {
  const adapter = new ChatAdapter(), models = new ModelService(adapter), id = 'fixture-only'
  models.configure({ type: 'model.configure', configuration: { id, base_url: 'https://fixture.invalid/v1', wire_model_id: id,
    context_tokens: 1_000_000, compatibility_profile: 'chat-max-tokens' }, api_key: id, confirm_memory_only: true })
  const store = new RuntimeStore(root, models), task = store.create(title).task.id
  let pages: { slot: string; bundle: Bundle }[] = []
  let outcome: { status: string; code?: string; data?: { pages: { view_id: string }[] } } | undefined
  adapter.complete = async (_configuration, _secret, messages) => {
    const reply = messages.at(-1)
    if (reply?.role === 'tool') {
      outcome = JSON.parse(reply.content!)
      return { text: '', calls: [], finish: 'stop', usage: { prompt_tokens: 80, completion_tokens: 8 } }
    }
    return { text: '', calls: [{ id: 'fixture-publish', type: 'function', function: { name: 'publish_learning_pages', arguments: JSON.stringify({ pages }) } }], finish: 'tool_calls', usage: { prompt_tokens: 80, completion_tokens: 8 } }
  }
  async function publish(bundles: Bundle[]) {
    pages = bundles.map((bundle, index) => ({ slot: `fixture-${index}`, bundle })); outcome = undefined
    const { request_id } = store.handle({ type: 'request.submit', task_id: task, model_config_id: id, request_key: randomUUID(), text: 'Publish current test pages.', resource_ids: [], import_ids: [] }) as { request_id: string }
    for (let poll = 0; poll < 250; poll++) {
      const { run_state } = store.handle({ type: 'request.status', task_id: task, request_id }) as { run_state: string }
      if (run_state === 'completed') {
        const result = outcome as { status: string; code?: string; data?: { pages: { view_id: string }[] } } | undefined
        if (result?.status === 'ok' && result.data?.pages.length === bundles.length) return result.data.pages.map(page => page.view_id)
        throw Error(`Publication fixture failed: ${result?.code ?? result?.status}`)
      }
      if (['blocked', 'failed', 'cancelled'].includes(run_state)) throw Error(`Publication fixture ${run_state}`)
      await delay(10)
    }
    throw Error('Publication fixture did not finish')
  }
  return { store, task, publish }
}

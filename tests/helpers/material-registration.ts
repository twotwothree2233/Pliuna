import { randomUUID } from 'node:crypto'
import type { RuntimeStore } from '../../src/runtime/store'

export function materialRegistration(store: RuntimeStore, task: string) {
  const { runtime_epoch, workspace_generation } = store.snapshot(task)
  return { batch_id: `material-v2:${randomUUID()}`, expected_epoch: runtime_epoch, workspace_generation: workspace_generation! }
}

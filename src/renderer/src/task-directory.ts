import type { TaskListItem } from '../../shared/types'
import { hostRequest } from './host-request'

export interface TaskPage { items: TaskListItem[]; next_cursor: string | null; order_revision?: number; next_in_group?: string | null }

export function readTaskPage(archived: boolean, name: string, cursor?: string) {
  const query = name.trim()
  return hostRequest<TaskPage>({ type: 'host.tasks.page', archived, input: {
    kind: 'task', limit: 50, ...(query ? { filters: { name_query: query } } : {}), ...(cursor ? { cursor } : {})
  } })
}

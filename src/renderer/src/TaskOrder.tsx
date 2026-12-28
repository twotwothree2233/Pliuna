import { translate } from './i18n'
import { useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import type { HostCapabilities, TaskListItem } from '../../shared/types'

type Source = { task: TaskListItem; revision: number; host: HostCapabilities }
type Target = { id: string; after: boolean }

export function useTaskOrder(tasks: TaskListItem[], order: { revision: number; next: string | null } | undefined,
  refresh: () => Promise<void>, feedback: (text: string, error?: boolean) => void) {
  const source = useRef<Source | null>(null)
  const [target, setTarget] = useState<Target>()
  const [busy, setBusy] = useState(false)
  function clear() { source.current = null; setTarget(undefined) }
  async function move(origin: Source, index: number, after: boolean) {
    clear()
    const { task, revision, host } = origin
    const anchor = tasks[index]
    if (!anchor || anchor.pinned !== task.pinned || busy || !order) return
    const next = tasks[index + 1]
    const before = !after ? anchor.id : next ? next.pinned === task.pinned ? next.id : null : order.next
    if (before === task.id || anchor.id === task.id) return
    setBusy(true)
    try {
      const operation_key = crypto.randomUUID(), workspace_generation = host.workspace_generation
      const response = await window.pliuna.request({ type: 'host.task.edit', action: 'move', task_id: task.id,
        before_task_id: before, order_revision: revision, expected_revision: task.revision, expected_epoch: host.runtime_epoch,
        workspace_generation, operation_key }).catch(() => null)
      if (response && !response.ok) feedback(response.error.code === 'REVISION_CONFLICT' ? translate("任务顺序已改变，请核对后重新移动") : translate(response.error.message), true)
      else if (!response) {
        const status = await window.pliuna.request({ type: 'host.operation.status', workspace_generation, operation_key })
        if (!status.ok || (status.data as { state: string }).state !== 'confirmed') feedback(translate("未确认排序结果，请核对最新目录"), true)
        else feedback(translate("任务顺序已更新"))
      } else feedback(translate("任务顺序已更新"))
    } catch (error) { feedback(String(error), true) }
    finally {
      await refresh().catch(error => feedback(String(error), true))
      setBusy(false)
    }
  }
  return (task: TaskListItem, host?: HostCapabilities) => {
    if (!host?.features.some(feature => feature.id === 'host.task.edit.move' && feature.available) || !order || busy || task.archived) return {}
    const origin = { task, revision: order.revision, host }
    const accepted = () => source.current && source.current.task.pinned === task.pinned && source.current.task.id !== task.id
    const below = (event: DragEvent<HTMLDivElement>) => {
      const rect = event.currentTarget.getBoundingClientRect()
      return event.clientY > rect.top + rect.height / 2
    }
    return {
      draggable: true, 'data-drop': target?.id === task.id ? target.after ? 'after' : 'before' : undefined,
      onDragStart(event: DragEvent<HTMLDivElement>) {
        if (!(event.target as HTMLElement).closest('.task-list-item') || (event.target as HTMLElement).closest('.task-row-actions')) return event.preventDefault()
        event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('application/x-pliuna-task', task.id)
        source.current = origin
      },
      onDragOver(event: DragEvent<HTMLDivElement>) {
        if (!accepted()) { setTarget(undefined); return }
        event.preventDefault(); event.dataTransfer.dropEffect = 'move'
        const after = below(event)
        if (target?.id !== task.id || target.after !== after) setTarget({ id: task.id, after })
      },
      onDragEnd: clear,
      onDrop(event: DragEvent<HTMLDivElement>) {
        if (!accepted() || !source.current || event.dataTransfer.getData('application/x-pliuna-task') !== source.current.task.id) return
        event.preventDefault(); void move(source.current, tasks.indexOf(task), below(event))
      },
      onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
        if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key) || !(event.target as HTMLElement).matches('.task-row')) return
        event.preventDefault()
        const down = event.key === 'ArrowDown'
        void move(origin, tasks.indexOf(task) + (down ? 1 : -1), down)
      }
    }
  }
}

export function validProgress(progress: TaskListItem['progress']): progress is NonNullable<TaskListItem['progress']> {
  return !!progress && Number.isSafeInteger(progress.total) && progress.total > 0 &&
    Number.isSafeInteger(progress.completed) && progress.completed >= 0 && progress.completed <= progress.total
}

export function TaskProgress({ progress }: Pick<TaskListItem, 'progress'>) {
  if (!validProgress(progress)) return null
  const { completed, total } = progress
  return <span className="task-progress" title={translate("已完成 {0} / {1} 节", completed, total)}>
    <progress aria-label={translate("已完成 {0} / {1} 节", completed, total)} value={completed} max={total} />{Math.floor(completed * 100 / total)}%
  </span>
}

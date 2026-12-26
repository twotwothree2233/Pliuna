import { translate } from './i18n'
import type { Snapshot, Task } from '../../shared/types'

export interface RequestQueueState {
  taskId: string
  loaded: boolean
  pending: number
  confirmation: number
  unknown: boolean
}

const executingStates = (): Record<string, string> => ({
  running: translate("执行中"), waiting: translate("等待处理"), queued: translate("待执行"), closing: translate("正在结束执行")
})

export function taskStatus(task: Pick<Task, 'id' | 'state'>, snapshot?: Pick<Snapshot, 'task' | 'runs'> | null, queue?: RequestQueueState | null): string {
  if (task.state !== 'active') return { stopping: translate("停止中"), stopped: translate("已停止"), deleting: translate("删除中") }[task.state]
  if (snapshot?.task.id !== task.id) return translate("已开启")
  const run = snapshot.runs.find(run => executingStates()[run.state])
  const executing = run && executingStates()[run.state]
  if (executing) return executing
  if (!queue || queue.taskId !== task.id || !queue.loaded) return translate("查询状态")
  if (queue.unknown) return translate("发送结果待核对")
  if (queue.confirmation > 0) return translate("等待确认")
  return queue.pending > 0 ? translate("待执行") : translate("就绪")
}

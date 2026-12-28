import { unsupportedTextExtraction, type LibraryItem } from '../../shared/library'
import { libraryPreviewType } from '../../shared/material-formats'

export function playableMaterial(item: LibraryItem) {
  if (item.processing === 'queued' || item.processing === 'running' || item.processing === 'cancelled') return false
  if (item.processing === 'failed' && (item.job?.completed !== 1 || item.job.error !== unsupportedTextExtraction)) return false
  return /^(audio|video)\//.test(libraryPreviewType(item.title, item.media_type) ?? '')
}

export function bindingRestriction(item: LibraryItem, taskId: string, writable: boolean) {
  if (!taskId) return '未选择任务'
  if (!writable) return '任务只读'
  if (item.task_only || item.removed) return '不可绑定'
  if (item.bound) return undefined
  if (!item.accessible) return '原件不可访问'
  if (item.job?.summary_model && item.job.completed >= 4) return undefined
  if (item.processing === 'queued' || item.processing === 'running') return '处理中'
  if (item.processing === 'cancelled') return '已取消'
  if (playableMaterial(item)) return undefined
  if (item.processing === 'failed') return '处理失败'
  if (!item.job || item.job.completed < 4) return '未处理'
  return undefined
}

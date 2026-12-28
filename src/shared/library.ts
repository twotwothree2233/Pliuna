import type { StudyWrite } from './study-home'
import type { MaterialRegistration } from './types'

export type LibraryImport = { type: 'host.library.import'; task_id?: string; registration: MaterialRegistration } & (
  | { action: 'pick' }
  | { action: 'drop'; file_handles: string[] }
  | { action: 'text'; title: string; text: string }
  | { action: 'link'; url: string; kind: 'web' | 'subtitle'; confirm: true }
)

export const libraryKinds = ['PDF', '文本', '图片', '音频', '其他'] as const
export const librarySorts = ['最新导入', '已绑定优先', '名称', '大小'] as const
export type LibraryScope = 'global' | 'task' | 'removed'
export type LibraryItem = {
  task_only?: boolean
  id: string; revision: number; title: string; size: number; media_type: string; created_at: string
  resource_ref: { id: string; version: string }; kind: typeof libraryKinds[number]; processing: 'imported' | LibraryJob['state']; job?: LibraryJob
  bound: boolean; bindings: string[]; removed: boolean; accessible: boolean; citation_count: number
}
export type Citation = { task_id: string; task_title: string; ref: string; excerpt: string; page?: number }
export type LibraryPage<Item> = { items: Item[]; offset: number; previous_cursor: string | null; next_cursor: string | null; total: number; bound_count: number }
export type RemovalPreview = { references: number; bindings: number; can_remove: boolean; preview_id: string }
type Page = { cursor?: string; limit?: number }
type Change = StudyWrite & { id: string; expected_revision: number }
type ListOptions = Page & { action: 'list'; query?: string; kind?: LibraryItem['kind']; sort?: typeof librarySorts[number]; in_use?: boolean }
type TaskLibraryAction =
  | (ListOptions & { scope: LibraryScope; bound?: boolean; include_task_resources?: boolean })
  | { action: 'source'; id: string }
  | { action: 'get'; id: string }
  | ({ action: 'citations'; id: string; version: string } & Page)
  | (StudyWrite & { action: 'register'; resource_ref: LibraryItem['resource_ref'] })
  | (Change & { action: 'bind' | 'unbind' })
type RemovalAction =
  | { action: 'remove_preview'; id: string }
  | (Change & ({ action: 'restore' } | { action: 'remove'; preview_id: string; confirm: true }))
export type LibraryRequest = { type: 'host.library' } & (
  | { action: 'preview'; task_id?: never; id: string; version: string; offset: number }
  | (ListOptions & { task_id?: never; scope: 'global' | 'removed' })
  | (RemovalAction & { task_id?: string })
  | (TaskLibraryAction & { task_id: string })
)
export const stages = ['读取', '提取文字', '切分段落', '建立索引', '生成摘要'] as const
export type JobRequest = { type: 'host.job' } & (
  | ({ action: 'list'; kind: 'library'; task_id?: string } & Page)
  | { action: 'status'; job_id: string }
  | (StudyWrite & { action: 'retry' | 'cancel'; job_id: string })
)
export const unsupportedTextExtraction = '此格式暂不支持解析，可改为粘贴文本'
export type LibraryJob = {
  job_id: string; state: 'queued' | 'running' | 'failed' | 'cancelled' | 'done'; completed: number
  processor: string; error: string | null; summary: string | null; summary_model: string | null; ocr: number; can_ocr: boolean; pages: number
}
export type ProcessRequest = { type: 'host.library.process' } & (
  | { action: 'status'; job_id: string }
  | ({ action: 'result'; id: string; version: string; stage?: 'extract' | 'chunk' | 'index' | 'summarize' } & Page)
  | ({ action: 'search'; query: string; task_id?: string; id?: string; version?: string; kind?: LibraryItem['kind'] } & Page)
  | (StudyWrite & { action: 'cancel'; job_id: string })
  | (StudyWrite & { action: 'start' | 'retry_ocr'; id: string; version: string })
  | (StudyWrite & { action: 'summarize'; id: string; version: string; model_config_id: string })
)

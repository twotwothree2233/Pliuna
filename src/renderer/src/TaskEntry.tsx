import { translate } from './i18n'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { HostCapabilities, HostRequest, TaskListItem } from '../../shared/types'
import { hostRequest } from './host-request'
import { useWorkspaceMenu, type MenuAction } from './WorkspaceMenu'
import type { useTaskOrder } from './TaskOrder'
import { StudyContext } from './StudyWorkspace'

export const TaskCapabilities = createContext<HostCapabilities | undefined>(undefined)
type Edit = Extract<HostRequest, { type: 'host.task.edit'; action: 'rename' | 'duplicate' }>
type Receipt = { id: string; revision: number; new_task_id?: string }

export function TaskEntry({ task, selected, row, refresh, feedback, open, organize, orderEntry }: {
  orderEntry: ReturnType<typeof useTaskOrder>
  task: TaskListItem; selected: boolean; row: ReactNode
  open: (destination: 'learning' | 'answers') => void
  organize: (field: 'pinned' | 'archived', button: HTMLButtonElement) => void
  refresh: () => Promise<void>; feedback: (text: string, error?: boolean) => void
}) {
  const host = useContext(TaskCapabilities)
  const study = useContext(StudyContext)
  const menu = useWorkspaceMenu()
  const more = useRef<HTMLButtonElement>(null)
  const entry = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<{ title: string; base: TaskListItem; generation: string; epoch: string }>()
  const [undo, setUndo] = useState<{ title: string; revision: number }>()
  const [retry, setRetry] = useState<Edit>()
  const [pending, setPending] = useState(false)
  const sending = useRef(false)
  const cancelled = useRef(false)
  const enabled = (action: Edit['action']) => !task.archived && host?.features.some(feature => feature.id === `host.task.edit.${action}` && feature.available)
  const suffix = translate('（副本）')
  const duplicateTitle = Array.from(task.title).slice(0, 200 - suffix.length).join('') + suffix
  const rename = enabled('rename'), duplicate = enabled('duplicate')
  function begin() {
    if (!host) return
    cancelled.current = false
    setUndo(undefined)
    setDraft({ title: task.title, base: task, generation: host.workspace_generation, epoch: host.runtime_epoch })
  }
  useEffect(() => {
    if (draft) input.current?.select()
  }, [draft?.base])
  useEffect(() => {
    if (!undo) return
    const timer = setTimeout(() => setUndo(undefined), 8000)
    return () => clearTimeout(timer)
  }, [undo])
  useEffect(() => {
    if (!selected || !rename || draft || pending || retry) return
    const shortcut = (event: KeyboardEvent) => {
      if (event.key !== 'F2' || event.isComposing || event.defaultPrevented || !entry.current?.getClientRects().length ||
        event.composedPath().some(node => node instanceof HTMLElement && node.matches('input,textarea,select,[contenteditable],[role="dialog"]'))) return
      event.preventDefault(); begin()
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [selected, rename, draft, pending, retry, task])
  async function send(request: Edit) {
    if (sending.current) return
    sending.current = true; setPending(true); setRetry(undefined)
    try {
      let receipt: Receipt
      try {
        receipt = await hostRequest<Receipt>(request)
      } catch (error) {
        const code = (error as { code?: string }).code
        if (code && ['REVISION_CONFLICT', 'READ_ONLY', 'STALE_WORKSPACE', 'NOT_AVAILABLE', 'NOT_FOUND', 'INVALID_REQUEST', 'KEY_REUSED'].includes(code)) {
          feedback(String(error), true)
          await refresh()
          return
        }
        const status = await hostRequest<{ state: string; receipt?: Receipt }>({ type: 'host.operation.status', workspace_generation: request.workspace_generation, operation_key: request.operation_key }).catch(() => null)
        if (status?.state !== 'confirmed' || !status.receipt) {
          setRetry(request); feedback(translate("未确认操作结果，请核对后重试：{0}", String(error)), true); return
        }
        receipt = status.receipt
      }
      setDraft(undefined)
      if (request.action === 'rename' && task.title !== request.title) setUndo({ title: task.title, revision: receipt.revision })
      feedback(request.action === 'rename' ? translate("已重命名") : translate("已创建空白任务：{0}", request.title))
      await refresh()
    } catch (error) { feedback(translate("目录刷新失败：{0}", String(error)), true) }
    finally { sending.current = false; setPending(false) }
  }
  function edit(action: Edit['action'], title: string, revision: number, includeMaterials = false) {
    if (!host || !enabled(action)) return
    void send({ type: 'host.task.edit', action, task_id: task.id, title, expected_revision: revision,
      workspace_generation: host.workspace_generation, expected_epoch: host.runtime_epoch, operation_key: crypto.randomUUID(),
      ...(action === 'duplicate' ? { include_materials: includeMaterials } : {}) })
  }
  const conflict = draft && draft.base.revision !== task.revision
  function finish() {
    if (!draft || cancelled.current || sending.current || retry || conflict) return
    if (draft.generation !== host?.workspace_generation || draft.epoch !== host.runtime_epoch) {
      feedback(translate("工作区连接已改变，未提交重命名。请重新核对任务。"), true); setDraft(undefined); return
    }
    const title = draft.title.trim()
    if (!title || title === draft.base.title) setDraft(undefined)
    else edit('rename', title, draft.base.revision)
  }
  function showMenu(event: React.MouseEvent) {
    const trigger = more.current
    if (!trigger || pending || retry) return
    const items: MenuAction[] = []
    if (duplicate) items.push({ label: translate('复制任务'), icon: 'cards', run: () => edit('duplicate', duplicateTitle, task.revision) })
    if (event.type === 'click' && duplicate && host?.features.some(feature => feature.id === 'host.task.edit.duplicate.materials' && feature.available)) {
      items.push({ label: translate('复制并绑定资料'), icon: 'link', run: () => edit('duplicate', duplicateTitle, task.revision, true) })
    }
    if (study && !task.archived) items.unshift({ label: translate('任务笔记'), icon: 'edit', run: () => study.taskNotes(task) })
    items.push({ label: translate('复制任务名'), icon: 'copy', run: () => void navigator.clipboard.writeText(task.title).then(() => feedback(translate('已复制任务名')), () => feedback(translate('无法访问剪贴板'), true)) },
      { label: translate('归档'), icon: 'archive', danger: true, separator: true, run: () => organize('archived', trigger) })
    const percent = task.progress?.total ? Math.floor(task.progress.completed * 100 / task.progress.total) : 0
    menu?.open(event, { title: `${task.title} · ${percent}%`, icon: 'book', items, quick: [
      { label: translate('打开'), icon: 'book', run: () => open('learning') },
      { label: translate('练习'), icon: 'cards', run: () => open('answers') },
      { label: translate('重命名'), icon: 'edit', disabled: !rename, run: begin },
      { label: task.pinned ? translate('取消置顶') : translate('置顶'), icon: 'pin', run: () => organize('pinned', trigger) }
    ] })
  }
  return <div ref={entry} {...(!draft && !pending && !retry ? orderEntry(task, host) : {})} className={'task-list-item ' + (selected ? 'selected' : '')} onContextMenu={showMenu}>
    {draft ? <div className="task-edit">
      <input aria-label={translate("重命名任务")} ref={input} value={draft.title} readOnly={pending || !!retry} onChange={event => setDraft({ ...draft, title: event.target.value })}
        onBlur={finish} onKeyDown={event => {
          if (event.nativeEvent.isComposing) return
          if (event.key === 'Enter') { event.preventDefault(); finish() }
          if (event.key === 'Escape' && !pending && !retry) { event.stopPropagation(); cancelled.current = true; setDraft(undefined) }
        }} />
      {conflict && !pending && !retry && <div role="alert">{translate("当前名称：")}{task.title}<button onClick={() => setDraft({ ...draft, base: task })}>{translate("保留草稿，重新核对")}</button><button onClick={() => setDraft(undefined)}>{translate("放弃修改")}</button></div>}
    </div> : <>{row}<div className="task-row-actions" role="group" aria-label={translate("任务操作：{0}", task.title)}>
      <button ref={more} type="button" aria-haspopup="menu" aria-label={translate('更多任务操作')} disabled={pending || !!retry} onClick={showMenu}>•••</button>
    </div></>}
    {retry && <button onClick={() => void send(retry)}>{translate("重试原操作")}</button>}
    {undo && rename && task.revision === undo.revision && !pending && !retry && !draft && <button className="task-edit-undo" onClick={() => { setUndo(undefined); edit('rename', undo.title, undo.revision) }}>{translate("撤销重命名")}</button>}
  </div>
}

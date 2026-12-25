import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { HostRequest } from '../../shared/types'
import { translate } from './i18n'
import { hostRequest } from './ModelSettings'
import { WorkspaceIcon } from './WorkspaceIcon'
import './plugin-settings.css'

type Plugin = {
  digest: string; id: string; version: string; access_level: 'task' | 'global'
  executable: boolean; trusted: boolean; enabled: boolean; available: boolean; workflow: string | null
  contributions: { id: string; kind: string; description: string }[]
  dependencies: { plugin_id: string; version_range: string; required: boolean }[]
  instances: { state: string; call_id: string | null; pending: number; cleanup_error?: string }[]
  unsupported: string[]
}
type Page = { items: Plugin[]; next_before: number | null }
type Plan = { fingerprint: string; packages: { digest: string; plugin_id: string; access_level: 'task' | 'global'; already_enabled: boolean }[] }
type Preview = { digest: string; id: string; text: string; next_offset: number | null }
type Props = { task: string; changed(): Promise<void>; onBusy(busy: boolean): void; taskSelection: ReactNode }

function loadPage(task: string, before: number) {
  return hostRequest<Page>({ type: 'plugin.list', task_id: task, before })
}

export function PluginSettings({ task, changed, onBusy, taskSelection }: Props) {
  const [page, setPage] = useState<Page>()
  const [before, setBefore] = useState(0)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [selection, setSelection] = useState<string[]>([])
  const [content, setContent] = useState<Preview>()
  const active = useRef(false)
  const revision = useRef(0)

  useEffect(() => {
    if (!task) return
    const request = ++revision.current
    void loadPage(task, 0).then(result => {
      if (revision.current === request) setPage(result)
    }, reason => { if (revision.current === request) setError(String(reason)) })
    return () => { revision.current++ }
  }, [task])

  async function operation(work?: () => Promise<void>, offset = before, refresh = true) {
    if (active.current) return
    active.current = true
    setBusy(true); onBusy(true); setError(''); setStatus('')
    try {
      await work?.()
      if (refresh) {
        if (task) {
          const next = await loadPage(task, offset)
          revision.current++
          setPage(next); setBefore(offset)
          if (content && !next.items.some(item => item.digest === content.digest && item.available)) setContent(undefined)
        }
        await changed()
      }
    } catch (reason) { setError(String(reason)) }
    finally { active.current = false; setBusy(false); onBusy(false) }
  }

  async function importPlugin() {
    const result = await hostRequest<{ cancelled?: boolean }>({ type: 'plugin.pick' })
    setStatus(result.cancelled ? translate('已取消导入。') : task ? translate('已导入') : translate('已导入，选择任务后即可启用。'))
  }

  function send(input: HostRequest) {
    void operation(async () => { await hostRequest(input) })
  }

  async function enable(plugin: Plugin) {
    const choices = selection.filter(digest => digest !== plugin.digest)
    const plan = await hostRequest<Plan>({ type: 'plugin.plan', task_id: task, digest: plugin.digest, choices })
    const dependency = plan.packages.find(item => item.access_level === 'global' && !item.already_enabled && item.digest !== plugin.digest)
    if (dependency) {
      setStatus(translate('请先全局启用依赖：{0}', dependency.plugin_id))
      return
    }
    await hostRequest({ type: 'plugin.enable', task_id: task, digest: plugin.digest, choices, fingerprint: plan.fingerprint, confirm_cross_task: plugin.access_level === 'global' })
    setSelection([])
  }

  function preview(digest: string, id: string, offset = 0) {
    void operation(async () => {
      const value = await hostRequest<Pick<Preview, 'text' | 'next_offset'>>({ type: 'plugin.content', task_id: task, digest, contribution_id: id, offset })
      setContent({ digest, id, ...value })
    }, before, false)
  }

  return <div className="plugin-settings-content">
    <h1>{translate('插件')}</h1>
    <div className="plugin-task"><b>{translate('当前任务')}</b><fieldset disabled={busy}>{taskSelection}</fieldset></div>
    <header className="plugin-toolbar">
      <h2>{translate('插件列表')}</h2>
      <button className="plugin-refresh" title={translate('刷新')} aria-label={translate('重新查询状态')} disabled={busy}
        onClick={() => void operation(async () => setStatus(task ? translate('已刷新') : translate('已更新任务列表')))}><WorkspaceIcon name="refresh" /></button>
      <button className="primary" disabled={busy} aria-label={translate('从文件夹导入固定包')} title={translate('从文件夹导入固定包')} onClick={() => void operation(importPlugin, 0)}>
        <WorkspaceIcon name="upload" />{translate('导入插件')}
      </button>
    </header>
    <div role="status" className="settings-operation-status" data-error={!!error}>{error || (busy ? translate('处理中…') : status)}</div>
    {!task || (page && !page.items.length) ? <div className="plugin-empty">
      <WorkspaceIcon name="plugin" />
      <b>{task ? translate('暂无插件') : translate('选择任务以管理插件')}</b>
      <small>{task ? translate('从本机文件夹导入插件。') : translate('可以先导入插件，再选择或新建任务。')}</small>
    </div> : !page && !error && !busy && <p>{translate('加载中…')}</p>}
    {page?.items.map(plugin => {
      const global = plugin.access_level === 'global'
      const needsTrust = plugin.executable && !plugin.trusted
      const workflows = plugin.contributions.filter(item => item.kind === 'workflow')
      return <article className="plugin-card" key={plugin.digest}>
        <header>
          <span className="plugin-icon"><WorkspaceIcon name="plugin" /></span>
          <div className="plugin-name"><h3>{plugin.id}</h3><small>{plugin.version} · {global ? translate('全局 · 多任务读取') : translate('任务级')}</small></div>
          <span className="plugin-state" data-ready={plugin.enabled && plugin.available}>{plugin.enabled ? plugin.available ? translate('当前可用') : translate('已启用但依赖不可用') : translate('未启用')}</span>
          <div className="plugin-actions">
            {needsTrust && <button disabled={busy} onClick={() => send({ type: 'plugin.trust', digest: plugin.digest, confirm_local_code: true, confirm_cross_task: global })}>{global ? translate('信任代码并允许跨任务读取') : translate('信任本地代码')}</button>}
            {plugin.enabled ? <button disabled={busy} onClick={() => send({ type: 'plugin.disable', digest: plugin.digest, task_id: global ? null : task })}>{translate('停用')}</button>
              : <button disabled={busy || needsTrust} onClick={() => void operation(() => enable(plugin))}>{global ? translate('全局启用') : translate('启用插件')}</button>}
          </div>
        </header>
        {needsTrust && <p className="plugin-note">{translate('信任后，插件代码可用当前用户权限访问文件和网络。')}</p>}
        {!!plugin.unsupported.length && <p className="error">{translate('缺少宿主要求：')}{plugin.unsupported.join('、')}</p>}
        {plugin.dependencies.some(item => item.required) && <p className="plugin-note">{translate('启用时会一并启用必要依赖。存在多个版本时，请先选择版本。')}</p>}
        {plugin.available && workflows.map(item => <div className="plugin-workflow" key={item.id}>
          <WorkspaceIcon name="flow" /><b>{item.id}</b>
          <button disabled={busy || plugin.workflow === item.id} onClick={() => send({ type: 'plugin.workflow', task_id: task, selection: { digest: plugin.digest, contribution_id: item.id } })}>
            {plugin.workflow === item.id ? translate('当前主流程') : translate('选择为唯一主流程')}
          </button>
        </div>)}
        <details>
          <summary><WorkspaceIcon name="chevron" />{translate('插件详情')}</summary>
          <div className="plugin-info">
            <div className="plugin-actions">{plugin.executable ? plugin.trusted ? translate('本地代码已信任') : translate('本地代码尚未信任') : translate('纯内容 · 无后端进程')}
              {plugin.trusted && <button disabled={busy} onClick={() => send({ type: 'plugin.revoke', digest: plugin.digest })}>{translate('撤销代码信任')}</button>}
              {plugin.workflow && <button disabled={busy} onClick={() => send({ type: 'plugin.workflow', task_id: task, selection: null })}>{translate('清除主流程选择')}</button>}
            </div>
            <code>SHA256 · {plugin.digest}</code>
            {plugin.instances.map((instance, index) => <div key={index}>{translate('{0}{1} · Call {2} · 在途 {3}', instance.state, instance.cleanup_error ? ` · ${instance.cleanup_error}` : '', instance.call_id ?? translate('无'), instance.pending)}</div>)}
            {!!plugin.dependencies.length && <div>{translate('依赖：')}{plugin.dependencies.map(item => `${item.plugin_id} ${item.version_range}（${item.required ? translate('必需') : translate('可选，不自动启用')}）`).join('；')}</div>}
            <label className="check"><input type="checkbox" disabled={busy} checked={selection.includes(plugin.digest)} onChange={event => {
              const checked = event.target.checked
              setSelection(value => checked ? [...value, plugin.digest] : value.filter(digest => digest !== plugin.digest))
            }} />{translate('选为依赖精确版本')}</label>
            {plugin.contributions.map(item => <div className="plugin-feature" key={item.id}>
              <b>{item.kind} · {item.id}</b><div>{item.description}</div>
              {item.kind !== 'tool' && <button disabled={busy || !plugin.available} onClick={() => preview(plugin.digest, item.id)}>{translate('读取内容')}</button>}
              {content?.digest === plugin.digest && content.id === item.id && <div className="plugin-preview">
                <pre>{content.text}</pre>
                {content.next_offset !== null && <button disabled={busy} onClick={() => preview(plugin.digest, item.id, content.next_offset!)}>{translate('下一片段')}</button>}
                <button disabled={busy} onClick={() => setContent(undefined)}>{translate('关闭内容')}</button>
              </div>}
            </div>)}
          </div>
        </details>
      </article>
    })}
    {page && (before > 0 || page.next_before !== null) && <div className="plugin-actions">
      <button disabled={busy || !before} onClick={() => void operation(undefined, Math.max(0, before - 20))}>{translate('上一页')}</button>
      <button disabled={busy || page.next_before === null} onClick={() => void operation(undefined, page.next_before!)}>{translate('下一页')}</button>
    </div>}
  </div>
}

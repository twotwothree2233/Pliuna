import { translate } from './i18n'
import type { MaterialPosition } from '../../shared/learning-guidance'
import { ImportReader, Library } from './Library'
import { OperationStatus } from './OperationStatus'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { usePageMotion } from './page-motion'
import { DialogFocus } from './Dialog'
import { hostRequest } from './ModelSettings'
import { formatBytes, formatTime } from './TaskInspector'
import { WorkspaceIcon } from './WorkspaceIcon'
import type { MaterialImportFact } from '../../shared/types'
import { materialWrite, useUnknownMaterialWrite, type MaterialWrites } from './material-writes'

type Item = MaterialImportFact & {
  display_name: string
  code: string | null
  received_bytes: number
  expected_bytes: number | null
  resource: { id: string } | null
  removed?: boolean
  unbound?: boolean
  reused?: boolean
  retry_of: string | null
  created_at: string
}
type Page = { items: Item[]; next_before: number | null }
const labels = () => ({ waiting: translate("等待中"), importing: translate("导入中"), success: translate("已导入"), failed: translate("失败"), cancelled: translate("已取消") })
const inProgress = (item: Item) => item.state === 'waiting' || item.state === 'importing'

export function Materials({ taskId, active, onDirty, materialWrites, onGuide, onAsk }: { taskId: string; active: boolean; onGuide?(position: MaterialPosition): void; onAsk?(text: string): boolean; onDirty: (id: string, dirty: boolean) => void; materialWrites: MaterialWrites }) {
  const [recent, setRecent] = useState<Page | null>(null), [older, setOlder] = useState<Page | null>(null)
  const [view, setView] = useState<'materials' | 'history'>('materials')
  const imports = useRef<HTMLElement>(null)
  usePageMotion(imports, view)
  const [version, setVersion] = useState(0), [error, setError] = useState(''), [listError, setListError] = useState('')
  const [busy, setBusy] = useState(false), [paging, setPaging] = useState(false)
  const [reuseNotice, setReuseNotice] = useState<{ batch: string; count: number }>()
  const [text, setText] = useState(''), [name, setName] = useState(translate("文本材料")), [retry, setRetry] = useState<Item | null>(null)
  const [textPending, setTextPending] = useState(false)
  const [link, setLink] = useState(''), [addingLink, setAddingLink] = useState(false)
  const unknown = useUnknownMaterialWrite(materialWrites, taskId, 'library')
  const [discardOpen, setDiscardOpen] = useState(false), [addingText, setAddingText] = useState(false)
  const [openOperation, setOpenOperation] = useState<string | null>(null), [linkedResource, setLinkedResource] = useState<string | null>(null)
  const pendingText = useRef<{ id: string; text: string } | null>(null), loadSequence = useRef(0)
  const seenSuccess = useRef<Set<string> | null>(null)
  const pendingImports = useRef(new Set<string>())

  useLayoutEffect(() => {
    onDirty(materialWrite.text, !!text || !!link)
    onDirty(materialWrite.library, busy)
    return () => { onDirty(materialWrite.text, false); onDirty(materialWrite.library, false) }
  }, [text, busy, link])

  async function loadRecent() {
    const sequence = ++loadSequence.current
    try {
      const page = await hostRequest<Page>({ type: 'material.list', task_id: taskId })
      const pending = pendingText.current
      // Large batches can have pending operations outside the first page.
      const byId = new Map(page.items.map(item => [item.operation_id, item]))
      const missing = [...new Set([...pendingImports.current, ...(pending ? [pending.id] : [])])].filter(id => !byId.has(id))
      for (const item of await Promise.all(missing.map(id => hostRequest<Item>({ type: 'material.status', task_id: taskId, operation_id: id })))) byId.set(item.operation_id, item)
      if (sequence !== loadSequence.current) return
      materialWrites.observe(taskId, [...byId.values()])
      const items = [...byId.values()]
      const successes = items.filter(item => item.state === 'success')
      const previousSuccess = seenSuccess.current
      const completed = successes.filter(item => previousSuccess ? !previousSuccess.has(item.operation_id) : pendingImports.current.has(item.operation_id))
      if (completed.length) {
        setVersion(value => value + 1)
        const batch = page.items[0]?.batch_id
        const count = completed.filter(item => item.reused && item.batch_id === batch).length
        if (batch && count) setReuseNotice(previous => ({ batch, count: count + (previous?.batch === batch ? previous.count : 0) }))
      }
      seenSuccess.current = new Set(successes.map(item => item.operation_id))
      for (const item of items) if (!inProgress(item)) pendingImports.current.delete(item.operation_id)
      const result = pending && byId.get(pending.id)
      if (pending && pendingText.current === pending && result && !inProgress(result)) {
        if (result.state === 'success') {
          setText(value => value === pending.text ? '' : value)
          setAddingText(false)
        }
        pendingText.current = null
        setTextPending(false)
      }
      setRecent(page)
      setListError('')
    } catch (e) {
      if (sequence === loadSequence.current) setListError(String(e))
    }
  }

  useEffect(() => {
    void loadRecent()
    const timer = setInterval(() => { void loadRecent() }, 1000)
    return () => { clearInterval(timer); loadSequence.current++ }
  }, [taskId])

  function showRecent() {
    setOlder(null)
    setOpenOperation(null)
    setLinkedResource(null)
    void loadRecent()
  }

  async function showOlder(before: number) {
    setPaging(true)
    setError('')
    try {
      const page = await hostRequest<Page>({ type: 'material.list', task_id: taskId, before })
      materialWrites.observe(taskId, page.items); setOlder(page)
      setOpenOperation(null)
      setLinkedResource(null)
    } catch (e) { setError(String(e)) }
    finally { setPaging(false) }
  }

  async function start(type: 'material.pick' | 'material.text' | 'link') {
    if (importDisabled) return
    onDirty(materialWrite.library, true)
    setBusy(true)
    setError('')
    try {
      const base = { task_id: taskId, ...(retry ? { retry_of: retry.operation_id } : {}) }
      const library = { type: 'host.library.import', task_id: taskId } as const
      const result = await materialWrites.start<Item>('library', type === 'link' ? { ...library, action: 'link', url: link.trim(), kind: /\.(vtt|srt)$/i.test(link.trim()) ? 'subtitle' : 'web', confirm: true }
        : !retry ? type === 'material.text' ? { ...library, action: 'text', title: name, text } : { ...library, action: 'pick' }
        : type === 'material.text' ? { type, ...base, display_name: name, text } : { type, ...base })
      if (result.cancelled) return
      if (type === 'link') { setLink(''); setAddingLink(false) }
      setView('materials')
      for (const item of result.items) pendingImports.current.add(item.operation_id)
      if (type === 'material.text') {
        pendingText.current = { id: result.items[0]!.operation_id, text }
        setTextPending(true)
      }
      setRetry(null)
      showRecent()
    } catch (e) {
      if (materialWrites.unknown(taskId, 'library')) {
        setView('history')
        showRecent()
      } else setError(String(e))
    } finally { setBusy(false) }
  }

  async function checkOperation(type: 'material.cancel' | 'material.status', item: Item) {
    setError('')
    try {
      const current = await hostRequest<Item>({ type, task_id: taskId, operation_id: item.operation_id })
      materialWrites.observe(taskId, [current])
      setOlder(page => page && { ...page, items: page.items.map(row => row.operation_id === current.operation_id ? current : row) })
      await loadRecent()
    } catch (e) { setError(String(e)) }
  }

  const page = older ?? recent
  const latest = recent?.items ?? []
  const retried = new Set(latest.filter(item => item.state !== 'failed' && item.state !== 'cancelled').map(item => item.retry_of))
  const pendingCount = latest.filter(inProgress).length
  const failedCount = latest.filter(item => item.state === 'failed' && !retried.has(item.operation_id)).length
  const importDisabled = busy || textPending || unknown || !active

  const importActions = (
      <div className="material-add-actions">
        <button aria-label={translate('选择文件导入') + (retry ? translate('（仅重试此项）') : '')} disabled={importDisabled} onClick={() => void start('material.pick')}><WorkspaceIcon name="upload" />{translate('选择文件')}{retry ? translate('（仅重试此项）') : ''}</button>
        <button aria-expanded={addingText} aria-controls="material-text-entry" onClick={() => setAddingText(value => !value)}>{translate("粘贴文本")}</button>
        <button aria-expanded={addingLink} onClick={() => setAddingLink(!addingLink)}>{translate("导入链接")}</button>
        {window.pliuna.dropHandles && <span className="library-drop-title">{translate('把文件拖到这里')}</span>}
      </div>
  )
  const intake = <>
    {busy && !unknown && <OperationStatus stage={translate('正在等待导入结果…')} />}
    {addingLink && <div className="material-text-entry">
      <label>{translate("公开链接")}<input type="url" maxLength={2048} value={link} disabled={busy} onChange={event => setLink(event.target.value)} /></label>
      <p>{translate("支持中英文维基百科条目和 raw.githubusercontent.com 的 TXT、Markdown、SRT、VTT。将向对应站点请求此链接，仅保存提取的文本，不转录视频。")}</p>
      <button disabled={importDisabled || !link.trim() || !!retry} onClick={() => void start('link')}>{translate("允许访问并导入")}</button>
    </div>}
    {view === 'materials' && latest.filter(inProgress).map(item => <div key={item.operation_id} className="material-notice">
      <span role="status">{item.display_name} · {labels()[item.state]} · {formatBytes(item.received_bytes)}</span><button onClick={() => void checkOperation('material.cancel',item)}>{translate("取消导入")}</button>
    </div>)}
    {view === 'materials' && reuseNotice && reuseNotice.batch === latest[0]?.batch_id && <p role="status">{translate('已复用 {0} 份已有资料。', reuseNotice.count)}</p>}
    {view === 'materials' && listError && <p role="alert">{listError}</p>}
    {retry && <div className="material-notice" role="status"><span>{translate("重试：")}{retry.display_name}</span><button onClick={() => setRetry(null)}>{translate("取消重试选择")}</button></div>}
    <div id="material-text-entry" className="material-text-entry" hidden={!addingText}>
      <label>{translate("材料名称")}<input disabled={busy || textPending} value={name} maxLength={200} onChange={event => setName(event.target.value)} /></label>
      <label>{translate("添加为材料的文本")}<textarea disabled={busy || textPending} value={text} onChange={event => setText(event.target.value)} /></label>
      <div className="inline-actions">
        <button className="primary" disabled={importDisabled || !text || !name} onClick={() => void start('material.text')}>{translate("将文本保存为材料")}</button>
        {text && <button disabled={busy || textPending} onClick={() => setDiscardOpen(true)}>{translate("丢弃未导入文本")}</button>}
      </div>
    </div>
    {discardOpen && <DialogFocus><div className="overlay"><section className="modal" role="dialog" aria-modal="true" aria-label={translate("丢弃未导入文本")} onKeyDown={event => { if (event.key === 'Escape') setDiscardOpen(false) }}>
      <h2>{translate("丢弃未导入文本？")}</h2><p>{translate("只清除当前草稿。")}</p>
      <div className="inline-actions"><button onClick={() => setDiscardOpen(false)}>{translate("取消")}</button><button disabled={busy || textPending} onClick={() => { setText(''); setDiscardOpen(false) }}>{translate("确认丢弃")}</button></div>
    </section></div></DialogFocus>}
    {unknown && <div role="alert" className="notice">{translate("注册结果未知。请先核对导入记录。")}<button onClick={() => { void materialWrites.check(taskId, 'library'); showRecent() }}>{translate("已核对原结果，解除暂停")}</button></div>}
    {error && <p role="alert" className="error">{error}</p>}
  </>
  const history = <button aria-pressed={view === 'history'} onClick={() => setView('history')}>{translate("导入记录")}{pendingCount > 0 && <span className="material-counter">{pendingCount} {translate("项导入中")}</span>}{failedCount > 0 && <span className="material-counter is-failed">{failedCount} {translate("项失败")}</span>}</button>
  return <section className="inspector task-reading materials-page" aria-label={translate('材料导入')}>
    <Library taskId={taskId} active={active} version={version} importActions={importActions} onGuide={active ? onGuide : undefined} onAsk={onAsk}
      history={history} showingHistory={view === 'history'} onBrowse={() => setView('materials')}>{intake}</Library>
    {view === 'history' && <section ref={imports} className="material-import-history" aria-label={translate("导入操作")}>
      <div className="material-history-tools"><span>{older ? translate("更早记录") : translate("最近导入")}</span><button disabled={paging} onClick={showRecent}>{older ? translate("返回最近导入") : translate("刷新导入结果")}</button></div>
      {listError && <p role="alert" className="error">{listError}</p>}
      {!page ? <p role="status" className="record-caption">{translate("正在读取…")}</p> : !page.items.length && <p role="status" className="material-empty">{translate("暂无导入记录")}</p>}
      {page?.items.map(item => <article className="material-operation" key={item.operation_id}>
        <button className="record-row material-operation-toggle" aria-expanded={openOperation === item.operation_id} onClick={() => { setOpenOperation(openOperation === item.operation_id ? null : item.operation_id); setLinkedResource(null) }}>
          <WorkspaceIcon name="doc" />
          <span className="record-row-main"><strong>{item.display_name}</strong>{item.expected_bytes !== null && inProgress(item) && <small>{formatBytes(item.received_bytes)} / {formatBytes(item.expected_bytes)}</small>}</span>
          <span className="record-row-meta">{formatTime(item.created_at)}</span>
          <span className={'material-operation-state ' + item.state}>{item.removed ? translate("已删除") : item.unbound ? translate('已解绑') : item.reused ? translate('已复用') : labels()[item.state]}</span>
          <span className="material-chevron" aria-hidden="true">{openOperation === item.operation_id ? '⌄' : '›'}</span>
        </button>
        {openOperation === item.operation_id && <div className="material-operation-detail">
          <div className="inline-actions">
            {inProgress(item) && <button onClick={() => void checkOperation('material.cancel', item)}>{translate("取消此项导入")}</button>}
            {item.state === 'failed' && <button onClick={() => setRetry(item)}>{translate("选择来源重试此失败项")}</button>}
            {item.resource && <button aria-expanded={linkedResource === item.resource.id} onClick={() => setLinkedResource(linkedResource ? null : item.resource!.id)}>{item.removed ? translate("查看原材料") : translate("查看关联材料")}</button>}
            <button onClick={() => void checkOperation('material.status', item)}>{translate("查询此原操作")}</button>
          </div>
          {item.code && <p className="mono">{item.code}</p>}
          {linkedResource && <ImportReader key={linkedResource} taskId={taskId} id={linkedResource} close={() => setLinkedResource(null)} />}
        </div>}
      </article>)}
      {page?.next_before != null && <button className="record-more" disabled={paging} onClick={() => void showOlder(page.next_before!)}>{translate("查看更早导入操作")}</button>}
    </section>}
  </section>
}

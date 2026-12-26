import { useLayoutEffect, useRef, useState } from 'react'
import type { Snapshot } from '../../shared/types'
import { language, translate } from './i18n'
import { WorkspaceIcon } from './WorkspaceIcon'

type Thread = NonNullable<Snapshot['agent_threads']>[number]
export type ThreadEdit = {action:'rename'; target:string; title:string} | {action:'delete'; target:string; confirm:true}

export function threadName(item: Thread) {
  return item.title || (item.id === 'default' ? translate('默认会话') : translate('会话 {0}', item.ordinal))
}

export function AgentThreads({threads, current, busy, locked, readOnly, close, select, edit}: {
  threads: Thread[]; current?: string; busy: boolean; locked: boolean; readOnly: boolean
  close(): void; select(id:string): void; edit(change:ThreadEdit): Promise<boolean>
}) {
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<ThreadEdit>()
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const confirmation = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    setFailed(false)
    confirmation.current?.scrollIntoView({block:'nearest'})
  }, [editing?.target, editing?.action])
  const search = useRef<HTMLInputElement>(null)
  const keyword = query.trim().toLocaleLowerCase()
  const today = new Date()
  today.setHours(0,0,0,0)
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const clock = new Intl.DateTimeFormat(language(), {hour:'2-digit', minute:'2-digit'})
  const date = new Intl.DateTimeFormat(language(), {month:'short', day:'numeric'})
  const groups = new Map<string,Thread[]>([[translate('当前会话'),[]]])
  for (const item of threads) {
    if (!threadName(item).toLocaleLowerCase().includes(keyword)) continue
    const updated = new Date(item.updated)
    const group = item.id === current ? translate('当前会话') : updated >= today ? translate('今天')
      : updated >= yesterday ? translate('昨天') : translate('更早')
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group)!.push(item)
  }
  function clearSearch() {
    setQuery('')
    search.current?.focus()
  }
  const disabled = busy || locked || readOnly || saving
  async function submit(change: ThreadEdit) {
    if (disabled) return
    setSaving(true)
    setFailed(false)
    try {
      if (await edit(change)) {
        setEditing(undefined)
        if (change.action === 'rename') setQuery('')
      } else setFailed(true)
    } finally { setSaving(false) }
  }
  return <section className="agent-threads" aria-label={translate('会话列表')} onKeyDown={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    event.preventDefault(); event.stopPropagation()
    if (saving) return
    if (editing) setEditing(undefined)
    else if (query) setQuery('')
    else close()
  }}>
    <div className="thread-search"><WorkspaceIcon name="search" /><input ref={search} type="search" readOnly={saving} autoFocus={!matchMedia('(pointer:coarse)').matches} aria-label={translate('搜索会话')} placeholder={translate('搜索会话')}
      value={query} onChange={event => { setQuery(event.target.value); setEditing(undefined) }} />
      {query && <button disabled={saving} type="button" aria-label={translate('清除搜索')} onClick={clearSearch}>×</button>}
    </div>
    {locked && <p role="status">{translate('请等待 Agent 完成或停止后再管理会话。')}</p>}
    {failed && <p role="alert">{translate('会话操作未完成，请重试。')}</p>}
    <div className="thread-rows">
      {![...groups.values()].some(items => items.length) && <div className="thread-empty" role="status"><WorkspaceIcon name="search" /><strong>{translate('未找到会话')}</strong><button onClick={clearSearch}>{translate('清除搜索')}</button></div>}
      {[...groups].map(([label,items]) => items.length > 0 && <section className="thread-group" key={label}>
        <h3>{label}</h3>
        {items.map(item => {
        const name = threadName(item), selected = item.id === current
        const updated = new Date(item.updated)
        const mode = editing?.target === item.id ? editing : undefined
        return <div key={item.id} className="thread-row" data-current={selected}>
          {mode?.action === 'rename' ? <form onSubmit={event => {
            event.preventDefault()
            if (mode.title.trim()) submit({...mode, title:mode.title.trim()})
          }}>
            <input autoFocus readOnly={saving} onFocus={event => event.target.select()} maxLength={200} aria-label={translate('会话名称')} value={mode.title}
              onChange={event => setEditing({...mode, title:event.target.value})} onKeyDown={event => {
                if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
              }} />
            <button type="button" disabled={saving} onClick={() => setEditing(undefined)}>{translate('取消')}</button>
            <button type="submit" disabled={disabled || !mode.title.trim()}>{translate('保存')}</button>
          </form> : mode?.action === 'delete' ? <div className="thread-remove" ref={confirmation}>
            <strong title={name}>{translate('删除会话「{0}」？', name)}</strong>
            <small>{translate('会话消息和草稿将被移除，讲义、资料和笔记不受影响。')}</small>
            <div><button autoFocus type="button" disabled={saving} onClick={() => setEditing(undefined)}>{translate('取消')}</button>
              <button type="button" disabled={disabled} aria-busy={saving} onClick={() => submit(mode)}>{saving ? translate('正在处理…') : translate('确认删除')}</button></div>
          </div> : <>
            <button className="thread-open" type="button" aria-current={selected} aria-label={name} title={name} disabled={!selected && disabled} onClick={() => selected ? close() : select(item.id)}>
              <span className="thread-symbol"><WorkspaceIcon name={selected ? 'sparkle' : 'chat'} /></span>
              <span className="thread-details"><span className="thread-name">{name}</span>
                {item.updated && <time dateTime={item.updated} title={updated.toLocaleString(language())}>{updated >= today ? clock.format(updated) : date.format(updated)}</time>}
              </span>
            </button>
            {!readOnly && <div className="thread-tools">
              <button type="button" className="agent-icon" title={translate('重命名')} aria-label={translate('重命名会话「{0}」',name)} disabled={disabled} onClick={() => setEditing({action:'rename',target:item.id,title:name})}><WorkspaceIcon name="edit" /></button>
              <button type="button" className="agent-icon" title={translate('删除会话')} aria-label={translate('删除会话「{0}」',name)} disabled={disabled} onClick={() => setEditing({action:'delete',target:item.id,confirm:true})}><WorkspaceIcon name="trash" /></button>
            </div>}
          </>}
        </div>
        })}
      </section>)}
    </div>
  </section>
}

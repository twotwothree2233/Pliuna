import { translate, language } from './i18n'
import { WorkspaceIcon } from './WorkspaceIcon'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { PracticeContent } from './PracticeContent'
import type { CardChange, Faces, Flashcard, Rating } from '../../shared/cards'
import type { HostCapabilities, TaskListItem } from '../../shared/types'
import { hostRequest } from './host-request'
import { studyKey, studyWrite } from './study-session'
import './flashcards.css'
import { DraftProvider, useCardDrafts } from './CardDrafts'
import { reviewNotifier } from './review-reminder'
import { ContinuousPractice } from './ContinuousPractice'
import type { FlowStatus } from '../../shared/card-flow'
import { flowChannel } from './card-flow-recovery'

const labels = () => ([translate('忘了'), translate('模糊'), translate('记得'), translate('很熟')])
export type PracticeStart = 'cards' | 'book' | { task_id: string; card_id: string }
const continuousCards = (host?: HostCapabilities) => !!host?.features.some(feature => feature.id === 'host.learning.card_flow' && feature.available)
export const cardsReadOnly = (host?: HostCapabilities) => !!host?.features.some(feature => feature.id === 'host.learning.card_flow' && feature.reason === 'READ_ONLY')
const CardsContext = createContext<{ open(start: PracticeStart): void; refresh(): void; revision?: number; status?: FlowStatus } | null>(null)
export const useCards = () => useContext(CardsContext)
function interval(ms: number) {
  return ms >= 86400000 ? translate("{0} 天", Math.round(ms / 86400000)) : translate("{0} 分钟", ms / 60000)
}

export function CardsProvider({ host, task, children, open, revision }: { host?: HostCapabilities; task?: string; children: ReactNode; open(start: PracticeStart): void; revision?: number }) {
  const enabled = continuousCards(host)
  const [status, setStatus] = useState<FlowStatus>()
  const [reload, setReload] = useState(0)
  const channel = useRef<BroadcastChannel | null>(null)
  const reloadLocal = () => setReload(count => count + 1)
  const refresh = () => {
    reloadLocal()
    channel.current?.postMessage({ changed: true })
  }
  useEffect(() => {
    if (!enabled || !host || typeof BroadcastChannel === 'undefined') return
    const connection = new BroadcastChannel(flowChannel(host.workspace_generation))
    channel.current = connection
    connection.onmessage = reloadLocal
    return () => { channel.current = null; connection.close() }
  }, [enabled, host?.workspace_generation])
  useEffect(() => { if (enabled && revision !== undefined) refresh() }, [enabled, revision])
  const notifier = useRef<ReturnType<typeof reviewNotifier> | undefined>(undefined)
  useEffect(() => {
    if (!enabled || !host || cardsReadOnly(host)) return
    const instance = reviewNotifier(host.workspace_generation, () => open('cards'))
    notifier.current = instance
    return () => instance.close()
  }, [enabled, host?.workspace_generation, host?.runtime_epoch])
  useEffect(() => {
    if (!enabled) return
    let live = true, timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const value = await hostRequest<FlowStatus>({ type: 'host.learning.card_flow', action: 'status' })
        if (live) {
          setStatus(value)
          void notifier.current?.check(value).catch(() => {})
        }
      } catch { if (live) setStatus(undefined) }
      if (live) timer = setTimeout(load, 15000)
    }
    void load()
    window.addEventListener('study-preferences-saved', refresh)
    return () => { live = false; clearTimeout(timer); window.removeEventListener('study-preferences-saved', refresh) }
  }, [enabled, host?.workspace_generation, host?.runtime_epoch, task, reload, revision])
  return <CardsContext.Provider value={enabled ? { open, refresh, revision: reload, status } : null}><DraftProvider host={cardsReadOnly(host) ? undefined : host} task={task} changed={refresh}>{children}</DraftProvider></CardsContext.Provider>
}

export function CardsButton({ task, attempts, children, mode, records }: { task?: string; attempts?: number; children?: ReactNode; mode?: 'book' | 'cards' | 'quiz' | 'records'; records?(): void }) {
  const cards = useCards()
  const proposals = useCardDrafts()
  const [mistakes, setMistakes] = useState(0)
  useEffect(() => {
    if (!task || !cards?.status) return
    let live = true
    void hostRequest<{ counts: { total: number } }>({ type: 'host.learning.mistake', action: 'list', scope: 'global', limit: 1 })
      .then(page => { if (live) setMistakes(page.counts.total) }, () => { if (live) setMistakes(0) })
    return () => { live = false }
  }, [task, attempts, cards?.status])
  if (!cards) return children ?? null
  return <>
    <button aria-pressed={mode === 'cards'} onClick={() => { if (mode !== 'cards') cards.open('cards') }}>{translate('闪卡')}</button>
    {children}
    <button aria-pressed={mode === 'book'} onClick={() => cards.open('book')}>{translate('错题本')}{mistakes > 0 && <small className="mistake-count">{mistakes}</small>}</button>
    {records && <details className="practice-tools"><summary aria-label={translate('练习工具')}><span>···</span></summary>
      <div onClick={event => { event.currentTarget.closest('details')!.open = false }}>
        {proposals && <button onClick={proposals.list}>{translate('制卡草案')}</button>}
        <button aria-pressed={mode === 'records'} onClick={records}>{translate('作答记录')}</button>
      </div>
    </details>}
  </>
}

export function CardFields({ faces, change }: { faces: Faces; change(value: Faces): void }) {
  return <>{(['front', 'back'] as const).map(side => <label key={side}>{side === 'front' ? translate("正面") : translate("背面")}
    <textarea rows={side === 'front' ? 2 : 3} value={faces[side]} maxLength={24580} onChange={event => change({ ...faces, [side]: event.target.value })} /></label>)}</>
}

type HistoryItem = { item_id: string; rating: Rating; at: number; due_at: number | null; kind: import('../../shared/card-flow').FlowKind }
function CardHistory({ card }: { card: Flashcard }) {
  const [entries, setEntries] = useState<HistoryItem[]>([]), [cursor, setCursor] = useState<string | null>()
  const [error, setError] = useState(''), [pending, setPending] = useState(false)
  async function more() {
    if (pending || cursor === null) return
    setPending(true); setError('')
    try {
      const page = await hostRequest<{ items: HistoryItem[]; next_cursor: string | null }>({ type: 'host.learning.review', action: 'history',
        task_id: card.task_id, card_id: card.id, limit: 10, ...(cursor ? { cursor } : {}) })
      setEntries(list => [...list, ...page.items]); setCursor(page.next_cursor)
    } catch (reason) { setError(String(reason)) }
    finally { setPending(false) }
  }
  return <details onToggle={event => { if (event.currentTarget.open && cursor === undefined) void more() }}><summary>{translate("评分历史")}</summary>
    {entries.map(item => <small key={item.item_id}>{new Date(item.at).toLocaleString(language())} · {labels()[item.rating - 1]} {item.due_at === null
      ? item.kind === 'extra' ? translate('· 额外练习') : translate('· 短期强化')
      : `${translate('· 间隔')} ${interval(item.due_at - item.at)}`}</small>)}
    {error && <p role="alert">{error}</p>}
    {(error || cursor) && <button disabled={pending} onClick={more}>{error ? translate("重试") : translate("更早记录")}</button>}
  </details>
}

function Library({ task, host, changed, readOnly = false }: { task: string; host: HostCapabilities; changed(): void; readOnly?: boolean }) {
  const revision = useCards()?.revision
  const [items, setItems] = useState<Flashcard[]>([]), [removed, setRemoved] = useState(false), [reload, setReload] = useState(0)
  const [editing, setEditing] = useState<Flashcard>(), [faces, setFaces] = useState({ front: '', back: '' })
  const [error, setError] = useState(''), [pending, setPending] = useState(false)
  const base = { type: 'host.learning.card', task_id: task } as const
  useEffect(() => {
    let live = true
    async function load() {
      const list: Flashcard[] = []
      let cursor: string | undefined
      do {
        const page: { items: Flashcard[]; next_cursor: string | null } = await hostRequest({ ...base, action: 'list', removed, ...(cursor ? { cursor } : {}) })
        list.push(...page.items); cursor = page.next_cursor ?? undefined
      } while (cursor && live)
      if (live) setItems(list)
    }
    void load().catch(reason => setError(String(reason)))
    return () => { live = false }
  }, [task, removed, reload, revision])
  function edit(item?: Flashcard) {
    setEditing(item); setFaces({ front: item?.front ?? '', back: item?.back ?? '' })
  }
  async function save(input: CardChange) {
    if (pending) return
    setPending(true); setError('')
    try {
      await studyWrite({ ...base, ...studyKey(host), ...input })
      if (input.action === 'create' || input.action === 'update') edit()
      changed()
    } catch (reason) { setError(String(reason)) }
    finally { setPending(false); setReload(count => count + 1) }
  }
  return <details className="flash-library" open><summary><WorkspaceIcon name="cards" />{translate("当前任务卡片库 ·")} {items.length}<WorkspaceIcon name="chevron" /></summary>
    {error && <p role="alert">{error}</p>}
    <fieldset disabled={pending}>{!readOnly && <><CardFields faces={faces} change={setFaces} />
      <button className="primary" disabled={!faces.front.trim() || !faces.back.trim()} onClick={() => save(editing ? { action: 'update', id: editing.id, expected_revision: editing.revision, patch: faces } : { action: 'create', ...faces })}>{editing ? translate("保存修改") : translate("新建闪卡")}</button>
      {editing && <button onClick={() => edit()}>{translate("取消")}</button>}
      </>}<button aria-pressed={removed} onClick={() => { setRemoved(!removed); setItems([]) }}>{removed ? translate("返回卡片") : translate("已删除")}</button>
      {items.map(item => <article key={item.id}><b><PracticeContent text={item.front} /></b><div><PracticeContent text={item.back} /></div>
        <small>{item.source_refs[0] ? 'annotation_id' in item.source_refs[0] ? translate("来自标注 · ") : 'message_id' in item.source_refs[0] ? translate("来自消息 · ") : 'quote' in item.source_refs[0] ? translate("来自选段 · ") : translate("来自小节 · ") : ''}{item.state === 'new' ? translate("新卡") : `${item.mastered ? translate("已掌握") : item.weak ? translate("薄弱") : translate("复习中")} · ${new Date(item.due_at).toLocaleString(language())}`}</small>
        {item.state !== 'new' && <CardHistory key={item.revision} card={item} />}
        {!readOnly && <>{!removed && <button onClick={() => edit(item)}>{translate("编辑")}</button>}
        <button disabled={editing?.id === item.id} onClick={() => save({ action: item.removed ? 'restore' : 'remove', id: item.id, expected_revision: item.revision })}>{item.removed ? translate("恢复") : translate("删除")}</button></>}
      </article>)}
    </fieldset></details>
}

function MaintenanceLibrary({ host, task, tasks }: { host: HostCapabilities; task?: string; tasks: TaskListItem[] }) {
  const [selected, select] = useState(task)
  const available = tasks.filter(item => item.state === 'active' && !item.archived)
  const current = available.find(item => item.id === selected) ?? available[0]
  const cards = useCards()!
  return <section className="flash-workspace" aria-label={translate('闪卡')}>
    <h2>{translate('闪卡维护中 · 只读')}</h2>
    <nav className="flash-maintenance-tasks" aria-label={translate('选择任务')}>
      {available.map(item => <button key={item.id} aria-pressed={item === current} onClick={() => select(item.id)}>{item.title}</button>)}
    </nav>
    {current ? <Library readOnly key={current.id} host={host} task={current.id} changed={cards.refresh} /> : <p>{translate('尚无任务')}</p>}
  </section>
}

export function Practice({ host, task, tasks, autoStart }: { host: HostCapabilities; task?: string; tasks: TaskListItem[]; autoStart: PracticeStart }) {
  const cards = useCards()!
  const retry = typeof autoStart === 'object' ? autoStart : undefined
  if (cardsReadOnly(host)) return <MaintenanceLibrary key={task} host={host} task={task} tasks={tasks} />
  return <ContinuousPractice key={`${host.workspace_generation}:${host.runtime_epoch}`} host={host} retry={retry} status={cards.status} refresh={cards.refresh}>
    {task && <Library key={task} host={host} task={task} changed={cards.refresh} />}
  </ContinuousPractice>
}

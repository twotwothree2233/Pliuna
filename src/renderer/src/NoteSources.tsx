import { useEffect, useState } from 'react'
import type { NoteSource } from '../../shared/annotations'
import type { LearningFragment, LearningMaterialPage } from '../../shared/learning-presentation'
import type { LibraryItem, LibraryPage } from '../../shared/library'
import { noteSections } from '../../shared/note-sections'
import { hostRequest } from './host-request'
import { translate } from './i18n'

export type Choice = { ref: NoteSource; title: string; pages?: number; unavailable?: boolean }
const same = (left: Choice, right: Choice) => left.ref.kind === right.ref.kind && left.ref.id === right.ref.id
const key = ({ ref }: Choice) => JSON.stringify([ref.kind, ref.id, ref.part])

export function NoteSources({ task, choices, change }: { task: string; choices: Choice[]; change(value: Choice[]): void }) {
  const [mode, setMode] = useState<NoteSource['kind'] | null>(null)
  const [scope, setScope] = useState<'global' | 'task'>('global')
  const [detail, setDetail] = useState<Choice | null>(null)
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<Choice[]>([])
  const [cursor, setCursor] = useState<string | number | null>(null)
  const [next, setNext] = useState<string | number | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const search = !detail && mode === 'resource' ? query.trim() : ''
  function reset() {
    setItems([]); setCursor(null); setNext(null); setStatus('loading')
  }
  function browse(kind: typeof mode, item: Choice | null = null) {
    reset(); setMode(kind); setDetail(item); setQuery('')
  }
  useEffect(() => {
    if (!mode) return
    let active = true
    async function load() {
      let rows: Choice[], more: typeof next = null
      if (detail) {
        const { ref, title } = detail
        const labels = ref.kind === 'lesson' ? noteSections(await hostRequest<LearningFragment>({ type: 'host.learning.fragment', task_id: task, material_id: ref.id, version: ref.version })).map(section => section.title)
          : Array.from({ length: detail.pages ?? 0 }, (_, index) => translate('第 {0} 页', index + 1))
        rows = labels.map((label, index) => ({ ref: { ...ref, part: index + 1 }, title: `${title} · ${label}` }))
      } else if (mode === 'lesson') {
        const page = await hostRequest<LearningMaterialPage>({ type: 'host.learning.materials', task_id: task, ...(typeof cursor === 'number' ? { before: cursor } : {}) })
        rows = page.materials.map(item => ({ ref: { kind: 'lesson', id: item.document_id, version: item.version }, title: item.title }))
        more = page.next_before
      } else {
        const page = await hostRequest<LibraryPage<LibraryItem>>({ type: 'host.library', action: 'list', scope, task_id: task, include_task_resources: true,
          sort: '已绑定优先', ...(search ? { query: search } : {}), ...(typeof cursor === 'string' ? { cursor } : {}) })
        rows = page.items.map(item => ({ ref: { kind: 'resource', ...item.resource_ref }, title: item.title, pages: item.job?.pages ?? 0,
          unavailable: !item.accessible || !(item.job?.pages || item.kind === '文本') }))
        more = page.next_cursor
      }
      if (!active) return
      setItems(previous => cursor === null ? rows : [...previous, ...rows]); setNext(more); setStatus('ready')
    }
    void load().catch(() => { if (active) setStatus('failed') })
    return () => { active = false }
  }, [mode, scope, detail, search, cursor, task])

  function toggle(item: Choice) {
    const selected = choices.some(choice => key(choice) === key(item))
    const rest = choices.filter(choice => !same(choice, item) || (item.ref.part && choice.ref.part && choice.ref.version === item.ref.version && choice.ref.part !== item.ref.part))
    change(selected ? rest : [...rest, item])
  }
  const visible = search ? items : items.filter(item => item.title.toLowerCase().includes(query.trim().toLowerCase()))
  return <div className="md-sources">
    <div className="md-assist-actions">
      {(['lesson', 'resource'] as const).map(kind => <button type="button" key={kind} aria-expanded={mode === kind} onClick={() => browse(mode === kind ? null : kind)}>
        {kind === 'lesson' ? translate('引用讲义') : translate('引用资料')}</button>)}
      {choices.map(item => <button type="button" className="md-source-chip" key={key(item)} title={item.title} aria-label={translate('移除引用：{0}', item.title)} onClick={() => toggle(item)}><span>{item.title}</span> ×</button>)}
    </div>
    {mode && <div className="md-source-browser">
      <div className="md-assist-row">
        {detail ? <button type="button" onClick={() => browse(mode)}>‹ {translate('返回')}</button> : mode === 'resource' && (['global','task'] as const).map(value =>
          <button type="button" key={value} aria-pressed={scope === value} onClick={() => { if (value !== scope) { reset(); setScope(value) } }}>{value === 'global' ? translate('全部资料') : translate('仅当前任务')}</button>)}
        <input aria-label={translate('搜索引用')} placeholder={translate('搜索引用')} value={query} onChange={event => {
          if (!detail && mode === 'resource' && event.target.value.trim() !== search) reset()
          setQuery(event.target.value)
        }} />
        <button type="button" onClick={() => browse(null)}>{translate('收起')}</button>
      </div>
      <div className="md-source-list">
        {visible.map(item => {
          const checked = choices.some(choice => key(choice) === key(item))
          const label = detail ? item.title.slice(detail.title.length + 3) : item.title
          return <div key={key(item)}><button type="button" title={item.title} aria-pressed={checked} disabled={item.unavailable} onClick={() => toggle(item)}>
            <b aria-hidden="true">{checked ? '✓' : '＋'}</b><span>{label}</span></button>
            {item.unavailable ? <small>{translate('正文不可用')}</small> : !detail && (mode === 'lesson' || (item.pages ?? 0) > 1) &&
              <button type="button" onClick={() => browse(mode, item)}>{mode === 'lesson' ? translate('选择小节') : translate('选择页码')} ›</button>}
          </div>
        })}
        {status === 'loading' ? translate('加载中…') : status === 'failed' ? translate('引用加载失败，请重新打开。') : next !== null ?
          <button type="button" onClick={() => { setStatus('loading'); setCursor(next) }}>{translate('加载更多')}</button> : !visible.length && translate('暂无可选引用')}
      </div>
    </div>}
  </div>
}

import { translate, language } from './i18n'
import { PracticeContent } from './PracticeContent'
import { WorkspaceIcon } from './WorkspaceIcon'
import { AnswerFeedback } from './AnswerFeedback'
import { MistakeCoach } from './MistakeCoach'
import { useSubmissionWorkspace } from './submission-workspace'
import { useEffect, useRef, useState } from 'react'
import { usePageMotion, useTabIndicator } from './page-motion'
import type { Mistake, MistakeEvent, MistakeKind, MistakeState } from '../../shared/mistakes'
import type { HostCapabilities } from '../../shared/types'
import type { MaterialQuestion } from '../../shared/learning-presentation'
import { hostRequest } from './host-request'
import { studyKey, studyWrite } from './study-session'
import { useCards } from './Flashcards'

type Page = { counts: Record<'total' | MistakeKind, number>; items: Mistake[]; next_cursor: number | null }
const base = { type: 'host.learning.mistake' } as const
function History({ item }: { item: Mistake }) {
  const [events, setEvents] = useState<MistakeEvent[]>([]), [cursor, setCursor] = useState<number | null>(0)
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  async function load() {
    if (cursor === null || busy) return
    setBusy(true); setError('')
    try {
      const page = await hostRequest<{ items: MistakeEvent[]; next_cursor: number | null }>({ ...base, task_id: item.task_id, id: item.id, action: 'history', cursor })
      setEvents(list => [...list, ...page.items]); setCursor(page.next_cursor)
    } catch (reason) { setError(String(reason)) }
    finally { setBusy(false) }
  }
  return <details className="mistake-history" onToggle={event => { if (event.currentTarget.open && !events.length) void load() }}><summary>{translate("错误记录 ·")} {item.count} {translate("次")}</summary>
    {events.map(entry => <div key={entry.attempt_id}><time>{new Date(entry.at).toLocaleString(language())}</time>
      {entry.prompt !== item.prompt && <PracticeContent text={entry.prompt} />}
      {item.kind === 'card' ? translate('忘了') : <PracticeContent text={entry.response} />}
      {entry.attempt_id !== item.last_attempt_ref && <AnswerFeedback explanation={entry.explanation} />}
    </div>)}
    {error && <p role="alert">{error}</p>}{cursor !== null && <button disabled={busy} onClick={load}>{translate("继续读取")}</button>}</details>
}

export function MistakeBook({ task, host, close, locate, quiz }: { task?: string; host: HostCapabilities; close(): void; quiz(): void;
  locate(task: string, target?: { document_id: string; block_id: string; question_revision?: number }): void }) {
  const cards = useCards()!
  const { askPractice } = useSubmissionWorkspace()
  const [scope, setScope] = useState('global')
  const [frequent, setFrequent] = useState(false)
  const [kind, setKind] = useState<'total' | MistakeKind>('total'), [state, setState] = useState<MistakeState>('open')
  const [page, setPage] = useState<Page>(), [cursor, setCursor] = useState(0), [error, setError] = useState(''), [reload, setReload] = useState(0)
  const [busy, setBusy] = useState(false), [undo, setUndo] = useState<Mistake>()
  const scopeBar = useTabIndicator<HTMLDivElement>(task ? scope : '')
  const results = useRef<HTMLDivElement>(null)
  usePageMotion(results, JSON.stringify([scope, state, kind, frequent, cursor]))
  useEffect(() => {
    let live = true
    void hostRequest<Page>({ ...base, action: 'list', scope, ...(kind !== 'total' ? { kind } : {}), order: frequent ? 'frequent' : 'recent', state, cursor, limit: 20 })
      .then(result => {
        if (!live) return
        if (cursor && !result.items.length) setCursor(cursor - 20)
        else setPage(result)
      }, reason => { if (live) setError(String(reason)) })
    return () => { live = false }
  }, [scope, kind, frequent, state, cursor, reload, cards.revision])
  async function change(item: Mistake, action: 'master' | 'reopen' | 'dismiss' | 'retry') {
    if (busy) return
    setBusy(true); setError('')
    try {
      const result = await studyWrite<{ mistake?: Mistake; question_ref?: MaterialQuestion; card_id?: string }>({ ...base, action, task_id: item.task_id, id: item.id, expected_revision: item.revision, ...studyKey(host) })
      if (result.question_ref) locate(item.task_id, result.question_ref)
      else if (result.card_id) cards.open({ task_id: item.task_id, card_id: result.card_id })
      else { setUndo(action === 'reopen' ? undefined : result.mistake); cards.refresh() }
    } catch (reason) { setError(String(reason)) }
    finally { setBusy(false); setReload(value => value + 1) }
  }
  return <section className="flash-workspace" aria-label={translate("错题本")}><div className="mistake-book">
    <header className="flash-meta"><h2>{translate("错题本")}</h2>
      {task && <div ref={scopeBar} className="mistake-scope" role="group" aria-label={translate('错题范围')}>
        {['global', task].map(value => <button key={value} aria-pressed={scope === value} onClick={() => {
          if (scope === value) return
          setCursor(0); setScope(value); setPage(undefined); setUndo(undefined)
        }}>{value === 'global' ? translate('全部任务') : translate('当前任务')}</button>)}
      </div>}
      <button onClick={close}>{translate("返回")}</button></header>
    <div className="mistake-state" role="group" aria-label={translate('错题状态')}>
      {(['open', 'mastered', 'dismissed'] as const).map(value => <button key={value} aria-pressed={state === value} onClick={() => {
        if (state === value) return
        setCursor(0); setPage(undefined); setState(value)
      }}>{{ open: translate('待巩固'), mastered: translate('已掌握'), dismissed: translate('已移出') }[value]}</button>)}
    </div>
    <div className="mistake-kinds">{(['total','quiz','card'] as const).map(filter => <button key={filter} aria-pressed={kind === filter} onClick={() => { setKind(filter); setCursor(0) }}>{{ total: translate("全部"), quiz: translate("小测验"), card: translate("闪卡") }[filter]} {page?.counts[filter]}</button>)}
      <button className="mistake-sort" aria-pressed={frequent} onClick={() => { setFrequent(!frequent); setCursor(0) }}><WorkspaceIcon name="usage" />{translate('高频优先')}</button>
    </div>
    {error && <p role="alert">{error}<button onClick={() => { setError(''); setReload(value => value + 1) }}>{translate("刷新")}</button></p>}
    {undo && <p className="mistake-undo" role="status">{undo.state === 'mastered' ? translate('已标记为掌握') : translate("已移出待巩固列表")} <button disabled={busy} onClick={() => change(undo, 'reopen')}>{translate("撤销")}</button></p>}
    {page && !page.items.length && !cursor && (state === 'open' && !page.counts.total ? <div className="practice-empty"><div className="practice-emblem"><WorkspaceIcon name="check" /></div><h3>{translate("错题本是空的")}</h3><p>{translate("去做一组小测验吧，答错的题会自动收进来。")}</p><button className="primary" onClick={quiz}>{translate("开始小测验")}</button></div> : <p>{translate("这一类没有错题，换个筛选看看。")}</p>)}
    <div ref={results}>{page?.items.map(item => <details className="mistake-item" key={`${item.id}:${item.revision}`}>
      <summary><small className="mistake-meta"><span>{item.kind === 'quiz' ? translate('小测验') : translate('闪卡')}</span>
        <span data-repeated={item.count > 1}>{item.kind === 'quiz' ? translate('答错 {0} 次', item.count) : translate('忘记 {0} 次', item.count)}</span>
        {scope === 'global' && <span title={item.task_title}>{item.task_title}</span>}
        <time title={new Date(item.last_at).toLocaleString(language())}>{new Date(item.last_at).toLocaleDateString(language(), { month: 'short', day: 'numeric' })}</time>
      </small><b><PracticeContent text={item.prompt} /></b></summary>
      <AnswerFeedback response={item.response} correct={item.correct} explanation={item.explanation} card={item.kind === 'card'} result="incorrect" />
      {item.count > 1 && <History item={item} />}
      <MistakeCoach item={item} />
      <div className="inline-actions">
        {item.source_ref.question && <button onClick={() => locate(item.task_id, item.source_ref.question)}>{translate("回到讲义")}</button>}
        {item.source_ref.document_id && item.source_ref.block_id && <button onClick={() => locate(item.task_id, { document_id: item.source_ref.document_id!, block_id: item.source_ref.block_id! })}>{translate("回到讲义")}</button>}
        <button onClick={() => askPractice?.(item.task_id, { ...item.source_ref.question, kind: 'mistake', id: item.id, question: item.prompt,
          ...(item.kind === 'quiz' ? { response: item.response, result: 'incorrect' } : { result: 'forgotten' }),
          ...(item.correct ? { correct: item.correct } : {}), ...(item.explanation ? { feedback: item.explanation } : {}) })}>{translate('问 Agent')}</button>
        {item.task_id !== task && <button onClick={() => locate(item.task_id)}>{translate("打开来源任务")}</button>}
        {state === 'open' ? <button disabled={busy} onClick={() => change(item, 'dismiss')}>{translate("移出")}</button> : <button disabled={busy} onClick={() => change(item, 'reopen')}>{translate("重新打开")}</button>}
        <button className="mistake-retry" disabled={busy} onClick={() => change(item, 'retry')}>{translate("重新练习")}</button>
        {state === 'open' && <button className="primary" disabled={busy} onClick={() => change(item, 'master')}>{translate("已掌握")}</button>}
      </div></details>)}</div>
    {cursor > 0 && <button onClick={() => setCursor(cursor - 20)}>{translate("上一页")}</button>}
    {page?.next_cursor != null && <button onClick={() => setCursor(page.next_cursor!)}>{translate("下一页")}</button>}
  </div></section>
}

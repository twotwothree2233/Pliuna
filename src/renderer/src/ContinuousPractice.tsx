import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { FlowPreview, FlowRate, FlowRateResult, FlowSnapshot, FlowStatus } from '../../shared/card-flow'
import type { Rating } from '../../shared/cards'
import type { HostCapabilities } from '../../shared/types'
import { language, translate } from './i18n'
import { hostRequest } from './host-request'
import { studyKey, studyWrite } from './study-session'
import { useSubmissionWorkspace } from './submission-workspace'
import { PracticeContent } from './PracticeContent'
import { WorkspaceIcon } from './WorkspaceIcon'
import { forgetFlow, notifyFlow, pendingFlow, rememberFlow, type PendingFlow } from './card-flow-recovery'

const type = 'host.learning.card_flow'
type Retry = { task_id: string; card_id: string }
type Props = { host: HostCapabilities; retry?: Retry; status?: FlowStatus; refresh(): void; home(): void; children: ReactNode }

export const ratingLabels = () => [translate('重来'), translate('困难'), translate('良好'), translate('简单')]

function hint(preview: FlowPreview) {
  switch (preview.hint) {
    case 'soon': return translate('很快再练')
    case 'later': return translate('稍后再练')
    case 'end_reinforcement': return translate('结束强化')
    case 'finish_extra': return translate('完成练习')
    case 'interval': {
      const ms = preview.interval_ms!
      return ms >= 86400000 ? translate('{0} 天', Math.round(ms / 86400000)) : translate('{0} 分钟', Math.round(ms / 60000))
    }
  }
}

function available() {
  return document.hasFocus() && !document.hidden && !document.querySelector('[role=dialog],dialog[open]') &&
    !document.activeElement?.closest('.agent,input,textarea,select,[contenteditable=true]')
}

function useActiveTime(host: HostCapabilities, snapshot: FlowSnapshot | undefined, paused: boolean) {
  const activity = useRef<Pick<FlowRate, 'elapsed_ms' | 'active_ranges'>>({ elapsed_ms: 0, active_ranges: [] })
  const [seconds, setSeconds] = useState(0)
  const save = useRef<(() => void) | undefined>(undefined)
  const ticket = snapshot?.current
  useLayoutEffect(() => {
    activity.current = structuredClone(ticket?.checkpoint ?? { elapsed_ms: 0, active_ranges: [] })
    if (!ticket) return
    let saved = activity.current.elapsed_ms
    function checkpoint() {
      const data = activity.current
      if (data.elapsed_ms <= saved) return
      const previous = saved
      saved = data.elapsed_ms
      void studyWrite({ type, action: 'checkpoint', item_id: ticket!.item_id, ...studyKey(host), ...structuredClone(data) })
        .catch(() => { saved = Math.min(previous, saved) })
    }
    save.current = checkpoint
    const timer = setInterval(checkpoint, 10000)
    window.addEventListener('blur', checkpoint)
    window.addEventListener('pagehide', checkpoint)
    document.addEventListener('visibilitychange', checkpoint)
    return () => {
      save.current = undefined
      clearInterval(timer)
      window.removeEventListener('blur', checkpoint)
      window.removeEventListener('pagehide', checkpoint)
      document.removeEventListener('visibilitychange', checkpoint)
      checkpoint()
    }
  }, [ticket?.item_id])
  useLayoutEffect(() => {
    if (!snapshot || !ticket) {
      setSeconds(Math.floor((snapshot?.stats.active_ms ?? 0) / 1000))
      return
    }
    if (ticket.checkpoint && ticket.checkpoint.elapsed_ms > activity.current.elapsed_ms) {
      activity.current = structuredClone(ticket.checkpoint)
    }
    const midnight = ticket.today_offset ?? 0
    const previousDay = activity.current.active_ranges.reduce((total, range) => total + Math.max(0, Math.min(midnight, range.end) - range.start), 0)
    const updateClock = () => setSeconds(Math.floor((snapshot.stats.active_ms + activity.current.elapsed_ms - previousDay) / 1000))
    updateClock()
    const origin = performance.now() - (snapshot.server_now - ticket.issued_at)
    let last = Math.floor(performance.now() - origin)
    const timer = setInterval(() => {
      const now = Math.floor(performance.now() - origin), data = activity.current
      const previous = data.active_ranges.at(-1)
      const start = Math.max(last, previous?.end ?? 0)
      last = now
      if (paused || !available() || now <= start || now - start > 1200 || data.elapsed_ms >= 120000) return
      const end = Math.min(now, start + 120000 - data.elapsed_ms)
      if (previous?.end === start) previous.end = end
      else data.active_ranges.push({ start, end })
      data.elapsed_ms += end - start
      updateClock()
    }, 200)
    return () => clearInterval(timer)
  }, [snapshot, paused, ticket])
  return { activity, seconds, save }
}

export function ContinuousPractice({ host, status, retry, refresh, home, children }: Props) {
  const [snapshot, setSnapshot] = useState<FlowSnapshot>()
  const [library, setLibrary] = useState(false), [pending, setPending] = useState(false)
  const [error, setError] = useState(''), [back, setBack] = useState<string>()
  const surface = useRef<HTMLElement>(null), lock = useRef(false), sequence = useRef(0)
  const retryTarget = useRef(retry), unresolved = useRef<PendingFlow | undefined>(undefined)
  const recovering = useRef(true), latest = useRef(0), displayed = useRef<string | undefined>(undefined)
  const current = snapshot?.current, flipped = !!current && back === current.item_id
  const { seconds, activity, save } = useActiveTime(host, snapshot, library || pending || !!error)
  const { askPractice } = useSubmissionWorkspace()
  const labels = ratingLabels()
  const stats = snapshot?.stats
  const time = [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':')

  function display(value: FlowSnapshot, reveal = false) {
    if (value.flow_revision < latest.current) return
    latest.current = value.flow_revision
    if (displayed.current !== value.current?.item_id) {
      displayed.current = value.current?.item_id
      setBack(reveal || value.current?.restored ? value.current?.item_id : undefined)
    }
    setSnapshot(value); setError(''); setLibrary(false)
  }

  async function load(intent: 'auto' | 'extra' | 'return' = 'auto') {
    if (lock.current || library && intent !== 'return' || document.hidden) return
    const serial = ++sequence.current
    if (intent !== 'auto') { lock.current = true; setPending(true) }
    try {
      const requests = unresolved.current ? [unresolved.current] : recovering.current ? pendingFlow(host) : []
      let value: FlowSnapshot | undefined
      let reveal: string | undefined
      for (const request of requests) {
        value = await hostRequest<FlowSnapshot>({ type, action: 'get', ...(request.action === 'rate' && { resolve_item_id: request.item_id }) })
        if (serial !== sequence.current) return
        const applicable = request.action === 'rate' ? value.resolved === 'unseen' && value.current?.item_id === request.item_id
          : value.undo_event_id === request.event_id
        if (applicable && request.expected_epoch === host.runtime_epoch && value.flow_revision === request.expected_flow_revision) {
          lock.current = false
          void submit(request, true)
          return
        }
        if (applicable && request.action === 'rate') reveal = request.item_id
        forgetFlow(request)
      }
      value ??= await hostRequest<FlowSnapshot>({ type, action: 'get' })
      if (serial !== sequence.current) return
      recovering.current = false
      unresolved.current = undefined
      const target = retryTarget.current
      const extra = intent === 'extra' && !!value.extra_available
      if (target || extra || value.state === 'stale') {
        if (document.hidden || !document.hasFocus()) return
        lock.current = true; setPending(true)
        retryTarget.current = undefined
        const base = { type, action: 'open', ...studyKey(host) } as const
        const expected_flow_revision = value.flow_revision
        value = await studyWrite<FlowSnapshot>(target ? { ...base, intent: 'retry', expected_flow_revision, ...target }
          : extra ? { ...base, intent: 'extra', expected_flow_revision } : base)
        if (value.flow_revision > expected_flow_revision) notifyFlow(host.workspace_generation, value.flow_revision)
      }
      if (serial === sequence.current) display(value, !!reveal && reveal === value.current?.item_id)
    } catch (reason) {
      if (serial === sequence.current) setError(String(reason))
    } finally {
      if (serial === sequence.current) { lock.current = false; setPending(false) }
    }
  }

  async function submit(request: PendingFlow, replay = false) {
    if (lock.current) return
    const serial = ++sequence.current
    lock.current = true; setPending(true); setError('')
    unresolved.current = request
    try {
      rememberFlow(request)
      const result = request.action === 'rate' ? (await studyWrite<FlowRateResult>({ ...request, type })).snapshot
        : await studyWrite<FlowSnapshot>({ ...request, type })
      if (serial === sequence.current) activity.current = { elapsed_ms: 0, active_ranges: [] }
      forgetFlow(request)
      unresolved.current = undefined
      const next = replay || result.flow_revision < latest.current ? await hostRequest<FlowSnapshot>({ type, action: 'get' }) : result
      if (serial === sequence.current && next.state !== 'stale') display(next)
      refresh()
    } catch (reason) {
      if (['REVISION_CONFLICT','INVALID_REQUEST','NOT_FOUND','READ_ONLY','KEY_REUSED','STALE_WORKSPACE'].includes((reason as { code?: string }).code ?? '')) {
        forgetFlow(request)
        unresolved.current = undefined; lock.current = false; setPending(false)
        if (serial === sequence.current) {
          await load()
          if (sequence.current === serial + 1) setError(previous => previous || String(reason))
        }
      } else setError(String(reason))
    } finally {
      if (serial === sequence.current) { lock.current = false; setPending(false) }
    }
  }

  function undo() {
    if (!snapshot?.undo_event_id || pending || library || error || !available()) return
    void submit({ ...studyKey(host), action: 'undo', expected_flow_revision: snapshot.flow_revision, event_id: snapshot.undo_event_id })
  }

  function rate(rating: Rating) {
    if (!current || !snapshot || !flipped || library || pending || lock.current || error || !available() || !window.getSelection()?.isCollapsed) return
    void submit({ ...studyKey(host), action: 'rate', item_id: current.item_id, expected_flow_revision: snapshot.flow_revision,
      task_id: current.card.task_id, card_id: current.card_id, expected_revision: current.revision, rating,
      elapsed_ms: activity.current.elapsed_ms, active_ranges: structuredClone(activity.current.active_ranges) })
  }

  useLayoutEffect(() => () => { ++sequence.current }, [])
  useEffect(() => {
    latest.current = Math.max(latest.current, status?.flow_revision ?? 0)
    const check = () => { void load() }
    check()
    window.addEventListener('online', check)
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      window.removeEventListener('online', check)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [status, library])
  useEffect(() => {
    if (!snapshot?.wake_at || current || library || error) return
    const timer = setTimeout(() => void load(), Math.min(2147483647, Math.max(50, snapshot.wake_at - snapshot.server_now)))
    return () => clearTimeout(timer)
  }, [snapshot, library, error])
  useLayoutEffect(() => {
    const root = surface.current!
    root.scrollTop = 0
    if (!library && available() && (root.contains(document.activeElement) || document.activeElement === document.body || document.activeElement?.closest('.sidebar,.shell-tabs,.study-practice-tabs,.home-card'))) root.focus({ preventScroll: true })
  }, [current?.item_id, library, flipped])

  const drag = useRef<{ id: number; start: number; top: number; threshold: number } | null>(null)
  const moved = useRef(false), [offset, setOffset] = useState(0)
  function cancel() { drag.current = null; setOffset(0) }
  useLayoutEffect(cancel, [current?.item_id, flipped, library])
  const swipe = drag.current && Math.abs(offset) >= drag.current.threshold ? offset < 0 ? 1 : 3 : undefined
  const empty = snapshot?.reason === 'limit' ? translate('今日新卡已达上限') : snapshot?.reason === 'cooldown' ? translate('等待强化')
    : snapshot?.reason === 'no_cards' ? translate('暂无卡片') : translate('暂无待复习卡片')
  return <section className="flash-workspace card-flow" ref={surface} tabIndex={-1} aria-label={translate('闪卡')} aria-busy={pending}
    onKeyDown={event => {
      if (event.key.toLowerCase() === 'z' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && !event.nativeEvent.isComposing &&
        !library && available() && window.getSelection()?.isCollapsed && snapshot?.undo_event_id) {
        event.preventDefault(); event.stopPropagation()
        if (!event.repeat) undo()
        return
      }
      if (library || !current || !available() || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing ||
        !window.getSelection()?.isCollapsed || ![' ', '1','2','3','4'].includes(event.key)) return
      if (event.key === ' ' && (event.target as Element).closest('button:not(.flash-face,.flash-reveal button)')) return
      event.preventDefault()
      if (event.repeat || pending || error) return
      if (event.key === ' ') setBack(flipped ? undefined : current.item_id)
      else rate(Number(event.key) as Rating)
    }}>
    <div className="flash-practice">
      <header className="flash-meta"><h2>{library ? translate('卡片库') : translate('闪卡')}</h2>
        {!library && current && <span title={current.task_title}>{current.task_title}</span>}
        {!library && snapshot?.undo_event_id && <button disabled={pending || !!error} onClick={undo} title={translate('撤销上次评分（Ctrl/⌘ + Z）')}>{translate('撤销评分')}</button>}
        {children && <button disabled={pending || !!unresolved.current} onClick={() => {
          if (library) void load('return')
          else { ++sequence.current; save.current?.(); setLibrary(true) }
        }}>
          <WorkspaceIcon name="cards" />{library ? translate('返回闪卡') : translate('卡片库')}</button>}
      </header>
      {library ? <>{error && <p role="alert">{error}</p>}{children}</> : <>
        {stats && <div className="flow-stats">
          {current && snapshot && <b>{translate('第 {0} 次作答', stats.answers + 1)} · {translate('当前可练 {0} 张', snapshot.learnable)}</b>}
          <span>{translate('今日已学 {0} 张', stats.studied)}</span><span>{translate('连续记得 {0} 张', stats.streak)}</span><time aria-label={translate('今日有效时长')}>{time}</time></div>}
        {error && <p role="alert">{error} <button disabled={pending} onClick={() => void load()}>{translate('重试')}</button></p>}
        <span className="flow-announcement" role="status">{current && stats ? flipped ? translate('答案') : translate('第 {0} 次作答', stats.answers + 1) : snapshot ? empty : translate('正在读取闪卡')}</span>
        {current ? <>
          <button key={current.item_id} className="flash-face" data-back={flipped} aria-pressed={flipped} data-swipe={swipe} data-dragging={!!offset} disabled={pending || !!error}
            style={{ transform: `translateX(${Math.max(-36, Math.min(36, offset / 3))}px)` }}
            onPointerDown={event => {
              if (!event.isPrimary || event.button !== 0) { cancel(); return }
              moved.current = !!(event.target as Element).closest('a,pre,.katex,.formatted-content-equation') || !window.getSelection()?.isCollapsed
              if (moved.current) return
              drag.current = { id: event.pointerId, start: event.clientX, top: event.clientY, threshold: Math.min(110, event.currentTarget.clientWidth * .25) }
              event.currentTarget.setPointerCapture(event.pointerId)
            }}
            onPointerMove={event => {
              const point = drag.current
              if (!point || point.id !== event.pointerId) return
              const delta = event.clientX - point.start, vertical = Math.abs(event.clientY - point.top)
              if (Math.max(Math.abs(delta), vertical) <= 8 && !moved.current) return
              moved.current = true
              if (vertical > Math.max(12, Math.abs(delta) * .65) || !window.getSelection()?.isCollapsed) cancel()
              else if (flipped) setOffset(delta)
            }}
            onPointerCancel={() => { moved.current = true; cancel() }} onLostPointerCapture={cancel}
            onPointerUp={event => {
              const point = drag.current
              if (!point || point.id !== event.pointerId) return
              const delta = event.clientX - point.start, vertical = Math.abs(event.clientY - point.top)
              moved.current ||= Math.max(Math.abs(delta), vertical) > 8
              cancel()
              if (flipped && Math.abs(delta) >= point.threshold && vertical <= Math.abs(delta) * .65) rate(delta < 0 ? 1 : 3)
            }} onClick={event => { if ((!event.detail || !moved.current) && !error) setBack(flipped ? undefined : current.item_id) }}>
            <small>{flipped ? translate('答案') : translate('先回忆')}</small>
            <strong key={String(flipped)}>{flipped && <span className="flash-prompt"><PracticeContent text={current.card.front} /></span>}
              <PracticeContent text={flipped ? current.card.back : current.card.front} /></strong>
            <small>{swipe ? translate('松开评为「{0}」', labels[swipe - 1]) : flipped ? translate('点击返回正面') : translate('点击或按 Space 翻面')}</small>
          </button>
          {!flipped && <div className="flash-reveal"><button className="primary" disabled={pending || !!error} onClick={() => setBack(current.item_id)}>{translate('查看答案')}<kbd>Space</kbd></button></div>}
          <div className="flash-rates">{current.previews.map(preview => <button key={preview.rating} data-rating={preview.rating}
            data-preview={swipe === preview.rating} disabled={!flipped || pending || !!error} onClick={() => rate(preview.rating)}>
            <kbd>{preview.rating}</kbd><b>{labels[preview.rating - 1]}</b>{flipped && <small>{hint(preview)}</small>}</button>)}</div>
          {flipped && <>
            {current.card.source_refs.map((source, index) => <small className="flash-source" key={index}>
              {translate('卡片来源：{0}', 'quote' in source ? source.quote : 'message_id' in source ? translate('消息')
                : 'annotation_id' in source ? translate('标注') : translate('讲义'))}
            </small>)}
            <small className="flash-gesture">{translate('也可以直接拖动卡片：← 重来 · 良好 →')}</small>
            {askPractice && <button className="practice-ask" disabled={pending} onClick={() => askPractice(current.card.task_id, { kind: 'card', id: current.card_id, question: current.card.front, correct: current.card.back })}><WorkspaceIcon name="sparkle" />{translate('问 Agent')}</button>}
          </>}
        </> : snapshot ? <section className="flash-queue"><div className="practice-emblem"><WorkspaceIcon name="cards" /></div><h3>{empty}</h3>
          {snapshot.wake_at !== null && <small>{translate('下次 {0}', new Date(snapshot.wake_at).toLocaleString(language()))}</small>}
          {snapshot.stats.answers > 0 && <dl className="flow-summary">
            <div><dt>{translate('今日作答')}</dt><dd>{snapshot.stats.answers}</dd></div>
            <div><dt>{translate('短期强化')}</dt><dd>{snapshot.stats.reinforcement}</dd></div>
            <div><dt>{translate('额外练习')}</dt><dd>{snapshot.stats.extra}</dd></div>
          </dl>}
          <div className="inline-actions">
            {!!snapshot.extra_available && <button className="primary" disabled={pending || !!error} onClick={() => void load('extra')}>{snapshot.extra_available === 1 ? translate('再试一次') : translate('继续练习')}</button>}
            <button disabled={pending} onClick={home}>{translate('返回概览')}</button>
          </div>
        </section> : !error && <p>{translate('正在读取闪卡')}</p>}
      </>}
    </div>
  </section>
}

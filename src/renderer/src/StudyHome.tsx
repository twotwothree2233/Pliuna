import { translate, language } from './i18n'
import { useEffect, useRef, useState } from 'react'
import { readTaskPage } from './task-directory'
import type { HostCapabilities, TaskListItem } from '../../shared/types'
import type { ReadingAnchor } from '../../shared/learning-practice'
import type { LearningMaterialPage } from '../../shared/learning-presentation'
import { localDate, shiftDay, type Dashboard, type Plan, type PlanChange, type StudyCalendar, type StudyPreferences, type StudyTarget } from '../../shared/study-home'
import { studyKey, studyWrite } from './study-session'
import { hostRequest } from './host-request'
import { TaskProgress } from './TaskOrder'
import { ProgressRing } from './ProgressRing'
import { OperationStatus } from './OperationStatus'
import { useUndoNotice } from './Toast'
import { CardsButton, useCards } from './Flashcards'
import { WorkspaceIcon } from './WorkspaceIcon'
import { AgentDialog } from './Dialog'
import { useWorkspaceMenu } from './WorkspaceMenu'

type OpenTask = (task: string, ref?: (Partial<StudyTarget> & { question_revision?: number }) | null) => void
type HomeProps = { host: HostCapabilities; planRevision?: number; open: OpenTask; ask(text: string, task: string): void;
  settings(): void; reviewTask(task: string): void; create(): void; setup(): void; library(): void }

async function lastSection(task: string): Promise<StudyTarget | undefined> {
  const anchor = await hostRequest<ReadingAnchor | null>({ type: 'host.learning.reading', task_id: task, action: 'view' })
  if (!anchor?.block_id || !anchor.section_key) return
  const page = await hostRequest<LearningMaterialPage>({ type: 'host.learning.materials', task_id: task, material_id: anchor.document_id })
  const material = page.materials.find(item => item.document_id === anchor.document_id)
  if (material) return { document_id: anchor.document_id, version: material.version, block_id: anchor.block_id, section_key: anchor.section_key }
}

function Plans({ host, tasks, open, ask, date, timezone, today, planRevision }: Pick<HomeProps, 'host' | 'open' | 'ask' | 'planRevision'> & { tasks: TaskListItem[]; date: string; timezone: string; today: string }) {
  const menu = useWorkspaceMenu()
  const [items, setItems] = useState<Plan[]>([]), [editing, setEditing] = useState<Plan>(), [undo, setUndo] = useState<Plan>()
  const [title, setTitle] = useState(''), [minutes, setMinutes] = useState(''), [task, setTask] = useState(''), [ref, setRef] = useState<StudyTarget | null>(null)
  const [error, setError] = useState(''), [pending, setPending] = useState(false), [refresh, setRefresh] = useState(0)
  const field = useRef<HTMLInputElement>(null)
  const [section, setSection] = useState<StudyTarget>()
  const linked = editing?.task_id === task ? editing.ref : null
  const target = linked ?? section
  useEffect(() => {
    setSection(undefined)
    if (!task || linked) return
    let live = true
    void lastSection(task).then(result => { if (live) setSection(result) }, () => {})
    return () => { live = false }
  }, [task, linked])
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const plans: Plan[] = []
        let cursor: string | undefined
        do {
          const page: { items: Plan[]; next_cursor: string | null } = await hostRequest({ type: 'host.learning.plan', action: 'list', scope: 'global', date, timezone, ...(cursor ? { cursor } : {}) })
          if (!live) return
          plans.push(...page.items); cursor = page.next_cursor ?? undefined
        } while (cursor)
        setItems(plans); timer = setTimeout(load, 10000)
      } catch (reason) { if (live) setError(String(reason)) }
    }
    void load()
    return () => { live = false; clearTimeout(timer) }
  }, [date, timezone, refresh, planRevision])
  function edit(plan?: Plan) {
    setEditing(plan); setTitle(plan?.title ?? ''); setTask(plan?.task_id ?? ''); setRef(plan?.ref ?? null); setMinutes(plan?.minutes?.toString() ?? '')
    field.current?.focus()
  }
  const announce = useUndoNotice<PlanChange>(JSON.stringify([date, timezone, host.workspace_generation, host.runtime_epoch]), pending,
    action => change(action, true))
  async function change(action: PlanChange, reversing = false): Promise<boolean> {
    if (pending) return false
    setPending(true); setError('')
    try {
      const { plan } = await studyWrite<{ plan: Plan }>({ type: 'host.learning.plan', ...studyKey(host), ...action })
      if (action.action === 'create' || action.action === 'update' || plan.removed && editing?.id === plan.id) edit()
      if (plan.removed) setUndo(plan)
      else if (action.action === 'restore') setUndo(previous => previous?.id === plan.id ? undefined : previous)
      setRefresh(value => value + 1)
      if (!reversing) {
        const identity = { id: plan.id, expected_revision: plan.revision }
        const target = `plan:${plan.id}`
        if (action.action === 'remove') announce(target, translate('已删除计划：{0}', plan.title), { ...identity, action: 'restore' })
        else if (action.action === 'set_done') announce(target, translate(plan.done ? '已完成计划：{0}' : '已取消完成：{0}', plan.title),
          { ...identity, action: 'set_done', done: !plan.done })
        else if (action.action === 'restore') announce(target, translate('已撤销'))
        else if (action.action === 'update') announce(target, translate('已更新计划：{0}', plan.title))
      }
      return true
    } catch (reason) { setError(String(reason)); setRefresh(value => value + 1); return false }
    finally { setPending(false) }
  }
  function save() {
    if (!title.trim()) return
    const fields = { title: title.trim(), minutes: minutes ? Number(minutes) : null, task_id: task || null, ref }
    if (!editing) return void change({ action: 'create', date, timezone, ...fields })
    const patch = Object.fromEntries(Object.entries(fields).filter(([key, value]) => editing[key as keyof Plan] !== value))
    if (Object.keys(patch).length) void change({ action: 'update', id: editing.id, expected_revision: editing.revision, patch })
    else edit()
  }
  const completed = items.filter(item => item.done).length
  const latest = editing && items.find(item => item.id === editing.id)
  return <section className="home-card study-plans" aria-label={translate("学习计划")}>
    <header><b>{date === today ? translate("今日计划") : translate("{0} 计划", date)}</b><small aria-live="polite">{completed} / {items.length}</small></header>
    {!!items.length && <progress aria-label={translate('计划完成进度')} value={completed} max={items.length} />}
    {completed > 0 && completed === items.length && <small role="status">{date === today ? translate("今日") : translate("当日")}{translate("计划全部完成，干得漂亮")}</small>}
    {items.map(item => {
      const identity = { id: item.id, expected_revision: item.revision }
      return <div className="plan-item" key={item.id} onContextMenu={event => menu?.open(event, { title: item.title, icon: 'check', items: [
        { label: translate(item.done ? '标为未完成' : '标为完成'), icon: 'check', disabled: pending, run: () => change({ ...identity, action: 'set_done', done: !item.done }) },
        { label: translate('重命名'), icon: 'edit', disabled: pending, run: () => edit(item) },
        { label: translate('问 Agent 怎么做'), icon: 'chat', disabled: !item.task_id, run: () => { if (item.task_id) ask(translate('我今天的计划是「{0}」，帮我拆成三步', item.title), item.task_id) } },
        { label: translate('删除'), icon: 'trash', danger: true, separator: true, disabled: pending, run: () => change({ ...identity, action: 'remove' }) }
      ] })}>
        <label><input type="checkbox" disabled={pending} checked={item.done} onChange={() => void change({ ...identity, action: 'set_done', done: !item.done })} />
          <span>{item.title}</span>{item.minutes && <small>{item.minutes} {translate("分钟")}</small>}</label>
        <div>{item.task_id && <button onClick={() => open(item.task_id!, item.ref)}>{item.ref ? translate("前往小节") : translate("打开任务")}</button>}
          {item.task_id && <button onClick={() => ask(translate("请帮我安排学习计划：{0}{1}", item.title, item.minutes ? translate("（{0} 分钟）", item.minutes) : ''), item.task_id!)}>{translate("问 Agent")}</button>}
          <button disabled={pending} onClick={() => edit(item)}>{translate("编辑")}</button>
          <button disabled={pending} onClick={() => void change({ ...identity, action: 'remove' })}>{translate("删除")}</button></div>
      </div>
    })}
    {undo && <button disabled={pending} onClick={() => void change({ action: 'restore', id: undo.id, expected_revision: undo.revision })}>{translate("撤销删除")}</button>}
    <form onSubmit={event => { event.preventDefault(); save() }}>
      <input ref={field} aria-label={translate("计划内容")} placeholder={translate("添加一项，Enter 确认")} maxLength={200} required value={title} disabled={pending} onKeyDown={event => { if (event.key === 'Escape') event.currentTarget.blur() }} onChange={event => setTitle(event.target.value)} />
      {latest && latest.revision !== editing?.revision && <div role="alert">{translate("计划已更新，请核对列表。")}<button type="button" onClick={() => edit(latest)}>{translate("载入最新版本")}</button></div>}
      {(title || editing) && <fieldset disabled={pending}>
        <input type="number" aria-label={translate("预计分钟")} min={1} max={1440} placeholder={translate("预计分钟")} value={minutes} onChange={event => setMinutes(event.target.value)} />
        <select aria-label={translate("关联任务")} value={task} onChange={event => { setTask(event.target.value); setRef(null) }}>
          <option value="">{translate("不关联任务")}</option>
          {task && !tasks.some(item => item.id === task) && <option value={task}>{translate("已关联任务")}</option>}
          {tasks.filter(item => !item.archived && item.state === 'active').map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select>
        {target && <label><input type="checkbox" checked={!!ref} onChange={event => setRef(event.target.checked ? target : null)} />{linked ? translate('已关联小节') : translate('关联上次阅读的小节')}</label>}
        <button type="submit">{editing ? translate("保存计划") : translate("添加计划")}</button><button type="button" onClick={() => edit()}>{translate("取消")}</button>
      </fieldset>}
    </form>
    {pending && <OperationStatus stage={translate('正在保存计划…')} />}
    {error && <div role="alert">{error}<button onClick={() => { setError(''); setRefresh(value => value + 1) }}>{translate("刷新计划")}</button></div>}
  </section>
}

type HomeState = { dashboard: Dashboard; calendar: StudyCalendar; date: string; timezone: string; tasks: TaskListItem[] }
function StudyMonth({ calendar, today, initial, close }: { calendar: StudyCalendar; today: string; initial: string; close(): void }) {
  const [selected, setSelected] = useState(initial)
  const month = selected.slice(0, 7)
  const start = `${month}-01`
  const next = `${shiftDay(start, 31).slice(0, 7)}-01`
  const previous = shiftDay(start, -1)
  const first = new Date(start)
  const offset = (first.getUTCDay() + 6) % 7
  const days = new Map(calendar.days.map(day => [day.date, day]))
  const current = days.get(selected)
  const weekday = new Intl.DateTimeFormat(language(), { weekday: language() === 'en' ? 'short' : 'narrow', timeZone: 'UTC' })
  const hasRecord = current && (selected >= calendar.coverage_start || current.active_ms || current.attempts || current.ratings)
  return <AgentDialog title={translate('学习日历')} icon={<WorkspaceIcon name="calendar" />} close={close}>
    <div className="study-month">
      <header>
        <b aria-live="polite">{first.toLocaleDateString(language(), { year: 'numeric', month: 'long', timeZone: 'UTC' })}</b>
        <button aria-label={translate('回到今天')} onClick={() => setSelected(today)}>{translate('今天')}</button>
        <button aria-label={translate('上个月')} disabled={previous < calendar.days[0]!.date} onClick={() => setSelected(previous)}><WorkspaceIcon name="chevron" /></button>
        <button aria-label={translate('下个月')} disabled={next > today} onClick={() => setSelected(next)}><WorkspaceIcon name="chevron" /></button>
      </header>
      <div key={month} className="study-month-grid">
        {Array.from({ length: 7 }, (_, index) => <span key={index}>{weekday.format(new Date(shiftDay(start, index - offset)))}</span>)}
        {Array.from({ length: Number(shiftDay(next, -1).slice(-2)) }, (_, index) => {
          const date = shiftDay(start, index), day = days.get(date)
          return <button key={date} style={index === 0 ? { gridColumnStart: offset + 1 } : undefined} disabled={!day}
            aria-label={date} aria-current={date === today ? 'date' : undefined} aria-pressed={date === selected}
            data-active={!!(day?.active_ms || day?.attempts || day?.ratings)} onClick={() => setSelected(date)}>{index + 1}</button>
        })}
      </div>
      <footer aria-live="polite">
        <div><b>{selected}</b><span><WorkspaceIcon name="clock" />{current && hasRecord
          ? translate('{0} 分 {1} 秒', Math.floor(current.active_ms / 60000), Math.floor(current.active_ms / 1000) % 60)
          : translate('尚无记录')}</span></div>
        <dl>
          <div><dt>{translate('作答次数')}</dt><dd>{hasRecord ? current?.attempts : '—'}</dd></div>
          <div><dt>{translate('评分次数')}</dt><dd>{hasRecord ? current?.ratings ?? '—' : '—'}</dd></div>
          <div><dt>{translate('掌握闪卡')}</dt><dd>{hasRecord ? current?.mastered ?? '—' : '—'}</dd></div>
        </dl>
      </footer>
    </div>
  </AgentDialog>
}
function Trend({ values }: { values: number[] }) {
  if (values.length < 2 || !values.some(Boolean)) return null
  const peak = Math.max(...values)
  const points = values.map((value, index) => `${index * 48 / (values.length - 1)},${16 - value * 14 / peak}`)
  return <svg className="metric-trend" aria-hidden="true" viewBox="0 0 48 18"><polyline points={points.join(' ')} /></svg>
}
export function StudyHome(props: HomeProps) {
  const cards = useCards()
  const [data, setData] = useState<HomeState>(), [error, setError] = useState(''), [reload, setReload] = useState(0)
  const [selected, setSelected] = useState(''), [detail, setDetail] = useState<'due' | 'mastery' | 'quiz'>()
  const toggle = (metric: NonNullable<typeof detail>) => setDetail(current => current === metric ? undefined : metric)
  const [calendarOpen, setCalendarOpen] = useState(false)
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const { timezone } = await hostRequest<StudyPreferences>({ type: 'host.learning.preferences', action: 'get' })
        const date = localDate(timezone)(Date.now())
        const [dashboard, calendar, directory] = await Promise.all([
          hostRequest<Dashboard>({ type: 'host.learning.dashboard', scope: 'global', date, timezone }),
          hostRequest<StudyCalendar>({ type: 'host.learning.activity', scope: 'global', from_date: shiftDay(date, -125), to_date: date, timezone }),
          readTaskPage(false, '')
        ])
        if (live) { setData({ dashboard, calendar, date, timezone, tasks: directory.items }); setError(''); timer = setTimeout(load, 15000) }
      } catch (reason) { if (live) setError(String(reason)) }
    }
    void load()
    return () => { live = false; clearTimeout(timer) }
  }, [reload, props.host, props.planRevision, cards?.status?.flow_revision, cards?.status?.learnable])
  const warning = error && <div role="alert">{error}<button onClick={() => setReload(value => value + 1)}>{translate("重新读取概览")}</button></div>
  if (!data) return <section className="shell-home">{warning || <OperationStatus stage={translate("正在读取学习记录…")} skeleton />}{warning && <button onClick={props.create}>{translate('新建任务')}</button>}</section>
  const { dashboard, date, calendar, timezone, tasks } = data
  const { goal, minutes, streak, accuracy, due, recent } = dashboard
  const percent = Math.min(100, Math.round(minutes / goal * 100))
  const day = calendar.days.find(item => item.date === selected) ?? calendar.days.at(-1)
  const total = calendar.days.reduce((sum, item) => sum + item.active_ms, 0)
  const latest = recent.find(item => item.task_id && item.document_id)
  const week = calendar.days.slice(-7)
  const coveredWeek = week.length === 7 && week.every(item => item.date >= calendar.coverage_start)
  const duration = week.reduce((sum, item) => sum + item.active_ms, 0)
  const grades = dashboard.graded?.slice(0, 10).reverse() ?? []
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', timeZone: timezone }).format(Date.now()))
  return <section className="shell-home study-dashboard">{warning}
    <div className="study-hero">
      <header>
      <div><span>{hour < 6 ? translate("夜深了，注意休息") : hour < 12 ? translate("早上好") : hour < 18 ? translate("下午好") : translate("晚上好")}{hour >= 6 && translate('，今天也一起往前走一点')}</span>
        <h1>{translate("今天已学")} <strong>{minutes}</strong> {translate("分钟，")}{minutes >= goal ? translate("已达成今日目标") : translate("再坚持 {0} 分钟就达成目标", goal - minutes)}</h1>
        <p>{translate("连续学习")} {streak} {language() === 'en' && streak === 1 ? 'day. ' : translate("天。")}</p>
      </div>
      <button className="goal-ring" aria-label={translate("调整今日目标，已完成 {0}%", percent)} onClick={props.settings}>
        <ProgressRing value={percent / 100} size={120} />
        <b>{percent}%</b>
      </button>
      </header>
      <div className="home-next">
        <section className="home-card home-continue">
          <header><WorkspaceIcon name="book" />{translate('继续学习')}</header>
          <h2>{latest?.title ?? (tasks.length ? translate('暂无阅读记录') : translate('尚无任务'))}</h2>
          {latest && <TaskProgress progress={latest.progress} />}
          <div className="inline-actions">
            {latest && <button className="primary" onClick={() => props.open(latest.task_id, { document_id: latest.document_id })}>{translate('继续学习')}<WorkspaceIcon name="chevron" /></button>}
            <button className={latest ? undefined : 'primary'} onClick={props.create}>{tasks.length ? translate('新建任务') : translate('创建第一个任务')}</button>
            {!tasks.length && <><button onClick={props.setup}>{translate('配置模型与审批')}</button><button onClick={props.library}>{translate('先导入资料')}</button></>}
          </div>
        </section>
        <section className="home-card home-review">
          <header><WorkspaceIcon name="cards" />{translate('今日复习')}</header>
          <h2>{due.cards == null ? translate('暂无数据') : due.cards === 0 ? translate('暂无待复习卡片') : <><strong>{due.cards}</strong> {translate('张')}</>}</h2>
          {due.manual > 0 && <small>{translate('另有')} {due.manual} {translate('项手动安排到期')}</small>}
          <button aria-expanded={detail === 'due'} onClick={() => toggle('due')}>{translate('查看待复习项目')}</button>
        </section>
      </div>
    </div>
    {detail === 'due' && <div className="home-card study-breakdown"><CardsButton />{due.cards === 0 && <small>{translate('暂无待复习卡片')}</small>}{dashboard.reviews.map(item => <button key={item.task_id} onClick={() => props.reviewTask(item.task_id)}>{item.title} · {item.count} {translate("项")}</button>)}</div>}
    <div className="home-metrics">
      <button aria-haspopup="dialog" disabled={!day} onClick={() => setCalendarOpen(true)}>{translate("连续学习")}<b><strong>{streak}</strong> {language() === 'en' && streak === 1 ? 'day' : translate("天")}</b><small>{translate("查看日历")}</small></button>
      <button aria-expanded={detail === 'mastery'} onClick={() => toggle('mastery')}>{translate("本周掌握")}{coveredWeek && dashboard.weekly_mastered != null && week.every(item => item.mastered != null) && <Trend values={week.map(item => item.mastered!)} />}<b>{dashboard.weekly_mastered == null ? translate("暂无数据") : <><strong>{dashboard.weekly_mastered}</strong> {translate('张')}</>}</b><small>{dashboard.previous_week_mastered && dashboard.weekly_mastered != null ? translate("较上周 {0}%", Math.round((dashboard.weekly_mastered / dashboard.previous_week_mastered - 1) * 100)) : translate("闪卡")}</small></button>
      <button aria-expanded={detail === 'quiz'} onClick={() => toggle('quiz')}>{translate("随堂正确率")}<Trend values={grades.map(grade => Number(grade.result === 'correct'))} /><b data-empty={!accuracy || undefined}>{accuracy ? <><strong>{Math.round(accuracy.correct * 100 / accuracy.assessed)}</strong>%</> : translate("暂无数据")}</b><small>{translate("近 30 题")}</small></button>
      <button aria-haspopup="dialog" disabled={!day} onClick={() => setCalendarOpen(true)}>{translate('学习时长')}{coveredWeek && <Trend values={week.map(item => item.active_ms)} />}<b>{day ? <><strong>{Math.floor(duration / 60000)}</strong> {translate('分钟')}</> : translate('暂无数据')}</b><small>{translate(coveredWeek ? '近 7 天' : '已记录时长')}</small></button>
    </div>
    {detail === 'mastery' && <section className="home-card study-breakdown" aria-label={translate("本周掌握明细")}>
      <b>{dashboard.weekly_mastered == null ? translate('暂无数据') : dashboard.weekly_mastered ? translate("本周首次掌握的闪卡") : translate("本周还没有新掌握的闪卡")}</b>
      <small>{translate("首次进入复习阶段且间隔达到 21 天，每张卡只计一次。")}</small>
      {dashboard.mastery_by_task?.map(item => <button key={item.task_id} onClick={() => props.open(item.task_id)}>{item.title} · {item.count} {translate("张")}</button>)}
    </section>}
    {detail === 'quiz' && <section className="home-card study-breakdown" aria-label={translate("随堂正确率明细")}>
      <b>{accuracy ? translate("答对 {0} / {1} 题", accuracy.correct, accuracy.assessed) : translate("暂无已判分的小测")}</b>
      <small>{translate("全部任务最近 30 次已判分的小测，部分正确不计为答对。点击记录回到原题。")}</small>
      {dashboard.graded?.map((item, index) => <button key={`${item.task_id}:${item.at}:${index}`} disabled={!item.question} onClick={() => props.open(item.task_id, item.question)}>
        {item.title} · {new Date(item.at).toLocaleString(language(), { timeZone: timezone })} · {{ correct: translate("正确"), incorrect: translate("错误"), partial: translate("部分正确") }[item.result]}{!item.question && translate(" · 原题不可用")}</button>)}
    </section>}
    <div className="home-pair">
      <Plans key={(day?.date ?? date) + timezone} {...props} tasks={tasks} date={day?.date ?? date} today={date} timezone={timezone} />
      {calendarOpen && day && <StudyMonth calendar={calendar} today={date} initial={day.date} close={() => setCalendarOpen(false)} />}
      {day ? <section className="home-card" aria-label={translate("学习日历")}><header><b>{translate("学习热度")}</b><small>{translate("近 18 周 · 共")} {(total / 3600000).toFixed(1)} {translate("小时")}</small></header>
        <div className="study-heat">{calendar.days.map(item => {
          const level = item.active_ms >= 3600000 ? 4 : item.active_ms >= 1800000 ? 3 : item.active_ms >= 600000 ? 2 : item.active_ms || item.attempts || item.ratings ? 1 : item.date < calendar.coverage_start ? -1 : 0
          const label = `${item.date} · ${level < 0 ? translate("尚无记录") : translate("{0} 分钟 · {1} 次作答 · {2} 次评分 · 掌握 {3} 张", Math.floor(item.active_ms / 60000), item.attempts, item.ratings ?? '—', item.mastered ?? '—')}`
          return <button key={item.date} data-level={level} aria-label={label} title={label} aria-pressed={day.date === item.date} onClick={() => setSelected(item.date)} />
        })}</div>
        <div className="heat-caption">{translate("少")}{[0, 1, 2, 3, 4].map(level => <i key={level} data-level={level} />)}{translate("多")}</div>
        {selected && <small>{day.date} · {day.date < calendar.coverage_start ? translate("时长未知") : translate("{0} 分 {1} 秒", Math.floor(day.active_ms / 60000), Math.floor(day.active_ms / 1000) % 60)} · {day.attempts} {translate("次作答 ·")} {day.ratings ?? '—'} {translate("次评分 · 掌握")} {day.mastered ?? '—'} {translate("张")}</small>}
        {day.date !== date && <button onClick={() => setSelected('')}>{translate("回到今天")}</button>}
      </section> : <p>{translate('暂无数据')}</p>}
    </div>
    {!!(recent.length || tasks.length) && <header><b>{latest ? translate('最近阅读') : translate('任务列表')}</b>{latest && <small>{translate('按最近打开')}</small>}</header>}
    {recent.length ? <div className="home-recent">{recent.map(item => <button key={item.task_id} onClick={() => props.open(item.task_id, { document_id: item.document_id })}>
      <span aria-hidden="true">{Array.from(item.title)[0] || <WorkspaceIcon name="book" />}</span><b>{item.title}</b>
      <small>{new Date(item.last_read_at).toLocaleString(language(), { timeZone: timezone, dateStyle: 'short', timeStyle: 'short' })}</small>
      <TaskProgress progress={item.progress} /></button>)}</div> : tasks.length ? <div className="home-recent">
      {tasks.slice(0, 3).map(item => <button key={item.id} onClick={() => props.open(item.id)}>
        <span aria-hidden="true">{Array.from(item.title)[0]}</span><b>{item.title}</b><TaskProgress progress={item.progress} />
      </button>)}
    </div> : null}
  </section>
}

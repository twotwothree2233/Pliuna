import { initialLanguage, translate, setLanguage } from './i18n'
import { createContext, forwardRef, useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import type { HostCapabilities, Snapshot, TaskListItem } from '../../shared/types'
import { LayoutContext, PaneToggle, type WorkspaceHandle, type WorkspaceProps } from './WorkspaceLayout'
import { fitPanels, panelMode } from './workspace-layout'
import { usePageMotion, useTabIndicator } from './page-motion'
import { WorkspaceIcon } from './WorkspaceIcon'
import { AgentDialog } from './Dialog'
import { desktopPlatform } from './desktop-platform'
import { hostRequest } from './host-request'
import { TaskCapabilities } from './TaskEntry'
import { TaskProgress } from './TaskOrder'
import { StudyHome } from './StudyHome'
import { useStudySession } from './study-session'
import { StudyContext, type AgentCommand, type StudyDocument } from './StudyWorkspace'
import { useSkills } from './agent-skills'
import { TaskUsageAction } from './RequestUsage'
import { CardsButton, CardsProvider, Practice, cardsReadOnly, type PracticeStart } from './Flashcards'
import { MistakeBook } from './MistakeBook'
import { useSubmissionWorkspace } from './submission-workspace'
import { LearningContinuityPanel } from './LearningContinuity'
import { accents, panelSizes, readShellPreferences, shellStorageKey, type ShellPreferences } from './shell-preferences'
import { LearningSidebar } from './LearningSidebar'
import { Notebook } from './Notebook'
import { NoteDrafts } from './note-drafts'
import { noteLocation } from '../../shared/note-citations'
import { NoteCitation, NoteCitationPreview, rememberCitation } from './NoteCitation'
import { MenuContext, usePopup, type MenuAction } from './WorkspaceMenu'
import { AppearanceSettings, GeneralSettings, type AppearanceState, type Preview } from './AppearanceSettings'

const views = [
  ['home', '概览', 'home'], ['learning', '学习', 'book'], ['answers', '练习', 'cards'], ['resources', '资料', 'folder']
] as const
type View = typeof views[number][0]
type Side = 'left' | 'right'
type Overlay = 'left' | 'right' | 'full' | null
export interface Navigation {
  intake: React.ReactNode
  snapshot: Snapshot | null
  tasks: TaskListItem[]
  tab: string
  quiz: boolean
  canLeave(): boolean
  navigate(view: Exclude<View, 'home'>): void
  create(): void
  settings(page?: import('./ApplicationSettings').SettingsPage): void
  openStudy(task: string, ref?: (Partial<import('../../shared/study-home').StudyTarget> & { selection?: import('./LearningMaterialWorkspace').MaterialLocation['selection']; question_revision?: number }) | null): void
  askPlan(text: string, task?: string): void
  askNote(task: string, note: import('./RequestComposer').NoteDraft): void
  openReply(task: string, messageId: string): void
  published(): void
  select(id: string): void
  focusComposer(): void
  connected: boolean
  settingsOpen: boolean
  continuity: boolean
  records(): void
}
const Appearance = createContext<AppearanceState | null>(null)
export function useShellPreferences() { return useContext(Appearance)?.preferences }

const tour = [
  '在「我的学习」新建任务，或用搜索框筛选已有任务。',
  '在「资料」导入文件，切换到「学习」阅读已发布的讲义。',
  '在学习 Agent 中提问。选中讲义正文后可以追问，发送前还能编辑。',
  '用命令面板查找任务或打开设置。按 ? 可再次查看帮助。'
]

function Splitter({ side, width }: { side: Side; width: number }) {
  const { update } = useContext(Appearance)!
  const field = `${side}Width` as const
  const [min, initial, max] = panelSizes[field]
  const direction = side === 'left' ? 1 : -1
  const origin = useRef(0)
  const resize = (value: number) => update({ [field]: Math.round(Math.max(min, Math.min(max, value))) })
  return <div role="separator" tabIndex={0} aria-orientation="vertical" aria-label={side === 'left' ? translate("任务栏宽度") : translate("Agent 栏宽度")}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} className={`shell-split ${side}`} title={translate("拖动调整宽度，双击复位")}
    onDoubleClick={() => resize(initial)} onPointerDown={event => {
      event.preventDefault()
      origin.current = width - direction * event.clientX
      event.currentTarget.setPointerCapture(event.pointerId)
    }} onPointerMove={event => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(origin.current + direction * event.clientX)
    }} onKeyDown={event => {
      if (event.key === 'Home') resize(initial)
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') resize(width + direction * (event.key === 'ArrowLeft' ? -10 : 10))
      else return
      event.preventDefault()
    }} />
}

export function ShellAppearance({ general = false }: { general?: boolean }) {
  const context = useContext(Appearance)
  if (!context) throw Error('Missing appearance provider')
  return general ? <GeneralSettings {...context} /> : <AppearanceSettings {...context} />
}

function useAppearance() {
  const [preferences, setPreferences] = useState(() => ({ ...readShellPreferences(localStorage), language: initialLanguage() }))
  const [temporary, preview] = useState<Preview>()
  useLayoutEffect(() => setLanguage(preferences.language), [preferences.language])
  const update = (patch: Partial<ShellPreferences>) => setPreferences(previous => ({ ...previous, ...patch }))
  const { style, palette, accent, width, reduced } = { ...preferences, ...temporary }
  useLayoutEffect(() => {
    const dark = ['night', 'forest', 'ocean', 'sunset', 'graphite', 'candle'].includes(palette)
    const classes = ['next-shell', `s-${style}`, `p-${palette}`, dark ? 'dk' : 'lt', `reading-${width}`]
    if (reduced) classes.push('calm')
    const body = document.body
    body.classList.add(...classes)
    const [, primary, secondary] = accents[accent]
    if (primary) {
      body.style.setProperty('--gA', primary)
      body.style.setProperty('--gB', secondary)
      body.style.setProperty('--gM', primary)
      body.style.setProperty('--accent', primary)
      body.style.setProperty('--accentInk', dark ? primary : `color-mix(in srgb,${primary} 62%,#000)`)
      body.style.setProperty('--onAccent', dark ? '#0c0c14' : '#fff')
      body.style.setProperty('--onGradP', '#fff')
    }
    return () => {
      body.classList.remove(...classes)
      for (const name of ['--gA', '--gB', '--gM', '--accent', '--accentInk', '--onAccent', '--onGradP']) body.style.removeProperty(name)
    }
  }, [style, palette, accent, width, reduced])
  useLayoutEffect(() => {
    try { localStorage.setItem(shellStorageKey, JSON.stringify({ ...preferences, unifiedSidebar: true })) } catch {}
  }, [preferences])
  return { preferences, update, preview }
}

function useCapabilities(navigation: Navigation) {
  const [capabilities, setCapabilities] = useState<HostCapabilities | null>()
  const { connected, snapshot } = navigation
  useEffect(() => {
    let current = true
    setCapabilities(previous => connected && (!snapshot || previous?.runtime_epoch === snapshot.runtime_epoch && previous.workspace_generation === snapshot.workspace_generation) ? previous : undefined)
    if (connected) void hostRequest<HostCapabilities>({ type: 'host.capabilities' }).then(result => {
      if (current) setCapabilities(result.contract_version === 1 && (!snapshot || (snapshot.runtime_epoch === result.runtime_epoch && snapshot.workspace_generation === result.workspace_generation)) ? result : null)
    }).catch(() => { if (current) setCapabilities(null) })
    return () => { current = false }
  }, [connected, snapshot?.runtime_epoch, snapshot?.workspace_generation, navigation.settingsOpen])
  return capabilities
}

function TaskSwitcher({ title, tasks, snapshot, select, create }: Pick<Navigation, 'tasks' | 'snapshot' | 'select' | 'create'> & { title: string }) {
  const popup = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  function move(index: number) {
    const buttons = popup.current?.querySelectorAll('button')
    if (buttons?.length) buttons[(index + buttons.length) % buttons.length]?.focus()
  }
  return <>
    <button className="shell-crumb" ref={trigger} aria-expanded={open} aria-label={translate('切换任务')} title={title} onClick={() => {
      const panel = popup.current!, anchor = trigger.current!.getBoundingClientRect()
      if (panel.matches(':popover-open')) { panel.hidePopover(); return }
      panel.style.left = `${Math.max(8, Math.min(innerWidth - 310, anchor.left))}px`
      panel.style.top = `${anchor.bottom + 6}px`
      panel.showPopover()
      move(Math.max(0, tasks.findIndex(task => task.id === snapshot?.task.id)))
    }}><span>{title}</span><WorkspaceIcon name="chevron" /></button>
    <div ref={popup} popover="auto" className="task-switcher" onToggle={event => setOpen(event.currentTarget.matches(':popover-open'))} onKeyDown={event => {
      if (event.nativeEvent.isComposing || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
      event.preventDefault()
      move([...event.currentTarget.querySelectorAll('button')].findIndex(button => button === document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1))
    }}>
      <b>{translate('切换任务 · ↑↓ 选择 · Enter 打开')}</b>
      {tasks.map(task => <button key={task.id} aria-current={task.id === snapshot?.task.id} onClick={() => { popup.current?.hidePopover(); select(task.id) }}>
        <i>{Array.from(task.title)[0]}</i><span>{task.title}</span><TaskProgress progress={task.progress} />
      </button>)}
      {!tasks.length && <button onClick={() => { popup.current?.hidePopover(); create() }}>{translate('新建任务')}</button>}
    </div>
  </>
}

export const NextShell = forwardRef<WorkspaceHandle, WorkspaceProps & { navigation: Navigation; taskTools: React.ReactNode }>(function NextShell({ navigation, sidebar, agent, content, footer, children, taskInert, agentPending, taskTools }, ref) {
  const appearance = useAppearance()
  const { preferences, update } = appearance
  const { snapshot, tasks, tab, connected } = navigation
  const { setPracticeTarget } = useSubmissionWorkspace()
  const [documentState, publish] = useState<StudyDocument>()
  const lesson = documentState?.taskId === snapshot?.task.id ? documentState : undefined
  const response = useCapabilities(navigation)
  const capabilities = response ?? undefined
  const initialSelection = useRef(true)
  const openedLink = useRef('')
  useEffect(() => {
    function openLink() {
      const hash = window.location.hash
      if (!hash.startsWith('#lesson?')) { openedLink.current = ''; return }
      if (!capabilities || navigation.settingsOpen || openedLink.current === hash) return
      const params = new URLSearchParams(hash.slice(8))
      const task = params.get('task'), documentId = params.get('document'), block = params.get('block')
      if (!task || !documentId || !block || !tasks.some(item => item.id === task && !item.archived)) return
      initialSelection.current = false
      openedLink.current = hash
      navigation.openStudy(task, { document_id: documentId, block_id: block, section_key: params.get('section') ?? undefined })
    }
    openLink()
    window.addEventListener('hashchange', openLink)
    return () => window.removeEventListener('hashchange', openLink)
  }, [capabilities, navigation, tasks])
  useEffect(() => {
    if (snapshot) initialSelection.current = false
    if (!capabilities) return
    const key = 'pliuna-shell-last-task'
    if (snapshot && snapshot.workspace_generation === capabilities.workspace_generation && !snapshot.task_archived) {
      try { localStorage.setItem(key, JSON.stringify({ generation: snapshot.workspace_generation, id: snapshot.task.id })) } catch {}
    } else if (initialSelection.current) {
      initialSelection.current = false
      if (!preferences.resume || navigation.settingsOpen || document.querySelector('[role=dialog]') || window.location.hash.startsWith('#lesson?')) return
      try {
        const previous = JSON.parse(localStorage.getItem(key) ?? 'null')
        if (previous?.generation === capabilities.workspace_generation && tasks.some(task => !task.archived && task.id === previous.id)) navigation.select(previous.id)
      } catch {}
    }
  }, [capabilities, snapshot?.task.id, snapshot?.task_archived])
  const [home, setHome] = useState(true)
  const [overlay, setOverlay] = useState<Overlay>(null)
  const overlayOrigin = useRef<HTMLElement | null>(null)
  const sheet = overlay === 'full' ? 'right' : overlay
  useLayoutEffect(() => {
    if (!sheet) {
      overlayOrigin.current?.focus({ preventScroll: true })
      overlayOrigin.current = null
      return
    }
    if (document.activeElement instanceof HTMLElement) overlayOrigin.current = document.activeElement
    document.getElementById(`toggle-${sheet}`)?.focus({ preventScroll: true })
  }, [sheet])
  const [focus, setFocus] = useState(false)
  const [noteTask, setNoteTask] = useState<string>()
  const noteDrafts = useRef(new Map<string, NoteDrafts>()).current
  const draftScope = (id: string) => JSON.stringify([capabilities?.workspace_generation, id])
  const [insertion, setInsertion] = useState<{ taskKey: string; markdown: string }>()
  const notesPage = !!snapshot && noteTask === snapshot.task.id && !snapshot.task_archived
  const [replyNote, setReplyNote] = useState<{ task: string; id: string; text: string }>()
  const [commands, setCommands] = useState(false)
  const [filter, setFilter] = useState('')
  const [highlight, setHighlight] = useState(0)
  const [width, setWidth] = useState(innerWidth)
  const { narrow, compact, dockAgent } = panelMode(width)
  const [expanded, setExpanded] = useState<Side | 'none' | null>(null)
  const tools = useRef<HTMLDivElement>(null)
  const [help, setHelp] = useState(false)
  const [reviewKey, setReviewKey] = useState('')
  const [flash, setFlash] = useState<PracticeStart>()
  const [suggestions, setSuggestions] = useState<HTMLDivElement | null>(null)
  const [bookFromCards, setBookFromCards] = useState(false)
  function openPractice(start: PracticeStart) {
    setNoteTask(undefined)
    setOverlay(null)
    if (start === 'book' && flash !== 'book') setBookFromCards(flash !== undefined)
    setFlash(start)
  }
  const practicing = flash !== undefined
  const taskKey = snapshot ? JSON.stringify([snapshot.workspace_generation, snapshot.runtime_epoch, snapshot.task.id]) : ''
  const [citation, setCitation] = useState<{ location: NonNullable<ReturnType<typeof noteLocation>>; restore(): void }>()
  const [returnPoint, setReturnPoint] = useState<{ taskKey: string; restore(): void }>()
  useLayoutEffect(() => {
    setCitation(undefined)
    setInsertion(undefined)
    setReturnPoint(undefined)
  }, [taskKey])
  const showReview = () => { setOverlay(null); setReviewKey(taskKey) }
  const [step, setStep] = useState<number | null>(null)
  const tourControls = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const card = tourControls.current?.closest<HTMLElement>('.agent-dialog')
    if (step === null || !card) return
    const targets = ['#pane-left', '.shell-tabs nav', '#pane-right', '#pane-left .command-trigger']
    const fallback = ['.shell-bottom', '.shell-bottom', '.shell-bottom button:last-child', '.shell-tabs .command-trigger']
    const place = () => {
      const target = document.querySelector(targets[step]!)
      const bounds = (target?.getClientRects().length ? target : document.querySelector(fallback[step]!))?.getBoundingClientRect()
      if (!bounds) return
      const left = Math.min(innerWidth - card.offsetWidth - 12, Math.max(12, bounds.right + card.offsetWidth + 24 < innerWidth ? bounds.right + 12 : bounds.left - card.offsetWidth - 12))
      const preferred = bounds.height < 80 ? (bounds.top > innerHeight / 2 ? bounds.top - card.offsetHeight - 12 : bounds.bottom + 12) : bounds.top + bounds.height / 2 - card.offsetHeight / 2
      const top = Math.max(12, Math.min(innerHeight - card.offsetHeight - 12, preferred))
      card.style.left = `${left}px`; card.style.top = `${top}px`
      const overlay = card.parentElement!
      overlay.style.setProperty('--tour-rect', `${bounds.top}px ${innerWidth - bounds.right}px ${innerHeight - bounds.bottom}px ${bounds.left}px`)
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(card)
    window.addEventListener('resize', place)
    return () => { observer.disconnect(); window.removeEventListener('resize', place) }
  }, [step, narrow, compact])
  const finishTour = () => { setStep(null); update({ guided: true }) }
  const modifier = desktopPlatform() === 'darwin' ? '⌘' : 'Ctrl'
  const dragStart = useRef<number | null>(null)
  const dragged = useRef(false)
  const [emptyView, setEmptyView] = useState<View>('home')
  const active = notesPage ? 'notes' : practicing ? 'answers' : !snapshot ? emptyView : home ? 'home' : tab === 'resources' || tab === 'answers' ? tab : 'learning'
  const returning = !!snapshot && !snapshot.task_archived && returnPoint?.taskKey === taskKey && active === 'learning'
  useLayoutEffect(() => {
    if (!returnPoint || returning) return
    setReturnPoint(undefined)
    if (notesPage && returnPoint.taskKey === taskKey) requestAnimationFrame(returnPoint.restore)
  }, [returnPoint, returning, notesPage, taskKey])
  const overview = active === 'home'
  const workspace = useRef<HTMLElement>(null)
  const practiceMode = flash === 'book' ? 'book' : practicing ? 'cards' : !snapshot || navigation.quiz ? 'quiz' : 'records'
  const subpage = active === 'answers' ? practiceMode : active === 'learning' ? tab : ''
  usePageMotion(workspace, overview ? active : JSON.stringify([active, taskKey, subpage]), {
    position: active === 'notes' ? views.length : views.findIndex(([id]) => id === active),
    selector: ':scope > section:not([hidden]), :scope > .content:not([hidden])'
  })
  const tabBar = useTabIndicator(narrow || overlay ? '' : active)
  const practiceBar = useTabIndicator(active === 'answers' ? practiceMode : '')
  function openNotes(reply?: { id: string; text: string }, task?: TaskListItem) {
    const id = task?.id ?? snapshot?.task.id
    if (!id || !navigation.canLeave()) return
    if (!reply && notesPage && id === noteTask) { setOverlay(null); return }
    if (!capabilities) return
    const scope = draftScope(id)
    if (!noteDrafts.has(scope)) noteDrafts.set(scope, new NoteDrafts(capabilities.workspace_generation, id))
    if (id !== snapshot?.task.id) navigation.select(id)
    setNoteTask(id)
    setHome(false)
    setFlash(undefined)
    if (reply || replyNote?.task !== id || (!returning && !noteDrafts.get(scope)?.size)) setReplyNote(reply && snapshot ? { ...reply, task: snapshot.task.id } : undefined)
    initialSelection.current = false
    setOverlay(null)
    setExpanded(null)
  }
  const visible = (side: Side) => {
    if (overview && side === 'right') return false
    if (narrow) return overlay === side || (side === 'right' && overlay === 'full')
    if (overview) return preferences.left
    if (focus) return false
    if (!compact) return preferences[side]
    if (expanded) return expanded === side
    return side === 'right' && dockAgent && preferences.right
  }
  const showContent = () => { setNoteTask(undefined); setHome(false); setEmptyView('home'); setOverlay(null); setFlash(undefined) }
  function showAgent() {
    if (overview) go('learning')
    setFocus(false)
    if (narrow) setOverlay('right')
    else if (compact) setExpanded('right')
    else update({ right: true })
  }
  useImperativeHandle(ref, () => ({ showContent, showAgent }))
  useLayoutEffect(() => {
    const resize = () => setWidth(innerWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  useLayoutEffect(() => { setOverlay(null); setExpanded(null) }, [narrow, compact, dockAgent])
  useLayoutEffect(() => { tools.current?.hidePopover(); setFlash(undefined) }, [taskKey, tab, home])
  function toggle(side: Side) {
    if (overview && side === 'right') {
      if (!navigation.canLeave()) return
      go('learning')
      setFocus(false)
      if (narrow) setOverlay(side)
      else if (compact) setExpanded(side)
      else update({ [side]: true })
      return
    }
    if (narrow) setOverlay(visible(side) ? null : side)
    else if (compact && !overview) { setFocus(false); setExpanded(visible(side) ? 'none' : side) }
    else { setFocus(false); update({ [side]: !visible(side) }) }
  }
  function go(view: View, quiz = false) {
    if (!navigation.canLeave()) return
    setNoteTask(undefined)
    initialSelection.current = false
    setOverlay(null)
    if (view === 'answers' && !quiz && capabilities?.features.some(feature => feature.id === 'host.learning.card_flow' && feature.available)) {
      if (active !== 'answers') setFlash('cards')
      return
    }
    setFlash(undefined)
    if (!snapshot) setEmptyView(view)
    else if (view === 'home') setHome(true)
    else navigation.navigate(view)
  }
  const openCommands = () => { setFilter(''); setHighlight(0); setCommands(true) }
  const actions = [
    { label: translate("快捷键与帮助"), run: () => setHelp(true) }, { label: translate("新手引导"), run: () => setStep(0) },
    { label: translate("新建任务"), run: navigation.create }, ...views.map(([id, label]) => ({ label: translate(label), run: () => go(id) })),
    { label: translate("外观"), run: () => navigation.settings('appearance') }, { label: translate("设置"), run: () => navigation.settings() },
    { label: translate("存储与恢复"), run: () => navigation.settings('storage') },
    { label: translate("数据与隐私"), run: () => navigation.settings('data') },
    { label: translate("关于 Pliuna"), run: () => navigation.settings('about') },
    ...(capabilities?.features.some(item => item.id === 'host.learning.preferences' && item.available) ? [{ label: translate("学习偏好"), run: () => navigation.settings('study') }] : []),
    ...(snapshot && capabilities?.features.some(item => item.id === 'host.learning.mistake' && item.available) ? [{ label: translate("打开错题本"), run: () => openPractice('book') }] : []),
    ...snapshot && !overview ? [
      { label: translate("已发布内容与动态表单"), run: navigation.published },
      { label: translate("作答记录"), run: () => { if (navigation.canLeave()) navigation.records() } }
    ] : [],
    { label: translate("学习 Agent"), run: showAgent }, ...tasks.map(task => ({ label: task.title, run: () => navigation.select(task.id) }))
  ].filter(action => action.label.toLowerCase().includes(filter.trim().toLowerCase()))
  function execute(action: typeof actions[number]) { setCommands(false); action.run() }
  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || document.querySelector('[role=dialog]')) return
      const key = event.key.toLowerCase()
      if (key === 'escape' && overlay) { setOverlay(null); return }
      if (event.composedPath().some(node => node instanceof HTMLElement && (node.isContentEditable || node.matches('input,textarea,select')))) return
      const command = event.metaKey || event.ctrlKey
      if (!command && (key === 'j' || key === 'k')) {
        const index = tasks.findIndex(task => task.id === snapshot?.task.id)
        const target = tasks[index + (key === 'j' ? 1 : -1)]
        if (target) { event.preventDefault(); navigation.select(target.id) }
        return
      }
      const shortcuts: Record<string, () => void> = command ? {
        k: openCommands, b: () => toggle('left'), j: () => toggle('right'), '.': () => { if (!overview) setFocus(!focus) },
        '1': () => go('home'), '2': () => go('learning'), '3': () => go('answers'), '4': () => go('resources')
      } : { '/': navigation.focusComposer, '?': () => setHelp(true) }
      if (Object.hasOwn(shortcuts, key)) { event.preventDefault(); shortcuts[key]!() }
    }
    document.addEventListener('keydown', keyboard)
    return () => document.removeEventListener('keydown', keyboard)
  })
  const tabs = (icons: boolean) => <>{views.filter(([id]) => icons || id !== 'home').map(([id, label, glyph]) => <button key={id} data-view={id} title={translate(label)} aria-label={translate(label)} aria-current={active === id && !overlay ? 'page' : undefined} onClick={() => go(id)}>
    {icons && <WorkspaceIcon name={glyph} />}{(!icons || narrow) && translate(label)}
  </button>)}
    {snapshot && !overview && !snapshot.task_archived && capabilities && <button data-view="notes" aria-current={notesPage && !overlay ? 'page' : undefined} onClick={() => openNotes()}>
      {icons && <WorkspaceIcon name="edit" />}{translate('笔记')}
    </button>}
  </>
  const agentButton = <button aria-label={translate("学习 Agent")} aria-expanded={visible('right')} onClick={() => toggle('right')}><WorkspaceIcon name="sparkle" />Agent{agentPending ? ` · ${agentPending}` : ''}</button>
  const settings = <button aria-label={translate("应用设置")} title={translate("设置")} onClick={() => navigation.settings()}><WorkspaceIcon name="settings" /></button>
  const covered = narrow && !!overlay
  const studying = !notesPage && !overview && connected && snapshot?.task.state === 'active' && !snapshot.task_archived && !navigation.settingsOpen && !taskInert && !commands && !help && step === null && reviewKey !== taskKey
  useStudySession(capabilities, studying ? snapshot.task.id : undefined, !practicing && !overview && !covered && lesson ? tab === 'learning' ? 'reading' : tab === 'answers' ? 'practice' : undefined : undefined)
  const homeActions = <button className="primary" onClick={navigation.create}>{tasks.length ? translate('新建任务') : translate('创建第一个任务')}</button>
  const search = <button className="command-trigger" aria-label={translate("命令面板")} title={translate("命令面板")} onClick={openCommands}><WorkspaceIcon name="search" /></button>
  const cardsTitle = translate('闪卡')
  const pageTitle = notesPage ? translate('笔记') : flash === 'book' ? translate('错题本') : practicing ? cardsTitle : active === 'home' ? translate('概览') : active === 'resources' ? translate('资料') : active === 'answers' ? translate('练习') : tab === 'learning' || !snapshot ? translate('讲义') : tab === 'execution' || tab === 'data' ? translate('记录') : translate('内容')
  const taskLabel = snapshot?.task.title.split(/\s+·\s+/, 1)[0]
  const title = active === 'resources' ? translate('资料库') : taskLabel ? `${taskLabel} / ${active === 'answers' ? translate('练习') : pageTitle}` : pageTitle
  const { leftWidth, rightWidth } = fitPanels(width, preferences, visible('left'), visible('right'))
  const popup = usePopup(`${taskKey}:${active}`, () => appearance.preview(undefined))
  const [libraryQuery, setLibraryQuery] = useState<string>()
  const skillState = useSkills(capabilities?.workspace_generation)
  const [usageKey, setUsageKey] = useState('')
  const focusAction: MenuAction = { label: translate(focus ? '退出专注模式' : '专注模式'), short: translate('专注'), icon: 'focus', run: () => setFocus(!focus) }
  const agentCommands: AgentCommand[] = [
    { name: 'model', label: translate('AI 模型'), icon: 'sparkle', run: () => navigation.settings('models') },
  ]
  if (snapshot) agentCommands.push({ name: 'usage', label: translate('任务模型用量'), icon: 'usage', run: () => setUsageKey(taskKey) })
  agentCommands.push({ name: 'skills', label: translate('管理技能'), icon: 'plugin', run: () => navigation.settings('skills') })
  function insertNote(task: string, markdown: string) {
    if (task !== snapshot?.task.id || !navigation.canLeave()) return false
    document.getSelection()?.removeAllRanges()
    setInsertion({ taskKey, markdown })
    openNotes()
    return true
  }
  const drafts = snapshot && noteDrafts.get(draftScope(snapshot.task.id))
  const keepDraft = snapshot && !snapshot.task_archived && !overview && !!drafts?.size
  return <StudyContext.Provider value={{ insertNote: snapshot?.task.state === 'active' && !snapshot.task_archived && capabilities ? insertNote : undefined, saveReply: openNotes, taskNotes: task => openNotes(undefined, task), ...skillState, commands: agentCommands, capabilities, suggestions, setSuggestions, page: pageTitle, taskTitle: snapshot?.task.title ?? '', document: lesson, publish, learn: () => go('learning'), ask: navigation.focusComposer }}>
  {snapshot && usageKey === taskKey && <TaskUsageAction taskId={snapshot.task.id} epoch={snapshot.runtime_epoch} closeDialog={() => setUsageKey('')} />}
  <CardsProvider host={capabilities} task={snapshot?.task.id} open={openPractice} revision={snapshot?.harness?.review_revision}>
  <Appearance.Provider value={appearance}><LayoutContext.Provider value={{ narrow, contentVisible: !notesPage && !practicing && !overview && !covered, visible, toggle }}>
    <MenuContext.Provider value={{ open: popup.open, focus: focusAction, search: text => { setLibraryQuery(text); go('resources') }, query: active === 'resources' ? libraryQuery : undefined, consumed: () => setLibraryQuery(undefined) }}>
    {popup.menu}
    {snapshot && !citation && <NoteCitationPreview key={taskKey} task={snapshot.task.id} epoch={snapshot.runtime_epoch} />}
    {snapshot && citation && <NoteCitation task={snapshot.task.id} epoch={snapshot.runtime_epoch} location={citation.location} close={() => {
      setCitation(undefined)
      requestAnimationFrame(citation.restore)
    }} jump={!notesPage ? undefined : target => {
      setCitation(undefined)
      if (!navigation.canLeave()) return
      setReturnPoint({ taskKey, restore: citation.restore })
      navigation.openStudy(snapshot.task.id, target)
    }} />}
    <div className="app shell" data-narrow={narrow || undefined} data-left={visible('left')} data-right={visible('right')} data-outline={preferences.outline} onClickCapture={event => {
      const button = event.target instanceof Element && event.target.closest<HTMLButtonElement>('button[data-note-source]')
      if (!button || !button.dataset.noteSource) return
      event.preventDefault(); event.stopPropagation()
      const location = noteLocation(button.dataset.noteSource)
      if (location) setCitation({ location, restore: rememberCitation(button) })
    }} onContextMenu={event => {
      if (event.defaultPrevented || navigation.settingsOpen) return
      popup.open(event, { quick: [
        { label: translate('新建任务'), short: translate('新建'), icon: 'plus', run: navigation.create },
        { label: translate('命令面板'), short: translate('命令'), icon: 'search', run: openCommands }, ...overview ? [] : [focusAction],
        { label: translate('设置'), icon: 'settings', run: () => navigation.settings() }
      ], items: [
        { label: translate('切换视图'), icon: 'panel', sub: views.map(([id, label], index) => ({ label: translate(label), checked: id === active, hint: modifier + (index + 1), run: () => go(id) })) },
        ...overview ? [] : [
          { label: translate(visible('left') ? '收起左栏' : '展开左栏'), icon: 'panel' as const, hint: modifier + 'B', separator: true, run: () => toggle('left') },
          { label: translate(visible('right') ? '收起 Agent 栏' : '展开 Agent 栏'), icon: 'agent' as const, run: () => toggle('right') },
        ],
        { label: translate('快捷键与帮助'), icon: 'help', hint: '?', run: () => setHelp(true) }
      ] })
    }}>
      <div className="shell-grid" style={{ '--task-width': `${leftWidth}px`, '--agent-width': `${rightWidth}px`, '--reading-scale': preferences.readingSize / 100 } as React.CSSProperties}>
        {narrow && <button className="shell-scrim" hidden={!covered} inert={!covered} tabIndex={-1} aria-label={translate("收起面板")} onClick={() => setOverlay(null)} />}
        <LearningSidebar navigation={navigation} narrow={narrow} expanded={visible('left')} toggle={() => toggle('left')}
          current={notesPage ? 'notes' : flash === 'book' ? 'book' : practicing ? 'cards' : active} go={go} modifier={modifier}
          search={() => { setOverlay(null); openCommands() }} help={() => { setOverlay(null); setHelp(true) }}>
          <TaskCapabilities.Provider value={capabilities}>{sidebar(!practicing && (active === 'learning' || active === 'answers' || notesPage))}</TaskCapabilities.Provider>
        </LearningSidebar>
        {!narrow && visible('left') && <Splitter side="left" width={leftWidth} />}
        <main ref={workspace} id="main-workspace" className="shell-main" inert={covered || (!overview && taskInert)}>
          <header className="shell-tabs">
            {narrow && <button aria-label={translate("切换任务栏")} onClick={() => toggle('left')}><WorkspaceIcon name="panel" /></button>}
            {returning && <button type="button" className="note-citation-back" onClick={() => openNotes()}><WorkspaceIcon name="chevron" />{translate('返回笔记')}</button>}
            {overview ? <strong className="overview-title"><WorkspaceIcon name="home" />{translate('概览')}</strong> : !narrow && <nav ref={tabBar} aria-label={translate("我的学习")}>{tabs(false)}</nav>}
            {!overview && <TaskSwitcher title={title} tasks={tasks} snapshot={snapshot} select={navigation.select} create={navigation.create} />}
            <span className="shell-connection" data-online={connected} title={capabilities ? `v${capabilities.app_version}` : connected ? translate("基础模式") : translate("等待连接")}>{connected ? translate('本地 · 已连接') : translate("离线")}</span>
            {narrow && search}
            {snapshot && !overview && !practicing && <button aria-label={translate("任务工具")} title={translate("任务工具")} popoverTarget="task-tools"><WorkspaceIcon name="more" /></button>}
            {narrow ? (!snapshot || overview || practicing) && settings : !overview && <><button aria-label={translate("专注")} title={translate("专注")} aria-pressed={focus} onClick={() => setFocus(!focus)}><WorkspaceIcon name="focus" /></button>
              {!visible('right') && <PaneToggle side="right" pending={agentPending} />}</>}
          </header>
          {snapshot && !overview && <div id="task-tools" key={taskKey} ref={tools} popover="auto" onClick={event => {
            if ((event.target as Element).closest('[role=tab],.task-heading-actions > button,.mobile-settings')) event.currentTarget.hidePopover()
          }} onToggle={event => {
            if (!event.currentTarget.matches(':popover-open')) event.currentTarget.querySelector('details')?.removeAttribute('open')
          }}>{taskTools}{navigation.continuity && <button className="mobile-settings" onClick={showReview}><WorkspaceIcon name="cards" />{translate('查看复习安排')}</button>}{narrow && <button className="mobile-settings" onClick={() => navigation.settings()}><WorkspaceIcon name="settings" />{translate('应用设置')}</button>}</div>}
          {active === 'home' && (capabilities?.features.some(item => item.id === 'host.learning.dashboard' && item.available) ?
            <StudyHome key={capabilities.workspace_generation} host={capabilities} create={navigation.create} planRevision={snapshot?.harness?.plan_revision}
              settings={() => navigation.settings('study')} ask={navigation.askPlan} open={navigation.openStudy}
              setup={() => navigation.settings('models')} library={() => go('resources')}
              reviewTask={id => { if (!navigation.canLeave()) return; if (id !== snapshot?.task.id) navigation.select(id); setReviewKey(JSON.stringify([capabilities.workspace_generation, capabilities.runtime_epoch, id])) }} /> :
            response === undefined ? <section className="shell-home">{translate('正在读取学习记录…')}</section> :
            <section className="shell-home"><h1>{tasks.length ? translate('选择任务') : translate('尚无任务')}</h1><div className="inline-actions">{homeActions}</div>
              {tasks.map(task => <button key={task.id} onClick={() => navigation.select(task.id)}><WorkspaceIcon name="book" />{task.title}<TaskProgress progress={task.progress} /><WorkspaceIcon name="chevron" /></button>)}
            </section>)}
          {!snapshot && !practicing && active === 'learning' && <section className="shell-empty"><WorkspaceIcon name="book" /><h2>{translate('还没有讲义')}</h2>
            <p>{translate('先选择或新建任务。')}</p><button className="primary" onClick={navigation.create}>{translate('新建任务')}</button>
            {tasks.map(task => <button key={task.id} onClick={() => navigation.select(task.id)}>{task.title}</button>)}</section>}
          {!snapshot && !practicing && active === 'resources' && <section className="standalone-library">{navigation.intake}</section>}
          {active === 'answers' && <nav ref={practiceBar} className="study-practice-tabs" aria-label={translate('练习方式')}>
            <CardsButton task={snapshot?.task.id} attempts={snapshot?.answer_total} mode={practiceMode}
              records={snapshot ? () => { if (navigation.canLeave()) navigation.records() } : undefined}>
              <button aria-pressed={!practicing && (!snapshot || navigation.quiz)} onClick={() => go('answers', true)}>{translate('小测验')}</button>
              {snapshot?.task.state === 'active' && !snapshot.task_archived && !(practiceMode === 'cards' && cardsReadOnly(capabilities)) && <button className="practice-generate" onClick={() => setPracticeTarget?.(practiceMode === 'cards' ? 'cards' : 'quiz')}><WorkspaceIcon name="sparkle" />{practiceMode === 'cards' ? translate('Agent 制卡') : translate('Agent 出题')}</button>}
            </CardsButton>
          </nav>}
          {!snapshot && !practicing && active === 'answers' && <section className="shell-empty"><h2>{translate('暂无已判分的小测')}</h2><button onClick={navigation.create}>{translate('新建任务')}</button></section>}
          {(notesPage || returning || keepDraft) && capabilities && drafts && <Notebook hidden={!notesPage} insertion={notesPage && insertion?.taskKey === taskKey ? insertion : undefined} inserted={() => setInsertion(undefined)} key={JSON.stringify([taskKey, replyNote?.id])} navigation={navigation} host={capabilities} reply={replyNote} task={snapshot.task} drafts={drafts} />}
          {!notesPage && practicing && capabilities && (flash === 'book' ? <MistakeBook key={taskKey} host={capabilities} task={snapshot?.task.id} close={() => setFlash(bookFromCards ? 'cards' : undefined)} quiz={() => go('answers', true)}
            locate={(task, target) => { if (navigation.canLeave()) { setFlash(undefined); navigation.openStudy(task, target) } }} /> :
            <Practice host={capabilities} tasks={tasks} autoStart={flash} task={snapshot?.task.state === 'active' && !snapshot.task_archived ? snapshot.task.id : undefined} />)}
          <div className="content" hidden={notesPage || overview || practicing}>{content}</div>
        </main>
        {!narrow && visible('right') && <Splitter side="right" width={rightWidth} />}
        <aside id="pane-right" className="agent" aria-label={translate("Agent 面板")} hidden={!visible('right')} inert={taskInert || !visible('right')} data-expanded={overlay === 'full'}>
          {narrow && <button className="shell-handle" onClick={event => { if (!event.detail || !dragged.current) setOverlay(overlay === 'full' ? 'right' : 'full') }}
            onPointerDown={event => { dragged.current = false; dragStart.current = event.clientY; event.currentTarget.setPointerCapture(event.pointerId) }}
            onPointerCancel={() => { dragStart.current = null }} onPointerUp={event => {
              if (dragStart.current === null) return
              const distance = event.clientY - dragStart.current
              dragStart.current = null
              dragged.current = Math.abs(distance) > 40
              if (dragged.current) setOverlay(distance < 0 ? 'full' : overlay === 'full' ? 'right' : null)
            }}>{overlay === 'full' ? translate("半屏") : translate("全屏")}</button>}
          {agent}
        </aside>
      </div>
      {narrow && <nav className="shell-bottom" aria-label={translate("主导航")} inert={covered}>{tabs(true)}{!overview && agentButton}</nav>}
      {!preferences.guided && !covered && !navigation.settingsOpen && !commands && !help && step === null && !snapshot && active === 'home' && <aside className="shell-tour">
        <span aria-hidden="true">👋</span><div><b>{translate('第一次来？')}</b><small>{translate('花 30 秒认识一下界面')}</small></div>
        <button className="primary" onClick={() => setStep(0)}>{translate('开始')}</button><button aria-label={translate('跳过')} onClick={finishTour}>×</button>
      </aside>}
      {navigation.continuity && snapshot && reviewKey === taskKey && <AgentDialog title={translate("学习记录与复习")} close={() => setReviewKey('')}>
        <LearningContinuityPanel taskId={snapshot.task.id} enabled={!snapshot.task_archived && snapshot.task.state === 'active'} revision={snapshot.harness?.cursor} onLocated={() => setReviewKey('')} />
      </AgentDialog>}
      {help && <AgentDialog title={translate("快捷键与帮助")} close={() => setHelp(false)}>
        <button className="tour-start" onClick={() => { setHelp(false); setStep(0) }}><span aria-hidden="true">🧭</span><span><b>{translate('新手引导')}</b><small>{translate('花 30 秒认识一下界面')}</small></span><strong>{translate('开始')} →</strong></button>
        <div className="shortcut-list">{[
          [translate('命令面板'), modifier, 'K'], [translate('新建任务'), modifier, 'N'],
          [translate('任务栏'), modifier, 'B'], [translate('学习 Agent'), modifier, 'J'],
          [translate('设置'), modifier, ','], [translate('专注'), modifier, '.'],
          [views.map(([, label]) => translate(label)).join(' / '), modifier, '1–4'],
          [translate('练习：翻面 / 评分'), 'Space', '1–4'], [translate('聚焦 Agent 输入框'), '/'], [translate('切换任务'), 'J', 'K']
        ].map(([label, ...keys]) => <div key={label}><span>{label}</span>{keys.map(key => <kbd key={key}>{key}</kbd>)}</div>)}</div>
        <details><summary>{translate('更多操作')}</summary>
        <p>{translate("选中讲义正文后按 Alt + H 高亮，也可以拖入 Agent 提问。批注按 Enter 保存，Shift + Enter 换行。")}</p>
        <p>{translate("拖动分隔线调整宽度，双击或按 Home 复位。")}</p>
        <p>{translate("未搜索时，拖动任务或聚焦任务后按 Alt + ↑ / ↓，可在同一置顶组内排序。F2 重命名。")}</p>
        </details>
        <footer className="shell-info">{footer}<span>{capabilities ? `v${capabilities.app_version}` : translate("基础模式")}</span></footer>
      </AgentDialog>}
      {step !== null && <AgentDialog title={translate("新手引导 {0} / {1}", step + 1, tour.length)} close={finishTour}>
        <p aria-live="polite">{translate(tour[step]!)}</p><div ref={tourControls} className="tour-controls">
        <span>{tour.map((label, index) => <i key={label} aria-current={step === index} />)}</span>
        <button onClick={finishTour}>{translate("跳过")}</button>
        {step > 0 && <button onClick={() => setStep(step - 1)}>{translate('上一步')}</button>}
        <button className="primary" onClick={() => step === tour.length - 1 ? finishTour() : setStep(step + 1)}>{step === tour.length - 1 ? translate("完成") : translate("下一步")}</button>
        </div>
      </AgentDialog>}
      {commands && <AgentDialog title={translate("命令面板")} close={() => setCommands(false)}><div className="command-input"><WorkspaceIcon name="search" /><input type="search" placeholder={translate('搜索命令或任务…')} aria-label={translate("搜索命令或任务")} value={filter} onChange={event => { setFilter(event.target.value); setHighlight(0) }} onKeyDown={event => {
        if (event.nativeEvent.isComposing || !actions.length) return
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          const index = (highlight + (event.key === 'ArrowDown' ? 1 : -1) + actions.length) % actions.length
          setHighlight(index)
          document.getElementById(`shell-action-${index}`)?.scrollIntoView({ block: 'nearest' })
        }
        if (event.key === 'Enter' && actions[highlight]) {
          event.preventDefault()
          execute(actions[highlight])
        }
      }} /></div><div className="shell-commands">{actions.map((action, index) => <button key={index} id={`shell-action-${index}`} aria-current={index === highlight} onMouseMove={() => setHighlight(index)} onClick={() => execute(action)}>{action.label}</button>)}{!actions.length && <p>{translate("没有匹配的任务或命令")}</p>}</div>
        <footer className="command-footer"><kbd>↑↓</kbd>{translate('选择')}<kbd>Enter</kbd>{translate('执行')}<kbd>Esc</kbd>{translate('关闭')}</footer></AgentDialog>}
      {children}
    </div>
  </MenuContext.Provider></LayoutContext.Provider></Appearance.Provider></CardsProvider></StudyContext.Provider>
})

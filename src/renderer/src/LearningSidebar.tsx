import type { ReactNode } from 'react'
import type { Navigation } from './NextShell'
import { useCards } from './Flashcards'
import { translate } from './i18n'
import { shortcutLabel } from './desktop-platform'
import { useTabIndicator } from './page-motion'
import { useWorkspaceMenu } from './WorkspaceMenu'
import { WorkspaceIcon, type WorkspaceGlyph } from './WorkspaceIcon'

const paths = {
  profile: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21a8 6 0 0 1 16 0',
  panel: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM9 4v16',
  plus: 'M12 5v14M5 12h14', search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5',
  home: 'm3 10 9-7 9 7v9q0 2-2 2h-5v-7h-4v7H5q-2 0-2-2Z', folder: 'M3 7q0-2 2-2h5l2 2h7q2 0 2 2v9q0 2-2 2H5q-2 0-2-2ZM3 10h18',
  cards: 'M7 8h13v12H7ZM3 16V4h13M11 12h5m-5 4h3', book: 'M6 3h12q2 0 2 2v16H6a2 2 0 0 1-2-2V5q0-2 2-2ZM4 19q0-2 2-2h14M10 8l4 4m-4 0 4-4',
  edit: 'M19 14v5q0 2-2 2H5q-2 0-2-2V7q0-2 2-2h6M9 15l1-4 9-9 3 3-9 9Z', tasks: 'M4 6h16M4 12h16M4 18h11',
  settings: 'M10 2h4l.7 2.6 2 .9 2.4-1.1 2 3.5-2 2v4l2 2-2 3.5-2.4-1-2 .9L14 22h-4l-.7-2.7-2-.9-2.4 1-2-3.5 2-2v-4l-2-2 2-3.5 2.4 1.1 2-.9ZM15.4 12a3.4 3.4 0 1 1-6.8 0 3.4 3.4 0 1 1 6.8 0Z'
}
function SidebarIcon({ name }: { name: keyof typeof paths }) {
  return <svg className="workspace-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>
}

export function LearningSidebar({ navigation, narrow, expanded, toggle, current, practice, destinations, modifier, search, help, version, children }: {
  navigation: Navigation; narrow: boolean; expanded: boolean; toggle(): void; current: string
  practice?: 'cards' | 'book' | 'quiz' | 'records'
  destinations: { id: string; label: string; glyph: WorkspaceGlyph; run(): void }[]
  modifier: string; search(): void; help(): void; version?: string; children: ReactNode
}) {
  const menu = useWorkspaceMenu()
  const indicator = useTabIndicator(current)
  const cards = useCards()
  const count = cards?.status?.learnable
  const brand = expanded ? 'Pliuna' : translate('展开左栏')
  return <aside id="pane-left" className="sidebar" aria-label={translate('任务导航')} hidden={narrow && !expanded} inert={narrow && !expanded} data-compact={!narrow && !expanded || undefined}>
    <header><button className="sidebar-brand" title={brand} aria-label={brand} onClick={expanded ? destinations.find(item => item.id === 'home')?.run : toggle}><b>P</b><span>Pliuna</span></button>
      {expanded && <button id="toggle-left" aria-label={translate('收起任务栏')} title={`${translate('收起任务栏')} ${modifier}B`} aria-controls="pane-left" aria-expanded onClick={toggle}><SidebarIcon name="panel" /></button>}
    </header>
    <div className="sidebar-tools">
      <button title={translate('新建学习任务')} aria-label={translate('新建学习任务')} onClick={navigation.create}><SidebarIcon name="plus" /><span>{translate('新建学习任务')}</span></button>
      <button className="command-trigger" title={translate('搜索')} aria-label={translate('搜索')} onClick={search}><SidebarIcon name="search" /><span>{translate('搜索')}</span><kbd>{shortcutLabel('K')}</kbd></button>
    </div>
    <nav ref={indicator} aria-label={narrow ? translate('任务导航') : translate('主导航')}>
      {destinations.map(({ id, label, glyph, run }) => {
        const name = id === 'resources' ? translate('资料库') : label
        return <button key={id} data-view={id} title={name} aria-label={name}
          aria-current={id === current ? 'page' : undefined} onClick={run}>
          <WorkspaceIcon name={glyph} /><span>{name}</span>
        </button>
      })}
      {(['cards', 'book'] as const).map(key => {
        const name = translate(key === 'cards' ? '闪卡' : '错题本')
        return <button key={key} className="sidebar-practice" title={name} aria-label={name}
          disabled={!cards} aria-pressed={key === practice} onClick={() => { if (navigation.canLeave()) cards?.open(key) }}>
          <SidebarIcon name={key} /><span>{name}</span>{key === 'cards' && count !== undefined && count > 0 && <small>{count}</small>}
        </button>
      })}
    </nav>
    <div className="sidebar-directory" hidden={!narrow && !expanded} inert={!expanded}>{children}</div>
    {!narrow && !expanded && <button title={translate('我的学习')} aria-label={translate('我的学习')} onClick={event => {
      if (!navigation.tasks.length) return toggle()
      menu?.open(event, { anchor: event.currentTarget, items: navigation.tasks.map(task => ({ label: task.title, icon: task.pinned ? 'pin' : 'book', run: () => navigation.select(task.id) })) })
    }}><SidebarIcon name="tasks" /></button>}
    <footer><button className="sidebar-account" aria-label={translate('用户菜单')} aria-haspopup="menu" onClick={event => menu?.open(event, { anchor: event.currentTarget, items: [
      { label: translate('应用设置'), icon: 'settings', run: () => navigation.settings() },
      { label: translate('外观'), icon: 'palette', run: () => navigation.settings('appearance') },
      { label: translate('已归档任务'), icon: 'archive', run: () => navigation.settings('archive') },
      { label: translate('快捷键与帮助'), icon: 'help', run: help }
    ] })}><i className="sidebar-avatar"><SidebarIcon name="profile" /></i></button>
      <span className="shell-connection" data-online={navigation.connected} title={version ? `v${version}` : navigation.connected ? translate('基础模式') : translate('等待连接')}>{navigation.connected ? translate('本地 · 已连接') : translate('离线')}</span>
      <button className="sidebar-settings" title={translate('应用设置')} aria-label={translate('应用设置')} onClick={() => navigation.settings()}><SidebarIcon name="settings" /></button>
    </footer>
  </aside>
}

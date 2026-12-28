import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { translate } from './i18n'
import { desktopPlatform } from './desktop-platform'
import { accents, papers, themes, widths, type ShellPreferences } from './shell-preferences'

export type Preview = Partial<Pick<ShellPreferences, 'paper' | 'accent' | 'width' | 'reduced'>>
export type AppearanceState = {
  preferences: ShellPreferences
  update(change: Partial<ShellPreferences>): void
  preview(change?: Preview): void
}
export function SettingRow({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return <div className="setting-row"><div><b>{title}</b>{hint && <small>{hint}</small>}</div>{children}</div>
}

export function SettingRange({ name, min, max, step, value, change }: { name: string; min: number; max: number; step: number; value: number; change(value: number): void }) {
  return <input className="setting-range" aria-label={name} type="range" min={min} max={max} step={step} value={value}
    style={{ backgroundSize: `${100 * (Math.min(max, Math.max(min, value)) - min) / (max - min)}% 100%` }} onChange={event => change(event.target.valueAsNumber)} />
}

export function GeneralSettings({ preferences, update }: AppearanceState) {
  const modifier = desktopPlatform() === 'darwin' ? '⌘' : 'Ctrl+'
  return <div className="shell-general">
    <SettingRow title={translate('界面语言')} hint={translate('立即生效，自动保存')}>
      <div className="setting-segment shell-language">
        <button lang="zh-CN" aria-pressed={preferences.language === 'zh-CN'} onClick={() => update({ language: 'zh-CN' })}>简体中文</button>
        <button lang="en" aria-pressed={preferences.language === 'en'} onClick={() => update({ language: 'en' })}>English</button>
      </div>
    </SettingRow>
    <SettingRow title={translate('启动时打开')} hint={translate('打开应用后先看到哪个界面')}>
      <div className="setting-segment">
        <button aria-pressed={!preferences.resume} onClick={() => update({ resume:false })}>{translate('概览')}</button>
        <button aria-pressed={preferences.resume} onClick={() => update({ resume:true })}>{translate('上次的任务')}</button>
      </div>
    </SettingRow>
    <SettingRow title={translate('减少动态效果')} hint={translate('关闭大部分过渡和入场动画')}>
      <input type="checkbox" aria-label={translate('减少动态效果')} checked={preferences.reduced} onChange={event => update({ reduced:event.target.checked })} />
    </SettingRow>
    <SettingRow title={translate('折叠侧栏')} hint={translate('也可以按 {0}B / {0}J', modifier)}>
      <div className="setting-actions">
        <button aria-pressed={!preferences.left} onClick={() => update({ left:!preferences.left })}>{translate('我的学习')}</button>
        <button aria-pressed={!preferences.right} onClick={() => update({ right:!preferences.right })}>{translate('学习 Agent')}</button>
      </div>
    </SettingRow>
  </div>
}

export function AppearanceSettings({ preferences, update, preview }: AppearanceState) {
  const { theme, paper, accent, readingSize } = preferences
  const reveal = useRef<ViewTransition | null>(null)
  useEffect(() => () => preview(), [preview])
  function selectTheme(event: MouseEvent<HTMLButtonElement>, next: ShellPreferences['theme']) {
    reveal.current?.skipTransition()
    const resolved = next === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : next
    if (resolved === document.body.dataset.theme || preferences.reduced || matchMedia('(prefers-reduced-motion: reduce)').matches || !document.startViewTransition) {
      reveal.current = null
      update({ theme: next })
      return
    }
    const bounds = event.currentTarget.getBoundingClientRect()
    const left = event.detail ? event.clientX : bounds.left + bounds.width / 2
    const top = event.detail ? event.clientY : bounds.top + bounds.height / 2
    const radius = Math.ceil(Math.hypot(Math.max(left, innerWidth - left), Math.max(top, innerHeight - top)))
    const root = document.documentElement
    root.dataset.themeReveal = ''
    root.style.setProperty('--theme-origin', `${left}px ${top}px`)
    root.style.setProperty('--theme-radius', `${radius}px`)
    const transition = document.startViewTransition(() => {
      if (reveal.current === transition) flushSync(() => update({ theme: next }))
    })
    reveal.current = transition
    void transition.ready.catch(() => {})
    void transition.finished.finally(() => {
      if (reveal.current && reveal.current !== transition) return
      reveal.current = null
      delete root.dataset.themeReveal
      root.style.removeProperty('--theme-origin')
      root.style.removeProperty('--theme-radius')
    })
  }
  function choice(change: Preview) {
    return {
      onPointerEnter: (event: React.PointerEvent) => { if (event.pointerType === 'mouse') preview(change) },
      onPointerLeave: change.accent ? undefined : () => preview(),
      onFocus: (event: React.FocusEvent) => { if (event.currentTarget.matches(':focus-visible')) preview(change) },
      onBlur: change.accent ? undefined : () => preview(),
      onClick: () => { preview(); update(change) }
    }
  }
  return <div className="shell-appearance">
    <SettingRow title={translate('模式')}>
      <div className="setting-segment" role="group" aria-label={translate('模式')}>
        {(Object.keys(themes) as (keyof typeof themes)[]).map(id =>
          <button key={id} aria-pressed={theme === id} onClick={event => selectTheme(event, id)}>{translate(themes[id])}</button>)}
      </div>
    </SettingRow>
    <SettingRow title={translate('强调色')} hint={translate(accents[accent])}>
      <div className="look-accents" role="group" aria-label={translate('强调色')}
        onPointerLeave={event => { if (event.pointerType === 'mouse') preview() }}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) preview() }}>
        {(Object.keys(accents) as (keyof typeof accents)[]).map(id =>
          <button key={id} data-swatch={id} aria-label={translate(accents[id])} title={translate(accents[id])}
            aria-pressed={accent === id} {...choice({ accent: id })} />)}
      </div>
    </SettingRow>
    <SettingRow title={translate('讲义底色')}>
      <div className="setting-segment" role="group" aria-label={translate('讲义底色')}>
        {(Object.keys(papers) as (keyof typeof papers)[]).map(id =>
          <button key={id} aria-pressed={paper === id} {...choice({ paper: id })}>{translate(papers[id])}</button>)}
      </div>
    </SettingRow>
    <SettingRow title={translate('讲义字号')} hint={`${readingSize}%`}>
      <SettingRange name={translate('讲义字号')} min={85} max={125} step={5} value={readingSize} change={value => update({ readingSize:value })} />
    </SettingRow>
    <SettingRow title={translate('行宽')} hint={translate('每行大约能读多少字')}>
      <div className="setting-segment">{(Object.keys(widths) as (keyof typeof widths)[]).map(id => <button key={id} aria-pressed={preferences.width === id} onClick={() => update({ width:id })}>{translate(widths[id])}</button>)}</div>
    </SettingRow>
    <SettingRow title={translate('显示本节目录')} hint={translate('讲义右侧的小节导航')}>
      <input aria-label={translate('显示讲义章节目录')} type="checkbox" checked={preferences.outline} onChange={event => update({ outline:event.target.checked })} />
    </SettingRow>
  </div>
}

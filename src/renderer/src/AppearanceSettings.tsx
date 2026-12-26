import { useEffect, type ReactNode } from 'react'
import { translate } from './i18n'
import { desktopPlatform } from './desktop-platform'
import { accents, palettes, styles, widths, type ShellPreferences } from './shell-preferences'

type Style = ShellPreferences['style']
type Palette = ShellPreferences['palette']
export type Preview = Partial<Pick<ShellPreferences, 'style' | 'palette' | 'accent'>>
export type AppearanceState = {
  preferences: ShellPreferences
  update(change: Partial<ShellPreferences>): void
  preview(change?: Preview): void
}
const combinations: [string, Style, Palette][] = [
  ['夜幕玻璃','glass','night'], ['森林夜读','glass','forest'], ['深海','glass','ocean'], ['暮色','glass','sunset'],
  ['石墨','glass','graphite'], ['纸页编辑','paper','paper'], ['拿铁','paper','latte'], ['晴空活力','vivid','sky'],
  ['樱花','vivid','sakura'], ['薄荷','vivid','mint'], ['雪白极简','minimal','snow'], ['绿屏终端','mono','forest'],
  ['烛光柔影','soft','candle'], ['云朵柔光','soft','snow']
]
const featuredCombinations = [combinations[0]!, combinations[5]!, combinations[7]!, combinations[10]!, combinations[11]!, combinations[12]!]
const descriptions = { glass:'磨砂 · 光斑', paper:'衬线 · 方角', vivid:'圆角 · 渐变', minimal:'细线 · 平面', mono:'等宽 · 网格', soft:'浮雕 · 光影' }
const styleIds = Object.keys(styles) as Style[]
const paletteIds = Object.keys(palettes) as Palette[]
function Miniature({ style, palette }: { style: Style; palette: Palette }) {
  return <span aria-hidden="true" className={`swatch p-${palette} look-mini mini-${style}`} data-dark={paletteIds.indexOf(palette) < 6}>
    <span /><span><i /><i /><i /><em /></span><span><i /><i /></span>
  </span>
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
  const { style, palette, accent, readingSize } = preferences
  useEffect(() => () => preview(), [preview])
  function choice(change: Preview) {
    return {
      onPointerEnter: (event: React.PointerEvent) => { if (event.pointerType === 'mouse') preview(change) },
      onPointerLeave: () => preview(),
      onClick: () => { preview(); update(change) }
    }
  }
  return <div className="shell-appearance">
    <div className="look-summary"><small>{translate('当前主题：{0}', translate(styles[style]) + ' · ' + translate(palettes[palette]))}</small></div>
    <div className="look-heading">{translate('推荐组合')}</div>
    <div className="look-grid look-presets" role="group" aria-label={translate('推荐组合')}>
      {featuredCombinations.map(([name, shape, color]) => <button key={name} aria-pressed={shape === style && color === palette} onClick={() => update({ style:shape, palette:color })}>
        <Miniature style={shape} palette={color} /><b>{translate(name)}</b><small>{translate(styles[shape])} · {translate(palettes[color])}</small>
      </button>)}
    </div>
    <details className="look-advanced">
      <summary>{translate('更多外观选项')}</summary>
      <div className="look-heading">{translate('风格')}<small>{translate('形状、材质与字体')}</small></div>
      <div className="look-grid look-styles" role="group" aria-label={translate('风格')}>
        {styleIds.map(id => <button key={id} aria-label={translate(styles[id])} aria-pressed={style === id} {...choice({ style:id })}>
          <Miniature style={id} palette={palette} /><b>{translate(styles[id])}</b><small>{translate(descriptions[id])}</small>
        </button>)}
      </div>
      <div className="look-heading">{translate('颜色')}<small>{translate('底色、文字与重点色')}</small></div>
      <div className="look-palettes" role="group" aria-label={translate('颜色')}>
        {['深色','浅色'].map((label, index) => <div key={label}><span>{translate(label)}</span>
          {paletteIds.slice(index * 6, index * 6 + 6).map(id => <button key={id} aria-label={translate(palettes[id])} title={translate(palettes[id])} aria-pressed={palette === id} {...choice({ palette:id })}><span className={`swatch p-${id}`} /></button>)}
        </div>)}
      </div>
      <SettingRow title={translate('重点色')} hint={translate(accents[accent][0])}>
        <div className="look-accents">{(Object.keys(accents) as (keyof typeof accents)[]).map(id => {
          const [name, color] = accents[id]
          return <button key={id} title={translate(name)} aria-label={translate(name)} aria-pressed={accent === id} onClick={() => update({ accent:id })}
            style={{ color:color || '#888', background:color || 'conic-gradient(#f43f5e,#f59e0b,#10b981,#3b82f6,#8b5cf6,#f43f5e)' }} />
        })}</div>
      </SettingRow>
    </details>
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

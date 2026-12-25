export const styles = { glass: '玻璃', paper: '纸页', vivid: '活力', minimal: '极简', mono: '终端', soft: '柔光' }
export const palettes = {
  night: '夜幕', forest: '森林', ocean: '深海', sunset: '暮色', graphite: '石墨', candle: '烛光',
  paper: '暖纸', latte: '拿铁', sky: '晴空', sakura: '樱花', mint: '薄荷', snow: '雪白'
}
export const accents = {
  auto: ['跟随颜色', '', ''], violet: ['紫罗兰', '#8b5cf6', '#38bdf8'], blue: ['湖蓝', '#3b82f6', '#06b6d4'],
  teal: ['青碧', '#14b8a6', '#3b82f6'], green: ['松绿', '#22c55e', '#14b8a6'], amber: ['琥珀', '#f59e0b', '#f97316'],
  coral: ['珊瑚', '#f97362', '#f43f5e'], rose: ['玫红', '#f43f5e', '#ec4899'], grape: ['葡萄', '#a855f7', '#ec4899']
} as const
export const widths = { compact: '紧凑', normal: '标准', wide: '宽松' }
export const panelSizes = { leftWidth: [200, 232, 420], rightWidth: [300, 380, 560] } as const
export interface ShellPreferences {
  language: 'zh-CN' | 'en'
  style: keyof typeof styles
  palette: keyof typeof palettes
  accent: keyof typeof accents
  width: keyof typeof widths
  readingSize: number
  reduced: boolean
  resume: boolean
  left: boolean
  right: boolean
  leftWidth: number
  rightWidth: number
  outline: boolean
  guided: boolean
}
export const shellStorageKey = 'pliuna-shell-v1'
export function readShellPreferences(storage: Pick<Storage, 'getItem'>): ShellPreferences {
  const defaults: ShellPreferences = { language: 'zh-CN', style: 'glass', palette: 'night', accent: 'auto', width: 'normal', readingSize: 100, reduced: false, resume: true, left: true, right: true,
    leftWidth: panelSizes.leftWidth[1], rightWidth: panelSizes.rightWidth[1], outline: true, guided: false }
  try {
    const previous = storage.getItem('pliuna-theme') ?? storage.getItem('trellis-theme')
    const migration: Record<string, [ShellPreferences['style'], ShellPreferences['palette']]> = {
      graphite: ['minimal', 'snow'], paper: ['paper', 'paper'], midnight: ['glass', 'night'],
      dusk: ['glass', 'sunset'], moss: ['glass', 'forest'], blueprint: ['minimal', 'sky']
    }
    if (previous && Object.hasOwn(migration, previous)) [defaults.style, defaults.palette] = migration[previous]!
    const raw = JSON.parse(storage.getItem(shellStorageKey) ?? 'null')
    if (!raw || typeof raw !== 'object') return defaults
    if (raw.language === 'en') defaults.language = 'en'
    if (Number.isInteger(raw.readingSize) && raw.readingSize >= 85 && raw.readingSize <= 125 && raw.readingSize % 5 === 0) defaults.readingSize = raw.readingSize
    for (const field of ['left', 'right', 'reduced', 'resume', 'outline', 'guided'] as const) if (typeof raw[field] === 'boolean') defaults[field] = raw[field]
    for (const field of ['leftWidth', 'rightWidth'] as const) {
      if (field === 'leftWidth' && !raw.unifiedSidebar && raw.leftWidth === 268) continue
      const [min, , max] = panelSizes[field]
      if (Number.isInteger(raw[field]) && raw[field] >= min && raw[field] <= max) defaults[field] = raw[field]
    }
    for (const [field, choices] of Object.entries({ style: styles, palette: palettes, accent: accents, width: widths })) {
      if (typeof raw[field] === 'string' && Object.hasOwn(choices, raw[field])) Object.assign(defaults, { [field]: raw[field] })
    }
  } catch { return defaults }
  return defaults
}

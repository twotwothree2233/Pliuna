export const styles = { glass: '玻璃', paper: '纸页', vivid: '活力', minimal: '极简', mono: '终端', soft: '柔光' }
export const palettes = {
  night: '夜幕', forest: '森林', ocean: '深海', sunset: '暮色', graphite: '石墨', candle: '烛光',
  paper: '暖纸', latte: '拿铁', sky: '晴空', sakura: '樱花', mint: '薄荷', snow: '雪白'
}
export const themes = { system: '跟随系统', light: '浅色', dark: '深色' }
export const accents = { indigo: '靛蓝', teal: '青绿', amber: '琥珀', rose: '玫红' }
export const papers = { plain: '默认', sepia: '护眼米色' }
export const widths = { compact: '紧凑', normal: '标准', wide: '宽松' }
export const panelSizes = { leftWidth: [200, 232, 420], rightWidth: [300, 380, 560] } as const
export interface ShellPreferences {
  language: 'zh-CN' | 'en'
  theme: keyof typeof themes
  paper: keyof typeof papers
  style?: keyof typeof styles
  palette?: keyof typeof palettes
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
const paletteAccents = {
  night: 'indigo', ocean: 'indigo', graphite: 'indigo', sky: 'indigo', snow: 'indigo',
  forest: 'teal', mint: 'teal', candle: 'amber', paper: 'amber', latte: 'amber', sunset: 'rose', sakura: 'rose'
} as const
const accentMapping = {
  violet: 'indigo', blue: 'indigo', grape: 'indigo', teal: 'teal', green: 'teal', amber: 'amber', coral: 'rose', rose: 'rose'
} as const

const earlyThemes = {
  graphite: ['minimal', 'snow'], paper: ['paper', 'paper'], midnight: ['glass', 'night'],
  dusk: ['glass', 'sunset'], moss: ['glass', 'forest'], blueprint: ['minimal', 'sky']
} as const

function choice<Options extends object>(choices: Options, value: unknown): keyof Options | undefined {
  return typeof value === 'string' && Object.hasOwn(choices, value) ? value as keyof Options : undefined
}

function appearance(raw: Record<string, unknown>, previous: string | null) {
  const early = choice(earlyThemes, previous)
  const style = choice(styles, raw.style) ?? (early && earlyThemes[early][0])
  const palette = choice(palettes, raw.palette) ?? (early && earlyThemes[early][1])
  const dark = palette && ['night', 'forest', 'ocean', 'sunset', 'graphite', 'candle'].includes(palette)
  const legacyAccent = choice(accentMapping, raw.accent)
  return {
    style, palette,
    theme: choice(themes, raw.theme) ?? (!palette ? 'system' : dark ? 'dark' : 'light'),
    accent: choice(accents, raw.accent) ?? (legacyAccent ? accentMapping[legacyAccent] : palette ? paletteAccents[palette] : 'indigo'),
    paper: choice(papers, raw.paper) ?? (style === 'paper' || palette === 'paper' || palette === 'latte' ? 'sepia' : 'plain')
  } as const
}

export function readShellPreferences(storage: Pick<Storage, 'getItem'>): ShellPreferences {
  const defaults: ShellPreferences = { language: 'zh-CN', theme: 'system', paper: 'plain', accent: 'indigo', width: 'normal', readingSize: 100, reduced: false, resume: true, left: true, right: true,
    leftWidth: panelSizes.leftWidth[1], rightWidth: panelSizes.rightWidth[1], outline: true, guided: false }
  try {
    const previous = storage.getItem('pliuna-theme') ?? storage.getItem('trellis-theme')
    Object.assign(defaults, appearance({}, previous))
    const raw = JSON.parse(storage.getItem(shellStorageKey) ?? 'null')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults
    Object.assign(defaults, appearance(raw, previous))
    if (raw.language === 'en') defaults.language = 'en'
    if (Number.isInteger(raw.readingSize) && raw.readingSize >= 85 && raw.readingSize <= 125 && raw.readingSize % 5 === 0) defaults.readingSize = raw.readingSize
    for (const field of ['left', 'right', 'reduced', 'resume', 'outline', 'guided'] as const) if (typeof raw[field] === 'boolean') defaults[field] = raw[field]
    for (const field of ['leftWidth', 'rightWidth'] as const) {
      if (field === 'leftWidth' && !raw.unifiedSidebar && raw.leftWidth === 268) continue
      const [min, , max] = panelSizes[field]
      if (Number.isInteger(raw[field]) && raw[field] >= min && raw[field] <= max) defaults[field] = raw[field]
    }
    defaults.width = choice(widths, raw.width) ?? defaults.width
  } catch { return defaults }
  return defaults
}

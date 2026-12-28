import { expect, test } from 'vitest'
import { palettes, readShellPreferences, shellStorageKey, styles } from '../../src/renderer/src/shell-preferences'

const readSaved = (saved: object) => readShellPreferences({ getItem: key => key === shellStorageKey ? JSON.stringify(saved) : null })

test('migration preserves layout, reading, navigation and rollback fields across persistence', () => {
  const saved = {
    style: 'paper', palette: 'forest', language: 'en', width: 'wide', readingSize: 85, reduced: true,
    left: false, right: false, leftWidth: 200, rightWidth: 560, guided: true, outline: false, resume: false
  }
  const preferences = readSaved({ ...saved, accent: 'coral' })
  expect(preferences).toMatchObject({ ...saved, theme: 'dark', paper: 'sepia', accent: 'rose' })
  expect(readSaved({ ...preferences, unifiedSidebar: true })).toEqual(preferences)
  expect(readSaved({ leftWidth: 268, rightWidth: 300 })).toMatchObject({ leftWidth: 232, rightWidth: 300 })
  expect(readSaved({ leftWidth: 268, unifiedSidebar: true }).leftWidth).toBe(268)
  expect(readSaved({ leftWidth: 199, rightWidth: 561, width: 'invalid' }))
    .toMatchObject({ leftWidth: 232, rightWidth: 380, width: 'normal' })
})

test('migrates legacy appearance without overwriting preferences or accepting unknown tokens', () => {
  const read = (payload: string) => readShellPreferences({ getItem: key => key === shellStorageKey ? payload : 'paper' })
  expect(read('{')).toMatchObject({ style: 'paper', palette: 'paper' })
  expect(read('{}').language).toBe('zh-CN')
  expect(read('{"leftWidth":268}').leftWidth).toBe(232)
  expect(read('{"leftWidth":268,"unifiedSidebar":true}').leftWidth).toBe(268)
  expect(read('{"language":"fr"}').language).toBe('zh-CN')
  expect(read('{"language":"en"}').language).toBe('en')
  expect(read('{"readingSize":99,"leftWidth":421,"rightWidth":299,"guided":1}')).toMatchObject({ readingSize: 100, leftWidth: 232, rightWidth: 380, guided: false })
  expect(read('{"readingSize":125,"leftWidth":420,"rightWidth":300,"outline":false}')).toMatchObject({ readingSize: 125, leftWidth: 420, rightWidth: 300, outline: false })
  expect(read('{"style":"__proto__","palette":"constructor","left":"false","right":false}')).toMatchObject({ style: 'paper', palette: 'paper', left: true, right: false })
  expect(readShellPreferences({ getItem() { throw Error('storage unavailable') } })).toMatchObject({ theme: 'system', accent: 'indigo', paper: 'plain' })
})

test('all 648 previous combinations migrate once, preferring explicit accents', () => {
  const overrides = { auto: null, violet: 'indigo', blue: 'indigo', grape: 'indigo', coral: 'rose', rose: 'rose', green: 'teal', teal: 'teal', amber: 'amber' }
  expect([styles, palettes, overrides].map(group => Object.keys(group).length)).toEqual([6, 12, 9])
  for (const style of Object.keys(styles)) for (const palette of Object.keys(palettes)) for (const [accent, override] of Object.entries(overrides)) {
    const migrated = readSaved({ style, palette, accent })
    const automatic = ['paper', 'latte', 'candle'].includes(palette) ? 'amber' : ['sunset', 'sakura'].includes(palette) ? 'rose' : ['forest', 'mint'].includes(palette) ? 'teal' : 'indigo'
    expect(migrated).toMatchObject({
      theme: ['paper', 'latte', 'sky', 'sakura', 'mint', 'snow'].includes(palette) ? 'light' : 'dark',
      paper: style === 'paper' || ['paper', 'latte'].includes(palette) ? 'sepia' : 'plain',
      accent: override ?? automatic
    })
    expect(readSaved(migrated)).toEqual(migrated)
  }
})

test('valid new fields override old appearance and invalid fields fall back individually', () => {
  expect(readSaved({ palette: 'forest', style: 'paper', theme: 'system', paper: 'plain', accent: 'rose' }))
    .toMatchObject({ theme: 'system', paper: 'plain', accent: 'rose' })
  expect(readSaved({ theme: 'constructor', palette: '__proto__', paper: 1, accent: 'valueOf' }))
    .toMatchObject({ theme: 'system', paper: 'plain', accent: 'indigo' })
  for (const key of ['pliuna-theme', 'trellis-theme']) {
    expect(readShellPreferences({ getItem: name => name === key ? 'moss' : null })).toMatchObject({ theme: 'dark', accent: 'teal' })
  }
})

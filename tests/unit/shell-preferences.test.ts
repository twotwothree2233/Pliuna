import { expect, test } from 'vitest'
import { accents, palettes, readShellPreferences, shellStorageKey, styles } from '../../src/renderer/src/shell-preferences'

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
  expect(readShellPreferences({ getItem() { throw Error('storage unavailable') } })).toMatchObject({ style: 'glass', palette: 'night' })
})

test('all prototype combinations round trip', () => {
  expect([styles, palettes, accents].map(group => Object.keys(group).length)).toEqual([6, 12, 9])
  for (const style of Object.keys(styles)) for (const palette of Object.keys(palettes)) for (const accent of Object.keys(accents)) {
    const choice = { style, palette, accent }
    expect(readShellPreferences({ getItem: () => JSON.stringify(choice) })).toMatchObject(choice)
  }
})

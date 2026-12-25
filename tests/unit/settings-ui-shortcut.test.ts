import { expect, it } from 'vitest'
import { settingsButton as name } from '../helpers/settings-ui'
import { shortcutLabel } from '../../src/renderer/src/desktop-platform'


it.each(['darwin', 'win32', 'linux'])('matches the actual rendered settings label on %s', platform => {
  expect(name.test('设置 ' + shortcutLabel(',', platform))).toBe(true)
})
it('retains the plain settings entry and refuses unrelated buttons', () => {
  expect(name.test('设置')).toBe(true)
  expect(name.test('应用设置')).toBe(true)
  for (const value of ['设置 Ctrl+N', '设置 Ctrl+Enter', '重置设置 Ctrl+,', '设置其他', '设置 ⌘N']) expect(name.test(value)).toBe(false)
})

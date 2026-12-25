import { expect, test } from 'vitest'
import { fitPanels, panelMode } from '../../src/renderer/src/workspace-layout'

test('switches between overlay, reading, agent and full layouts at demo breakpoints', () => {
  expect(panelMode(899).narrow).toBe(true)
  expect(panelMode(900)).toEqual({ narrow: false, compact: true, dockAgent: false })
  expect(panelMode(979).dockAgent).toBe(false)
  expect(panelMode(980).dockAgent).toBe(true)
  expect(panelMode(1179).compact).toBe(true)
  expect(panelMode(1180).compact).toBe(false)
})

test('reserves reading space and restores saved widths after closing or resizing', () => {
  const saved = Object.freeze({ leftWidth: 420, rightWidth: 560 })
  expect(fitPanels(1180, saved, true, true)).toEqual({ leftWidth: 380, rightWidth: 300 })
  expect(fitPanels(1180, saved, false, true).rightWidth).toBe(560)
  expect(fitPanels(1180, saved, true, false).leftWidth).toBe(420)
  expect(fitPanels(900, saved, false, true).rightWidth).toBe(400)
  expect(fitPanels(320, saved, true, false)).toEqual(saved)
  expect(fitPanels(1480, saved, true, true)).toEqual(saved)
})

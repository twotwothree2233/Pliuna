import { panelSizes, type ShellPreferences } from './shell-preferences'

export function panelMode(width: number) {
  return { narrow: width < 900, compact: width < 1180, dockAgent: width >= 980 }
}

export function fitPanels(width: number, preferences: Pick<ShellPreferences, 'leftWidth' | 'rightWidth'>, left: boolean, right: boolean) {
  if (panelMode(width).narrow) return { leftWidth: preferences.leftWidth, rightWidth: preferences.rightWidth }
  const available = width - 500
  const leftWidth = Math.min(preferences.leftWidth, available - (right ? panelSizes.rightWidth[0] : 0))
  const rightWidth = Math.min(preferences.rightWidth, available - (left ? leftWidth : 0))
  return { leftWidth, rightWidth }
}

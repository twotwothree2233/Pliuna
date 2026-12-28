import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { ProgressRing } from '../../src/renderer/src/ProgressRing'

test('progress rings clamp fractions and omit invalid measurements', () => {
  const render = (value: number, size?: number) => renderToStaticMarkup(createElement(ProgressRing, { value, size }))
  expect(render(-1)).toContain('stroke-dasharray="0 100"')
  expect(render(2 / 5)).toContain('stroke-dasharray="40 100"')
  expect(render(2)).toContain('stroke-dasharray="100 100"')
  expect(render(0)).toContain('aria-hidden="true"')
  expect(render(NaN)).toBe('')
  expect(render(Infinity)).toBe('')
  expect(render(0.5, 0)).toBe('')
})

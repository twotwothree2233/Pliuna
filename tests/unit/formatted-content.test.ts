import { expect, it } from 'vitest'
import { renderContentMarkup } from '../../src/shared/formatted-content'

it('keeps code, currency and model-supplied HTML separate from math and citations', () => {
  const html = renderContentMarkup(String.raw`**结论**：\(x^2\) [[S1.1]]。价格 $20 和 $30。


\[
\frac{1}{2}
\]

`, { sources: [{ key: 'S1.1', label: '笔记 <附件>' }] })
  expect(html).toContain('<strong>结论</strong>')
  expect(html).toContain('<msup>')
  expect(html).toContain('<mfrac>')
  expect(html).toContain('价格 $20 和 $30。')
  expect(html).toContain('data-learning-source="S1.1">笔记 &lt;附件&gt;</button>')

  const literals = renderContentMarkup('`$x$ [[S1.1]]`\n\n<script></script> [注释](https://example.invalid) ![图](https://example.invalid/x.png)', { sources: [] })
  expect(literals).toContain('<code>$x$ [[S1.1]]</code>')
  expect(literals).not.toMatch(/<math|<button|<script|<img|<a\s|https:\/\//)
})

it('shows a readable fallback for a broken chat equation without dropping its neighbors', () => {
  const html = renderContentMarkup(String.raw`先看 $\notARealCommand{<svg>}$，然后计算 $x_1$。`)
  expect(html).toContain('<code class="formatted-content-math-error">\\notARealCommand{&lt;svg&gt;}</code>')
  expect(html).toContain('<msub>')
  expect(html).not.toContain('<svg>')
})

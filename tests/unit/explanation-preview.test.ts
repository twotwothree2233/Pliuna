import { expect, it } from 'vitest'
import { ExplanationPreview } from '../../src/runtime/learning/explanation-preview'
import { renderExplanationMarkup } from '../../src/shared/formatted-content'

it('renders each wrapped block before joining the next partial table', () => {
  const preview = new ExplanationPreview()
  const first = JSON.stringify({ kind: 'markdown', text: '```markdown\n## 讲解\n```' })
  preview.updateBlocks(`{"blocks":[${first},{"kind":"table","columns":["$x$"],"ro`)
  const html = renderExplanationMarkup(preview.read()!, {}, true)
  expect(html).toContain('<h2>讲解</h2>')
  expect(html).toContain('<th>')
  expect(html).toContain('<math')
  expect(html).not.toContain('<pre>')
})

it('retains completed strings at every delimiter and partial key, even on the first read', () => {
  const source = '{"blocks":[{"kind":"markdown","text":"正文"},{"kind":"steps","fallback":"推导","steps":["第一步","第二步"]}]}'
  for (let end = source.indexOf('正文') + 2; end <= source.length; end++) {
    const preview = new ExplanationPreview()
    const chunk = source.slice(0, end)
    preview.updateBlocks(chunk)
    const text = preview.read()
    expect(text, chunk).toContain('正文')
    if (chunk.includes('第一步')) expect(text, chunk).toContain('第一步')
    if (chunk.includes('第二步')) expect(text, chunk).toContain('第二步')
  }
})

it('streams table cells, frames and public choices without leaking solutions or feedback', () => {
  const preview = new ExplanationPreview()
  const prefix = '{"blocks":[{"kind":"table","columns":["列名"],"rows":[["前一行"],["第二行'
  preview.updateBlocks(prefix)
  expect(preview.read()).toContain('| 前一行 |\n| 第二行 |')
  preview.updateBlocks(prefix + '"]]},{"kind":"prediction","choices":[{"label":"可见","feedback":"private"}]},{"kind":"frames","frames":[{"description":"正在变化')
  expect(preview.read()).toContain('可见')
  expect(preview.read()).toContain('正在变化')
  expect(preview.read()).not.toContain('private')
})

it('shows cumulative model text immediately without parsing it as tool arguments', () => {
  const preview = new ExplanationPreview()
  preview.updateText('第一段')
  expect(preview.read()).toBe('第一段')
  preview.updateText('第一段\n\n`{"text":` 和 $\\lambda$')
  expect(preview.read()).toBe('第一段\n\n`{"text":` 和 $\\lambda$')
})

it('reads only the visible answer while JSON escapes are still arriving', () => {
  const preview = new ExplanationPreview()
  const start = String.raw`{"blocks":[{"kind":"markdown","text":"一行\n\"括号}\"和 $\\lambda$`
  for (const suffix of ['\\', '\\u', '\\u4e0']) {
    preview.updateBlocks(start + suffix)
    expect(preview.read()).toBe('一行\n"括号}"和 $\\lambda$')
  }
  preview.updateBlocks(start + '\\u4e00"}]}')
  expect(preview.read()).toContain('$\\lambda$一')
})

it('hides private fields of interactive exercises', () => {
  const preview = new ExplanationPreview()
  const blocks = '{"blocks":[{"kind":"markdown","text":"**解释**"},{"kind":"exercise","question":"问题","solution":"private"},'
  preview.updateBlocks(blocks + '{"kind":"table","fallback":"表格')
  expect(preview.read()).toBe('**解释**\n\n问题\n\n表格')
})

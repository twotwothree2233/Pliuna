import { expect, it } from 'vitest'
import { renderLearningExport, renderPracticeQuestion } from '../../src/runtime/learning/material-export'
import { citationMarkup, parseContentMarkup, renderCitedMarkup, renderContentMarkup, renderExplanationMarkup } from '../../src/shared/formatted-content'
import { noteLink, noteLocation, noteQuote } from '../../src/shared/note-citations'

it('locates the cited line in formatted source without matching earlier duplicates', () => {
  const source = '重复\r\n**重复**\r\n后文\r\n\r\n```html\n前文\n<img>\n```'
  const start = source.lastIndexOf('重复')
  expect(renderCitedMarkup(source, start, start + 2)).toContain('<strong><mark data-citation-target>重复</mark></strong>')
  const code = source.indexOf('<img>')
  expect(renderCitedMarkup(source, code, code + 5)).toContain('前文\n<mark data-citation-target>&lt;img&gt;</mark>')
})

it('preserves manual selection ranges without turning quoted links into note controls', () => {
  const selection = { start: { block_id: 'a/一', offset: 0 }, end: { block_id: 'b(二)', offset: 7 } }
  for (const ref of [{ kind: 'lesson', id: 'doc', version: 'v1', part: 1, line: 1, selection },
    { kind: 'resource', id: 'res', version: 'v2', part: 2, line: 4, end_line: 6 }] as const) {
    const markup = noteQuote('first\n[other](note-source:resource/x/y/1/1)', 'source', ref)
    const html = renderContentMarkup(markup, { noteImages: true })
    expect(html).toContain('<blockquote>')
    expect(html.match(/data-note-source=/g)).toHaveLength(1)
    expect(noteLocation(html.match(/data-note-source="([^"]+)"/)![1]!)).toEqual(ref)
  }
})

it('renders only validated note references as local buttons outside code', () => {
  const target = { kind: 'resource' as const, id: '目录/a(b)', version: 'v1', part: 3, line: 8 }
  const link = noteLink('示例 ["记录"]', target)
  const html = renderContentMarkup(`${link} \`${link}\` [bad](note-source:resource/x/y/0/1) [external](https://example.com)`, { noteImages: true })
  expect(html.match(/data-note-source=/g)).toHaveLength(1)
  expect(noteLocation(html.match(/data-note-source="([^"]+)"/)![1]!)).toEqual(target)
  expect(html).not.toContain('href=')
  expect(renderContentMarkup(link)).not.toContain('data-note-source')
})

it('only enables local image placeholders in notes and never loads arbitrary URLs', () => {
  const source = '![test](note-image:adca4c3b-ee34-4a63-b910-af34f211585a) ![other](https://example.org/a.png)'
  expect(renderContentMarkup(source)).not.toContain('<img')
  const note = renderContentMarkup(source, { noteImages: true })
  expect(note.match(/<img/g)).toHaveLength(1)
  expect(note).toContain('data-note-image=')
  expect(note).not.toMatch(/src=|https:/)
  const sized = source.replace('585a)', '585a#width=340)')
  expect(renderContentMarkup(sized, { noteImages: true })).toContain('width="340"')
  expect(renderContentMarkup(sized.replace('340', '340px'), { noteImages: true })).not.toContain('<img')
})

it('renders wrapped explanations, embedded equations and LaTeX fences without interpreting code samples', () => {
  const html = renderExplanationMarkup(['````markdown', '## 方向', '向量 $$x^2$$，长度 \\[\\frac{1}{2}\\]。',
    '', '```latex', '$$x_1$$', '```', '', '```python', 'print("$$x$$")', '```', '', '`$$y$$`', '````'].join('\n'))
  expect(html).toContain('<h2>方向</h2>')
  expect(html).toContain('<msup>')
  expect(html).toContain('<mfrac>')
  expect(html).toContain('<msub>')
  expect(html).toContain('print(&quot;$$x$$&quot;)')
  expect(html).toContain('<code>$$y$$</code>')
  expect(html).not.toContain('formatted-content-math-error')
})

it('completes a cited matrix without including adjacent paragraphs or exposing raw markup', () => {
  const markup = citationMarkup('前文\n\n$$\nP=\\left[\n', String.raw`\begin{matrix}
0.9 & 0.1 \\
0.5 & 0.5
\end{matrix}\right]
$$

其中第$i$行的**概率**

## 回报`, '\n\n后文')
  const html = renderContentMarkup(markup)
  expect(html).toContain('<mtable')
  expect(html).toContain('<strong>概率</strong>')
  expect(html).toContain('<h2>回报</h2>')
  expect(html).not.toMatch(/前文|后文|formatted-content-math-error/)
})

it('keeps same-line citations outside display math without consuming the following paragraph', () => {
  const sources = [{ key: 'S1.1', label: '教材' }]
  for (const expression of ['$$x^2$$', '\\[\nx^2\n\\]']) {
    const html = renderContentMarkup(`${expression} [[S1.1]]\n后续内容`, { sources })
    expect(html).toContain('<msup>')
    expect(html).toContain('data-learning-source="S1.1"')
    expect(html).toContain('<p>后续内容</p>')
    expect(html).not.toContain('formatted-content-math-error')
  }
})

it('restores table and code boundaries for single-line markdown citations', () => {
  expect(renderContentMarkup(citationMarkup('A | B\n---|---\n', '1 | 2', '\n\nnext'))).toContain('<td>2</td>')
  expect(renderContentMarkup(citationMarkup('```html\n', '<script>', '\n```\nnext'))).toContain('<pre><code>&lt;script&gt;')
})

it('keeps the first citation per resource in each lesson paragraph or list item', () => {
  const sources = [
    { key: 'S1.1', resource_id: 'first', label: '笔记.pdf', page: 2 },
    { key: 'S1.2', resource_id: 'first', label: '笔记.pdf', page: 3 },
    { key: 'S2.1', resource_id: 'second', label: '笔记.pdf', page: 2 },
  ]
  const lesson = parseContentMarkup('定义 [[S1.1]] [[S1.1]]\n**举例** [[S1.2]] [[S2.1]]\n\n结论 [[S1.2]]\n\n- A [[S1.1]][[S1.2]]\n- B `[[S1.2]]` [[S1.1]]', { sources })
  const html = lesson.render(false, undefined, true)
  expect(Array.from(html.matchAll(/data-learning-source="([^"]+)"/g), match => match[1])).toEqual(['S1.1', 'S2.1', 'S1.2', 'S1.1', 'S1.1'])
  expect(html).toContain('<code>[[S1.2]]</code>')
  expect(html).toContain('<span class="citation-name">笔记.pdf</span><span class="citation-location"> · 第 3 页</span>')
})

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
  expect(html).toContain('data-learning-source="S1.1"><span class="citation-name">笔记 &lt;附件&gt;</span></button>')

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
it('preserves inline equations across lesson headings, exported tables and practice choices', () => {
  const lesson = parseContentMarkup('## 计算 $x^2$')
  expect(lesson.headings[0]?.title).toBe('计算 $x^2$')
  const html = [...renderLearningExport({ document_id: 'lesson', version: '1', title: '计算 $x^2$', publication_pending: false,
    blocks: [{ id: 'table', citations: [], body: { kind: 'table', label: '值', fallback: '说明', columns: ['$$x_1$$'], rows: [['\\[\\frac12\\]']] } }],
  }, () => '', () => {})].join('')
  expect(html).toContain('<msup>')
  expect(html).toContain('<msub>')
  expect(html).toContain('<mfrac>')
  const exercise = renderPracticeQuestion({ citations: [], body: { kind: 'exercise', label: '检查', question: '结果？', choices: ['$x_1$', '`$x$`', '<script>'] } })
  expect(exercise).toContain('<msub>')
  expect(exercise).toContain('<code>$x$</code>')
  expect(exercise).not.toContain('<script>')
})

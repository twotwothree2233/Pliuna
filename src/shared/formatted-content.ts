import { tex } from '@mdit/plugin-tex'
import katex from 'katex'
import MarkdownIt from 'markdown-it'
import { noteLocation } from './note-citations'
import type { LearningTable } from './learning-presentation'

type SourceLabel = { key: string; resource_id?: string; label: string; page?: number; location?: string; citationNumber?: number }
export type ContentMarkup = {
  noteImages?: boolean
  trailingSourceKeys?: readonly string[]
  sources?: readonly SourceLabel[]
  staticSources?: boolean
  annotationText?: boolean
  invalidMath?(formula: string, reason: string): never
}

const markdown = new MarkdownIt({ html: false, linkify: false, breaks: true })
const escape = markdown.utils.escapeHtml
export const noteImageReference = /^note-image:([a-f0-9-]{36})(?:#width=([1-9]\d{0,4}))?$/

// Model text can provide formatting, not executable HTML or network resources.
markdown.renderer.rules.link_open = () => ''
markdown.renderer.rules.link_close = () => ''
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const alt = escape(renderer.renderInlineAsText(tokens[index]!.children ?? [], options, env))
  const image = noteImageReference.exec(tokens[index]!.attrGet('src') ?? '')
  if (!env.noteImages || !image) return alt
  const width = image[2] ? ` width="${image[2]}"` : ''
  return `<img data-note-image="${image[1]}"${width} alt="${alt}" draggable="false">`
}
markdown.renderer.rules.fence = (tokens, index) => `<pre><code>${escape(tokens[index]!.content)}</code></pre>\n`
markdown.renderer.rules.table_open = () => '<div class="formatted-content-scroll"><table>\n'
markdown.renderer.rules.table_close = () => '</table></div>\n'
markdown.use(tex, {
  delimiters: 'all', mathFence: true,
  render(source: string, displayMode: boolean, env: ContentMarkup) {
    let html: string
    try {
      // A fresh macro environment prevents a formula from altering other output.
      html = katex.renderToString(source, { output: 'mathml', displayMode, trust: false, throwOnError: true, strict: 'ignore' })
    } catch (error) {
      if (!(error instanceof katex.ParseError)) throw error
      env.invalidMath?.(source, error.rawMessage)
      html = `<code class="formatted-content-math-error">${escape(source)}</code>`
    }
    return displayMode ? `<div class="formatted-content-scroll formatted-content-equation">${html}</div>\n` : html
  },
})

markdown.block.ruler.before('blockquote', 'cited_equation', (state, start, end, silent) => {
  if (!state.env.sources) return false
  const offset = state.bMarks[start]! + state.tShift[start]!
  const opening = state.src.slice(offset, offset + 2)
  if (opening !== '$$' && opening !== '\\[') return false
  const closing = opening === '$$' ? '$$' : '\\]'
  for (let line = start; line < end; line++) {
    const from = line === start ? offset + 2 : state.bMarks[line]!
    const value = state.src.slice(from, state.eMarks[line])
    const index = value.indexOf(closing)
    if (index < 0) continue
    const citations = value.slice(index + 2).trim()
    if (!/^(?:\[\[S\d+\.\d+\]\]\s*)+$/.test(citations)) return false
    if (silent) return true
    const formula = state.push('math_block', 'math', 0)
    formula.content = state.src.slice(offset + 2, from + index).trim()
    formula.map = [start, line + 1]
    const references = state.push('inline', '', 0)
    references.content = citations
    references.children = []
    state.line = line + 1
    return true
  }
  return false
}, { alt: ['paragraph', 'reference', 'blockquote', 'list'] })

markdown.inline.ruler.before('escape', 'embedded_equation', (state, silent) => {
  const opening = state.src.slice(state.pos, state.pos + 2)
  if (opening !== '$$' && opening !== '\\[') return false
  const end = state.src.indexOf(opening === '$$' ? '$$' : '\\]', state.pos + 2)
  if (end < 0 || end + 2 > state.posMax) return false
  const formula = state.src.slice(state.pos + 2, end).trim()
  if (!formula) return false
  if (!silent) state.push('math_inline', 'math', 0).content = formula
  state.pos = end + 2
  return true
})

export function explanationMarkdown(source: string, streaming = false) {
  const wrapper = /^(`{3,}|~{3,})[ \t]*(?:markdown|md)[ \t]*\r?\n([\s\S]*)\r?\n\1$/i.exec(source.trim())
  if (wrapper) return wrapper[2]!
  return streaming ? source.replace(/^\s*(?:`{3,}|~{3,})[ \t]*(?:markdown|md)[ \t]*\r?\n/i, '') : source
}

export function renderExplanationMarkup(source: string, env: ContentMarkup = {}, streaming = false) {
  const tokens = markdown.parse(explanationMarkdown(source, streaming), env)
  for (const token of tokens) {
    if (token.type !== 'fence' || !/^(math|tex|latex)$/i.test(token.info.trim())) continue
    token.info = 'math'
    const formula = token.content.trim()
    if ((formula.startsWith('$$') && formula.endsWith('$$')) || (formula.startsWith('\\[') && formula.endsWith('\\]'))) token.content = formula.slice(2, -2)
  }
  return markdown.renderer.render(tokens, markdown.options, env)
}

// Parse citations as inline tokens so Markdown and code never split them.
markdown.inline.ruler.before('link', 'note_source', (state, silent) => {
  if (!state.env.noteImages || state.src[state.pos] !== '[') return false
  const match = /^\[([^\[\]\n]+)\]\((note-source:[^\s)]+)\)/.exec(state.src.slice(state.pos, state.posMax))
  if (!match || !noteLocation(match[2]!)) return false
  if (!silent) {
    const token = state.push('note_source', '', 0)
    token.content = match[1]!
    token.attrSet('data-note-source', match[2]!)
  }
  state.pos += match[0].length
  return true
})
markdown.renderer.rules.note_source = (tokens, index) => {
  const token = tokens[index]!, title = escape(token.content)
  return `<button type="button" data-note-source="${escape(token.attrGet('data-note-source')!)}">${title}</button>`
}
markdown.inline.ruler.before('link', 'learning_source', (state, silent) => {
  if (!state.env.sources || state.src.charCodeAt(state.pos) !== 0x5b) return false
  const match = /^\[\[(S\d+\.\d+)\]\]/.exec(state.src.slice(state.pos, state.posMax))
  if (!match) return false
  if (!silent) state.push('learning_source', '', 0).content = match[1]!
  state.pos += match[0].length
  return true
})
markdown.core.ruler.push('unique_material_sources', state => {
  const { sources } = state.env as ContentMarkup
  if (!sources?.some(source => source.resource_id)) return
  const resources = new Map(sources.map(source => [source.key, source.resource_id]))
  for (const token of state.tokens) {
    if (token.type !== 'inline' || !token.children) continue
    const seen = new Set<string>()
    token.children = token.children.filter(child => {
      if (child.type !== 'learning_source') return true
      const resource = resources.get(child.content)
      if (!resource) return true
      if (seen.has(resource)) return false
      seen.add(resource)
      return true
    })
  }
})
markdown.renderer.rules.learning_source = (tokens, index, _options, env: ContentMarkup) => {
  if (env.annotationText) return '<button></button>'
  const key = tokens[index]!.content, source = env.sources?.find(item => item.key === key)
  if (!source) return '<span class="missing-source">［来源不可用］</span>'
  const location = source.location ?? (source.page ? `第 ${source.page} 页` : '')
  const label = location ? `${source.label} · ${location}` : source.label
  if (env.staticSources) return `<cite>${escape(label)}</cite>`
  const content = `<span class="citation-name">${escape(source.label)}</span>` + (location ? `<span class="citation-location"> · ${escape(location)}</span>` : '')
  const marker = source.citationNumber ? ` data-citation-number="${escape(String(source.citationNumber))}" aria-label="${escape(label)}"` : ''
  return `<button type="button" class="conversation-source"${marker} data-learning-source="${escape(key)}">${content}</button>`
}

export type ContentHeading = { key: string; title: string; depth: number; line: number; before?: number; start?: number; end?: number }
export type MarkdownFragment = { id: string; kind: 'paragraph' | 'list-item'; start: number; end: number; line: number }
export const structuredTitleKey = 'block-title'
export const studySectionKey = (blockId: string, heading: string) => JSON.stringify([blockId, heading])

export function parseContentMarkup(source: string, env: ContentMarkup = {}) {
  const tokens = markdown.parse(source, env)
  const last = tokens.at(-1)?.type
  const attachedSources = last === 'paragraph_close' || last === 'math_block' ? env.trailingSourceKeys : undefined
  const lines = [0, ...Array.from(source.matchAll(/\r\n?|\n/g), match => match.index + match[0].length)]
  const occurrences = new Map<string, number>()
  const fragments = new Map<(typeof tokens)[number], MarkdownFragment>()
  for (const token of tokens) {
    if (!token.map || !(token.type === 'paragraph_open' && token.level === 0 || token.type === 'list_item_open' && token.level === 1)) continue
    const [from, to] = token.map, start = lines[from]!, following = lines[to] ?? source.length
    const end = start + source.slice(start, following).trimEnd().length
    if (end <= start) continue
    const kind = token.type === 'paragraph_open' ? 'paragraph' : 'list-item'
    fragments.set(token, { id: `${kind}:${from + 1}`, kind, start, end, line: from + 1 })
  }
  const entries = tokens.flatMap((token, i) => {
    if (token.type !== 'heading_open' || !token.map) return []
    const depth = Number(token.tag[1]), inside = tokens[i + 1]!
    const keyTitle = (markdown.renderer.renderInlineAsText(inside.children ?? [], markdown.options, env) || inside.content).trim()
    const title = inside.children?.some(child => child.type === 'math_inline') ? inside.content.trim() : keyTitle
    const identity = JSON.stringify([depth, keyTitle]), occurrence = (occurrences.get(identity) ?? 0) + 1
    occurrences.set(identity, occurrence)
    return [{ token, heading: { key: JSON.stringify([depth, keyTitle, occurrence]), title, depth, line: token.map[0] + 1 } as ContentHeading }]
  })
  const parents: typeof entries = []
  for (const { token, heading } of entries) {
    if (token.level !== 0) continue
    while (parents.length && parents.at(-1)!.heading.depth >= heading.depth) parents.pop()!.heading.end = lines[token.map![0]]!
    heading.before = lines[token.map![0]]!
    heading.start = lines[token.map![1]] ?? source.length
    heading.end = source.length
    parents.push({ token, heading })
  }
  const outside = (id: string) => {
    const start = tokens.findIndex(token => fragments.get(token)?.id === id)
    if (start < 0) return
    const open = tokens[start]!, end = tokens.findIndex((token, index) => index > start && token.level === open.level && token.nesting === -1 && token.tag === open.tag)
    if (end < 0) return
    // Source coordinates can shift. Inline links, lists and other parsed data cannot.
    return JSON.stringify([...tokens.slice(0, start), ...tokens.slice(end + 1)], (key, value: unknown) => key === 'map' ? undefined : value)
  }
  return { headings: entries.map(({ heading }) => heading), fragments: [...fragments.values()], attachedSources, outside, render(headingOffset = false, anchor?: (heading: ContentHeading) => string, markFragments = false) {
    const indexed = anchor ? new Map(entries.map(({ token, heading }) => [token, heading])) : undefined
    const shift = headingOffset && entries.some(({ heading }) => heading.depth === 1)
    const projected = indexed || shift || markFragments ? tokens.map(token => {
      const fragment = markFragments ? fragments.get(token) : undefined
      const shifting = shift && (token.type === 'heading_open' || token.type === 'heading_close')
      if (!indexed?.has(token) && !shifting && !fragment) return token
      const next = Object.assign(Object.create(Object.getPrototypeOf(token)) as typeof token, token)
      if (shifting) next.tag = `h${Math.min(6, Number(token.tag[1]) + 1)}`
      const heading = indexed?.get(token)
      next.attrs = [...(token.attrs ?? [])]
      if (heading && anchor) { next.attrSet('id', anchor(heading)); next.attrSet('tabindex', '-1'); next.attrSet('data-learning-section', heading.key) }
      if (fragment) next.attrSet('data-learning-edit-fragment', fragment.id)
      return next
    }) : tokens
    const html = markdown.renderer.render(projected, markdown.options, env)
    if (!markFragments || !attachedSources?.length) return html
    return html + markdown.renderInline(attachedSources.map(key => `[[${key}]]`).join(''), env)
  } }
}

export function renderContentMarkup(source: string, env: ContentMarkup = {}, headingOffset = false): string {
  return headingOffset ? parseContentMarkup(source, env).render(true) : markdown.render(source, env)
}

export function renderCitedMarkup(source: string, from: number, to: number) {
  const tokens = markdown.parse(source, {})
  const start = source.slice(0, from).split(/\r\n?|\n/).length - 1
  const end = start + source.slice(from, to).trimEnd().split(/\r\n?|\n/).length
  let located = false
  for (const [index, token] of tokens.entries()) {
    if (!token.map || token.map[0] >= end || token.map[1] <= start) continue
    if (token.type === 'fence' || token.type === 'code_block') {
      const first = token.map[0] + Number(token.type === 'fence')
      const marked = token.content.split('\n').map((line, offset) => {
        if (first + offset < start || first + offset >= end || !line) return escape(line)
        located = true
        return `<mark data-citation-target>${escape(line)}</mark>`
      })
      token.type = 'html_block'
      token.content = `<pre><code>${marked.join('\n')}</code></pre>`
    } else if (token.type === 'math_block') {
      const markup = markdown.renderer.render([token], markdown.options, {})
      token.type = 'html_block'
      token.content = `<div data-citation-target>${markup}</div>`
      located = true
    } else if (token.type === 'paragraph_open' && !token.hidden && token.map[1] - token.map[0] > 1) {
      const inline = tokens[index + 1]
      if (inline?.type !== 'inline' || !inline.children) continue
      let line = token.map[0]
      for (const child of inline.children) {
        if (child.type === 'softbreak' || child.type === 'hardbreak') { line++; continue }
        if (line < start || line >= end || child.nesting || !child.content) continue
        const markup = markdown.renderer.renderInline([child], markdown.options, {})
        child.type = 'html_inline'
        child.content = `<mark data-citation-target>${markup}</mark>`
        located = true
      }
    } else if ((['heading_open', 'tr_open', 'paragraph_open'].includes(token.type) && !token.hidden) || (token.type === 'list_item_open' && tokens[index + 1]?.hidden)) {
      token.attrSet('data-citation-target', '')
      located = true
    }
  }
  return located ? markdown.renderer.render(tokens, markdown.options, {}) : undefined
}

export function citationMarkup(before: string, excerpt: string, after: string) {
  const source = before + excerpt + after
  const lines = [0, ...Array.from(source.matchAll(/\r\n?|\n/g), match => match.index + match[0].length)]
  const from = before.length, to = from + excerpt.length
  let start = source.lastIndexOf('\n', from - 1) + 1
  let end = excerpt.endsWith('\n') ? to : source.indexOf('\n', to)
  if (end < 0) end = source.length
  for (const token of markdown.parse(source, {})) {
    if (!token.map || !['math_block', 'table_open', 'fence', 'code_block'].includes(token.type)) continue
    const first = lines[token.map[0]]!, last = lines[token.map[1]] ?? source.length
    if (first >= to || last <= from) continue
    start = Math.min(start, first)
    end = Math.max(end, last)
  }
  return source.slice(start, end).trimEnd()
}

export function renderInlineContentMarkup(source: string, env: ContentMarkup = {}): string {
  return markdown.renderInline(source, env)
}

export function renderLearningTable({ label, columns, rows }: LearningTable) {
  const inline = (text: string) => /[$\\`*_~\[\n]/.test(text) ? `<span class="learning-inline">${renderInlineContentMarkup(text)}</span>` : escape(text)
  const headers = columns.map(cell => `<th scope="col">${inline(cell)}</th>`).join('')
  const body = rows.map(row => `<tr>${row.map(cell => `<td>${inline(cell)}</td>`).join('')}</tr>`).join('')
  return `<table><caption>${inline(label)}</caption><thead><tr>${headers}</tr></thead><tbody>${body}</tbody></table>`
}

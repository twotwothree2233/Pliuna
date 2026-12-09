import { tex } from '@mdit/plugin-tex'
import katex from 'katex'
import MarkdownIt from 'markdown-it'

type SourceLabel = { key: string; label: string; page?: number }
export type ContentMarkup = {
  sources?: readonly SourceLabel[]
  staticSources?: boolean
  invalidMath?(formula: string, reason: string): never
}

const markdown = new MarkdownIt({ html: false, linkify: false, breaks: true })
const escape = markdown.utils.escapeHtml

// Model text can provide formatting, not executable HTML or network resources.
markdown.renderer.rules.link_open = () => ''
markdown.renderer.rules.link_close = () => ''
markdown.renderer.rules.image = (tokens, index, options, env, renderer) =>
  escape(renderer.renderInlineAsText(tokens[index]!.children ?? [], options, env))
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

// Parse citations as inline tokens so Markdown and code never split them.
markdown.inline.ruler.before('link', 'learning_source', (state, silent) => {
  if (!state.env.sources || state.src.charCodeAt(state.pos) !== 0x5b) return false
  const match = /^\[\[(S\d+\.\d+)\]\]/.exec(state.src.slice(state.pos, state.posMax))
  if (!match) return false
  if (!silent) state.push('learning_source', '', 0).content = match[1]!
  state.pos += match[0].length
  return true
})
markdown.renderer.rules.learning_source = (tokens, index, _options, env: ContentMarkup) => {
  const key = tokens[index]!.content, source = env.sources?.find(item => item.key === key)
  if (!source) return '［来源不可用］'
  const label = source.page ? `${source.label} · 第 ${source.page} 页` : source.label
  if (env.staticSources) return `<cite>${escape(label)}</cite>`
  return `<button type="button" class="conversation-source" data-learning-source="${escape(key)}">${escape(label)}</button>`
}

export type ContentHeading = { key: string; title: string; depth: number; line: number; before?: number; start?: number; end?: number }
export const structuredTitleKey = 'block-title'

export function parseContentMarkup(source: string, env: ContentMarkup = {}) {
  const tokens = markdown.parse(source, env)
  const lines = [0, ...Array.from(source.matchAll(/\r\n?|\n/g), match => match.index + match[0].length)]
  const occurrences = new Map<string, number>()
  const entries = tokens.flatMap((token, i) => {
    if (token.type !== 'heading_open' || !token.map) return []
    const depth = Number(token.tag[1]), inside = tokens[i + 1]!
    const title = (markdown.renderer.renderInlineAsText(inside.children ?? [], markdown.options, env) || inside.content).trim()
    const identity = JSON.stringify([depth, title]), occurrence = (occurrences.get(identity) ?? 0) + 1
    occurrences.set(identity, occurrence)
    return [{ token, heading: { key: JSON.stringify([depth, title, occurrence]), title, depth, line: token.map[0] + 1 } as ContentHeading }]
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
  return { headings: entries.map(({ heading }) => heading), render(headingOffset = false, anchor?: (heading: ContentHeading) => string) {
    const indexed = anchor ? new Map(entries.map(({ token, heading }) => [token, heading])) : undefined
    const shift = headingOffset && entries.some(({ heading }) => heading.depth === 1)
    const projected = indexed || shift ? tokens.map(token => {
      if (!indexed?.has(token) && !(shift && (token.type === 'heading_open' || token.type === 'heading_close'))) return token
      const next = Object.assign(Object.create(Object.getPrototypeOf(token)) as typeof token, token)
      if (shift) next.tag = `h${Math.min(6, Number(token.tag[1]) + 1)}`
      const heading = indexed?.get(token)
      if (heading && anchor) { next.attrs = [...(token.attrs ?? [])]; next.attrSet('id', anchor(heading)); next.attrSet('tabindex', '-1'); next.attrSet('data-learning-section', heading.key) }
      return next
    }) : tokens
    return markdown.renderer.render(projected, markdown.options, env)
  } }
}

export function renderContentMarkup(source: string, env: ContentMarkup = {}, headingOffset = false): string {
  return headingOffset ? parseContentMarkup(source, env).render(true) : markdown.render(source, env)
}

export function renderInlineContentMarkup(source: string, env: ContentMarkup = {}): string {
  return markdown.renderInline(source, env)
}

export function plainContentPreview(source: string): string {
  const env = {}
  return markdown.parse(source, env).filter(token => token.type === 'inline')
    .map(token => markdown.renderer.renderInlineAsText(token.children ?? [], markdown.options, env))
    .join(' ').replace(/\s+/g, ' ').trim()
}

export function learningMarkdownSections(source: string): string[] {
  const env: { references?: object } = {}, lines = source.split(/\r?\n/)
  const headings = markdown.parse(source, env).flatMap(token => token.type === 'heading_open' && token.level === 0 && token.map ? [{ depth: Number(token.tag[1]), start: token.map[0] }] : [])
  // Markdown reference definitions apply to the whole source.
  if (env.references || headings.length < 2) return [source]
  const depth = [...new Set(headings.map(heading => heading.depth))].sort().find(value => headings.filter(heading => heading.depth === value).length > 1)
  if (!depth) return [source]
  const starts = headings.filter(heading => heading.depth === depth).map(heading => heading.start)
  return [0, ...starts.slice(1)].map((start, index) => lines.slice(start, starts[index + 1]).join('\n').trim()).filter(Boolean)
}

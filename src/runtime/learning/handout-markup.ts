import { renderContentMarkup } from '../../shared/formatted-content'

export const learningMarkdown = 'Use Markdown: $...$ inline, $$...$$ on separate lines.'

/** Older callers sometimes sent a whole section as one "paragraph". */
export function handoutMarkup(body: string | undefined, paragraphs: readonly string[], invalidMath: (field: string, source: string, reason: string) => never): string {
  const documents = body === undefined ? paragraphs.map((value, index) => {
    const section = /^\s*【([^】\r\n]+)】[ \t]*\r?\n(?=\s*\S)/u.exec(value)
    return { field: `paragraphs/${index}`, source: section ? `## ${section[1]}\n\n${value.slice(section[0].length)}` : value }
  }) : [{ field: 'body_markdown', source: body }]
  return documents.map(({ field, source }) => renderContentMarkup(source, {
    invalidMath: (formula, reason) => invalidMath(field, formula, reason),
  }, true)).join('')
}

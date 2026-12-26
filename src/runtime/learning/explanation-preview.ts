import { explanationMarkdown } from '../../shared/formatted-content'

function partialArguments(source: string) {
  const closing: string[] = []
  let quoted = false, key = false, endValue = 0
  for (let offset = 0; offset < source.length; offset++) {
    const char = source[offset]!
    if (quoted && char === '\\') {
      const end = offset + (source[offset + 1] === 'u' ? 6 : 2)
      if (end > source.length) { source = source.slice(0, offset); break }
      offset = end - 1
    } else if (char === '"') {
      quoted = !quoted
      if (!quoted && !key) endValue = offset + 1
    } else if (!quoted) {
      if (char === '{' || char === '[') {
        closing.push(char === '{' ? '}' : ']')
        key = char === '{'
        endValue = offset + 1
      } else if (char === '}' || char === ']') {
        if (closing.pop() !== char) return
        endValue = offset + 1
      } else if (char === ':') key = false
      else if (char === ',') key = closing.at(-1) === '}'
      else if (char >= '0' && char <= '9') endValue = offset + 1
    }
  }
  const prefix = quoted && !key ? source + '"' : source.slice(0, endValue)
  try { return JSON.parse(prefix + closing.reverse().join('')) }
  catch { return }
}

const string = (value: unknown) => typeof value === 'string' ? value.replace(/[\uD800-\uDBFF]$/, '') : ''
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const field = (value: unknown, name: string) => value && typeof value === 'object' ? string((value as Record<string, unknown>)[name]) : ''

function visibleBlock(block: Record<string, unknown> | null) {
  if (!block) return ''
  if (block.kind === 'markdown' || !block.kind) return explanationMarkdown(string(block.text), true)
  const parts = [string(block.label), string(block.fallback)]
  if (block.kind === 'table') {
    const columns = list(block.columns)
    if (columns.length) {
      const row = (values: unknown[]) => '| ' + values.map(value => string(value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')).join(' | ') + ' |'
      parts.push([row(columns), row(columns.map(() => '---')), ...list(block.rows).filter(Array.isArray).map(row)].join('\n'))
    }
  } else if (block.kind === 'steps') {
    parts.push(list(block.steps).map((step, index) => `${index + 1}. ${string(step)}`).join('\n'))
  } else if (block.kind === 'frames') {
    parts.push(...list(block.frames).map(frame => [field(frame, 'label'), field(frame, 'description')].filter(Boolean).join('：')))
  } else if (block.kind === 'exercise' || block.kind === 'prediction') {
    parts.push(string(block.question), list(block.choices).map(choice => `- ${string(choice) || field(choice, 'label')}`).join('\n'))
  } else if (block.kind === 'groups') {
    parts.push(string(block.conditioning), ...[block.inside, block.outside].map(group => list(group).map(item => field(item, 'label')).filter(Boolean).join('、')))
  } else if (block.kind === 'audio' || block.kind === 'image') parts.push(string(block.caption))
  return parts.filter(Boolean).join('\n\n')
}

export class ExplanationPreview {
  private pending?: string
  private text?: string

  updateText(text: string) {
    this.pending = undefined
    this.text = string(text)
  }

  updateBlocks(args: string) {
    this.pending = args
  }

  read() {
    if (!this.pending) return this.text
    const input = partialArguments(this.pending)
    this.pending = undefined
    if (Array.isArray(input?.blocks)) {
      const visible = input.blocks.map(visibleBlock).filter(Boolean)
      if (visible.length) this.text = visible.join('\n\n')
    }
    return this.text
  }
}

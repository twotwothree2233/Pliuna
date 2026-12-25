import { parseContentMarkup } from './formatted-content'
import type { LearningFragment } from './learning-presentation'

export function noteSections(fragment: LearningFragment) {
  return fragment.blocks.flatMap(block => {
    const headings = block.kind === 'markdown' ? parseContentMarkup(block.fallback).headings : []
    const entries = headings.filter(heading => heading.before !== undefined)
    const sections = entries.map((heading, index) => ({
      block_id: block.id, section_key: heading.key as string | undefined, title: heading.title,
      text: block.fallback.slice(heading.before, entries[index + 1]?.before),
      end: heading.end ?? block.fallback.length, start: heading.before!
    }))
    const intro = block.fallback.slice(0, entries[0]?.before)
    if (intro.trim() || !sections.length) sections.unshift({ block_id: block.id, section_key: undefined,
      title: block.title || intro.trim().split('\n', 1)[0]!, text: intro, start: 0, end: intro.length })
    return sections
  })
}

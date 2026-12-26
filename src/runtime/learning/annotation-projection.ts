import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'
import { projectText, type Projection } from '../../shared/annotations'
import { renderContentMarkup, renderLearningTable } from '../../shared/formatted-content'
import type { LearningFragment } from '../../shared/learning-presentation'

export function annotationProjection(fragment: LearningFragment): Projection {
  const roots = fragment.blocks.flatMap(block => {
    const html = block.table ? renderLearningTable(block.table) : block.kind === 'markdown' ? renderContentMarkup(block.fallback, { sources: [], annotationText: true }) : undefined
    return html ? [{ id: block.id, root: parseFragment(html) }] : []
  })
  const { blocks, text } = projectText<DefaultTreeAdapterMap['node']>(fragment, roots, node => ({ tag: node.nodeName,
    text: 'value' in node ? node.value : undefined, children: 'childNodes' in node ? node.childNodes : undefined }))
  return { document_id: fragment.document_id, version: fragment.version, blocks, text }
}

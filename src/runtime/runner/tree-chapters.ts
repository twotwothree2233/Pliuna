import type { ChapterRegion, ContentTree } from '../../shared/contracts.generated'
import { contentNode } from './content-tree'

/** Compatibility projection; the tree remains the authoritative update index. */
export function treeChapters(tree: ContentTree, previous: readonly ChapterRegion[] = []): ChapterRegion[] {
  const root = contentNode(tree, tree.root_id)
  const ids = root.children.length ? root.children : [root.node_id]
  return ids.map(id => {
    const node = contentNode(tree, id)
    const old = previous.find(chapter => chapter.region_id === id)
    return {
      region_id: id, revision: node.revision, title: node.title || old?.title || '内容',
      title_selector: node.selector || ':scope', body_selector: node.selector || ':scope',
      dependencies: old?.dependencies ?? [],
      ownership: old?.ownership ?? { form_ids: [], behavior_ids: [], reference_ids: [], export_ids: [], css_selectors: [] }
    }
  })
}

import type { contentBlocks } from './content-index'
import type { BlockMetadata, ContentAdapter, ContentInlineContext, ContentInsertionReceipt, ContentLanding, ContentMoveReceipt, ContentPositionContext,
  ContentPositionNode, ContentPositionSide, ContentSnapshot } from './structured-content'

type Graph = ReturnType<typeof contentBlocks>
type Visible = (block: BlockMetadata) => boolean
export const positionLabel = (value: string) => value.slice(0, 90)
export const unavailableSide = { kind: 'unavailable' } as const

const node = (block: BlockMetadata): ContentPositionNode => ({ blockId: block.id, kind: positionLabel(block.kind),
  label: positionLabel(block.title ?? block.locator ?? block.kind), ...(block.locator === undefined ? {} : { locator: positionLabel(block.locator) }) })

export function gapContext(graph: Graph, gap: { parentId: string; before: string | null; after: string | null }, visible: Visible): ContentPositionContext {
  const project = (id: string | null, edge: 'start' | 'end'): ContentPositionSide => {
    if (id === null) return { kind: edge }
    const block = graph.byId.get(id)
    return block && visible(block) ? { kind: 'content', node: node(block) } : unavailableSide
  }
  const container = graph.byId.get(gap.parentId)
  return container && visible(container) ? { kind: 'between-blocks', container: node(container), previous: project(gap.before, 'start'), next: project(gap.after, 'end') }
    : { kind: 'between-blocks', container: null, previous: unavailableSide, next: unavailableSide }
}

export function inlineContext(block: BlockMetadata, detail: ContentInlineContext | undefined, visible: Visible): ContentPositionContext {
  const container = visible(block) ? node(block) : null
  const side = (location: ContentInlineContext['previous'] | ContentInlineContext['next']): ContentPositionSide =>
    typeof location === 'string' ? { kind: location } : { kind: 'content', node: container!, location }
  return { kind: 'within-block', container, previous: container && detail ? side(detail.previous) : unavailableSide,
    next: container && detail ? side(detail.next) : unavailableSide, ...(container && detail?.boundary ? { boundary: detail.boundary } : {}) }
}

export function insertionReceipt(snapshot: ContentSnapshot, graph: Graph, adapter: ContentAdapter | undefined, edit: number,
  landings: readonly ContentLanding[], withinBlock: boolean, visible: Visible): ContentInsertionReceipt {
  const unavailable = { edit, state: 'unavailable' } as const
  if (!landings.length) return unavailable
  const blocks = landings.map(landing => graph.byId.get(landing.blockId))
  if (blocks.some(block => !block || !visible(block))) return unavailable
  const inserted = blocks as BlockMetadata[], first = inserted[0]!
  if (withinBlock) {
    const range = landings[0]!.range
    if (inserted.length !== 1 || !range || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end <= range.start) return unavailable
    const detail = adapter?.landingContext?.(snapshot, first, range)
    return detail ? { edit, state: 'available', inserted: [node(first)], range, context: inlineContext(first, detail, visible) } : unavailable
  }
  const landed = blockLanding(graph, inserted, first, visible)
  return landed ? { edit, state: 'available', inserted: landed.nodes, context: landed.context } : unavailable
}

function blockLanding(graph: Graph, blocks: readonly BlockMetadata[], first: BlockMetadata, visible: Visible) {
  const parentId = first.parentId, siblings = parentId && graph.children.get(parentId)
  if (!parentId || !siblings) return
  const ids = new Set(blocks.map(block => block.id)), start = siblings.findIndex(block => ids.has(block.id))
  const ordered = siblings.slice(start, start + ids.size)
  if (ids.size !== blocks.length || start < 0 || ordered.length !== ids.size || !ordered.every(block => ids.has(block.id))) return
  const context = gapContext(graph, { parentId, before: siblings[start - 1]?.id ?? null, after: siblings[start + ordered.length]?.id ?? null }, visible)
  return { nodes: ordered.map(node), context }
}

export function moveReceipt(graph: Graph | null, edit: number, blockId: string, landings: readonly ContentLanding[], visible: Visible): ContentMoveReceipt {
  const block = graph?.byId.get(blockId)
  const landed = graph && block && visible(block) && landings.some(landing => landing.edit === edit && landing.blockId === blockId)
    ? blockLanding(graph, [block], block, visible) : undefined
  return landed ? { edit, state: 'available', moved: landed.nodes[0]!, context: landed.context } : { edit, state: 'unavailable' }
}

import { isDeepStrictEqual } from 'node:util'
import { ContractError } from '../../shared/validation'
import { contentBlocks } from './content-index'
import type { ReadEvidence } from './content-service'
import type { BlockMetadata, ContentEdit, ContentSnapshot, Placement } from './structured-content'

type Gap = Readonly<{ parentId: string; before: string | null; after: string | null }>
export type ContentDependencies = Readonly<{ reads: readonly BlockMetadata[]; targets: readonly string[]; gaps: readonly { placement: Placement; gap: Gap }[];
  subtrees?: readonly { id: string; nodes: readonly string[] }[] }>
export class ContentConflict extends ContractError {
  constructor(readonly locations: string[]) { super('CONTENT_EDIT_CONFLICT', 'Content changed at the indicated locations; read them again before editing') }
}
const required = (): never => { throw new ContractError('CONTENT_READ_REQUIRED', 'Read each affected block or insertion anchor completely before editing') }
const invalid = (): never => { throw new ContractError('CONTENT_EDIT_INVALID', 'The operation has an invalid target or position') }

function gapAt(graph: ReturnType<typeof contentBlocks>, placement: Placement): Gap | null {
  if (!graph.byId.has(placement.parentId)) return null
  const children = graph.children.get(placement.parentId) ?? []
  let index = placement.position === 'start' ? 0 : children.length
  if (placement.position === 'before' || placement.position === 'after') {
    index = children.findIndex(block => block.id === placement.anchorId)
    if (index < 0) return null
    if (placement.position === 'after') index++
  } else if (placement.anchorId !== undefined) return null
  return { parentId: placement.parentId, before: children[index - 1]?.id ?? null, after: children[index]?.id ?? null }
}

export function editDependencies(baseline: ContentSnapshot, edits: readonly ContentEdit[], reads: readonly ReadEvidence[]): ContentDependencies {
  const graph = contentBlocks(baseline), used = new Map<string, BlockMetadata>(), targets = new Set<string>(), gaps: ContentDependencies['gaps'][number][] = []
  for (const read of reads) {
    if (read.documentId !== baseline.documentId || read.version !== baseline.version) required()
    for (const block of graph.subtree(read.block.id)) used.set(block.id, block)
  }
  for (const edit of edits) {
    if (!baseline.operations.includes(edit.type)) invalid()
    if ('blockId' in edit) {
      if (!graph.byId.has(edit.blockId) || edit.blockId === baseline.rootId && edit.type !== 'replace') invalid()
      if (!used.has(edit.blockId)) required()
      if (targets.has(edit.blockId)) invalid()
      targets.add(edit.blockId)
    }
    if ('parentId' in edit) {
      const gap = gapAt(graph, edit) ?? invalid()
      const relevant = edit.anchorId ?? (edit.position === 'end' ? gap.before : gap.after)
      if (!used.has(edit.parentId) && (!relevant || !used.has(relevant))) required()
      if (edit.type === 'move' && graph.subtree(edit.blockId).some(block => block.id === edit.parentId || block.id === edit.anchorId)) invalid()
      gaps.push({ placement: edit, gap })
    }
  }
  for (const target of targets) if (graph.subtree(target).slice(1).some(block => targets.has(block.id))) invalid()
  const subtrees = [...new Set(reads.map(read => read.block.id))].map(id => ({ id, nodes: graph.subtree(id).map(block => block.id) }))
  return { reads: [...used.values()], targets: [...targets], gaps, subtrees }
}

export function checkDependencies(current: ContentSnapshot, dependencies: ContentDependencies): void {
  const graph = contentBlocks(current), conflicts = new Set<string>()
  for (const block of dependencies.reads) {
    const now = graph.byId.get(block.id)
    if (!now || now.revision !== block.revision || now.positionRevision !== block.positionRevision || now.parentId !== block.parentId) conflicts.add(block.id)
  }
  for (const { placement, gap } of dependencies.gaps) if (!isDeepStrictEqual(gap, gapAt(graph, placement))) conflicts.add(placement.anchorId ?? gap.parentId)
  for (const { id, nodes } of dependencies.subtrees ?? []) {
    if (!isDeepStrictEqual(nodes, graph.subtree(id).map(block => block.id))) conflicts.add(id)
  }
  if (conflicts.size) throw new ContentConflict([...conflicts])
}

export function dependenciesOverlap(snapshot: ContentSnapshot, a: ContentDependencies, b: ContentDependencies): boolean {
  const graph = contentBlocks(snapshot)
  const touches = (x: ContentDependencies, y: ContentDependencies) => {
    const observed = new Set(y.reads.map(block => block.id))
    for (const node of x.targets) {
      const affected = new Set([node, ...graph.subtree(node).map(block => block.id)])
      if ([...affected].some(id => observed.has(id))) return true
      if (y.gaps.some(({ gap }) => [gap.parentId, gap.before, gap.after].some(id => id && affected.has(id)))) return true
    }
    return x.gaps.some(({ gap }) => observed.has(gap.parentId) || y.gaps.some(other => isDeepStrictEqual(other.gap, gap)))
  }
  return touches(a, b) || touches(b, a)
}

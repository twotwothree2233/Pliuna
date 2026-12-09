import { isDeepStrictEqual } from 'node:util'
import { ContractError, structuredError } from '../../shared/validation'
import { diagnosticContext, issue } from '../../shared/input-diagnostic'
import { contentBlocks } from './content-index'
import type { ReadEvidence } from './content-service'
import type { BlockMetadata, ContentEdit, ContentSnapshot, Placement } from './structured-content'

type Gap = Readonly<{ parentId: string; before: string | null; after: string | null }>
export type ContentDependencies = Readonly<{ reads: readonly BlockMetadata[]; targets: readonly string[]; gaps: readonly { placement: Placement; gap: Gap }[];
  subtrees?: readonly { id: string; nodes: readonly string[] }[] }>
export class ContentConflict extends ContractError {
  constructor(readonly locations: string[], reasons: { location: string; reason: 'target' | 'position' | 'dependency' }[]) {
    const code = 'CONTENT_EDIT_CONFLICT'
    super(code, 'Content changed at the indicated locations; read them again before editing',
      'Use content_find for the current version and content_read for the affected blocks before choosing the next action.',
      structuredError(code, diagnosticContext('content_submit', 'operation_input', 'resubmit_tool_call'), reasons.map(({ location, reason }) =>
        issue(code, location.startsWith('edits/') ? `/${location}` : reason === 'dependency' ? '/readRefs' : '/edits', `Unchanged ${reason}`, `Recheck the ${reason} at ${location} against the current version.`))).diagnostic)
  }
}
const required = (snapshot: ContentSnapshot, index?: number, targets: readonly string[] = []): never => {
  const code = 'CONTENT_READ_REQUIRED'
  const choices = targets.map(blockId => `content_read(${JSON.stringify({ documentId: snapshot.documentId, version: snapshot.version, blockId })})`)
  throw structuredError(code, diagnosticContext('content_submit', 'operation_input', 'resubmit_tool_call'),
    [issue(code, '/readRefs', 'Complete reads at the submitted version', choices.length
      ? `For edit ${index}, complete one of these reads and include its readRef: ${choices.join(' or ')}. Follow nextCursor if present.`
      : 'Use content_read on the affected block or anchor at the submitted version and include its completed readRef.')])
}
const invalid = (path: string, fix: string): never => {
  const code = 'CONTENT_EDIT_INVALID'
  throw structuredError(code, diagnosticContext('content_submit', 'operation_input', 'resubmit_tool_call'), [issue(code, path, 'A valid edit at the supplied version', fix)])
}

export function gapAt(graph: ReturnType<typeof contentBlocks>, placement: Placement): Gap | null {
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

export function editDependencies(baseline: ContentSnapshot, edits: readonly ContentEdit[], reads: readonly ReadEvidence[], inferTargets = false,
  canRead: (id: string) => boolean = () => true): ContentDependencies {
  const graph = contentBlocks(baseline), used = new Map<string, BlockMetadata>(), targets = new Set<string>(), gaps: ContentDependencies['gaps'][number][] = []
  for (const read of reads) {
    if (read.documentId !== baseline.documentId || read.version !== baseline.version) required(baseline)
    for (const block of graph.subtree(read.block.id)) used.set(block.id, block)
  }
  for (const [index, edit] of edits.entries()) {
    const path = `/edits/${index}`
    if (!baseline.operations.includes(edit.type)) invalid(`${path}/type`, `Use a supported operation: ${baseline.operations.join(', ')}.`)
    if ('blockId' in edit) {
      if (!graph.byId.has(edit.blockId) || edit.blockId === baseline.rootId && edit.type !== 'replace') invalid(`${path}/blockId`, 'Use a valid target ID from content_find.')
      if (inferTargets && !('boundaryId' in edit)) for (const block of graph.subtree(edit.blockId)) used.set(block.id, block)
      if (!used.has(edit.blockId)) required(baseline, index, [edit.blockId].filter(canRead))
      if (targets.has(edit.blockId)) invalid(`${path}/blockId`, 'Combine changes to the same block into one edit.')
      targets.add(edit.blockId)
    }
    if ('parentId' in edit) {
      if (!graph.byId.has(edit.parentId)) invalid(`${path}/parentId`, 'Use the container ID from content_list or content_find.')
      const relative = edit.position === 'before' || edit.position === 'after'
      const gap = gapAt(graph, edit) ?? invalid(`${path}/anchorId`, relative ? 'Use an anchor block that is a direct child of parentId.' : 'Omit anchorId when inserting at start or end.')
      const relevant = edit.anchorId ?? (edit.position === 'end' ? gap.before : gap.after)
      if (inferTargets && relevant) used.set(relevant, graph.byId.get(relevant)!)
      if (!inferTargets && !used.has(edit.parentId) && (!relevant || !used.has(relevant))) required(baseline, index,
        (relevant ? [relevant, edit.parentId] : [edit.parentId]).filter(canRead))
      if (edit.type === 'move' && graph.subtree(edit.blockId).some(block => block.id === edit.parentId || block.id === edit.anchorId)) invalid(`${path}/parentId`, 'Choose a destination outside the block being moved.')
      gaps.push({ placement: edit, gap })
    }
  }
  for (const target of targets) if (graph.subtree(target).slice(1).some(block => targets.has(block.id))) invalid('/edits', 'Submit a single edit for an overlapping parent and child.')
  const subtrees = [...new Set([...reads.map(read => read.block.id), ...(inferTargets ? targets : [])])].map(id => ({ id, nodes: graph.subtree(id).map(block => block.id) }))
  return { reads: [...used.values()], targets: [...targets], gaps, subtrees }
}

export function checkDependencies(current: ContentSnapshot, dependencies: ContentDependencies): void {
  const graph = contentBlocks(current), conflicts = new Map<string, 'target' | 'position' | 'dependency'>()
  for (const block of dependencies.reads) {
    const now = graph.byId.get(block.id)
    if (!now || now.revision !== block.revision || now.positionRevision !== block.positionRevision || now.parentId !== block.parentId)
      conflicts.set(block.id, dependencies.targets.includes(block.id) ? 'target' : 'dependency')
  }
  for (const { placement, gap } of dependencies.gaps) if (!isDeepStrictEqual(gap, gapAt(graph, placement))) conflicts.set(placement.anchorId ?? gap.parentId, 'position')
  for (const { id, nodes } of dependencies.subtrees ?? []) {
    if (!isDeepStrictEqual(nodes, graph.subtree(id).map(block => block.id)) && !conflicts.has(id)) conflicts.set(id, dependencies.targets.includes(id) ? 'target' : 'dependency')
  }
  if (conflicts.size) throw new ContentConflict([...conflicts.keys()], [...conflicts].map(([location, reason]) => ({ location, reason })))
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

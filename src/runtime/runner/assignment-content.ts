import type Database from 'better-sqlite3'
import { capabilityValidator } from '../model/capability-input'
import { READ_BOUND_INPUT, routeWorkError } from './orchestration-tool'
import { isDeepStrictEqual } from 'node:util'
import type { Bundle, ChapterManifest, ContentNode, LogicalWork, ModelRequest } from '../../shared/contracts.generated'
import { ContractError } from '../../shared/validation'
import { issue } from '../../shared/input-diagnostic'
import { materialUnavailable, materialRemoved } from '../materials/removals'
import type { ContentInput } from './orchestration-plan'
import { ChapterState } from './chapter-state'
import { ContentTreeState, type ContentTreeSnapshot } from './content-tree-state'
import { ContentTreeQueries } from './content-tree-queries'
import { chapterInput } from './chapter-content'
import { modelToolRequest } from '../model/tool-input'
import { RepresentationPager } from '../model/representation'

export type MaterialInput = Extract<ContentInput, { kind: 'material' }>
export type PublishedInput = Extract<ContentInput, { kind: 'published' }>
type Material = { id: string; display_name: string; media_type: string; byte_length: number }
type PublishedView = { id: string; revision: number; bundle_resource_id: string }
export type PublishedSource = { resource: string; snapshot?: ContentTreeSnapshot; node?: ContentNode; manifest?: ChapterManifest; chapter?: ChapterManifest['chapters'][number] }
export type RequestScope = { task: string; request: string; through: number; materials: readonly string[]; history: readonly string[]; chapter?: { manifest: ChapterManifest; region_ids: string[] } }
type ReadRequest = Extract<ModelRequest, { type: 'read' }>

export function boundContentInputs(work: LogicalWork): ContentInput[] {
  return work.purpose === 'production' ? work.assignment?.inputs.filter(input => 'kind' in input) ?? [] : []
}

export class BoundContentError extends ContractError {
  constructor(readonly input: ContentInput, readonly reason: string, assignment?: string, detail?: { code: string; path: string }) {
    const fallback = input.kind === 'material' ? { code: 'MATERIAL_UNAVAILABLE', path: '/resource_id' } : { code: 'PUBLISHED_SNAPSHOT_UNAVAILABLE', path: '/view_revision' }
    const { code, path } = detail ?? fallback
    const discovery = routeWorkError('RUNNER_DEPENDENCY_INVALID', [issue(code, path, `A current authorized ${input.kind} reference`, `This reference is ${reason}. Query the ${input.kind} catalog and copy one equivalent authorized reference. If the input is essential and unavailable, request it from the user.`)])
    super(discovery.code, `${assignment ? `Assignment ${assignment}: ` : ''}${input.kind}: ${reason}`, undefined, discovery.diagnostic)
  }
}
const invalid = (input: ContentInput, reason: string, assignment?: string, code?: string, path = ''): never => { throw new BoundContentError(input, reason, assignment, code ? { code, path } : undefined) }

function branch(nodes: ContentNode[], root: ContentNode): unknown {
  const index = new Map(nodes.map(node => [node.node_id, node])), pending = [root], versions = []
  while (pending.length) {
    const node = pending.pop()!
    versions.push([node.node_id, node.revision, node.position_revision, node.children])
    for (const child of node.children) pending.push(index.get(child)!)
  }
  return versions
}

export class AssignmentContent {
  constructor(private readonly db: Database.Database) {}

  scope(task: string, request: string, attachments?: readonly string[]): RequestScope {
    const row = this.db.prepare('SELECT input_json FROM requests WHERE task_id=? AND id=?').get(task, request) as { input_json: string } | undefined
    if (!row) throw new ContractError('RUNNER_OWNERSHIP_INVALID', 'The original request is unavailable')
    const input = JSON.parse(row.input_json)
    return { task, request, through: input.conversation?.through_sequence ?? 0, materials: attachments ?? input.bound_materials?.map((item: Material) => item.id) ?? [], history: input.conversation?.resource_ids ?? [], chapter: input.chapter_query }
  }

  material(task: string, input: MaterialInput, assignment?: string): Material {
    const row = this.db.prepare('SELECT r.id,r.display_name,r.media_type,r.byte_length FROM resources r JOIN task_resources t ON t.resource_id=r.id WHERE t.task_id=? AND r.id=?').get(task, input.resource_id) as Material | undefined
    return row ?? invalid(input, 'source is no longer readable in this Task', assignment)
  }

  materials(scope: RequestScope): (Material & { import_id: string | null })[] {
    return this.db.prepare(`WITH imports AS (
      SELECT json_extract(payload_json,'$.resource_id') AS resource_id, MAX(COALESCE(json_extract(payload_json,'$.action_id'),id)) AS import_id
      FROM records WHERE task_id=@task AND kind='material.imported' AND sequence<=@through GROUP BY resource_id
    ) SELECT r.id,r.display_name,r.media_type,r.byte_length,i.import_id FROM task_resources t JOIN resources r ON r.id=t.resource_id
      LEFT JOIN imports i ON i.resource_id=r.id WHERE t.task_id=@task AND NOT ${materialRemoved('t.task_id', 't.resource_id')}
      AND (i.import_id IS NOT NULL OR r.id IN (SELECT value FROM json_each(@accepted))) ORDER BY r.id`).all({ task: scope.task, through: scope.through, accepted: JSON.stringify([...scope.materials, ...scope.history]) }) as (Material & { import_id: string | null })[]
  }

  views(task: string): PublishedView[] {
    return this.db.prepare('SELECT v.id,v.revision,v.bundle_resource_id FROM views v JOIN surfaces s ON s.id=v.surface_id WHERE s.task_id=? ORDER BY v.id').all(task) as PublishedView[]
  }

  private view(task: string, view: string): PublishedView | undefined {
    return this.db.prepare('SELECT v.id,v.revision,v.bundle_resource_id FROM views v JOIN surfaces s ON s.id=v.surface_id WHERE s.task_id=? AND v.id=?').get(task, view) as PublishedView | undefined
  }

  published(task: string, input: PublishedInput, assignment?: string): PublishedSource {
    const history = this.db.prepare('SELECT bundle_resource_id FROM view_history WHERE task_id=? AND view_id=? AND view_revision=?').get(task, input.view_id, input.view_revision) as { bundle_resource_id: string } | undefined
    if (!history) return invalid(input, 'unavailable in the current request', assignment)
    const resource = history.bundle_resource_id
    if (!this.db.prepare('SELECT 1 FROM task_resources WHERE task_id=? AND resource_id=?').get(task, resource)) return invalid(input, 'the published snapshot is no longer readable', assignment)
    if (input.tree_revision !== undefined) {
      const snapshot = new ContentTreeState(this.db).snapshot(task, input.view_id, input.tree_revision)
      const node = snapshot?.tree.nodes.find(node => node.node_id === input.node_id && (node.kind === 'document' || node.kind === 'section'))
      if (!snapshot || snapshot.view_revision !== input.view_revision || snapshot.bundle_resource_id !== resource) return invalid(input, 'not a tree version of this published View revision', assignment, 'PUBLISHED_VERSION_STALE', '/tree_revision')
      if (!node) return invalid(input, 'unavailable in this published tree', assignment, 'PUBLISHED_SNAPSHOT_UNAVAILABLE', '/node_id')
      if (node.revision !== input.revision) return invalid(input, 'not the published version of this node', assignment, 'PUBLISHED_VERSION_STALE', '/revision')
      return { resource, snapshot, node }
    }
    if (input.node_id === input.view_id) {
      if (input.revision === input.view_revision) return { resource }
      return invalid(input, 'not the published document version', assignment, 'PUBLISHED_VERSION_STALE', '/revision')
    }
    const manifestRow = this.db.prepare('SELECT payload_json FROM runner_chapter_manifests WHERE task_id=? AND view_id=? AND view_revision=? AND bundle_resource_id=? ORDER BY manifest_revision DESC LIMIT 1').get(task, input.view_id, input.view_revision, resource) as { payload_json: string } | undefined
    const manifest: ChapterManifest | undefined = manifestRow && JSON.parse(manifestRow.payload_json)
    const chapter = manifest?.chapters.find(chapter => chapter.region_id === input.node_id)
    if (!chapter || !manifest || manifest.content_tree) return invalid(input, 'unavailable in this published View', assignment, 'PUBLISHED_SNAPSHOT_UNAVAILABLE', '/node_id')
    if (chapter.revision !== input.revision) return invalid(input, 'not the published chapter version', assignment, 'PUBLISHED_VERSION_STALE', '/revision')
    return { resource, manifest, chapter }
  }

  checkNew(scope: RequestScope, input: ContentInput, assignment: string): void {
    if (input.kind === 'material') {
      const inScope = scope.materials.includes(input.resource_id) || scope.history.includes(input.resource_id) || this.db.prepare(`SELECT 1 FROM records WHERE task_id=? AND kind='material.imported' AND sequence<=?
        AND json_extract(payload_json,'$.resource_id')=?`).get(scope.task, scope.through, input.resource_id)
      if (!inScope) invalid(input, 'outside the original request material scope or unavailable', assignment, 'MATERIAL_OUT_OF_SCOPE', '/resource_id')
      this.material(scope.task, input, assignment)
      if (materialUnavailable(this.db, scope.task, input.resource_id)) invalid(input, 'removed from active materials', assignment, 'MATERIAL_REMOVED', '/resource_id')
      return
    }
    if (scope.chapter && (scope.chapter.manifest.view_id !== input.view_id || !scope.chapter.region_ids.includes(input.node_id))) invalid(input, 'outside the original request chapter scope', assignment, 'PUBLISHED_NODE_OUT_OF_SCOPE', scope.chapter.manifest.view_id !== input.view_id ? '/view_id' : '/node_id')
    const view = this.view(scope.task, input.view_id)
    if (!view) return invalid(input, 'unavailable in the current request', assignment, 'PUBLISHED_SNAPSHOT_UNAVAILABLE', '/view_id')
    if (view.revision !== input.view_revision) invalid(input, 'no longer the current published version', assignment, 'PUBLISHED_VERSION_STALE', '/view_revision')
    const source = this.published(scope.task, input, assignment)
    if (view.bundle_resource_id !== source.resource) invalid(input, 'no longer the current published version', assignment, 'PUBLISHED_VERSION_STALE', '/view_revision')
    if (source.chapter?.dependencies.some(dependency => !new ChapterState(this.db).dependencyCurrent(dependency))) invalid(input, 'affected by a changed published dependency', assignment, 'PUBLISHED_DEPENDENCY_CHANGED', '/node_id')
  }

  checkInstalled(task: string, input: ContentInput, assignment?: string): void {
    if (input.kind === 'material') { this.material(task, input, assignment); return }
    const source = this.published(task, input, assignment), view = this.view(task, input.view_id)
    if (!view) return invalid(input, 'the published View is no longer current', assignment)
    if (source.snapshot && source.node?.kind === 'section') {
      const snapshot = new ContentTreeState(this.db).snapshot(task, input.view_id), current = snapshot?.tree.nodes.find(node => node.node_id === input.node_id)
      if (!snapshot || snapshot.view_revision !== view.revision || snapshot.bundle_resource_id !== view.bundle_resource_id || !current || !isDeepStrictEqual(branch(source.snapshot.tree.nodes, source.node), branch(snapshot.tree.nodes, current))) invalid(input, 'the selected chapter changed', assignment)
    } else if (source.chapter) {
      const state = new ChapterState(this.db)
      if (!state.dependencyCurrent({ kind: 'chapter', task_id: task, view_id: input.view_id, region_id: input.node_id, revision: input.revision }) || source.chapter.dependencies.some(dependency => !state.dependencyCurrent(dependency))) invalid(input, 'the selected chapter or its dependency changed', assignment)
    } else if (view.revision !== input.view_revision || view.bundle_resource_id !== source.resource) invalid(input, 'the selected document changed', assignment)
  }
}

export const validateBoundInput = capabilityValidator<{ input_ref: string; cursor?: string }>(READ_BOUND_INPUT, 'INVALID_RUNNER_CONTRACT', {
  type: 'object', additionalProperties: false, required: ['input_ref'], properties: { input_ref: { type: 'string' }, cursor: { type: 'string', maxLength: 2048 } }
})

export class BoundContentReader {
  private readonly pager = new RepresentationPager()

  entries(content: AssignmentContent, work: LogicalWork, attempt: string) {
    return boundContentInputs(work).map((binding, index) => ({ input_ref: `${attempt}:${index}`, binding,
      ...(binding.kind === 'material' ? { display_name: content.material(work.task_id, binding).display_name } : {}) }))
  }

  async read(db: Database.Database, work: LogicalWork, attempt: string, raw: unknown, bundle: (resource: string) => Bundle, material: (request: ReadRequest, source: string) => unknown): Promise<unknown> {
    const args = validateBoundInput(raw)
    const content = new AssignmentContent(db), binding = boundContentInputs(work).find((_input, index) => `${attempt}:${index}` === args.input_ref)
    if (!binding) throw new ContractError('WORKER_CAPABILITY_DENIED', 'Input entry does not belong to this Worker attempt')
    content.checkInstalled(work.task_id, binding, work.work_id)
    const source = `bound:${args.input_ref}`, cursor = args.cursor ? { cursor: args.cursor } : {}
    if (binding.kind === 'material') return material(modelToolRequest('read', { kind: 'resource', id: binding.resource_id, max_chars: 4000, ...cursor }) as ReadRequest, source)
    const published = content.published(work.task_id, binding)
    if (published.snapshot) return new ContentTreeQueries(new ContentTreeState(db), () => [], bundle).readBound(published.snapshot, source,
      modelToolRequest('read', { kind: 'content_node', id: binding.node_id, max_chars: 4000, selection: { revision: binding.revision }, ...cursor }) as ReadRequest)
    const value = bundle(published.resource)
    const html = published.manifest && published.chapter ? chapterInput(value, published.manifest, [published.chapter.region_id]).chapters[0]!.html : value.html
    return this.pager.page({ html }, [work.task_id, source, binding], { max_chars: 4000, selection: {} }, args.cursor)
  }
}

import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import Ajv from 'ajv'
import type { LearningBlock, LearningFragment, LearningFragmentRef, LearningMaterialPage, LearningMediaResource, MaterialQuestion } from '../../shared/learning-presentation'
import type { SourceRef } from '../../shared/types'
import { ContractError, structuredError } from '../../shared/validation'
import { diagnosticContext, issue, schemaIssues, type InputIssue } from '../../shared/input-diagnostic'
import { parseContentMarkup } from '../../shared/formatted-content'
import { citationProjection } from '../../shared/learning-presentation'
import { ContentService } from '../harness/content-service'
import { confirmedMaterialVersionsSql, materialReleaseSql, materialVersionSql } from './material-publication'
import type { BlockMetadata, ContentAdapter, ContentInlineContext, ContentIntent, ContentLanding, ContentRange, ContentSnapshot } from '../harness/structured-content'

export const learningFragmentAdapter = 'learning-fragment'
const adapter = learningFragmentAdapter, root = 'fragment'
const text = { type: 'string', minLength: 1, maxLength: 20_000 }
const label = { type: 'string', minLength: 1, maxLength: 180 }
const small = (schema: object, minItems = 1, maxItems = 12) => ({ type: 'array', minItems, maxItems, items: schema })
const fields = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required })
const group = fields({ label, count: { type: 'integer', minimum: 0, maximum: 1_000_000 } })
const media = { label, fallback: text, material_key: { type: 'string', pattern: '^M(?:[1-9][0-9]*|:.+)$', maxLength: 200 }, caption: text }
const exerciseChoices = { ...small(label, 2, 8), uniqueItems: true }
const exercise = (choices: typeof exerciseChoices & { description?: string } = exerciseChoices) => fields({ kind: { const: 'exercise' }, label, question: text, choices,
  correct_choice: { type: 'integer', minimum: 0, maximum: 7, description: 'Private zero-based answer index. Supply only for a single-choice question with one certain answer.' },
  reveal: { enum: ['on_request', 'after_submit'] }, rubric: text, solution: text }, ['kind', 'label', 'question'])
const sourceKeys = { type: 'array', uniqueItems: true, items: { type: 'string', pattern: '^S[0-9]+\\.[1-9][0-9]*$' }, description: 'Source keys this block depends on.' }
const withSources = <T extends { properties: object }>(schema: T) => ({ ...schema, properties: { ...schema.properties, source_keys: sourceKeys } })
const exerciseBlock = exercise(), markdownBlock = fields({ kind: { const: 'markdown' }, text, expand_label: label }, ['kind', 'text'])
const pair = small({ type:'number', minimum:-1000, maximum:1000 },2,2)
export const learningBlockSchema = { oneOf: [
  markdownBlock,
  exerciseBlock,
  fields({ kind: { const: 'table' }, label, fallback: text, columns: small(label, 1, 8), rows: small(small(label, 1, 8), 1, 24) }),
  fields({ kind: { const: 'groups' }, label, fallback: text, conditioning: label, inside: small(group), outside: small(group, 0), favorable: { type: 'integer', minimum: 0 } }),
  ...(['image', 'audio'] as const).map(kind => fields({ kind: { const: kind }, ...media }, ['kind', 'label', 'fallback'])),
  fields({ kind: { const: 'frames' }, label, fallback: text, diagram: { const: 'pendulum' }, frames: small(fields({ label, description: text, position: { type: 'number', minimum: -1, maximum: 1 } }), 2) }, ['kind', 'label', 'fallback', 'frames']),
  fields({ kind: { const: 'prediction' }, label, fallback: text, choices: small(fields({ label, feedback: text }), 2, 6) }),
  fields({ kind:{ const:'steps' },label,fallback:text,steps:small(text,2,24) }),
  fields({ kind:{ const:'vector_transform' },label,fallback:text,matrix:small(pair,2,2),vector:pair,range:{type:'number',minimum:0.1,maximum:1000} }),
] }
export const learningPresentationSchema = { ...small(learningBlockSchema, 1, 24), description: 'Ordered learning blocks. Use a separate block for each explanation that can stand on its own; use Markdown expand_label for an optional long derivation. Every medium needs a useful text alternative. Use groups for a conditional count and signed normalized positions for frames. Use an exercise block for a question the learner should actually answer. Keep its rubric and solution in the private fields; never reproduce them in visible learning blocks before the learner may reveal them. Do not supply URLs, HTML or scripts.' }
// Authoring instructions for the formal workspace must not enlarge schemas
// used by the other learning tools on smaller model contexts.
const materialExerciseBlock = exercise({ ...exerciseChoices,
  description: 'Present only for a selection exercise. Omit when the learner is expected to fill in, type, calculate, or explain their own answer.' })
const materialBlocks = { oneOf: learningBlockSchema.oneOf.map((block, index) => withSources(index === 1 ? materialExerciseBlock : block)) }
export const materialPresentationSchema = { type: 'array', minItems: 1, description: learningPresentationSchema.description, items: materialBlocks }
export const compactLearningPresentationSchema = { ...learningPresentationSchema, items: { oneOf: [markdownBlock, materialExerciseBlock] },
  description: 'Ordered Markdown and interactive exercise blocks. Use an exercise for a submittable question. Omit choices for free text. Use only private fields for the rubric and solution.' }
export const learningBlockInput = { type: 'object', required: ['kind'], properties: { kind: { enum: ['markdown', 'exercise', 'table', 'groups', 'image', 'audio', 'frames', 'prediction','steps','vector_transform'] } } }
const validBlocks = new Ajv({ strict: false, allErrors: true }).compile<LearningBlock[]>(materialPresentationSchema)
const invalid = (code = 'LEARNING_FRAGMENT_INVALID'): never => { throw new ContractError(code, 'Use supported learning blocks and authorized material versions.') }
const changed = () => invalid('CONTENT_VERSION_UNAVAILABLE')
const denied = () => invalid('CONTENT_ACCESS_DENIED')
type Owner = { taskId: string; documentId: string; material?: true; valid(): void; readable?(block: BlockMetadata): boolean }
export type StoredLearningBlock = { body: LearningBlock; resource?: LearningMediaResource; sources?: SourceRef[] }
type Stored = StoredLearningBlock
const alternatives = (body: LearningBlock) => {
  if (body.kind === 'markdown') return body.text
  if (body.kind === 'steps') return `${body.fallback}\n\n${body.steps.map((step,index) => `${index+1}. ${step}`).join('\n')}`
  if (body.kind === 'vector_transform') return `${body.fallback}\n\nA = ${JSON.stringify(body.matrix)}，v = (${body.vector.join(', ')})`
  if (body.kind === 'exercise') return `${body.question}${body.choices ? `\n\n${body.choices.map(label => `- ${label}`).join('\n')}` : ''}`
  if (body.kind === 'groups') return `${body.fallback}\n\n${body.conditioning}：${body.inside.map(group => `${group.label} ${group.count}`).join('，')}。${body.outside.length ? `条件之外：${body.outside.map(group => `${group.label} ${group.count}`).join('，')}。` : ''}\n\n$\\frac{${body.favorable}}{${body.inside.reduce((sum, group) => sum + group.count, 0)}}$`
  if (body.kind === 'frames') return `${body.fallback}\n\n${body.frames.map(({ label, description }, i) => `${i + 1}. ${label}：${description}`).join('\n')}`
  if (body.kind === 'table') return `${body.fallback}\n\n${body.rows.map(row => `- ${row.map((value, i) => `${body.columns[i]}：${value}`).join('；')}`).join('\n')}`
  if (body.kind === 'audio' && body.caption) return `${body.fallback}\n\n${body.caption}`
  return body.fallback
}
export const presentationText = (blocks: readonly LearningBlock[]) => blocks.map(alternatives).join('\n\n')
export const learningMaterialEdits = ['replace', 'replace_fragment', 'insert', 'remove', 'move'] as const
const editError = (index: number, field: string, code: string, message: string): never => {
  throw structuredError(code, diagnosticContext('content_submit', 'operation_input', 'resubmit_tool_call'),
    [issue(code, `/edits/${index}/${field}`, 'A supported edit of an authorized block', message)])
}
export function encodeLearningEditBody(value: unknown): string {
  return JSON.stringify(typeof value === 'string' ? { kind: 'markdown', text: value } : value)
}
const locator = (body: LearningBlock, index: number) => body.kind === 'markdown'
  ? body.text.match(/^#{1,6} +(.+)/m)?.[1]?.slice(0, 180) ?? `段落 ${index + 1}` : body.label
type RevisionInputs = { resolve(key: string, kind: 'image' | 'audio'): LearningMediaResource | undefined; sources: Map<string, SourceRef> }
const markdownBoundaries = (text: string, revision: number) => parseContentMarkup(text).headings.flatMap(heading =>
  heading.before === undefined || heading.start === undefined || heading.end === undefined ? [] : [{ id: `section-${revision}-${heading.line}`, title: heading.title, depth: heading.depth, line: heading.line, before: heading.before, start: heading.start, end: heading.end }])
const markdownFragments = (parsed: ReturnType<typeof parseContentMarkup>) => parsed.fragments.map(({ id, kind, start, end, line }) => ({
  id, kind, range: { start, end, unit: 'utf16' as const }, label: `${kind === 'paragraph' ? 'Paragraph' : 'List item'} at line ${line}`,
}))
type FragmentChange = { start: number; old_end: number; new_end: number }

function markdownLocations(text: string, sections: ReturnType<typeof markdownBoundaries>) {
  const ancestors: typeof sections = []
  const paths = sections.map(section => {
    while (ancestors.length && ancestors.at(-1)!.depth >= section.depth) ancestors.pop()
    ancestors.push(section)
    return ancestors.map(item => item.title.slice(0, 90))
  })
  const lines = [0, ...Array.from(text.matchAll(/\r\n?|\n/g), match => match.index + match[0].length)]
  const floor = (size: number, offset: number, at: (index: number) => number) => {
    let low = 0, high = size
    while (low < high) { const middle = (low + high) >>> 1; if (at(middle) <= offset) low = middle + 1; else high = middle }
    return low - 1
  }
  const location = (offset: number) => ({ offset, line: floor(lines.length, offset, i => lines[i]!) + 1,
    headingPath: paths[floor(sections.length, offset, i => sections[i]!.before)] ?? [] })
  const sides = (start: number, end: number): ContentInlineContext => {
    let before = start - 1, after = end
    while (before >= 0 && /\s/u.test(text[before]!)) before--
    while (after < text.length && /\s/u.test(text[after]!)) after++
    return { previous: start === 0 ? 'start' : location(Math.max(0, before)), next: end === text.length ? 'end' : location(after) }
  }
  return { location, sides }
}

export class LearningPresentation {
  private readonly content: ContentService
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS learning_fragment_bodies (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, document_id TEXT NOT NULL, block_id TEXT NOT NULL,
      revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(task_id,document_id,block_id,revision));
      CREATE TABLE IF NOT EXISTS learning_material_releases (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, document_id TEXT NOT NULL, request_id TEXT NOT NULL,
        title TEXT NOT NULL, receipt_id TEXT NOT NULL, learning_object_id TEXT, published_units INTEGER NOT NULL, required_units INTEGER NOT NULL,
        sources TEXT NOT NULL, PRIMARY KEY(task_id,document_id));
      CREATE INDEX IF NOT EXISTS learning_material_request ON learning_material_releases(task_id, request_id);
      CREATE TABLE IF NOT EXISTS learning_material_prepared (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, document_id TEXT NOT NULL, unit INTEGER NOT NULL,
        operation_key TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(task_id,document_id,unit), UNIQUE(task_id,document_id,operation_key));
      CREATE TABLE IF NOT EXISTS learning_material_revisions (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, document_id TEXT NOT NULL, operation_id TEXT NOT NULL,
        request_id TEXT NOT NULL, version TEXT NOT NULL, receipt_id TEXT NOT NULL, PRIMARY KEY(task_id,operation_id));
      CREATE INDEX IF NOT EXISTS learning_material_revision_request ON learning_material_revisions(task_id,request_id);
      CREATE TABLE IF NOT EXISTS learning_material_fragment_changes (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, document_id TEXT NOT NULL, block_id TEXT NOT NULL,
        revision INTEGER NOT NULL, start INTEGER NOT NULL, old_end INTEGER NOT NULL, new_end INTEGER NOT NULL,
        PRIMARY KEY(task_id,document_id,block_id,revision));`)
    const fields = db.pragma('table_info(learning_material_revisions)') as { name: string }[]
    if (!fields.some(field => field.name === 'landings')) db.exec('ALTER TABLE learning_material_revisions ADD COLUMN landings TEXT')
    this.content = new ContentService(db, [])
  }

  revisionAdapter(inputs: (intent: ContentIntent) => RevisionInputs, checkMedia: (task: string, resource: LearningMediaResource) => boolean,
    checkSources: (task: string, refs: SourceRef[]) => void, receipt: (intent: ContentIntent, request: string, version: string, blockId?: string) => string,
    requestForPrincipal: (task: string, principal: string) => string): ContentAdapter {
    const prepare = (intent: ContentIntent) => {
      const { current, submission } = intent
      if (!current.operations.length || !this.hasConfirmedVersion(current.taskId, current.documentId, current.version)) return denied()
      const { resolve, sources } = inputs(intent)
      const target = (id: string) => current.blocks.find(block => block.id === id && block.parentId === root) ?? invalid('CONTENT_EDIT_INVALID')
      const plan = this.db.prepare(`SELECT json_extract(body_json,'$.edit') FROM harness_bindings WHERE run_id=? AND binding_key='learning-delivery-route'`)
        .pluck().get(intent.principal) as string | undefined
      const planned = plan && JSON.parse(plan) as { documentId: string; version: string; targets: string[] }
      if (planned && (planned.documentId !== current.documentId || planned.version !== submission.version)) return denied()
      const edits = submission.edits.map((edit, index) => {
        if ('parentId' in edit && edit.parentId !== root) return editError(index, 'parentId', 'CONTENT_EDIT_INVALID', 'Use the material root as the placement parent.')
        const old = 'blockId' in edit ? target(edit.blockId) : edit.anchorId ? target(edit.anchorId) : undefined
        if (planned && (!old || !planned.targets.includes(old.id))) return denied()
        if (!('body' in edit)) return { edit, old, next: [] }
        let parsed: unknown
        try { parsed = JSON.parse(edit.body) } catch { return editError(index, 'body', 'LEARNING_FRAGMENT_INVALID', 'Supply Markdown or structured blocks.') }
        const bodies = Array.isArray(parsed) ? parsed : [parsed]
        const next = this.validate(bodies, resolve, sources, { tool: 'content_submit', path: `/edits/${index}/body`, single: !Array.isArray(parsed) })
        if (edit.type === 'replace_fragment') {
          const prior = this.stored(current, old!.id, old!.revision), replacement = next[0]?.body
          if (prior.body.kind !== 'markdown' || replacement?.kind !== 'markdown' || next.length !== 1) return editError(index, 'body', 'CONTENT_EDIT_INVALID', 'Supply only the replacement Markdown for this fragment.')
          const source = prior.body.text, before = parseContentMarkup(source)
          const fragment = before.fragments.find(part => part.id === edit.fragmentId)
          if (!fragment) return editError(index, 'fragmentId', 'CONTENT_FRAGMENT_UNAVAILABLE', 'Find and read the current fragment before replacing it.')
          const changed = replacement.text.trimEnd(), newEnd = fragment.start + changed.length
          const text = source.slice(0, fragment.start) + changed + source.slice(fragment.end), after = parseContentMarkup(text)
          const part = after.fragments.find(part => part.start === fragment.start && part.end === newEnd && part.kind === fragment.kind)
          const outside = before.outside(fragment.id)
          if (!part || outside === undefined || outside !== after.outside(part.id))
            return editError(index, 'body', 'CONTENT_FRAGMENT_BOUNDARY_CHANGED', 'Keep this a single fragment of the same type, including a list marker if needed. To replace the whole block, use replace.')
          const fragmentChange: FragmentChange = { start: fragment.start, old_end: fragment.end, new_end: newEnd }
          return { edit, old, next: [{ ...next[0]!, body: { ...prior.body, text } }], retained: prior.sources, fragmentChange }
        }
        if ('boundaryId' in edit) {
          if (!old) return editError(index, 'blockId', 'CONTENT_EDIT_INVALID', 'Choose the Markdown block containing this section.')
          const prior = this.stored(current, old.id, old.revision)
          const boundary = prior.body.kind === 'markdown' && markdownBoundaries(prior.body.text, old.revision).find(item => item.id === edit.boundaryId)
          if (prior.body.kind !== 'markdown' || !boundary) return editError(index, 'boundaryId', 'CONTENT_SECTION_UNAVAILABLE', 'Read the block at the submitted version and use one of its section IDs.')
          const addition = next[0]?.body
          if (next.length !== 1 || addition?.kind !== 'markdown' || !addition.text.trim()) return editError(index, 'body', 'CONTENT_EDIT_INVALID', 'Supply nonempty Markdown for the insertion.')
          const position = boundary[edit.position], source = prior.body.text
          const eol = source.includes('\r\n') ? '\r\n' : '\n'
          const text = source.slice(0, position) + (position ? eol.repeat(2) : '') + addition.text + (position < source.length ? eol.repeat(2) : '') + source.slice(position)
          const start = position + (position ? eol.length * 2 : 0)
          return { edit, old, next: [{ ...next[0]!, body: { ...prior.body, text } }], retained: prior.sources, range: { start, end: start + addition.text.length, unit: 'utf16' as const } }
        }
        if (old?.kind === 'exercise' && edit.type === 'replace') {
          const prior = this.stored(current, old.id, old.revision).body
          const question = next[0]?.body
          if (prior.kind === 'exercise' && prior.reveal === 'after_submit' && question?.kind === 'exercise' && question.reveal !== 'after_submit')
            return editError(index, 'body', 'CONTENT_ACCESS_DENIED', 'Keep the existing after_submit protection on this exercise.')
        }
        return { edit, old, next }
      })
      return { edits }
    }
    return { id: adapter, operations: snapshot => snapshot.operations.length ? learningMaterialEdits : [], fragments: (snapshot, block) => {
      if (block.parentId !== root || block.kind !== 'markdown') return
      const { body } = this.stored(snapshot, block.id, block.revision)
      if (body.kind !== 'markdown') return
      return { fragments: markdownFragments(parseContentMarkup(body.text)), body: body.text, format: 'text/markdown' }
    }, remapFragment: (baseline, current, block, now, fragment) => {
      const old = this.stored(baseline, block.id, block.revision).body, live = this.stored(current, now.id, now.revision).body
      if (old.kind !== 'markdown' || live.kind !== 'markdown' || now.revision <= block.revision) return
      const changes = this.db.prepare(`SELECT start,old_end,new_end FROM learning_material_fragment_changes
        WHERE task_id=? AND document_id=? AND block_id=? AND revision>? AND revision<=? ORDER BY revision`)
        .all(current.taskId, current.documentId, now.id, block.revision, now.revision) as FragmentChange[]
      if (changes.length !== now.revision - block.revision) return
      let { start, end } = fragment.range
      for (const item of changes) {
        if (item.old_end <= start) { const delta = item.new_end - item.old_end; start += delta; end += delta }
        else if (item.start < end) return
      }
      if (live.text.slice(start, end) !== old.text.slice(fragment.range.start, fragment.range.end)) return
      return markdownFragments(parseContentMarkup(live.text)).find(part => part.kind === fragment.kind && part.range.start === start && part.range.end === end)
    }, positions: (snapshot, block) => {
      if (block.parentId !== root || block.kind !== 'markdown') return []
      const { body } = this.stored(snapshot, block.id, block.revision)
      if (body.kind !== 'markdown') return []
      const sections = markdownBoundaries(body.text, block.revision), locations = markdownLocations(body.text, sections)
      return sections.flatMap(section => ([
        ['before', 'before-heading', `Before heading at line ${section.line}: ${section.title}`],
        ['start', 'body-start', `After heading at line ${section.line}: ${section.title}`],
        ['end', 'section-end', `At end of section from line ${section.line}: ${section.title}`],
      ] as const).map(([position, type, label]) => {
        const offset = section[position]
        return { label, placement: { blockId: block.id, boundaryId: section.id, position }, inline: {
          ...locations.sides(offset, offset), boundary: { ...locations.location(offset), headingPath: locations.location(section.before).headingPath, type, id: section.id },
        } }
      }))
    }, previewText: (snapshot, block) => {
      const { body } = this.stored(snapshot, block.id, block.revision)
      return { body: alternatives(body), format: 'text/markdown' }
    }, landingContext: (snapshot, block, range: ContentRange) => {
      const { body } = this.stored(snapshot, block.id, block.revision)
      if (body.kind !== 'markdown' || range.end > body.text.length) return
      return markdownLocations(body.text, markdownBoundaries(body.text, block.revision)).sides(range.start, range.end)
    }, read: (snapshot, block) => {
      if (block.parentId !== root) return invalid('CONTENT_ACCESS_DENIED')
      const { body, resource } = this.stored(snapshot, block.id, block.revision)
      const visible = body.kind === 'prediction' ? { ...body, choices: body.choices.map(({ label }) => ({ label })) }
        : body.kind === 'exercise' ? publicExercise(body) : body
      const sections = visible.kind === 'markdown' ? markdownBoundaries(visible.text, block.revision).map(({ before: _before, start: _start, end: _end, ...section }) => section) : []
      return { body: JSON.stringify({ block: visible, ...(sections.length ? { sections } : {}), ...(resource ? { media_available: checkMedia(snapshot.taskId, resource) } : {}) }), format: 'application/json' }
    }, prepare, commit: (intent, prepared) => {
      const { current, operationId, principal } = intent, { taskId, documentId } = current
      const { edits } = prepared as ReturnType<typeof prepare>
      const request = requestForPrincipal(taskId, principal)
      const prior = this.sourceRefs(taskId, documentId), refs = new Map(prior.map(ref => [ref.key, ref])), remapped = new Map<string, string>()
      let sourceNumber = 1
      const attach = (available: SourceRef) => {
        const { key } = available
        let assigned = remapped.get(key)
        if (!assigned) {
          checkSources(taskId, [available]); while (refs.has(`S0.${sourceNumber}`)) sourceNumber++
          assigned = !refs.has(key) ? key : `S0.${sourceNumber++}`
          remapped.set(key, assigned); refs.set(assigned, { ...available, key: assigned })
        }
        return refs.get(assigned)!
      }
      const persist = (value: Stored, id: string, revision: number, label: number, sequence: number, title?: string, retained?: SourceRef[]): BlockMetadata => {
        if (value.resource && !checkMedia(taskId, value.resource)) return denied()
        const body = value.body, named = (value.sources ?? []).map(attach)
        const markers = [...JSON.stringify(body).matchAll(/\[\[(S\d+\.\d+)\]\]/g)].map(([, key]) => {
          const declared = value.sources?.find(source => source.key === key)
          if (declared && remapped.get(key!) !== key) return editError(sequence, 'body', 'LEARNING_SOURCE_KEY_CONFLICT', 'Choose an unused citation label or attach the source without an inline marker.')
          return refs.get(key!) ?? editError(sequence, 'body', 'LEARNING_SOURCE_UNAVAILABLE', 'Declare each new citation in source_keys.')
        })
        const blockSources = [...new Map([...(retained ?? []), ...named, ...markers].map(source => [source.key, source])).values()]
        checkSources(taskId, blockSources)
        this.save(taskId, documentId, id, revision, { ...value, body, sources: blockSources })
        return { id, parentId: root, revision, positionRevision: 1, kind: body.kind, locator: locator(body, label), ...(title ? { title } : {}) }
      }
      const blocks = [...current.blocks]
      const insertedAfter = new Map<string, string>()
      const landings: ContentLanding[] = []
      for (const [sequence, { edit, old, next, retained, range, fragmentChange }] of edits.entries()) {
        let at = 'blockId' in edit ? blocks.findIndex(block => block.id === edit.blockId) : -1
        if ('blockId' in edit && at < 1) return editError(sequence, 'blockId', 'CONTENT_EDIT_INVALID', 'The target must exist at this step.')
        if (edit.type === 'remove') { blocks.splice(at, 1); continue }
        const moved = edit.type === 'move' ? blocks.splice(at, 1)[0]! : undefined
        const follows = 'parentId' in edit && (edit.position === 'after' || edit.position === 'start') ? edit.anchorId ?? root : undefined
        if ('parentId' in edit) {
          if (edit.anchorId && !blocks.some(block => block.id === edit.anchorId)) return editError(sequence, 'anchorId', 'CONTENT_EDIT_INVALID', 'The anchor must exist at this step.')
          const anchor = follows && insertedAfter.get(follows) || edit.anchorId
          const anchorIndex = anchor ? blocks.findIndex(block => block.id === anchor) : -1
          at = anchorIndex >= 0 ? anchorIndex + Number(!!follows) : edit.position === 'end' ? blocks.length : 1
        }
        const inplace = edit.type === 'replace' || edit.type === 'replace_fragment' || 'boundaryId' in edit
        const entries = moved ? [{ ...moved, positionRevision: moved.positionRevision + 1 }] : next.map((block, i) => inplace && old && i === 0
          ? { ...persist(block, old.id, old.revision + 1, at - 1, sequence, old.title, retained), positionRevision: old.positionRevision }
          : persist(block, `revision-${operationId}-${sequence}-${i}`, 1, at + i - 1, sequence))
        blocks.splice(at, inplace ? 1 : 0, ...entries)
        if (fragmentChange && old) this.db.prepare('INSERT INTO learning_material_fragment_changes VALUES (?,?,?,?,?,?,?)')
          .run(taskId, documentId, old.id, old.revision + 1, fragmentChange.start, fragmentChange.old_end, fragmentChange.new_end)
        if (edit.type === 'insert' || edit.type === 'move') for (const entry of entries) landings.push({ edit: sequence, blockId: entry.id, ...(range === undefined ? {} : { offset: range.start, range }) })
        if (follows && entries.length) insertedAfter.set(follows, entries.at(-1)!.id)
      }
      const version = randomUUID(), firstTarget = edits.find(item => item.edit.type !== 'remove')?.old?.id
      const businessRef = receipt(intent, request, version, landings[0]?.blockId ?? firstTarget)
      this.db.prepare('UPDATE learning_material_releases SET sources=? WHERE task_id=? AND document_id=?').run(JSON.stringify([...refs.values()]), taskId, documentId)
      this.db.prepare('INSERT INTO learning_material_revisions (task_id,document_id,operation_id,request_id,version,receipt_id,landings) VALUES (?,?,?,?,?,?,?)')
        .run(taskId, documentId, operationId, request, version, businessRef, landings.length ? JSON.stringify(landings) : null)
      return { snapshot: { ...current, version, blocks }, businessRef, landings }
    }, confirm: ({ address, operationId }) => {
      const row = this.db.prepare(`SELECT version, receipt_id AS businessRef, landings FROM learning_material_revisions
        WHERE task_id=? AND document_id=? AND operation_id=?`).get(address.taskId, address.documentId, operationId) as { version: string; businessRef: string; landings: string | null } | undefined
      return row && this.hasConfirmedVersion(address.taskId, address.documentId, row.version, row.businessRef) ? { version: row.version, businessRef: row.businessRef, ...(row.landings ? { landings: JSON.parse(row.landings) as ContentLanding[] } : {}) } : 'not_applied'
    } }
  }

  revision(task: string, request: string) {
    return this.db.prepare(`SELECT rev.document_id,rev.version,rev.receipt_id FROM learning_material_revisions rev
      JOIN learning_material_releases l ON l.task_id=rev.task_id AND l.document_id=rev.document_id
      WHERE rev.task_id=? AND rev.request_id=? AND ${materialReleaseSql('l')}
      AND ${materialVersionSql('rev.task_id', 'rev.document_id', 'rev.version', { receipt: 'rev.receipt_id' })} ORDER BY rev.rowid DESC LIMIT 1`)
      .get(task, request) as { document_id: string; version: string; receipt_id: string } | undefined
  }

  hasConfirmedVersion(task: string, document: string, version?: string, receipt?: string): boolean {
    const selected = version === undefined ? 'h.version' : '@version'
    return !!this.db.prepare(`SELECT 1 FROM learning_material_releases l JOIN harness_content_heads h USING(task_id,document_id)
      WHERE l.task_id=@task AND l.document_id=@document AND ${materialReleaseSql('l')}
      AND ${materialVersionSql('l.task_id', 'l.document_id', selected, receipt === undefined ? {} : { receipt: '@receipt' })}`)
      .get({ task, document, version: version ?? null, receipt: receipt ?? null })
  }

  snapshot(taskId: string, documentId: string, version?: string) {
    const stored = this.content.index.get({ taskId, documentId }, version)
    return stored && this.hasConfirmedVersion(taskId, documentId, stored.version) ? stored : null
  }

  isMaterial(task: string, document: string): boolean {
    return !!this.releaseOwner(task, document)
  }

  releaseOwner(task: string, document: string) {
    return this.db.prepare(`SELECT l.request_id,l.learning_object_id,l.title,l.published_units,l.required_units
      FROM learning_material_releases l JOIN harness_content_heads h USING(task_id,document_id)
      WHERE l.task_id=? AND l.document_id=? AND ${materialReleaseSql('l')} AND ${materialVersionSql('l.task_id', 'l.document_id', 'h.version')}`)
      .get(task, document) as { request_id: string; learning_object_id: string | null; title: string; published_units: number; required_units: number } | undefined
  }

  documentIds(task: string): string[] {
    return this.db.prepare(`SELECT l.document_id FROM learning_material_releases l JOIN harness_content_heads h USING(task_id,document_id)
      WHERE l.task_id=? AND ${materialReleaseSql('l')} AND ${materialVersionSql('l.task_id', 'l.document_id', 'h.version')} ORDER BY l.rowid DESC`).pluck().all(task) as string[]
  }

  private stored(snapshot: Pick<ContentSnapshot, 'taskId' | 'documentId'>, id: string, revision: number): Stored {
    const row = this.db.prepare('SELECT body FROM learning_fragment_bodies WHERE task_id=? AND document_id=? AND block_id=? AND revision=?')
      .pluck().get(snapshot.taskId, snapshot.documentId, id, revision) as string | undefined
    return JSON.parse(row ?? changed()) as Stored
  }

  blockSources(taskId: string, documentId: string, block: BlockMetadata): SourceRef[] {
    if (block.parentId !== root) return []
    const stored = this.stored({ taskId, documentId }, block.id, block.revision)
    return stored.sources ?? this.sourceRefs(taskId, documentId)
  }

  /** Old publication inputs declare dependencies through inline citation markers. */
  associateSources(blocks: readonly Stored[], refs: readonly SourceRef[], legacy = true): Stored[] {
    const unassigned = legacy ? refs.filter(ref => !blocks.some(block => block.sources?.some(source => source.key === ref.key) || JSON.stringify(block.body).includes(`[[${ref.key}]]`))) : []
    return blocks.map(block => {
      const assigned = legacy && block.sources ? block.sources : [...(block.sources ?? []), ...unassigned,
        ...refs.filter(ref => JSON.stringify(block.body).includes(`[[${ref.key}]]`))]
      return { ...block,sources:[...new Map(assigned.map(ref => [ref.key,ref])).values()] }
    })
  }

  validate(input: unknown, resolve: (key: string, kind: 'image' | 'audio') => LearningMediaResource | undefined, evidence?: ReadonlyMap<string, SourceRef>,
    address: { tool: string; path: string; single?: boolean } = { tool: 'deliver_learning_reply', path: '/blocks' }): Stored[] {
    const path = (pointer: string) => address.path + (address.single ? pointer.replace(/^\/0(?=\/|$)/, '') : pointer)
    const reject = (code: string, issues: InputIssue[]): never => { throw structuredError(code, diagnosticContext(address.tool, 'operation_input', 'resubmit_tool_call'), issues) }
    if (!validBlocks(input)) return reject('LEARNING_FRAGMENT_INVALID', schemaIssues(validBlocks.errors, { schema: materialPresentationSchema, input, path, exactFields: true }))
    const bytes = Buffer.byteLength(JSON.stringify(input))
    if (bytes > 200_000) return reject('LEARNING_FRAGMENT_INVALID', [{ ...issue('SIZE_LIMIT', address.path, 'At most 200000 UTF-8 bytes of learning blocks', 'Split the material into smaller publications or edits.'), observed: bytes }])
    const blocks = input as (LearningBlock & { source_keys?: string[] })[]
    return blocks.map(({ source_keys, ...body }, index) => {
      if (body.kind === 'vector_transform' && (!body.vector.some(value => value !== 0) || body.vector.some(value => !Number.isFinite(value) || Math.abs(value) > body.range) || !Number.isFinite(body.range) || !body.matrix.flat().every(Number.isFinite)))
        return reject('LEARNING_FRAGMENT_INVALID',[issue('INVALID_REQUEST',path(`/${index}/vector`),'Finite matrix and nonzero vector within range','Use two finite coordinates within ±range and a finite 2×2 matrix.')])
      if (body.kind === 'steps' && body.steps.some(step => !step.trim())) return invalid()
      if (body.kind === 'exercise' && body.correct_choice !== undefined && !body.choices?.[body.correct_choice]?.trim())
        return reject('LEARNING_FRAGMENT_INVALID', [issue('INVALID_REQUEST', path(`/${index}/correct_choice`), 'An existing zero-based choice index', 'Supply a valid index or omit the private key.')])
      const sources = source_keys?.map((key, source) => evidence?.get(key) ?? reject('LEARNING_SOURCE_UNAVAILABLE', [
        { ...issue('LEARNING_SOURCE_UNAVAILABLE', path(`/${index}/source_keys/${source}`), 'A source key returned by an authorized read', 'Read the intended source and use the returned key, or remove that reference.'), observed: key },
      ]))
      if ((body.kind === 'audio' || body.kind === 'image') && body.material_key) {
        const resource = resolve(body.material_key, body.kind) ?? reject('CONTENT_ACCESS_DENIED', [issue('CONTENT_ACCESS_DENIED', path(`/${index}/material_key`),
          `A currently authorized ${body.kind} material key`, 'Use list_request_materials to find a supported material, or omit the key and keep the text fallback.')])
        const { material_key: _key, ...sanitized } = body
        return { body: sanitized, resource, sources }
      }
      return { body, sources }
    })
  }

  register(taskId: string, documentId: string, blocks: Stored[], title = '', editable = false): LearningFragmentRef {
    return this.db.transaction(() => {
      const address = { taskId, documentId }
      if (this.content.index.get(address)) return changed()
      const version = randomUUID()
      const metadata = blocks.map(({ body }, i) => ({ id: `block-${i + 1}`, parentId: root, kind: body.kind, locator: locator(body, i), revision: 1, positionRevision: 1 }))
      this.content.index.install({ ...address, adapter, version, rootId: root, title, operations: editable ? learningMaterialEdits : [], blocks: [
        { id: root, parentId: null, kind: 'fragment', revision: 1, positionRevision: 1 }, ...metadata,
      ] }, null)
      for (let i = 0; i < blocks.length; ++i) this.save(taskId, documentId, metadata[i]!.id, 1, blocks[i]!)
      return { document_id: documentId, version }
    }).immediate()
  }

  appendUnit(owner: Owner, ordinal: number, heading: string, blocks: Stored[]): LearningFragmentRef {
    const current = this.current(owner), version = randomUUID(), parent = `unit-${ordinal}`
    const entries = blocks.map(({ body }, index) => ({ id: `${parent}-block-${index + 1}`, parentId: root, kind: body.kind,
      locator: `${heading} / ${locator(body, index)}`, ...(index === 0 ? { title: heading } : {}), revision: 1, positionRevision: 1 }))
    return this.db.transaction(() => {
      for (const [index, block] of blocks.entries()) this.save(owner.taskId, owner.documentId, entries[index]!.id, 1, block)
      const after = current.blocks.findIndex(item => {
        const unit = /^unit-(\d+)-block-\d+$/.exec(item.id)
        return unit && item.parentId === root && Number(unit[1]) > ordinal
      })
      const ordered = [...current.blocks]
      ordered.splice(after < 0 ? ordered.length : after, 0, ...entries)
      this.content.index.install({ ...current, version, blocks: ordered }, current.version)
      return { document_id: owner.documentId, version }
    }).immediate()
  }


  release(input: { task: string; document: string; request: string; title: string; receipt: string; object?: string; published: number; required: number; sources: SourceRef[] }) {
    this.db.prepare(`INSERT INTO learning_material_releases VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id,document_id)
      DO UPDATE SET published_units=excluded.published_units,sources=excluded.sources`)
      .run(input.task, input.document, input.request, input.title, input.receipt, input.object ?? null, input.published, input.required, JSON.stringify(input.sources))
  }

  sourceRefs(task: string, document: string): SourceRef[] {
    const row = this.db.prepare(`SELECT l.sources FROM learning_material_releases l JOIN harness_content_heads h USING(task_id,document_id)
      WHERE l.task_id=? AND l.document_id=? AND ${materialReleaseSql('l')} AND ${materialVersionSql('l.task_id', 'l.document_id', 'h.version')}`).pluck().get(task, document) as string | undefined
    return JSON.parse(row ?? denied())
  }

  list(task: string, before?: number, request?: string, document?: string, excludeBank = false): LearningMaterialPage {
    type Row = Omit<LearningMaterialPage['materials'][number], 'sources' | 'learning_object_id'> & { ordinal: number; sources: string; learning_object_id: string | null }
    const rows = this.db.prepare(`SELECT l.rowid AS ordinal,l.document_id,l.request_id,l.title,l.receipt_id,l.learning_object_id,l.published_units,l.required_units,h.version,
      (SELECT json_group_array(json_object('key',json_extract(ref.value,'$.key'),'resource_id',r.id,'label',r.display_name,'page',json_extract(ref.value,'$.pdf.page')))
       FROM json_each(l.sources) ref JOIN resources r ON r.id=json_extract(ref.value,'$.resource_id')) AS sources
      FROM learning_material_releases l JOIN harness_content_heads h USING(task_id,document_id)
      WHERE l.task_id=@task AND l.rowid<@before AND ${materialReleaseSql('l')}
      ${excludeBank ? 'AND NOT EXISTS (SELECT 1 FROM practice_versions bank WHERE bank.task_id=l.task_id AND bank.document=l.document_id)' : ''}
      AND ${materialVersionSql('l.task_id', 'l.document_id', 'h.version')} AND (@document IS NULL OR l.document_id=@document) AND (@request IS NULL OR l.request_id=@request OR EXISTS(
        SELECT 1 FROM learning_material_revisions rev WHERE rev.task_id=l.task_id AND rev.document_id=l.document_id AND rev.request_id=@request
        AND ${materialVersionSql('rev.task_id', 'rev.document_id', 'rev.version', { receipt: 'rev.receipt_id' })})) ORDER BY l.rowid DESC LIMIT 21`)
      .all({ task, before: before ?? Number.MAX_SAFE_INTEGER, request: request ?? null, document: document ?? null }) as Row[]
    return { materials: rows.slice(0, 20).map(({ ordinal: _ordinal, sources, learning_object_id, ...row }) => ({ ...row,
      ...(learning_object_id ? { learning_object_id } : {}), sources: JSON.parse(sources) })), next_before: rows.length === 21 ? rows[19]!.ordinal : null }
  }

  replace(owner: Owner, version: string, id: string, value: Stored): LearningFragmentRef {
    return this.db.transaction(() => {
      const current = this.current(owner, version), old = current.blocks.find(block => block.id === id && block.parentId === root)
      if (!old || old.kind !== value.body.kind) return invalid()
      const revision = old.revision + 1, next = randomUUID()
      this.save(owner.taskId, owner.documentId, id, revision, value)
      this.content.index.install({ ...current, version: next, blocks: current.blocks.map(block => block.id === id ? { ...block, revision } : block) }, version)
      return { document_id: owner.documentId, version: next }
    }).immediate()
  }

  private save(task: string, doc: string, id: string, revision: number, body: Stored) {
    this.db.prepare('INSERT INTO learning_fragment_bodies VALUES (?,?,?,?,?)').run(task, doc, id, revision, JSON.stringify(body))
  }

  private current(owner: Owner, version?: string) {
    owner.valid()
    const snapshot = this.content.index.get(owner)
    if (!snapshot || snapshot.adapter !== adapter || version !== undefined && snapshot.version !== version) return changed()
    return snapshot
  }

  assertVersion(owner: Owner, version: string) { this.current(owner, version) }

  private publishedVersion(owner: Owner, version: string) {
    owner.valid()
    const snapshot = this.content.index.get(owner, version)
    if (!snapshot || snapshot.adapter !== adapter || owner.material && !this.hasConfirmedVersion(owner.taskId, owner.documentId, version)) return changed()
    return snapshot
  }

  question(owner: Owner, question: MaterialQuestion) {
    const current = this.current(owner), block = current.blocks.find(item => item.id === question.block_id && item.parentId === root)
    if (question.document_id !== owner.documentId || block && question.question_revision > block.revision ||
      !this.questionVersions(owner, question.block_id).includes(question.question_revision)) return changed()
    const { body, sources } = this.stored(current, question.block_id, question.question_revision)
    const recorded = { id: question.block_id, parentId: root, kind: body.kind, positionRevision: block?.positionRevision ?? 1, revision: question.question_revision }
    if (owner.readable && !owner.readable(recorded)) return denied()
    if (body.kind !== 'exercise') return denied()
    return { body, sources: sources ?? this.sourceRefs(owner.taskId, owner.documentId), current: block?.revision === question.question_revision, retired: block?.kind !== 'exercise', version: current.version }
  }

  questionVersions(owner: Owner, blockId: string, except = 0) {
    owner.valid()
    return this.db.prepare(`SELECT DISTINCT json_extract(b.value,'$.revision') AS revision FROM harness_content_versions v, json_each(v.body,'$.blocks') b
      WHERE v.task_id=? AND v.document_id=? AND json_extract(b.value,'$.id')=? AND json_extract(b.value,'$.kind')='exercise'
      AND json_extract(b.value,'$.revision')!=? AND ${materialVersionSql('v.task_id', 'v.document_id', 'v.version')}
      ORDER BY revision DESC`).pluck().all(owner.taskId, owner.documentId, blockId, except) as number[]
  }

  manifest(owner: Owner, accessible: (resource: LearningMediaResource) => boolean = () => true, version?: string): LearningFragment {
    owner.valid()
    const snapshot = version === undefined ? this.current(owner) : this.publishedVersion(owner, version)
    return { document_id: owner.documentId, version: snapshot.version, blocks: snapshot.blocks.flatMap(block => {
      if (block.parentId !== root || owner.readable && !owner.readable(block)) return []
      const { body, resource, sources } = this.stored(snapshot, block.id, block.revision)
      const fallback = alternatives(body)
      return [{ id: block.id, kind: body.kind, revision: block.revision, fallback, ...citationProjection(fallback,sources), ...(block.title ? { title: block.title } : {}),
        ...(owner.material && body.kind === 'table' ? { table: body } : {}),
        ...(block.locator ? { locator: block.locator } : {}), ...(body.kind === 'markdown' && body.expand_label ? { expand_label: body.expand_label } : {}),
        ...(resource ? { available: accessible(resource) } : {}) }]
    }) }
  }

  read(owner: Owner, version: string, id: string, historical = false): Stored {
    const snapshot = historical ? this.publishedVersion(owner, version) : this.current(owner, version)
    const block = snapshot.blocks.find(block => block.id === id && block.parentId === root) ?? denied()
    if (owner.readable && !owner.readable(block)) return denied()
    return this.stored(snapshot, block.id, block.revision)
  }

  exportVersion(owner: Owner, version: string) {
    const snapshot = this.publishedVersion(owner, version)
    const { taskId: task, documentId: document } = owner
    // An edit can remove unit blocks without undoing their publication. Count the
    // formal unit receipts that existed when this particular version was recorded.
    const publicationPending = !!this.db.prepare(`SELECT l.required_units > (
      SELECT count(DISTINCT unit.slot_key) FROM (${confirmedMaterialVersionsSql('@task', '@document', '*', { initialRequest: 'l.request_id' })}) unit
      WHERE unit.sequence <= (SELECT min(selected.sequence) FROM (${confirmedMaterialVersionsSql('@task', '@document', '@version')}) selected)
    ) FROM learning_material_releases l WHERE l.task_id=@task AND l.document_id=@document`).pluck().get({ task, document, version })
    return { title: snapshot.title, publicationPending, blocks: this.exportBlocks(owner, snapshot) }
  }

  private *exportBlocks(owner: Owner, snapshot: ContentSnapshot) {
    for (const block of snapshot.blocks) {
      if (block.parentId !== snapshot.rootId) continue
      if (owner.readable && !owner.readable(block)) { yield { id: block.id }; continue }
      const value = this.stored(snapshot, block.id, block.revision)
      yield { id: block.id, title: block.title, value, sources: value.sources ?? this.sourceRefs(owner.taskId, owner.documentId) }
    }
  }
}

export function publicExercise(body: import('../../shared/learning-presentation').MaterialExercise) {
  const { solution: _solution, rubric: _rubric, correct_choice: _correct, ...safe } = body
  return safe
}

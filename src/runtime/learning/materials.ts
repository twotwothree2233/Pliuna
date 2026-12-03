import type Database from 'better-sqlite3'
import { ContractError } from '../../shared/validation'
import { binaryPreviewType } from '../../shared/material-formats'
import type { HarnessTool } from '../harness/model-turn'
import type { LearningSource, SourceRef } from '../../shared/types'
import { materialRemoved } from '../material-removals'
import { readResourceContent, type Resource } from '../plugins/resource-reader'

type Material = Resource & { display_name: string; media_type: string }
type Index = { input: { id: string; sha256: string }; output: { id: string; sha256: string }; pages: { page: number; start: number; end: number }[]; partial: boolean }
type IndexedPdf = (task: string, pdf: string, requested?: string) => Index | null
const fail = (code: string, message: string): never => { throw new ContractError(code, message) }
const textMedia = new Set(['text/plain', 'text/plain; charset=utf-8'])
const id = { type: 'string', minLength: 1, maxLength: 200 }
const offset = { type: 'integer', minimum: 0 }
const pageChars = 2048
const live = `t.task_id=? AND k.state='active' AND NOT ${materialRemoved('t.task_id', 'r.id')}`
const materialRows = 'FROM resources r JOIN task_resources t ON t.resource_id=r.id JOIN tasks k ON k.id=t.task_id'

export class LearningMaterials {
  constructor(private db: Database.Database, private root: string, private checkFile: (resource: Material) => void, private findIndex: IndexedPdf) {}

  forRequest(task: string, allowedIds: readonly string[]) {
    const allowed = new Set(allowedIds)
    // Input order is fixed by the accepted attachments and conversation binding.
    const keys = new Map([...allowed].map((id, index) => [id, `M${index + 1}`]))
    const byKey = new Map([...keys].map(([id, key]) => [key, id]))
    const keyFor = (id: string) => keys.get(id)
    const resourceFor = (key: string) => {
      const id = byKey.get(key)
      return id && this.active(task, id) ? id : undefined
    }
    const inventory = (selection: readonly string[]) => {
      const rows = this.db.prepare(`SELECT r.id,r.display_name ${materialRows}
        WHERE ${live} AND r.id IN (SELECT value FROM json_each(?))`).all(task, JSON.stringify(selection.filter(id => allowed.has(id)))) as { id: string; display_name: string }[]
      const byId = new Map(rows.map(row => [row.id, row.display_name]))
      return selection.flatMap(id => byId.has(id) ? [{ material_key: keyFor(id)!, display_name: byId.get(id)! }] : [])
    }
    if (!allowed.size) return { tools: [] as HarnessTool[], keyFor, resourceFor, inventory }
    const material = (resource: string) => {
      const row = allowed.has(resource) ? this.active(task, resource) : undefined
      if (!row) return fail('HARNESS_SCOPE_DENIED', 'Use a currently available material_key from the publication contract or list_request_materials.')
      this.checkFile(row)
      return row
    }
    const selection = (input: Readonly<Record<string, unknown>>) => {
      const resource = typeof input.material_key === 'string' ? byKey.get(input.material_key) : input.resource_id
      const source = material(typeof resource === 'string' ? resource : ''), type = binaryPreviewType(source.display_name, source.media_type)
      if (typeof input.version === 'string' && input.version !== source.sha256) return fail('READ_VERSION_CHANGED', 'Use the current version from list_request_materials.')
      if (input.tail === true && input.offset !== undefined) return fail('RESOURCE_RANGE_INVALID', 'Set tail=true or provide a text byte offset, not both.')
      if (type !== 'application/pdf') {
        if (!textMedia.has(source.media_type)) return fail('UNSUPPORTED_REPRESENTATION', 'This material has no text representation. Its original preview is available separately.')
        if (input.page !== undefined || input.derived_resource_id !== undefined) return fail('RESOURCE_RANGE_INVALID', 'The page selector requires a PDF; use a text byte offset.')
        const tail = input.tail === true
        return { source, body: source, start: tail ? Math.max(0, source.byte_length - pageChars) : Number(input.offset ?? 0), end: source.byte_length, tail }
      }
      if (typeof input.page !== 'number' || input.tail) return fail('RESOURCE_RANGE_INVALID', 'Select a one-based PDF page number.')
      const index = this.findIndex(task, source.id, input.derived_resource_id as string | undefined)
      if (!index || index.input.sha256 !== source.sha256) return fail('PDF_INDEX_UNAVAILABLE', 'No matching saved text index. Use the enabled PDF extraction tool with this material as a reference, then retry.')
      const body = this.active(task, index.output.id)
      const range = index.pages.find(page => page.page === input.page)
      if (!body || body.sha256 !== index.output.sha256 || !range || range.start >= range.end) return fail('PDF_PAGE_UNAVAILABLE', 'The selected page has no available indexed text.')
      this.checkFile(body)
      const start = Number(input.offset ?? range.start)
      if (start < range.start || start > range.end) return fail('RESOURCE_RANGE_INVALID', 'Continue with next_offset on the same PDF page.')
      return { source, body, start, end: range.end, tail: false, page: range.page, partial: index.partial }
    }
    const list = (input: Readonly<Record<string, unknown>>, includeKeys = true) => {
      const cursor = Number(input.cursor ?? 0), name = String(input.name_query ?? '')
      const rows = this.db.prepare(`SELECT r.id,r.display_name,r.media_type,r.byte_length,r.sha256 AS version ${materialRows}
        WHERE ${live} AND r.id IN (SELECT value FROM json_each(?)) AND instr(lower(r.display_name),lower(?))>0
        ORDER BY r.id LIMIT 11 OFFSET ?`).all(task, JSON.stringify([...allowed]), name, cursor) as { id: string }[]
      return { items: rows.slice(0, 10).map(row => includeKeys ? { ...row, material_key: keyFor(row.id) } : row), next_cursor: rows.length > 10 ? cursor + 10 : null }
    }
    const tools: HarnessTool[] = [
      {
        definition: { type: 'function', function: { name: 'list_request_materials', description: 'List available authorized materials, their material_key and immutable versions; continue from next_cursor.', parameters: {
          type: 'object', additionalProperties: false, properties: { cursor: offset, name_query: { type: 'string' } },
        } } },
        interruptibleRead: true,
        validateReplay: (input, previous) => {
          const saved = previous as { items?: { material_key?: string }[] } | undefined
          if (saved && JSON.stringify(saved) !== JSON.stringify(list(input, saved.items?.some(row => !!row.material_key))))
            fail('MATERIAL_LIST_CHANGED', 'This cached page changed; ask for the current material list in a new request.')
        },
        run: input => list(input),
      }, {
        definition: { type: 'function', function: { name: 'read_request_material', description: 'Read text or indexed PDF. Use material_key or a listed resource_id. Continue with next_offset, version and (PDF only) derived_resource_id. For a text tail, set tail=true without offset. The returned source_key is for publication.', parameters: {
          type: 'object', oneOf: [{ required: ['material_key'] }, { required: ['resource_id'] }], additionalProperties: false,
          properties: { material_key: { type: 'string', pattern: '^M[1-9][0-9]*$' }, resource_id: id, version: id, offset, tail: { type: 'boolean' }, page: { type: 'integer', minimum: 1 }, derived_resource_id: id },
        } } },
        interruptibleRead: true,
        replayIdentity: ({ material_key, ...input }) => material_key === undefined ? input : { ...input, resource_id: byKey.get(String(material_key)) ?? '' },
        validateReplay: (input, previous) => {
          const read = selection(input), cached = previous as { resource_id?: string; version?: string; derived_resource_id?: string } | undefined
          if (cached && (cached.resource_id !== read.source.id || cached.version !== read.source.sha256 || cached.derived_resource_id !== (read.page === undefined ? undefined : read.body.id)))
            fail('READ_VERSION_CHANGED', 'The previous reading no longer matches the available material version.')
        },
        run: async (input, _signal, scope) => {
          const read = selection(input)
          const valid = () => {
            scope.valid()
            const current = selection(input)
            if (current.source.sha256 !== read.source.sha256 || current.body.id !== read.body.id || current.body.sha256 !== read.body.sha256 || current.start !== read.start || current.end !== read.end)
              fail('READ_VERSION_CHANGED', 'Material or page index changed during reading.')
          }
          const part = await readResourceContent(this.root, read.body, read.start, read.end, pageChars, valid, read.tail)
          if (!(read.page === undefined ? part.text : part.text.replace(/^--- Page \d+ ---\n/, '')).trim() && part.end === read.end && input.offset === undefined)
            return fail('MATERIAL_NO_TEXT', 'The selected material or page has no text to quote.')
          const [round, ordinal] = scope.operationKey.split(':').map(Number)
          const key = `S${round}.${ordinal! + 1}`
          const source_ref: SourceRef = { key, task_id: task, resource_id: read.source.id, version: read.source.sha256, start_offset: part.start, end_offset: part.end,
            ...(read.page !== undefined ? { pdf: { page: read.page, derived_resource_id: read.body.id, derived_version: read.body.sha256 } } : {}) }
          return { material_key: keyFor(read.source.id), source_key: part.text.trim() ? key : null, resource_id: read.source.id, version: read.source.sha256, text: part.text, start_offset: part.start, end_offset: part.end,
            next_offset: part.end < read.end ? part.end : null, citation: part.text.trim() ? `[[${key}]]` : null, source_ref,
            ...(read.page !== undefined ? { original_page: read.page, derived_resource_id: read.body.id, partial_extraction: read.partial } : {}) }
        },
      },
    ]
    return { keyFor, resourceFor, inventory, tools }
  }

  private active(task: string, id: string): Material | undefined {
    return this.db.prepare(`SELECT r.* ${materialRows} WHERE ${live} AND r.id=?`).get(task, id) as Material | undefined
  }

  source(task: string, ref: SourceRef, historical: boolean) {
    const unavailable = () => fail('LEARNING_SOURCE_UNAVAILABLE', 'The original source is no longer available in this task and version.')
    if (task !== ref.task_id) return unavailable()
    const find = (id: string) => historical
      ? this.db.prepare(`SELECT r.* ${materialRows} WHERE t.task_id=? AND k.state!='deleting' AND r.id=?`).get(task, id) as Material | undefined
      : this.active(task, id)
    const source = find(ref.resource_id)
    if (!source || source.sha256 !== ref.version) return unavailable()
    let body = source
    if (ref.pdf) {
      const index = this.findIndex(task, source.id, ref.pdf.derived_resource_id), output = find(ref.pdf.derived_resource_id)
      const page = index?.pages.find(page => page.page === ref.pdf!.page)
      if (!index || index.input.sha256 !== ref.version || !output || output.sha256 !== ref.pdf.derived_version || !page || ref.start_offset < page.start || ref.end_offset > page.end) return unavailable()
      body = output
    }
    if (!Number.isSafeInteger(ref.start_offset) || !Number.isSafeInteger(ref.end_offset) || ref.start_offset < 0 || ref.end_offset <= ref.start_offset || ref.end_offset > body.byte_length) return unavailable()
    this.checkFile(source); if (body.id !== source.id) this.checkFile(body)
    return { source, body }
  }

  async open(task: string, ref: SourceRef): Promise<LearningSource> {
    const { source, body } = this.source(task, ref, true)
    const part = await readResourceContent(this.root, body, ref.start_offset, ref.end_offset, pageChars, () => { this.source(task, ref, true) })
    if (part.end !== ref.end_offset) return fail('LEARNING_SOURCE_UNAVAILABLE', 'The saved range is no longer readable.')
    return { label: source.display_name, text: part.text, ...(ref.pdf ? { original_pdf: { resource_id: source.id, version: ref.version, byte_length: source.byte_length, page: ref.pdf.page } } : {}) }
  }
}

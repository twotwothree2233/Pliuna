import type Database from 'better-sqlite3'
import { ContractError, structuredError } from '../../shared/validation'
import { diagnosticContext, issue } from '../../shared/input-diagnostic'
import { binaryPreviewChunk, binaryPreviewLimit, binaryPreviewType, materialExtension } from '../../shared/material-formats'
import type { LearningMediaResource } from '../../shared/learning-presentation'
import type { HarnessTool } from '../harness/model-turn'
import type { LearningSource, SourceRef } from '../../shared/types'
import type { MaterialPosition } from '../../shared/learning-guidance'
import { materialRemoved } from '../materials/removals'
import { citationMarkup } from '../../shared/formatted-content'
import { readPluginBytes, readResourceContent, type Resource } from '../plugins/resource-reader'
import type { QueryCursors } from '../harness/query-cursors'
import { workspaceResourceSql } from './harness-identity'

type Material = Resource & { display_name: string; media_type: string }
type Index = { input: { id: string; sha256: string }; output: { id: string; sha256: string }; pages: { page: number; start: number; end: number }[]; partial: boolean }
type IndexedPdf = (task: string, pdf: string, requested?: string) => Index | null
const fail = (code: string, message: string): never => { throw new ContractError(code, message) }
const textMedia = new Set(['text/plain', 'text/plain; charset=utf-8'])
const id = { type: 'string', minLength: 1, maxLength: 200 }
const offset = { type: 'integer', minimum: 0 }
const pageChars = 2048
function sourceLines(part: { line?: number; text: string }) {
  if (!part.line) return {}
  return { line: part.line, end_line: part.line + part.text.trimEnd().split('\n').length - 1 }
}

export function passageEvidence(ref: SourceRef, text: string) {
  if (Buffer.byteLength(text) !== ref.end_offset - ref.start_offset) return []
  let offset = ref.start_offset
  return text.split('\n').flatMap((raw, index) => {
    const start = offset
    offset += Buffer.byteLength(raw) + 1
    const passage = raw.trim()
    if (!passage || (ref.pdf && /^--- Page \d+ ---$/.test(passage))) return []
    const start_offset = start + Buffer.byteLength(raw.slice(0, raw.length - raw.trimStart().length))
    const key = `S0${ref.key.slice(1)}${String(index + 1).padStart(4, '0')}`
    const line = ref.line && ref.line + index
    return [{ text: passage, ref: { ...ref, key, start_offset, end_offset: start_offset + Buffer.byteLength(passage),
      ...(line ? { line, end_line: line } : {}) } }]
  })
}
const materialReadDiagnostic = diagnosticContext('read_request_material', 'operation_input', 'resubmit_tool_call')
const badRead = (code: string, field: string, expected: string, fix: string, observed?: string | number): never => {
  throw structuredError(code, materialReadDiagnostic, [{ ...issue(code, `/${field}`, expected, fix), observed }])
}
const importFailureMessages: Record<string, string> = {
  IMPORT_TOO_LARGE: 'The selected file exceeded the import size limit. Ask for a smaller file or an excerpt.',
  IMPORT_UNSAFE_SOURCE: 'The host could not open this source as a safe regular file. Ask the learner to select a regular file.',
  IMPORT_SOURCE_CHANGED: 'The selected file changed during import. Ask the learner to select it again.',
  IMPORT_SOURCE_UNAVAILABLE: 'The selected source could no longer be opened. Ask the learner to select it again.',
  IMPORT_TRANSFER_FAILED: 'The host did not receive a complete transfer. Ask the learner to import the file again.',
  IMPORT_LENGTH_MISMATCH: 'The material transfer ended before it matched the expected byte count. Ask the learner to import it again.',
  IMPORT_FILE_CHANGED: 'The staged file changed before it could be saved. Ask the learner to import it again.',
  IMPORT_SEQUENCE_INVALID: 'The host rejected an invalid transfer chunk or offset. Ask the learner to start a new import.',
  IMPORT_WRITE_FAILED: 'The host could not write the staged material. The material is not available.',
  IMPORT_SAVE_FAILED: 'The host could not save the material. The material is not available.',
  IMPORT_CANCELLED: 'The import was cancelled. It did not make a material available.',
  IMPORT_TASK_STOPPED: 'The task was stopped while importing. It did not make a material available.',
  IMPORT_INTERRUPTED: 'The original import was interrupted. It did not make a material available.',
}
const live = `t.task_id=? AND k.state='active' AND NOT ${materialRemoved('t.task_id', 'r.id')}
  AND ${workspaceResourceSql('t.task_id', 'r.id')}`
const materialRows = 'FROM resources r JOIN task_resources t ON t.resource_id=r.id JOIN tasks k ON k.id=t.task_id'
type MaterialEntry = { id: string; display_name: string; media_type: string; byte_length: number; version: string }
type MaterialCursor = { name: string; refs: Pick<MaterialEntry, 'id' | 'version'>[]; offset: number }

export class LearningMaterials {
  constructor(private db: Database.Database, private root: string, private checkFile: (resource: Material) => void, private findIndex: IndexedPdf) {}

  available(task: string, resource: string): boolean { return !!this.active(task, resource) }

  imports(task: string, operations?: readonly string[]): string[] {
    if (!operations) return this.db.prepare(`SELECT r.id ${materialRows} JOIN library_bindings link ON link.task_id=t.task_id AND link.resource_id=r.id
      WHERE ${live} AND link.active=1 ORDER BY r.id`).pluck().all(task) as string[]
    return this.db.prepare(`SELECT DISTINCT r.id ${materialRows} JOIN actions a ON a.task_id=t.task_id AND r.id=json_extract(a.result_json,'$.resource.id')
      WHERE ${live} AND a.state='ended' AND a.result='success' AND json_extract(a.request_json,'$.type')='material.import'
      AND (? IS NULL OR a.id IN (SELECT value FROM json_each(?))) ORDER BY r.id`)
      .pluck().all(task, operations ? JSON.stringify(operations) : null, operations ? JSON.stringify(operations) : null) as string[]
  }

  importStatus(task: string, operation: string) {
    const row = this.db.prepare(`SELECT state,result,request_json,result_json FROM actions
      WHERE task_id=? AND id=? AND json_extract(request_json,'$.type')='material.import'`).get(task, operation) as
      { state: string; result: string | null; request_json: string; result_json: string | null } | undefined
    if (!row) return { operation_id: operation, state: 'unavailable' as const }
    const display_name = JSON.parse(row.request_json).display_name as string, result = row.result_json ? JSON.parse(row.result_json) : undefined
    if (row.state !== 'ended') return { operation_id: operation, state: 'pending' as const, display_name }
    if (row.result !== 'success') {
      const code: string = result?.code ?? 'IMPORT_INTERRUPTED'
      return { operation_id: operation, state: row.result === 'cancelled' ? 'cancelled' as const : 'failed' as const, display_name, code,
        message: Object.hasOwn(importFailureMessages, code) ? importFailureMessages[code] : 'The import did not produce an available material. Use other available material or ask the learner to reselect it.' }
    }
    const resource_id = result?.resource?.id as string | undefined
    if (!resource_id || !this.available(task, resource_id)) return { operation_id: operation, state: 'unavailable' as const }
    return { operation_id: operation, state: 'available' as const, display_name, resource_id }
  }

  forRequest(task: string, initial: readonly string[], current?: () => readonly string[], cursors?: QueryCursors) {
    const fixed = new Set(initial)
    const allowed = () => current ? new Set(current()) : fixed
    const keys = new Map([...fixed].map((id, index) => [id, `M${index + 1}`]))
    const byKey = new Map([...keys].map(([id, key]) => [key, id]))
    const keyFor = (id: string) => keys.get(id) ?? (current ? `M:${id}` : undefined)
    const resolve = (key: string) => byKey.get(key) ?? (current && key.startsWith('M:') ? key.slice(2) : undefined)
    const resourceFor = (key: string) => {
      const id = resolve(key)
      return id && allowed().has(id) && this.active(task, id) ? id : undefined
    }
    const inventory = (selection: readonly string[]) => {
      const permitted = allowed()
      const rows = this.db.prepare(`SELECT r.id,r.display_name ${materialRows}
        WHERE ${live} AND r.id IN (SELECT value FROM json_each(?))`).all(task, JSON.stringify(selection.filter(id => permitted.has(id)))) as { id: string; display_name: string }[]
      const byId = new Map(rows.map(row => [row.id, row.display_name]))
      return selection.flatMap(id => byId.has(id) ? [{ material_key: keyFor(id)!, display_name: byId.get(id)! }] : [])
    }
    if (!fixed.size && !current) return { tools: [] as HarnessTool[], keyFor, resourceFor, inventory }
    const material = (resource: string) => {
      const row = allowed().has(resource) ? this.active(task, resource) : undefined
      if (!row) return fail('HARNESS_SCOPE_DENIED', 'Use a currently available material_key from the publication contract or list_request_materials.')
      this.checkFile(row)
      return row
    }
    const selection = (input: Readonly<Record<string, unknown>>) => {
      const resource = typeof input.material_key === 'string' ? resolve(input.material_key) : input.resource_id
      const source = material(typeof resource === 'string' ? resource : ''), type = binaryPreviewType(source.display_name, source.media_type)
      if (typeof input.version === 'string' && input.version !== source.sha256)
        return badRead('READ_VERSION_CHANGED', 'version', 'The current authorized material version', 'Refresh list_request_materials, then read using the returned version.')
      if (input.tail === true && input.offset !== undefined)
        return badRead('RESOURCE_RANGE_INVALID', 'offset', 'An offset only when tail is false or omitted', 'Remove offset for a tail read, or remove tail to read from the given offset.')
      const byteStart = (lower: number, upper: number) => {
        const start = Number(input.offset ?? lower)
        if (start < lower || start > upper || !Number.isSafeInteger(start))
          return badRead('RESOURCE_RANGE_INVALID', 'offset', `An integer byte offset from ${lower} through ${upper}`, 'Omit offset to start at the beginning of this selection, or use the most recent next_offset.', start)
        return start
      }
      if (type !== 'application/pdf') {
        if (!textMedia.has(source.media_type)) return fail('UNSUPPORTED_REPRESENTATION', 'This material has no text representation. Its original preview is available separately.')
        if (input.page !== undefined || input.derived_resource_id !== undefined)
          return badRead('RESOURCE_RANGE_INVALID', input.page !== undefined ? 'page' : 'derived_resource_id', 'PDF selectors only on a PDF', 'Remove page and derived_resource_id for this text material.')
        const tail = input.tail === true
        return { source, body: source, start: tail ? Math.max(0, source.byte_length - pageChars) : byteStart(0, source.byte_length), end: source.byte_length, tail }
      }
      if (typeof input.page !== 'number' || input.tail)
        return badRead('RESOURCE_RANGE_INVALID', input.tail ? 'tail' : 'page', 'One PDF page number with tail omitted', 'Set page to a one-based PDF page number and omit tail.')
      const index = this.findIndex(task, source.id, input.derived_resource_id as string | undefined)
      if (!index || index.input.sha256 !== source.sha256) return fail('PDF_INDEX_UNAVAILABLE', 'No matching saved text index. Use the enabled PDF extraction tool with this material as a reference, then retry.')
      const body = this.active(task, index.output.id)
      const range = index.pages.find(page => page.page === input.page)
      if (!body || body.sha256 !== index.output.sha256 || !range || range.start >= range.end) return fail('PDF_PAGE_UNAVAILABLE', 'The selected page has no available indexed text.')
      this.checkFile(body)
      const start = byteStart(range.start, range.end)
      return { source, body, start, end: range.end, tail: false, page: range.page, partial: index.partial }
    }
    const list = (input: Readonly<Record<string, unknown>>) => {
      const cursor = Number(input.cursor ?? 0), name = String(input.name_query ?? '')
      const rows = this.db.prepare(`SELECT r.id,r.display_name,r.media_type,r.byte_length,r.sha256 AS version ${materialRows}
        WHERE ${live} AND r.id IN (SELECT value FROM json_each(?)) AND instr(lower(r.display_name),lower(?))>0
        ORDER BY r.id LIMIT 11 OFFSET ?`).all(task, JSON.stringify([...allowed()]), name, cursor) as MaterialEntry[]
      return { items: rows.slice(0, 10).map(row => ({ ...row, material_key: keyFor(row.id) })), next_cursor: rows.length > 10 ? cursor + 10 : null }
    }
    const entries = (name: string) => this.db.prepare(`SELECT r.id,r.display_name,r.media_type,r.byte_length,r.sha256 AS version ${materialRows}
      WHERE ${live} AND r.id IN (SELECT value FROM json_each(?)) AND instr(lower(r.display_name),lower(?))>0 ORDER BY r.id`)
      .all(task, JSON.stringify([...allowed()]), name) as MaterialEntry[]
    const liveList = (input: Readonly<Record<string, unknown>>) => {
      const name = String(input.name_query ?? '')
      const snapshot = typeof input.cursor === 'string' ? cursors!.load<MaterialCursor>(input.cursor)
        : { name, refs: entries(name).map(({ id, version }) => ({ id, version })), offset: 0 }
      if (input.name_query !== undefined && snapshot.name !== name) return fail('HARNESS_CURSOR_INVALID', 'Use the original query with its cursor.')
      const byId = new Map(entries(snapshot.name).map(row => [row.id, row]))
      const items: (MaterialEntry & { material_key: string })[] = []
      let next = snapshot.offset
      while (items.length < 10 && next < snapshot.refs.length) {
        const ref = snapshot.refs[next++]!, row = byId.get(ref.id)
        if (row?.version === ref.version) items.push({ ...row, material_key: keyFor(ref.id)! })
      }
      return { items, next_cursor: next < snapshot.refs.length ? cursors!.save({ ...snapshot, offset: next }) : null }
    }
    const tools: HarnessTool[] = [
      {
        definition: { type: 'function', function: { name: 'list_request_materials', description: 'List available authorized materials, their material_key and immutable versions; continue from next_cursor.', parameters: {
          type: 'object', additionalProperties: false, properties: { cursor: cursors ? id : offset, name_query: { type: 'string' } },
        } } },
        interruptibleRead: true, refreshResult: !!cursors,
        validateReplay: (input, previous) => {
          if (cursors && typeof input.cursor === 'string') cursors.load<MaterialCursor>(input.cursor)
          const permitted = allowed()
          for (const item of (previous as {items?:MaterialEntry[]} | undefined)?.items ?? []) {
            if (!permitted.has(item.id) || this.active(task,item.id)?.sha256 !== item.version)
              fail('LEARNING_SOURCE_UNAVAILABLE', 'A material from this page is no longer authorized.')
          }
        },
        run: input => cursors ? liveList(input) : list(input),
      }, {
        definition: { type: 'function', function: { name: 'read_request_material', description: 'Read text or indexed PDF. Use material_key or a listed resource_id. Continue with next_offset, version and (PDF only) derived_resource_id. For a text tail, set tail=true without offset. passage_citations maps each citation marker to its exact source passage. Copy the marker supporting each claim. Use citation only for the entire excerpt.', parameters: {
          type: 'object', oneOf: [{ required: ['material_key'] }, { required: ['resource_id'] }], additionalProperties: false,
          properties: { material_key: current ? id : { type: 'string', pattern: '^M[1-9][0-9]*$' }, resource_id: id, version: id, offset, tail: { type: 'boolean' }, page: { type: 'integer', minimum: 1 }, derived_resource_id: id },
        } } },
        interruptibleRead: true, refreshResult: !!cursors,
        replayIdentity: ({ material_key, ...input }) => material_key === undefined ? input : { ...input, resource_id: resolve(String(material_key)) ?? '' },
        validateReplay: (input, previous) => {
          const cached = previous as { resource_id?: string; version?: string; derived_resource_id?: string; source_ref?: SourceRef } | undefined
          if (cached?.source_ref && current) {
            if (!allowed().has(cached.source_ref.resource_id)) return fail('HARNESS_SCOPE_DENIED', 'The previous material is no longer authorized.')
            this.source(task, cached.source_ref, false)
            return
          }
          const read = selection(input)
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
          const part = await readResourceContent(this.root, read.body, read.start, read.end, pageChars, valid, read.tail, read.page === undefined)
          if (!(read.page === undefined ? part.text : part.text.replace(/^--- Page \d+ ---\n/, '')).trim() && part.end === read.end && input.offset === undefined)
            return fail('MATERIAL_NO_TEXT', 'The selected material or page has no text to quote.')
          const [round, ordinal] = scope.operationKey.split(':').map(Number)
          const key = `S${round}.${ordinal! + 1}`
          const source_ref: SourceRef = { key, task_id: task, resource_id: read.source.id, version: read.source.sha256, start_offset: part.start, end_offset: part.end, ...sourceLines(part),
            ...(read.page !== undefined ? { pdf: { page: read.page, derived_resource_id: read.body.id, derived_version: read.body.sha256 } } : {}) }
          const passages = passageEvidence(source_ref, part.text)
          return { material_key: keyFor(read.source.id), source_key: part.text.trim() ? key : null, resource_id: read.source.id, version: read.source.sha256, text: part.text, start_offset: part.start, end_offset: part.end,
            ...(passages.length > 1 || read.page !== undefined ? { passage_citations: Object.fromEntries(passages.map(item => [`[[${item.ref.key}]]`, item.text])) } : {}),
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

  media(task: string, id: string, kind: 'image' | 'audio'): LearningMediaResource | undefined {
    const row = this.active(task, id)
    if (!row || !row.byte_length || row.byte_length > binaryPreviewLimit) return undefined
    const mime = kind === 'image' ? binaryPreviewType(row.display_name, row.media_type) : ({ wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg' } as Record<string, string>)[materialExtension(row.display_name)]
    if (!mime?.startsWith(`${kind}/`) || kind === 'audio' && ![mime, 'application/octet-stream'].includes(row.media_type)) return undefined
    this.checkFile(row)
    return { resource_id: id, version: row.sha256, byte_length: row.byte_length, mime }
  }

  exportImage(task: string, resource: LearningMediaResource): Material | undefined {
    const current = this.media(task, resource.resource_id, 'image')
    if (!current || current.version !== resource.version || current.mime !== resource.mime || current.byte_length !== resource.byte_length) return undefined
    return this.active(task, resource.resource_id)
  }

  mediaChunk(task: string, resource: LearningMediaResource, offset: number, authorize: () => void) {
    const invalid = () => fail('LEARNING_SOURCE_UNAVAILABLE', 'The bound media is unavailable in its original version.')
    const valid = () => {
      authorize()
      const current = this.media(task, resource.resource_id, resource.mime.startsWith('audio/') ? 'audio' : 'image')
      if (!current || current.version !== resource.version || current.mime !== resource.mime || current.byte_length !== resource.byte_length) invalid()
    }
    valid()
    const row = this.active(task, resource.resource_id) ?? invalid()
    return readPluginBytes(this.root, row, offset, binaryPreviewChunk, valid).then(({ sha256: _version, ...chunk }) => ({ ...chunk, mime: resource.mime }))
  }

  async positionForPage(task: string, id: string, version: string, number: number): Promise<MaterialPosition> {
    const index = this.findIndex(task, id), page = index?.pages.find(item => item.page === number)
    if (!index || index.input.sha256 !== version || !page || page.start >= page.end)
      return fail('PDF_INDEX_UNAVAILABLE', 'Extract text for this PDF page before asking about its content.')
    const pdf = { page: number, derived_resource_id: index.output.id, derived_version: index.output.sha256 }
    const ref = { key: 'S0.1', task_id: task, resource_id: id, version, start_offset: page.start, end_offset: page.end, pdf }
    const { body } = this.source(task, ref, false)
    const part = await readResourceContent(this.root, body, page.start, page.end, pageChars, () => { this.source(task, ref, false) })
    const excerpt = [...part.text].reduce<{ end: number; full: boolean }>((range, point) => {
      if (range.full) return range
      const next = range.end + Buffer.byteLength(point)
      return next - part.start <= pageChars ? { end: next, full: false } : { end: range.end, full: true }
    }, { end: part.start, full: false })
    return { resource_id: id, version, start: part.start, end: excerpt.end, pdf }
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

  async open(task: string, ref: SourceRef, historical = true, display = false): Promise<LearningSource> {
    const { source, body } = this.source(task, ref, historical)
    const markdown = display && !ref.pdf && ['md', 'markdown', 'tex'].includes(materialExtension(source.display_name))
    const radius = 16 * 1024
    const start = Math.max(0, ref.start_offset - radius), end = Math.min(body.byte_length, ref.end_offset + radius)
    const before = markdown ? Buffer.alloc(ref.start_offset - start) : undefined
    const after = markdown ? Buffer.alloc(end - ref.end_offset) : undefined
    const part = await readResourceContent(this.root, body, ref.start_offset, ref.end_offset, pageChars, () => { this.source(task, ref, historical) }, false, !ref.pdf,
      before && after ? (chunk, position) => {
        if (position >= end || position + chunk.length <= start) return
        if (position < ref.start_offset) chunk.copy(before, Math.max(0, position - start), Math.max(0, start - position))
        if (position + chunk.length > ref.end_offset) chunk.copy(after, Math.max(0, position - ref.end_offset), Math.max(0, ref.end_offset - position))
      } : undefined)
    if (part.end !== ref.end_offset) return fail('LEARNING_SOURCE_UNAVAILABLE', 'The saved range is no longer readable.')
    const display_markup = before && after ? citationMarkup(before.toString(), part.text, after.toString()) : undefined
    return { label: source.display_name, text: part.text, ...sourceLines(part), ...(display_markup && display_markup !== part.text ? { display_markup } : {}),
      ...(display && !ref.pdf && !historical ? { original_text: { resource_id: source.id, version: ref.version, start_offset: part.start, end_offset: part.end } } : {}),
      ...(ref.pdf ? { original_pdf: { resource_id: source.id, version: ref.version, byte_length: source.byte_length, page: ref.pdf.page } } : {}) }
  }
}

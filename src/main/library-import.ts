import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { LibraryImport } from '../shared/library'
import { validateIpc } from '../shared/validation'
import type { MaterialSources } from './material-sources'

export class DroppedFiles {
  private pending = new Map<string, string>()
  private expiry?: NodeJS.Timeout
  clear() { this.pending.clear(); clearTimeout(this.expiry) }
  issue(paths: string[]) {
    this.clear()
    if (!Array.isArray(paths) || paths.length > 50 || paths.some(path => typeof path !== 'string' || !isAbsolute(path))) throw Error('IMPORT_UNSAFE_SOURCE')
    this.expiry = setTimeout(() => this.clear(), 30000)
    return paths.map(path => { const token = randomUUID(); this.pending.set(token, path); return token })
  }
  consume(handles: string[]) {
    if (!Array.isArray(handles) || !handles.length || new Set(handles).size !== handles.length || handles.some(key => !this.pending.has(key))) throw Error('IMPORT_UNSAFE_SOURCE')
    const files = handles.map(key => this.pending.get(key)!)
    this.clear()
    return files
  }
}

export async function publicText(url: string, kind: 'web' | 'subtitle') {
  const target = new URL(url)
  if (url.length > 2048 || target.protocol !== 'https:' || target.username || target.password || target.port || target.search || target.hash) throw Error('IMPORT_LINK')
  const wiki = /^(zh|en)\.wikipedia\.org$/.test(target.hostname) && /^\/wiki\/[^/]+$/.test(target.pathname) && kind === 'web'
  if (!wiki && !(target.hostname === 'raw.githubusercontent.com' && (kind === 'subtitle' ? /\.(srt|vtt)$/i : /\.(md|txt)$/i).test(target.pathname))) throw Error('IMPORT_LINK')
  const title = decodeURIComponent(target.pathname.split('/').at(-1)!)
  if (wiki) {
    target.pathname = '/w/api.php'
    target.search = new URLSearchParams({ action: 'query', titles: title, format: 'json', prop: 'extracts', explaintext: '1' }).toString()
  }
  const response = await fetch(target, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Pliuna/0.1 (local reader)' } })
  if (!response.ok || !response.body) throw Error('IMPORT_LINK')
  const reader = response.body.getReader(), decoder = new TextDecoder('utf8', { fatal: true })
  let result = '', size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.length
      if (size > 262144) throw Error('IMPORT_LINK')
      result += decoder.decode(part.value, { stream: true })
    }
    result += decoder.decode()
  } finally { await reader.cancel() }
  if (wiki) result = Object.values<{ extract?: string }>(JSON.parse(result).query.pages)[0]?.extract ?? ''
  if (kind === 'subtitle') result = result.split(/\r?\n/).filter(line => !/^WEBVTT|^\d+$|-->/.test(line)).join('\n').trim()
  if (!result.trim()) throw Error('IMPORT_LINK')
  return { display_name: `${kind === 'subtitle' ? '字幕' : '网页'} · ${title}`.slice(0,200), text: result }
}

export async function importLibrary(request: LibraryImport, drops: DroppedFiles, sources: MaterialSources, call: (input: Record<string, unknown>) => Promise<any>) {
  const { registration, task_id, action } = request
  const fields = { pick: [], text: ['title','text'], drop: ['file_handles'], link: ['url','confirm','kind'] }
  if (!Object.hasOwn(fields, action) || !registration?.batch_id?.startsWith('material-v2:') || ('task_id' in request && typeof task_id !== 'string') || Object.keys(request).some(key => !['type','registration','task_id','action',...fields[action]].includes(key))) throw Error('INVALID_REQUEST')
  const base = { registration, task_id: task_id ?? randomUUID() }
  validateIpc({ type: 'material.pick', ...base })
  const paths = action === 'drop' ? drops.consume(request.file_handles) : undefined
  if (action === 'link' && (request.confirm !== true || !['subtitle','web'].includes(request.kind) || typeof request.url !== 'string')) throw Error('INVALID_REQUEST')
  const content = action === 'link' ? await publicText(request.url, request.kind).catch(() => { throw Error('IMPORT_LINK') }) : action === 'text' ? { display_name: request.title, text: request.text } : undefined
  const input = validateIpc(content ? { ...base, type: 'material.text', ...content } : { ...base, type: 'material.pick' })
  if (!task_id) {
    const entries = content ? [{ display_name: content.display_name, body: Buffer.from(content.text).toString('base64'), textual: true }] : await sources.standalone(paths)
    if (!entries.length) return { cancelled: true, items: [] }
    return call({ type: 'host.library.standalone', entries, operation_key: registration.batch_id, expected_epoch: registration.expected_epoch, workspace_generation: registration.workspace_generation })
  }
  const result = await sources.start(input, paths)
  return { ...result, items: result.items.map((item: { operation_id: string }) => ({ ...item, id: item.operation_id, job_id: item.operation_id })) }
}

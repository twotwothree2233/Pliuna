import type Database from 'better-sqlite3'
import { crc32 } from 'node:zlib'
import { fromBuffer, type Entry } from 'yauzl'
import { skillBytes, skillCount, type SkillTransfer } from '../shared/skill-package'
import { ContractError } from '../shared/validation'
import defaults from '../shared/contracts/development-defaults.json'

function invalid(): never { throw new ContractError('INVALID_SKILL_PACKAGE', 'Invalid or oversized skill package') }
function decode(value: string) {
  if (typeof value !== 'string') invalid()
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) invalid()
  return bytes
}
function pathOf(value: string) {
  if (typeof value !== 'string' || !value || value.length > 320 || /[\\:\x00-\x1f\x7f]/.test(value)) invalid()
  const parts = value.normalize('NFC').split('/')
  if (parts.length > 24 || parts.some(part => !part || part.startsWith('.') || /[. ]$/.test(part))) invalid()
  return parts.join('/')
}

async function unpack(bytes: Buffer, add: (name: string, body: Buffer) => void) {
  if (bytes.length > skillBytes) invalid()
  await new Promise<void>((resolve, reject) => {
    fromBuffer(bytes, { lazyEntries: true, strictFileNames: true }, (error, archive) => {
      if (error) return reject(error)
      const stop = () => { archive.close(); reject(new Error('Invalid ZIP')) }
      if (archive.entryCount > skillCount * 2) return stop()
      let remaining = skillBytes
      archive.on('error', stop)
      archive.on('end', () => { archive.close(); resolve() })
      archive.on('entry', (entry: Entry) => {
        const directory = entry.fileName.endsWith('/')
        const mode = entry.externalFileAttributes >>> 16 & 0xf000
        if (entry.isEncrypted() || mode && mode !== (directory ? 0x4000 : 0x8000) || entry.uncompressedSize > remaining) return stop()
        try { pathOf(directory ? entry.fileName.slice(0, -1) : entry.fileName) } catch { return stop() }
        if (directory) return archive.readEntry()
        archive.openReadStream(entry, (failure, stream) => {
          if (failure) return stop()
          const chunks: Buffer[] = []
          stream.on('error', stop)
          stream.on('data', (chunk: Buffer) => {
            remaining -= chunk.length
            if (remaining < 0) { stream.destroy(); return stop() }
            chunks.push(chunk)
          })
          stream.on('end', () => {
            const body = Buffer.concat(chunks)
            if (crc32(body) !== entry.crc32) return stop()
            try { add(entry.fileName, body) } catch { return stop() }
            archive.readEntry()
          })
        })
      })
      archive.readEntry()
    })
  })
}

export async function parsePackage(bytes: Buffer, format: 'folder' | 'zip') {
  const entries = new Map<string, Buffer>(), seen = new Set<string>()
  let remaining = skillBytes
  function add(raw: string, body: Buffer) {
    const path = pathOf(raw), key = path.toLowerCase()
    remaining -= body.length
    if (remaining < 0 || seen.has(key) || seen.size >= skillCount) invalid()
    seen.add(key)
    entries.set(path, body)
  }
  try {
    if (format === 'zip') await unpack(bytes, add)
    else if (format === 'folder') {
      const items = JSON.parse(bytes.toString('utf8'))
      if (!Array.isArray(items) || items.length > skillCount) invalid()
      for (const item of items) add(item.path, decode(item.body))
    } else invalid()
    const roots = [...entries.keys()].filter(path => /(^|\/)skill\.md$/i.test(path))
    if (roots.length !== 1) invalid()
    const prefix = roots[0]!.slice(0, -8), files = new Map<string, Buffer>()
    for (const [path, body] of entries) {
      if (!path.startsWith(prefix)) invalid()
      files.set(path === roots[0] ? 'SKILL.md' : path.slice(prefix.length), body)
    }
    const main = files.get('SKILL.md')!
    if (main.length > defaults.data.object_bytes) invalid()
    return { files, directory: prefix.split('/').at(-2), source: new TextDecoder('utf8', { fatal: true }).decode(main) }
  } catch { return invalid() }
}

type Pending = { db: Database.Database; chunks: Buffer[]; size: number; files?: Map<string, Buffer>; busy?: boolean; updated: number }

export class SkillPackages {
  private readonly pending = new Map<string, Pending>()
  persist(db: Database.Database, id: string) {
    const current = this.pending.get(id)
    if (current?.db !== db || !current.files || current.busy) return invalid()
    const insert = db.prepare('INSERT INTO skill_files VALUES(?,?,?)')
    for (const [path, body] of current.files) insert.run(id, path, body)
  }
  release(id: string) {
    this.pending.delete(id)
  }
  async handle(db: Database.Database, input: SkillTransfer) {
    const { id, action } = input
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) invalid()
    const now = Date.now()
    for (const [key, item] of this.pending) if (item.db !== db || !item.busy && now - item.updated > 30 * 60_000) this.release(key)
    if (action === 'chunk' && input.index === 0) {
      if (this.pending.has(id) || this.pending.size >= 4 || db.prepare('SELECT 1 FROM skill_files WHERE package_id=?').get(id)) invalid()
      this.pending.set(id, { db, chunks: [], size: 0, updated: now })
    }
    const current = this.pending.get(id)
    if (!current || current.busy) return invalid()
    current.updated = now
    if (action === 'discard') { this.release(id); return {} }
    if (action === 'save' && current.files) {
      db.transaction(() => this.persist(db, id))()
      this.release(id)
      return {}
    }
    if (current.files) invalid()
    if (action === 'chunk' && input.index === current.chunks.length && input.index < 64) {
      const chunk = decode(input.body)
      current.size += chunk.length
      if (!chunk.length || current.size > 24 * 1024 * 1024) invalid()
      current.chunks.push(chunk)
      return {}
    }
    if (action !== 'preview' || current.chunks.length !== input.count) invalid()
    current.busy = true
    try {
      const { files, source, directory } = await parsePackage(Buffer.concat(current.chunks), input.format)
      current.files = files
      return { id, source, directory, files: [...files.keys()].sort() }
    } catch (error) {
      this.release(id)
      throw error
    } finally { current.chunks = []; current.busy = false }
  }
}

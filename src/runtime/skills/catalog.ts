import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { teachingMethods, type SkillRequest, type SkillDetail, type SkillRef, type SkillItem } from '../../shared/skill-package'
import defaults from '../../shared/contracts/development-defaults.json'
import { ContractError } from '../../shared/validation'
import type { SkillPackages } from '../skill-package'
import { domainSkills } from './registry'

const builtins: SkillDetail[] = [
  ...teachingMethods.map(method => ({ ...method, id: `builtin:${method.name}`, revision: 1, source: 'method' as const, enabled: true })),
  ...domainSkills.map(domain => ({ ...domain, source: 'domain' as const, enabled: true })),
]
const reserved = new Set(['model', 'usage', 'attach', 'skills', ...builtins.map(item => item.name)])
const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex')
const invalid = (): never => { throw new ContractError('INVALID_INPUT', 'Invalid skill request.') }
const unavailable = (): never => { throw new ContractError('SKILL_UNAVAILABLE', 'Select an available skill and start a new request.') }
const conflict = (): never => { throw new ContractError('SKILL_REVISION_CONFLICT', 'Reload skills and select the current version.') }
const uuid = (value: unknown) => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)
const version = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0
type State = SkillRef & { enabled: number; deleted: number }

export function skillRevocations(db: Database.Database, selected?: string) {
  const query = db.prepare(`SELECT id FROM skill_catalog WHERE id GLOB 'builtin:*' AND enabled=0
    UNION ALL SELECT id FROM skill_catalog WHERE id=? AND enabled=0`).pluck()
  return () => query.all(selected ?? null) as string[]
}

function detail(db: Database.Database, id: string, revision?: number): SkillDetail {
  if (typeof id !== 'string' || revision !== undefined && !version(revision)) return invalid()
  const state = db.prepare('SELECT * FROM skill_catalog WHERE id=?').get(id) as State | undefined
  if (state?.deleted) return unavailable()
  const builtin = builtins.find(item => item.id === id)
  const current = state?.revision ?? builtin?.revision
  if (!current) return unavailable()
  const enabled = state ? !!state.enabled : true
  if (builtin) {
    if (revision && current !== revision) return conflict()
    return { ...builtin, revision: current, enabled }
  }
  const row = db.prepare('SELECT id,revision,name,description,instructions,package_id FROM skill_revisions WHERE id=? AND revision=?')
    .get(id, revision ?? current) as SkillDetail | undefined
  if (!row) return conflict()
  if (row.package_id && !db.prepare("SELECT 1 FROM skill_files WHERE package_id=? AND path='SKILL.md'").get(row.package_id)) return unavailable()
  return { ...row, enabled, source: 'user' }
}

export function resolveSkills(db: Database.Database, refs: SkillRef[] = [], admission = false) {
  const domains: SkillRef[] = []
  let method: SkillDetail | undefined
  for (const ref of refs) {
    const item = detail(db, ref.id, admission ? undefined : ref.revision)
    if (!item.enabled) return unavailable()
    if (item.revision !== ref.revision) return conflict()
    if (item.source === 'domain') domains.push({ id: item.id, revision: domainSkills.find(domain => domain.id === item.id)!.revision })
    else if (method) return invalid()
    else method = item
  }
  return { method, domains }
}

export function manageSkills(db: Database.Database, packages: SkillPackages, input: SkillRequest, generation: string, progressive: boolean) {
  const fields = (...allowed: string[]) => {
    if (Object.keys(input).some(key => key !== 'type' && !allowed.includes(key))) invalid()
  }
  if (input.type === 'host.skills.get') {
    fields('id', 'revision', 'offset')
    const item = detail(db, input.id, input.revision)
    const offset = input.offset ?? 0, size = 8192
    const description = Array.from(item.description), instructions = Array.from(item.instructions)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset && (!input.revision || offset >= Math.max(description.length, instructions.length))) return invalid()
    if (!offset && item.package_id) item.files = db.prepare('SELECT path FROM skill_files WHERE package_id=? ORDER BY path').pluck().all(item.package_id) as string[]
    return { ...item, description: description.slice(offset, offset + size).join(''), instructions: instructions.slice(offset, offset + size).join(''),
      next_offset: offset + size < Math.max(description.length, instructions.length) ? offset + size : null }
  }
  if (input.type === 'host.skills.list') {
    fields('source', 'query', 'cursor')
    if (input.query !== undefined && typeof input.query !== 'string' || input.source !== undefined && !['domain','method','user'].includes(input.source)) return invalid()
    const items: SkillItem[] = builtins.map(({ id, name, description, source }) => {
      const { enabled, revision } = detail(db, id)
      return { id, name, description, source, enabled, revision, ...(!progressive && source === 'domain' && { unavailable: 'SKILL_PROGRESSIVE_REQUIRED' }) }
    })
    const users = db.prepare(`SELECT c.id,c.revision,c.name,c.enabled,substr(r.description,1,512) description FROM skill_catalog c
      JOIN skill_revisions r ON c.id=r.id AND c.revision=r.revision WHERE c.deleted=0 ORDER BY c.rowid DESC`).all() as SkillItem[]
    items.push(...users.map(item => ({ ...item, enabled: !!item.enabled, source: 'user' as const })))
    const catalog_revision = hash(items)
    const query = input.query?.trim().toLowerCase() ?? ''
    const results = items.filter(item => (!input.source || item.source === input.source) && `${item.name} ${item.description}`.toLowerCase().includes(query))
    const prefix = hash([catalog_revision, query, input.source]) + ':'
    const offset = input.cursor === undefined ? 0 : Number(String(input.cursor).slice(prefix.length))
    if (input.cursor !== undefined && (input.cursor !== prefix + offset || !version(offset) || offset >= results.length)) return conflict()
    return { catalog_revision, items: results.slice(offset, offset + 32), next_cursor: offset + 32 < results.length ? prefix + (offset + 32) : null }
  }
  if (input.workspace_generation !== generation) throw new ContractError('STALE_WORKSPACE', 'Reload the current workspace.')
  if (!uuid(input.operation_id)) return invalid()
  const save = input.type === 'host.skills.save'
  const common = ['operation_id','workspace_generation','id','expected_revision']
  if (save) fields(...common, 'name','description','instructions','package_id','migrate')
  else if (input.type === 'host.skills.set_enabled' && typeof input.enabled === 'boolean') fields(...common, 'enabled')
  else if (input.type === 'host.skills.delete') fields(...common)
  else return invalid()
  const digest = hash(Object.entries(input).filter(([key]) => key !== 'operation_id' && key !== 'workspace_generation').sort())
  const operation = save && input.migrate ? `migration:${digest}` : input.operation_id
  const receipt = db.transaction(() => {
    const prior = db.prepare('SELECT digest,id,revision FROM skill_operations WHERE operation_id=?').get(operation) as (SkillRef & { digest: string }) | undefined
    if (prior) return prior.digest === digest ? { id: prior.id, revision: prior.revision } : conflict()
    const current = input.id === undefined && save ? undefined : detail(db, input.id!)
    if (current?.revision !== input.expected_revision) return conflict()
    const id = current?.id ?? `user:${randomUUID()}`, revision = (current?.revision ?? 0) + 1
    const enabled = input.type === 'host.skills.set_enabled' ? input.enabled : current?.enabled ?? true
    const deleted = input.type === 'host.skills.delete'
    if (current && current.source !== 'user' && (save || deleted || current.source === 'domain' && !progressive)) return unavailable()
    let name = current?.name ?? ''
    if (save) {
      if (input.migrate !== undefined && (input.migrate !== true || current) || typeof input.name !== 'string' || input.name.length > 64 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(input.name)) return invalid()
      for (const value of [input.description, input.instructions]) if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > defaults.data.object_bytes) return invalid()
      name = input.name
      for (let index = 1; reserved.has(name) || db.prepare('SELECT 1 FROM skill_catalog WHERE name=? AND deleted=0 AND id<>?').get(name, id); index++) {
        if (!input.migrate) throw new ContractError('SKILL_NAME_CONFLICT', '已有同名技能，请更换名称。')
        const suffix = `-${index}`
        name = input.name.slice(0, 64 - suffix.length).replace(/-$/, '') + suffix
      }
      if (input.package_id !== undefined) {
        if (!uuid(input.package_id)) return invalid()
        if (input.package_id !== current?.package_id) {
          if (!input.migrate) packages.persist(db, input.package_id)
          else if (!db.prepare("SELECT 1 FROM skill_files WHERE package_id=? AND path='SKILL.md'").get(input.package_id) ||
            db.prepare('SELECT 1 FROM skill_revisions WHERE package_id=?').get(input.package_id)) return unavailable()
        }
      }
    }
    db.prepare(`INSERT INTO skill_catalog VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, revision=excluded.revision, enabled=excluded.enabled, deleted=excluded.deleted`)
      .run(id, name, revision, Number(enabled && !deleted), Number(deleted))
    if (deleted) {
      db.prepare(`DELETE FROM skill_files WHERE package_id IN (SELECT package_id FROM skill_revisions WHERE id=?)
        AND NOT EXISTS (SELECT 1 FROM requests WHERE json_extract(input_json,'$.learning_workspace.skill.package_id')=skill_files.package_id)`).run(id)
      db.prepare(`DELETE FROM skill_revisions WHERE id=? AND NOT EXISTS
        (SELECT 1 FROM skill_files WHERE skill_files.package_id=skill_revisions.package_id)`).run(id)
    }
    if (!deleted && (!current || current.source === 'user')) {
      const body = save ? input : current!
      db.prepare('INSERT INTO skill_revisions VALUES(?,?,?,?,?,?,?)').run(id, revision, name, body.description, body.instructions, body.package_id ?? null, digest)
    }
    db.prepare('INSERT INTO skill_operations VALUES(?,?,?,?)').run(operation, digest, id, revision)
    return { id, revision }
  }).immediate()
  if (save && input.package_id) packages.release(input.package_id)
  return receipt
}

import '../helpers/synthetic-file-integrity'
import { afterEach, expect, it, vi } from 'vitest'
import { RuntimeStore as LegacyRuntimeStore } from 'legacy-trellis-runtime'
import Database from 'better-sqlite3'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applicationDirectory } from '../../src/main/application-data'
import { saveExport } from '../../src/main/export-save'
import { RuntimeStore } from '../../src/runtime/store'
import { digest } from '../../src/runtime/resources'
import { readBusinessSchema } from '../../src/runtime/schema-upgrade'
import type { Bundle } from '../../src/shared/contracts.generated'
import { closeStorageFixture, fixtureStorageOperation, openStorageFixture } from '../helpers/business-fixture'

type Row = Record<string, any>
const homes: string[] = []
let current: RuntimeStore | undefined
afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs()
  try { current?.close() } finally { current = undefined; for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true }) }
})
function call(store: RuntimeStore, type: string, fields: Row = {}): any { return store.handle({ type, ...fields } as any) }
const state = (store: RuntimeStore): Row => call(store, 'maintenance.status')
const begin = (store: RuntimeStore): string => call(store, 'maintenance.begin').reservation.token
function database<T>(root: string, file: string, read: (db: Database.Database) => T): T {
  const db = new Database(join(root, file), { readonly: true, fileMustExist: true })
  try { return read(db) } finally { db.close() }
}
const control = (root: string): Row => database(root, 'restore-control.sqlite', db => JSON.parse((db.prepare('SELECT manifest FROM restore_control WHERE id=1').get() as Row).manifest))
const point = async (store: RuntimeStore): Promise<Row> => call(store, 'maintenance.create', { token: begin(store), inputs_saved: true, replace_id: state(store).active?.id ?? null })
const restore = async (store: RuntimeStore): Promise<Row> => {
  const active = state(store).active
  return call(store, 'maintenance.restore', { token: begin(store), point_id: active.id, database_sha256: active.database_sha256, inputs_saved: true, confirm_replace_newer_data: true })
}
function write(store: InstanceType<typeof LegacyRuntimeStore>, task: string, input: Row): any {
  vi.useFakeTimers()
  const run = store.start(task, 'held fixture', 'fixture', [])
  try { return store.modelTool(task, run, { type: 'write', input }) }
  finally { call(store, 'run.cancel', { task_id: task, run_id: run }); vi.useRealTimers() }
}
function resource(store: InstanceType<typeof LegacyRuntimeStore>, task: string, text: string): string {
  return write(store, task, { type: 'resource.create', display_name: '旧版资料', content: { type: 'text', text } }).data.id
}
function retire(store: RuntimeStore, file: string, interrupt = false): Row {
  const token = begin(store), preview = call(store, 'maintenance.replica.preview', { token, replica_id: digest(Buffer.from(file)), inputs_saved: true })
  const fault = interrupt ? vi.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw Object.assign(Error('fixture busy'), { code: 'EBUSY' }) }) : undefined
  try { return call(store, 'maintenance.replica.execute', { token, operation_id: preview.id, inputs_saved: true, confirm_retire_replica: true }) }
  finally { fault?.mockRestore() }
}

// Every persisted recovery, retirement and export record below is written by
// the frozen pre-rename RuntimeStore. No current database is renamed or edited.
async function legacyProfile(outcome: 'completed' | 'rolled_back' = 'completed') {
  if (process.platform === 'win32') vi.stubEnv('TRELLIS_TEST_FILE_IDENTITIES', 'decimal-v2')
  const home = fs.mkdtempSync(join(tmpdir(), 'pliuna-legacy-upgrade-')); homes.push(home)
  const root = join(home, '.trellis')
  let previous = new LegacyRuntimeStore(root)
  try {
    const task = previous.create('更名前的任务').task.id
    const originalResource = resource(previous, task, 'LEGACY_ORIGINAL_RESOURCE')
    const bundle: Bundle = { profile: 'managed-v1', html: '<section id="lesson">LEGACY_LESSON</section>', css: '', state: { schema: { type: 'object', additionalProperties: false, properties: {} }, initial: {}, compatibility_version: 'v1' }, forms: [], behaviors: [], references: [], export: [{ id: 'lesson', category: 'learning', source: { type: 'element', element_id: 'lesson' } }] }
    const surface = previous.snapshot(task).surface
    write(previous, task, { type: 'surface.update', surface_id: surface.id, expected_revision: surface.revision, operations: [{ type: 'view.create', client_ref: 'legacy', slot_id: 'main', bundle: { type: 'inline', bundle } }] })
    const first = (await point(previous)).active
    const newerTask = previous.create('旧恢复点之后的任务').task.id
    const newerResource = resource(previous, newerTask, 'LEGACY_ROLLBACK_ONLY_RESOURCE')
    if (outcome === 'completed') await restore(previous)
    else {
      const pragma = Database.prototype.pragma
      const fault = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (this: Database.Database, source: string, options?: any) {
        if (this.name.endsWith('-target.sqlite') && source === 'foreign_keys=ON') throw Error('fixture target reopen failure')
        return pragma.call(this, source, options)
      })
      try { await expect(restore(previous)).rejects.toThrow(/failed/) } finally { fault.mockRestore() }
    }
    previous.close(); previous = new LegacyRuntimeStore(root)
    const active = (await point(previous)).active, pointTasks = previous.tasks()
    const released = retire(previous, `recovery/${first.id}.sqlite`)
    expect(released).toMatchObject({ phase: 'released', protection_released: true })
    const pending = retire(previous, 'trellis.sqlite', true)
    expect(pending).toMatchObject({ phase: 'retired', attempt: 1, reason: 'EBUSY', protection_released: false })

    // A genuine failed old publication supplies a registered, reclaimable
    // orphan. The SQL fault changes no saved manifest or staging record itself.
    const prepare = Database.prototype.prepare
    const fault = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
      if (sql.startsWith('INSERT INTO resources')) throw Error('fixture resource commit failure')
      return prepare.call(this, sql)
    } as typeof prepare)
    try { expect(() => resource(previous, task, 'LEGACY_RECLAIMABLE_ORPHAN')).toThrow(/publication failed/) }
    finally { fault.mockRestore() }
    const selected = control(root).selected
    const orphan = database(root, selected, db => (db.prepare("SELECT storage_key FROM staging WHERE state='invalid'").get() as Row).storage_key as string)
    const exported = call(previous, 'export.prepare', { task_id: task, answer_ids: [] })
    expect(exported.html).toContain('LEGACY_LESSON')
    const tasks = previous.tasks()
    previous.close()
    const saved = control(root)
    const history = database(root, selected, db => {
      expect(readBusinessSchema(db)).toBe(1)
      return Object.fromEntries(['requests', 'runs', 'records'].map(table => [table, db.prepare<[], Row>(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
    })
    expect(saved).toMatchObject({ selected, operations: [{ previous: 'trellis.sqlite', phase: outcome }], retirements: [{ phase: 'released' }, { file: 'trellis.sqlite', phase: 'retired', attempt: 1 }] })
    expect(saved.retirements[1].members[0].state).toBe('deleting')
    expect(fs.existsSync(join(root, 'pliuna.sqlite'))).toBe(false)
    const files = ['trellis.sqlite', `recovery/${active.id}.sqlite`, ...fs.readdirSync(join(root, 'resources')).filter(file => file !== orphan).map(file => `resources/${file}`)]
    for (const image of [saved.operations[0].target, saved.operations[0].rollback]) if (image.file !== selected) files.push(image.file)
    const protectedBytes = new Map(files.map(file => [file, fs.readFileSync(join(root, file))]))
    return { home, root, task, newerTask, originalResource, newerResource, orphan, active, released, pending, exportId: exported.id, saved, history, tasks, pointTasks, protectedBytes }
  } finally { previous.close() }
}
it.each(['completed', 'rolled_back'] as const)('leaves actual old %s workspace files untouched when startup refuses them', async outcome => {
  const profile = await legacyProfile(outcome)
  expect(applicationDirectory(profile.home)).toBe(profile.root)
  expect(() => new RuntimeStore(profile.root)).toThrow(expect.objectContaining({ code: 'SCHEMA_VERSION' }))
  expect(control(profile.root).selected).toBe(profile.saved.selected)
  expect(control(profile.root).operations).toEqual(profile.saved.operations)
  for (const [file, bytes] of profile.protectedBytes) expect(fs.readFileSync(join(profile.root, file)), file).toEqual(bytes)
})

it('fails closed when a real old profile also contains the new base name, without rewriting either base file', async () => {
  const profile = await legacyProfile(), bytes = fs.readFileSync(join(profile.root, 'trellis.sqlite'))
  fs.copyFileSync(join(profile.root, 'trellis.sqlite'), join(profile.root, 'pliuna.sqlite'))
  expect(() => new RuntimeStore(profile.root)).toThrow(expect.objectContaining({ code: 'RESTORE_JOURNAL_INVALID' }))
  expect(fs.readFileSync(join(profile.root, 'trellis.sqlite'))).toEqual(bytes)
  expect(fs.readFileSync(join(profile.root, 'pliuna.sqlite'))).toEqual(bytes)
})

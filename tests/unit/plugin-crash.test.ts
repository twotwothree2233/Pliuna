import { beforeAll, afterAll, it, expect } from 'vitest'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import Database from 'better-sqlite3'
import { SubmissionFixtureStore as RuntimeStore } from '../helpers/submission-store'
let working: string, executable: string
beforeAll(async () => {
  working = fs.mkdtempSync(join(tmpdir(), 'pliuna-plugin-crash-build-')); executable = join(working, 'crash.cjs')
  const req = createRequire(import.meta.url), esbuild = createRequire(req.resolve('vite'))('esbuild')
  await esbuild.build({ entryPoints: ['tests/helpers/plugin-crash.ts'], outfile: executable, bundle: true, platform: 'node', format: 'cjs', packages: 'external', loader: { '.txt': 'text', '.sql': 'text' } })
  fs.copyFileSync('src/platform/process-supervisor.mjs', join(working, 'process-supervisor.mjs'))
  if (process.platform === 'win32') fs.cpSync('out/main/native', join(working, 'native'), { recursive: true })
})
afterAll(() => fs.rmSync(working, { recursive: true, force: true }))
for (const boundary of ['sent', 'prepared', 'committed']) it('plugin SIGKILL at ' + boundary + ' retains facts without replay or file deletion', async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'pliuna-plugin-crash-'))
  let store: RuntimeStore | undefined = new RuntimeStore(root); const task = store.create('isolated').task.id; store.close(); store = undefined
  const child = fork(executable, [root, task, boundary], { env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }), exit = once(child, 'exit')
  let errors = ''
  child.stderr!.on('data', data => { errors += data })
  try {
    await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => reject(Error('Boundary timeout: ' + errors)), 10000); child.once('message', () => { clearTimeout(timer); resolve() }); child.once('exit', () => { clearTimeout(timer); reject(Error('Fixture exited before boundary: ' + errors)) }) })
    child.kill('SIGKILL'); await exit
    const files = fs.readdirSync(join(root, 'resources')); store = new RuntimeStore(root)
    expect(fs.readdirSync(join(root, 'resources'))).toEqual(files)
    const db = new Database(join(root, 'pliuna.sqlite'))
    try {
      expect(db.prepare('SELECT state,dispatch,execution,commit_valid FROM calls').all()).toEqual([{ state: 'ended', dispatch: 'sent', execution: boundary === 'committed' ? 'success' : 'unknown', commit_valid: 0 }])
      expect(db.prepare('SELECT id FROM resources').all()).toHaveLength(boundary === 'committed' ? 1 : 0)
      expect(db.prepare('SELECT id FROM runs').all()).toHaveLength(0)
      if (boundary === 'prepared') {
        expect(db.prepare('SELECT state FROM staging').get()).toEqual({ state: 'prepared' })
        expect(JSON.parse((db.prepare("SELECT detail_json FROM cleanup_jobs WHERE owner_kind='staging'").get() as any).detail_json)).toMatchObject({ assessment: 'review', reason: 'OWNER_UNCERTAIN' })
      }
    } finally { db.close() }
    await new Promise(resolve => setTimeout(resolve, 50))
    expect((await store.handle({ type: 'plugin.list', task_id: task }) as any).items[0].instances).toEqual([])
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit }
    store?.close(); fs.rmSync(root, { recursive: true, force: true })
  }
}, 15000)

it('recovers a current Harness write killed after the backend receives it without dispatching again', async () => {
  const root = fs.mkdtempSync(join(tmpdir(), 'pliuna-harness-plugin-crash-'))
  let store = new RuntimeStore(root)
  const task = store.create('Harness plugin crash').task.id
  store.close()
  const child = fork(executable, [root, task, 'harness-write-sent'], { env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  const exit = once(child, 'exit')
  let errors = ''
  child.stderr!.on('data', data => { errors += data })
  try {
    const accepted = await new Promise<{ request_key: string; request_id: string; run_id: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Write not observed: ' + errors)), 10_000)
      child.once('message', value => { clearTimeout(timer); resolve(value as never) })
      child.once('exit', () => { clearTimeout(timer); reject(Error('Host exited before dispatch: ' + errors)) })
    })
    const received = () => fs.readFileSync(join(root, 'dispatches'), 'utf8').trim().split('\n')
    const [operation_id] = received()
    expect(received()).toEqual([expect.any(String)])
    child.kill('SIGKILL'); await exit
    store = new RuntimeStore(root)
    expect(store.handle({ type: 'host.learning.request', task_id: task, request_key: accepted.request_key })).toMatchObject({ request_id: accepted.request_id, run_id: accepted.run_id })
    const db = new Database(join(root, 'pliuna.sqlite'))
    try {
      expect(db.prepare("SELECT id,dispatch,execution,json_extract(limits_json,'$.harness.run_id') AS run_id FROM calls").all()).toEqual([
        { id: operation_id, run_id: accepted.run_id, dispatch: 'sent', execution: 'unknown' },
      ])
    } finally { db.close() }
    expect(received()).toEqual([operation_id])
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit }
    await store.shutdown(); fs.rmSync(root, { recursive: true, force: true })
  }
}, 20_000)

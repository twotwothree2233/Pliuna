import { fork } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { build } from 'vite'

let bundle: string, executable: string
beforeAll(async () => {
  bundle = mkdtempSync(join(tmpdir(), 'pliuna-receipt-crash-worker-'))
  symlinkSync(resolve('node_modules'), join(bundle, 'node_modules'), 'dir')
  await build({ configFile: false, logLevel: 'silent', build: { ssr: resolve('tests/helpers/plugin-receipt-wait-crash.ts'), outDir: bundle,
    emptyOutDir: false, rollupOptions: { output: { entryFileNames: 'worker.mjs' } } } })
  copyFileSync('src/platform/process-supervisor.mjs', join(bundle, 'process-supervisor.mjs'))
  if (process.platform === 'win32') cpSync('out/main/native', join(bundle, 'native'), { recursive: true })
  executable = join(bundle, 'worker.mjs')
}, 30_000)
afterAll(() => { if (bundle) rmSync(bundle, { recursive: true, force: true }) })

it.skipIf(process.platform === 'win32').each(['queued', 'returned', 'settled', 'revoked'])('resumes only the original plugin receipt after SIGKILL at %s', async boundary => {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-receipt-crash-'))
  type Evidence = { identity: { operation_id: string }; stage: string; waits: string[] }
  const run = async (prior?: Evidence['identity']) => {
    const child = fork(executable, [root, prior ? 'restore' : 'initial', boundary, ...(prior ? [JSON.stringify(prior)] : [])], { execArgv: [] })
    const exit = once(child, 'exit')
    try {
      const [message] = await Promise.race([once(child, 'message'), exit.then(value => { throw Error(`Worker exited before the boundary: ${value}`) })])
      if (!prior) expect(child.kill('SIGKILL')).toBe(true)
      expect(await exit).toEqual(prior ? [0, null] : [null, 'SIGKILL'])
      return message
    } finally { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit } }
  }
  try {
    const cut = await run() as Evidence
    expect(cut).toMatchObject({ stage: boundary === 'revoked' ? 'returned' : boundary, calls: boundary === 'queued' ? 6 : 4,
      counts: { execution: boundary === 'settled' ? 'success' : 'unknown', settlements: Number(boundary === 'settled') }, waits: [expect.any(String)] })
    const restored = await run(cut.identity)
    expect(restored).toMatchObject({ state: 'completed', calls: 1, executions: 1, pending: 0,
      lookups: boundary === 'returned' ? 2 : 1,
      counts: { execution: boundary === 'revoked' ? 'unknown' : 'success', settlements: Number(boundary !== 'revoked') },
      visible: boundary === 'revoked' ? { status: 'failed' } : { status: 'ok', data: { operation_id: cut.identity.operation_id, data: { value: 'durable original only' } } } })
    if (boundary === 'revoked') expect(JSON.stringify(restored)).not.toContain('durable original only')
    console.info(JSON.stringify({ boundary, cut, restored }))
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 27_000)

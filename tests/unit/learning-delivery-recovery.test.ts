import { fork } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { build } from 'vite'

let bundle: string, executable: string
beforeAll(async () => {
  bundle = mkdtempSync(join(tmpdir(), 'pliuna-delivery-worker-'))
  symlinkSync(resolve('node_modules'), join(bundle, 'node_modules'), 'dir')
  await build({ configFile: false, logLevel: 'silent', build: { ssr: resolve('tests/helpers/learning-delivery-crash.ts'), outDir: bundle,
    emptyOutDir: false, rollupOptions: { output: { entryFileNames: 'worker.mjs' } } } })
  executable = join(bundle, 'worker.mjs')
}, 30_000)
afterAll(() => { if (bundle) rmSync(bundle, { recursive: true, force: true }) })

it.each(['staged', 'replied', 'published', 'waiting', 'reply-tool'])('recovers a real learning request after SIGKILL at %s', async point => {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-delivery-crash-'))
  type Evidence = { point: string; task: string; run: string; work: string; request: string; calls: number; candidate?: string; pending?: string;
    receipts: { slot_key: string; business_ref: string }[]; active?: number; clarification?: string; consumed?: number;
    messages?: { id: string; request_id: string; text: string; delivery: string }[]; materials?: { document_id: string; version: string }[] }
  const run = async (stage: string, original?: Evidence) => {
    const child = fork(executable, [root, stage, ...(original ? [original.task, original.request] : [])], { execArgv: [] })
    const exit = once(child, 'exit')
    try {
      const [message] = await Promise.race([once(child, 'message'), exit.then(value => { throw Error(`Exited before evidence: ${value}`) })])
      if (!original) expect(child.kill('SIGKILL')).toBe(true)
      expect(await exit).toEqual(original ? [0, null] : [null, 'SIGKILL'])
      return message as Evidence
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
  }
  try {
    const stopped = await run(point)
    expect(stopped).toMatchObject({ point, calls: point === 'reply-tool' ? 2 : 1 })
    const reopened = await run('reopen', stopped)
    expect(reopened).toMatchObject({ run: stopped.run, request: stopped.request, active: 0 })
    if (point === 'staged' || point === 'replied') {
      expect(reopened).toMatchObject({ calls: 0, messages: [{ request_id: stopped.request, text: 'Recovered terminal answer.', delivery: 'learning-sidebar' }], materials: [] })
      expect(reopened.receipts).toEqual([{ slot_key: 'reply', business_ref: reopened.messages![0]!.id, result_ref: expect.any(String) }])
      if (point === 'staged') { expect(stopped.receipts).toEqual([]); expect(reopened.candidate).toBe(stopped.pending) }
      else expect(reopened.receipts).toEqual(stopped.receipts)
    } else if (point === 'published') {
      expect(reopened).toMatchObject({ calls: 1, materials: [{ document_id: stopped.run, version: expect.any(String) }] })
      expect(stopped.receipts).toHaveLength(1)
      expect(reopened.receipts).toEqual(stopped.receipts)
    } else if (point === 'reply-tool') {
      expect(reopened).toMatchObject({ calls: 2, messages: [{ request_id: stopped.request, text: 'First ordinary message.' },
        { request_id: stopped.request, text: 'Second, formal answer.' }], materials: [] })
      expect(stopped.receipts).toHaveLength(2)
      expect(reopened.receipts).toEqual(stopped.receipts)
      expect(reopened.receipts.map(item => item.business_ref)).toEqual(reopened.messages!.map(item => item.id))
    } else {
      expect(reopened).toMatchObject({ calls: 2, consumed: 1, messages: [{ id: stopped.clarification, delivery: 'learning-clarification' }, { delivery: 'learning-sidebar' }], materials: [] })
      expect(reopened.receipts).toHaveLength(2)
      expect(reopened.receipts[0]).toEqual(stopped.receipts[0])
    }
    const repeated = await run('reopen', stopped)
    expect(repeated).toEqual({ ...reopened, calls: 0 })
    console.info('delivery hard-restart', JSON.stringify({ point, run: stopped.run, request: stopped.request, work: stopped.work, receipts: reopened.receipts, candidate: reopened.candidate, modelCallsOnRestore: reopened.calls, consumed: reopened.consumed }))
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 30_000)

import Database from 'better-sqlite3'
import { performance } from 'node:perf_hooks'
import { expect, it } from 'vitest'
import { ContractError } from '../../src/shared/validation'
import { ContentService } from '../../src/runtime/harness/content-service'
import { immediateToolScope, runModelWork, type CallReceipt, type ModelCheckpoint } from '../../src/runtime/harness/model-turn'
import type { Completion } from '../../src/runtime/model/adapter'
import type { ContentConfirmation } from '../../src/runtime/harness/structured-content'
import { recordSnapshot, storedRecord } from '../helpers/structured-record'

const call = (name: string, input: object = {}): Completion => ({ calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(input) } }], finish: 'tool_calls', text: '' })
const done: Completion = { calls: [], finish: 'stop', text: 'Finished' }
const sample = (values: number[]) => { const sorted = [...values].sort((a,b) => a-b); return { n: values.length, p50: Number(sorted[Math.ceil(values.length * .5) - 1]!.toFixed(3)), p95: Number(sorted[Math.ceil(values.length * .95) - 1]!.toFixed(3)) } }

it('accepts 16 concurrent fixture agents with the shared tool, conflict, and recovery contracts', async () => {
  const db = new Database(':memory:'), queued: number[] = [], reading: number[] = [], submitting: number[] = []
  try {
    // Four fixture permits create actual contention without setting a production limit.
    const firstToolQueue: (() => void)[] = []
    let firstToolsInFlight = 0
    const enter = () => new Promise<void>(resolve => {
      if (firstToolsInFlight < 4) { firstToolsInFlight++; resolve() }
      else firstToolQueue.push(resolve)
    })
    const leave = () => { const next = firstToolQueue.shift(); if (next) next(); else firstToolsInFlight-- }
    const blocks = Array.from({ length: 12 }, (_, i) => `entry-${i}`), snapshot = recordSnapshot('1', blocks)
    let proof: ContentConfirmation = 'unknown', unknownDispatches = 0, arrived = 0, recovered = 0, open!: () => void
    const allRead = new Promise<void>(resolve => { open = resolve })
    const decisions = new Set<string>()
    const record = storedRecord(db, { committed(intent) {
      decisions.add(intent.operationId)
      const operation = intent.submission.edits[0]
      if (operation?.type === 'replace' && operation.body === 'unknown effect') {
        unknownDispatches++
        throw new ContractError('HARNESS_OPERATION_UNKNOWN', 'Original outcome lost')
      }
    } })
    const adapter = { ...record.adapter, confirm: () => proof }, service = new ContentService(db, [adapter])
    record.seed(snapshot, Object.fromEntries(blocks.map(block => [block, block]))); service.index.install(snapshot, null)
    const observed = new Map<number, { state: string; operationId: string; document?: { version: string }; code?: string }>()
    const run = async (number: number) => {
      const blockId = blocks[number <= 9 ? number : number === 14 ? 9 : number === 15 ? 10 : 11]!
      const reader = number >= 10 && number <= 13, text = number === 15 ? 'unknown effect' : `agent ${number}`
      const authority = { taskId: snapshot.taskId, principal: `agent-${number}`, valid() {}, allows: (action: string) => !reader || action !== 'write' }
      const signal = new AbortController().signal
      const tools = [...service.readTools(authority), ...(reader ? [] : service.writeTools(authority))]
      let checkpoint: ModelCheckpoint | undefined, connected = true
      const host = {
        guard() {}, checkpoint: (value: ModelCheckpoint) => { checkpoint = structuredClone(value) },
        complete: async (messages: readonly { role: string; tool_call_id?: string; content: string | null }[], definitions: readonly { function: { name: string } }[] | undefined) => {
          const results = new Map(messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id!, JSON.parse(message.content!).data]))
          expect(definitions?.map(item => item.function.name)).toEqual(reader ? ['content_list', 'content_find', 'content_read'] : ['content_list', 'content_find', 'content_read', 'content_submit', 'content_status'])
          if (!results.has('content_list')) return call('content_list')
          const doc = results.get('content_list').items[0]
          if (!results.has('content_find')) return call('content_find', { documentId: doc.documentId, version: doc.version, query: blockId })
          if (!results.has('content_read')) return call('content_read', { documentId: doc.documentId, version: doc.version, blockId: results.get('content_find').items[0].blockId })
          const read = results.get('content_read')
          if (!results.has('content_submit')) {
            expect(read).toMatchObject({ body: blockId, source: { version: '1' } })
            if (++arrived === 16) open()
            await allRead
            if (reader) return done
            if (number === 8 || number === 9) {
              const candidate = read.positions.find((option: { side: string }) => option.side === (number === 8 ? 'after' : 'before'))
              expect(candidate.context).toMatchObject({ previous: { node: { blockId: 'entry-8' } }, next: { node: { blockId: 'entry-9' } } })
              return call('content_submit', { documentId: doc.documentId, version: doc.version, readRefs: [read.readRef], edits: [{ type: 'insert', positionRef: candidate.positionRef, body: text }] })
            }
            return call('content_submit', { documentId: doc.documentId, version: doc.version, readRefs: [read.readRef], edits: [{ type: 'replace', blockId, body: text }] })
          }
          const outcome = results.get('content_status') ?? results.get('content_submit')
          if (outcome.state === 'unknown' && !results.has('content_status')) {
            expect(number).toBe(15)
            proof = 'not_applied'
            return call('content_status', { operationId: outcome.operationId })
          }
          observed.set(number, outcome)
          return done
        },
        prepare: (state: ModelCheckpoint) => { checkpoint = structuredClone(state) },
        settle: (receipt: CallReceipt, _round: number, _ordinal: number, state: ModelCheckpoint) => {
          if (number === 14 && connected && receipt.tool === 'content_submit') { connected = false; throw Error('lost client connection') }
          checkpoint = structuredClone(state)
        },
        reconcile: (key: string, name: string) => { recovered++; return tools.find(tool => tool.definition.function.name === name)!.reconcile!(key) },
        execute: async (tool: typeof tools[number], input: Readonly<Record<string, unknown>>, signal: AbortSignal, operationKey: string) => {
          const since = performance.now(), name = tool.definition.function.name, list = name === 'content_list'
          if (list) { await enter(); queued.push(performance.now() - since) }
          const scope = immediateToolScope({ operationKey }, () => {})
          try {
            const response = await tool.run(input, signal, scope)
            if (name === 'content_read') reading.push(performance.now() - since)
            if (name === 'content_submit') submitting.push(performance.now() - since)
            return response
          } finally { if (list) leave() }
        },
      }
      if (number === 14) await expect(runModelWork([], tools, host, signal, { repetitions: 2 })).rejects.toThrow('lost client connection')
      expect(await runModelWork([], tools, host, signal, { repetitions: 2 }, checkpoint)).toMatchObject({ state: 'completed' })
    }
    await Promise.all(Array.from({ length: 16 }, (_, i) => run(i)))
    expect(arrived).toBe(16)
    expect([...observed.values()].filter(result => result.state === 'committed')).toHaveLength(10)
    expect([observed.get(8), observed.get(9)].map(result => result!.state).sort()).toEqual(['committed', 'not_applied'])
    const pair = [observed.get(8), observed.get(9)]
    const winner = pair.find(result => result!.state === 'committed')!
    expect(winner).toMatchObject({ insertions: [{ context: { previous: { node: { blockId: 'entry-8' } }, next: { node: { blockId: 'entry-9' } } } }] })
    expect(pair.find(result => result!.state !== 'committed')).toMatchObject({ code: 'CONTENT_EDIT_CONFLICT', suggestion: expect.stringContaining('content_find') })
    expect(observed.get(14)).toMatchObject({ state: 'committed' })
    expect(observed.get(15)).toMatchObject({ state: 'not_applied', code: 'CONTENT_NOT_APPLIED' })
    expect(recovered).toBe(1); expect(unknownDispatches).toBe(1); expect(decisions.size).toBe(11)
    const final = service.index.get(snapshot)!
    expect(final.version).toBe('11')
    expect(record.readBody(final)).toEqual({ ...Object.fromEntries(blocks.slice(0, 8).map((block, i) => [block, `agent ${i}`])),
      'entry-8': 'entry-8', [`${winner.operationId}:0`]: `agent ${observed.get(8)!.state === 'committed' ? 8 : 9}`, 'entry-9': 'agent 14', 'entry-10': 'entry-10', 'entry-11': 'entry-11' })
    expect(db.prepare('SELECT state,COUNT(*) AS count FROM harness_content_operations GROUP BY state ORDER BY state').all()).toEqual([{ state: 'committed', count: 10 }, { state: 'not_applied', count: 2 }])
    expect(db.prepare('SELECT COUNT(*) FROM test_content_notes').pluck().get()).toBe(11)
    console.info('structured-content fixture timings (ms)', JSON.stringify({ firstToolQueue: sample(queued), read: sample(reading), submit: sample(submitting) }))
  } finally { db.close() }
})

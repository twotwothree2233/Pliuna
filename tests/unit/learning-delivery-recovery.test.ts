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

it.each(['before-commit', 'after-commit', 'handoff', 'unowned'])('recovers only the original precise form after SIGKILL at %s', async stage => {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-precise-form-'))
  type Evidence = { task: string; request: string; feedback: string; status: { run_id: string; run_state: string; run_reason?: string };
    calls: number; answers: number; result: { answer: { answer_id: string } } | null; handoffs: { input_id: string; accepted_round: number | null }[] }
  const point = `precise-form-${stage}`
  const run = async (prior?: Evidence) => {
    const child = fork(executable, [root, ...(prior ? ['reopen', prior.task, prior.request, point, prior.feedback] : [point])], { execArgv: [] })
    const exit = once(child, 'exit')
    try {
      const [message] = await Promise.race([once(child, 'message'), exit.then(value => { throw Error(`Exited before evidence: ${value}`) })])
      if (!prior) expect(child.kill('SIGKILL')).toBe(true)
      expect(await exit).toEqual(prior ? [0, null] : [null, 'SIGKILL'])
      return message as Evidence
    } finally { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit } }
  }
  try {
    const original = await run(), reopened = await run(original)
    expect(reopened).toMatchObject({ task: original.task, feedback: original.feedback, request: original.request, answers: 1,
      status: { run_id: original.status.run_id }, result: { answer: { answer_id: expect.any(String) } } })
    if (stage === 'unowned') {
      expect(reopened).toMatchObject({ calls: 0, handoffs: [], result: original.result, status: { run_state: 'cancelled', run_reason: 'LEARNING_PRACTICE_PROTOCOL_RETIRED' } })
    } else {
      expect(reopened.status.run_state).toBe('completed')
      expect(reopened.handoffs).toEqual([{ input_id: reopened.result!.answer.answer_id, accepted_round: expect.any(Number) }])
      expect(original.handoffs).toEqual(stage === 'handoff' ? [{ input_id: reopened.result!.answer.answer_id, accepted_round: null }] : [])
      if (stage !== 'before-commit') expect(reopened.result).toEqual(original.result)
      else expect(original.result).toBeNull()
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 22_000)

it.each(['submission-before-commit', 'submission-after-commit', 'default-stop-accepted', 'optional-silent-finish', 'independent-form-before-commit',
  'independent-form-after-commit', 'independent-material-before-commit', 'independent-material-after-commit'])('preserves the lifecycle facts after SIGKILL at %s', async point => {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-lifecycle-crash-'))
  type Facts = { task: string; request: string; run?: string; result?: unknown }
  const run = async (prior?: Facts) => {
    const child = fork(executable, [root, ...(prior ? ['reopen', prior.task, prior.request, point] : [point])], { execArgv: [] })
    const exit = once(child, 'exit')
    try {
      const [evidence] = await Promise.race([once(child, 'message'), exit.then(value => { throw Error(`Exited before the boundary: ${value}`) })])
      if (!prior) expect(child.kill('SIGKILL')).toBe(true)
      expect(await exit).toEqual(prior ? [0, null] : [null, 'SIGKILL'])
      return evidence as Facts
    } finally { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit } }
  }
  try {
    const stopped = await run(), reopened = await run(stopped)
    expect(reopened).toMatchObject({ task: stopped.task, request: stopped.request })
    if (point === 'default-stop-accepted') {
      expect(stopped).toMatchObject({ calls: 2, peer: expect.any(String) })
      expect(reopened).toMatchObject({ run: stopped.run, calls: 0, finishes: 1, replies: 0, receipts: [] })
    } else if (point === 'optional-silent-finish') {
      const visible = { replies: [], documents: [expect.objectContaining({ title: 'Silent publication' })], receipts: [expect.any(Object)] }
      expect(stopped).toMatchObject({ calls: 2, finishes: 0, ...visible })
      expect(reopened).toMatchObject({ run: stopped.run, calls: 0, finishes: 1, ...visible })
      expect(reopened).toEqual({ ...stopped, calls: 0, finishes: 1 })
    } else if (point.startsWith('independent-')) {
      const committed = point.endsWith('after-commit'), form = point.includes('-form-')
      expect(stopped).toMatchObject({ counts: { answers: 1, receipts: Number(committed), facts: 1, form_events: Number(form), wakes: 0 } })
      expect(reopened).toMatchObject({ calls: 0, counts: { answers: Number(committed), receipts: Number(committed), facts: Number(committed),
        form_events: Number(committed && form), wakes: 0 }, result: committed ? stopped.result : null })
      if (committed) expect(stopped.result).toMatchObject({ state: 'answer_accepted', answer: { answer_id: expect.any(String) } })
    } else {
      expect(stopped).toMatchObject({ counts: { answers: 1, inputs: 1, requests: 1, feedback: 1 } })
      const committed = point === 'submission-after-commit', n = committed ? 1 : 0
      expect(reopened).toMatchObject({ counts: { answers: n, inputs: n, requests: n, feedback: n }, result: committed
        ? expect.objectContaining({ request_id: (stopped.result as { request_id: string }).request_id, answer: (stopped.result as { answer: object }).answer }) : null })
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 22_000)

it.each(['staged', 'replied', 'published', 'waiting', 'reply-tool', 'before-dispatch', 'confirmed-no-reply', 'after-unsettled', 'unknown-after-dispatch', 'parallel-tool-wait', 'combo-waiting',
  'declared-before-registration', 'declared-after-registration', 'declared-confirmed', 'declared-before-finish', 'declared-wait-early', 'declared-wait',
  'handoff-before-wake', 'handoff-sent', 'handoff-accepted', 'handoff-receipt',
  'handoff-direct-ask', 'handoff-direct-before-wake', 'handoff-direct-sent', 'handoff-direct-accepted', 'handoff-direct-result', 'handoff-direct-revoked', 'handoff-direct-parent-ended',
  'handoff-progress-receipt', 'handoff-legacy-unexecuted', 'handoff-legacy-receipt', 'handoff-legacy-close',
  'history-range-selected', 'history-query-receipt', 'history-model-sent', 'history-delivery-accepted', 'history-revoked',
  'practice-staged', 'practice-confirmed', 'practice-cancelled'])('recovers a real learning request after SIGKILL at %s', async point => {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-delivery-crash-'))
  type Evidence = { point: string; task: string; run: string; work: string; request: string; calls: number; candidate?: string; pending?: string;
    original?: { state: string; input: string }; followup?: string | null; declaration?: string; protocol?: boolean; answers?: number;
    receipts: { slot_key: string; business_ref: string }[]; active?: number; clarification?: string; consumed?: number;
    messages?: { id: string; request_id: string; text: string; delivery: string }[]; materials?: { document_id: string; version: string }[];
    handoff?: { handoffs: { id: string; accepted_round: number | null }[]; privateCandidates: number;
      responses: { id: string; action: string }[]; question: { id: string; state: string; reply_operation: string | null; reason?: string };
      children: { id: string; state: string }[]; results: string[]; resultHandoffs: string[] }; sentHandoffs?: string[];
    history?: { boundary: number; liveBoundary: string[]; reads: string[] };
    practice?: { question: { document_id: string; block_id: string }; attempted: { kind: string; request_id: string; feedback?: string }; feedback: number; state: string };
    wait?: { id: string; state: string; operation_key: string; subject: string }; ownOperation?: { state: string; operation_key: string; attempt_id: string };
    parallel?: { task: string; request: string; run: string; work: string; operation: Evidence['ownOperation']; receipts: Evidence['receipts']; materials?: Evidence['materials'] } }
  const run = async (stage: string, original?: Evidence) => {
    const child = fork(executable, [root, stage, ...(original ? [original.task, original.request, point] : []),
      ...(original?.parallel ? [original.parallel.task, original.parallel.request] : [])], { execArgv: [] })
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
    const handoffCrash = point.startsWith('handoff-')
    const handoffPoint = point.replace('handoff-direct-', 'handoff-')
    const historyCrash = point.startsWith('history-')
    const callsBeforeCrash = handoffCrash || historyCrash ? expect.any(Number) : point.startsWith('practice-') ? 3
      : ['reply-tool', 'parallel-tool-wait', 'declared-before-finish'].includes(point) ? 2 : 1
    expect(stopped).toMatchObject({ point, calls: callsBeforeCrash })
    const reopened = await run('reopen', stopped)
    expect(reopened).toMatchObject({ run: stopped.run, request: stopped.request, active: 0 })
    if (point === 'handoff-direct-revoked' || point === 'handoff-direct-parent-ended') {
      const revoked = point.endsWith('revoked'), before = stopped.handoff!, after = reopened.handoff!
      expect(after.children.map(row => row.id)).toEqual(before.children.map(row => row.id))
      expect(after.question).toMatchObject({ id: before.question.id, state: 'closed', reply_operation: null,
        reason: revoked ? 'HARNESS_WORK_ACCESS_REVOKED' : 'HARNESS_PARENT_WORK_ENDED' })
      expect(after.handoffs).toHaveLength(1)
      for (const handoff of after.handoffs) expect(handoff.accepted_round).toBeTypeOf('number')
      expect(after.responses).toEqual([])
      expect(after.privateCandidates).toBe(0)
      expect(after.results).toEqual(revoked ? [] : [`work-result:${after.children[0]!.id}`])
      expect(reopened.materials).toEqual([])
      expect(reopened.messages!.filter(item => item.delivery === 'learning-sidebar').map(item => item.text))
        .toEqual([revoked ? 'No private work remains authorized.' : 'Parent finished without an answer.'])
      if (!revoked) expect(reopened.calls).toBe(1)
    } else if (handoffCrash) {
      const saved = reopened.handoff!.handoffs
      expect(reopened).toMatchObject({ answers: 1, handoff: { privateCandidates: 1 },
        materials: [{ document_id: expect.any(String), version: expect.any(String) }], messages: expect.arrayContaining([
          expect.objectContaining({ delivery: 'learning-clarification', text: 'Which chapter?' }),
          expect.objectContaining({ delivery: 'learning-sidebar', text: 'The selected chapter is ready.' }),
        ]) })
      expect(reopened.messages!.filter(item => item.delivery === 'learning-sidebar')).toHaveLength(1)
      expect(saved).toHaveLength(2)
      expect(saved.map(row => row.accepted_round)).toEqual([expect.any(Number), expect.any(Number)])
      expect(reopened.receipts).toHaveLength(3)
      const before = stopped.handoff!.handoffs
      if (handoffPoint === 'handoff-before-wake') {
        expect(before).toEqual([saved[0]])
        expect(stopped.handoff!.question).toMatchObject({ state: 'answered', reply_operation: expect.any(String) })
      }
      if (handoffPoint === 'handoff-sent') expect(before).toEqual([{ ...saved[0], accepted_round: null }])
      if (handoffPoint === 'handoff-accepted' || point === 'handoff-receipt' || point === 'handoff-direct-result') expect(before).toEqual(saved)
      expect(reopened.handoff!.question.id).toBe(stopped.handoff!.question.id)
      if (point === 'handoff-direct-result') {
        expect(stopped.handoff!.results).toEqual(reopened.handoff!.results)
        expect(stopped.handoff!.resultHandoffs).toEqual([])
        expect(reopened.handoff!.resultHandoffs.length).toBeGreaterThan(0)
      }
      if (point === 'handoff-direct-ask') { expect(before).toEqual([]); expect(stopped.handoff!.question.state).toBe('pending') }
      if (point === 'handoff-accepted') expect(stopped.handoff!.privateCandidates).toBe(0)
      if (point === 'handoff-receipt') expect(reopened.receipts).toEqual(stopped.receipts)
      if (point === 'handoff-progress-receipt') {
        expect(before).toEqual([])
        expect(stopped.handoff!.question).toMatchObject({ state: 'pending', reply_operation: null })
        expect(stopped.handoff!.responses).toEqual([{ id: expect.any(String), action: 'progress' }])
        expect(reopened.handoff!.responses).toEqual([...stopped.handoff!.responses, { id: expect.any(String), action: 'answer' }])
      }
      if (point.startsWith('handoff-legacy-')) {
        expect(reopened.handoff!.responses).toEqual([])
        expect(reopened.handoff!.question).toMatchObject({ id: stopped.handoff!.question.id, state: point.endsWith('close') ? 'closed' : 'answered' })
        if (!point.endsWith('unexecuted')) expect(reopened.handoff!.question).toEqual(stopped.handoff!.question)
      }
      expect(reopened.sentHandoffs).toEqual(saved.filter(row => !before.some(accepted => accepted.id === row.id && accepted.accepted_round !== null)).map(row => row.id))
    } else if (historyCrash) {
      expect(reopened.history).toMatchObject({ boundary: stopped.history!.boundary, reads: [expect.any(String)] })
      expect(reopened.history!.liveBoundary).toEqual(stopped.history!.liveBoundary)
      if (point === 'history-range-selected') expect(stopped.history!.liveBoundary).toHaveLength(1)
      if (stopped.history!.reads.length) expect(reopened.history!.reads).toEqual(stopped.history!.reads)
      expect(reopened.messages).toEqual([expect.objectContaining({ delivery: 'learning-material' }),
        expect.objectContaining({ delivery: 'learning-sidebar', text: 'Recovered history reply.' })])
      expect(reopened.receipts).toHaveLength(2)
      expect(reopened.materials).toEqual([expect.objectContaining({ document_id: reopened.run })])
    } else if (point.startsWith('practice-')) {
      const cancelled = point === 'practice-cancelled'
      expect(reopened).toMatchObject({ calls: 0, practice: { state: cancelled ? 'cancelled' : 'completed', feedback: 0,
        question: { block_id: 'block-1' }, attempted: { kind: 'formative', request_id: stopped.request } } })
      expect(reopened.practice!.attempted).not.toHaveProperty('feedback')
      expect(reopened.materials?.map(item => item.document_id)).toEqual([reopened.practice!.question.document_id])
      if (cancelled) {
        expect(stopped).toMatchObject({ pending: null, receipts: [] })
        expect(reopened.receipts).toEqual([])
        expect(reopened.messages).toEqual([])
      } else {
        expect(reopened.messages).toMatchObject([{ request_id: stopped.request, text: 'Recovered practice sidebar reply.', delivery: 'learning-sidebar' }])
        expect(reopened.receipts).toEqual([{ slot_key: 'reply', business_ref: reopened.messages![0]!.id, result_ref: expect.any(String) }])
        if (point === 'practice-staged') {
          expect(stopped.receipts).toEqual([])
          expect(stopped.pending).toEqual(expect.any(String))
          expect(reopened.candidate).toBe(stopped.pending)
        } else expect(reopened.receipts).toEqual(stopped.receipts)
      }
    } else if (point === 'parallel-tool-wait') {
      expect(stopped).toMatchObject({ active: 0, receipts: [], wait: { state: 'open', operation_key: '1:0' },
        ownOperation: { state: 'dispatched', operation_key: '1:0' }, parallel: { operation: { state: 'dispatched', operation_key: '1:0' } } })
      expect(stopped.parallel!.receipts).toHaveLength(1)
      expect(reopened).toMatchObject({ calls: 4, wait: { ...stopped.wait, state: 'resolved' }, ownOperation: { state: 'confirmed', operation_key: '1:0' },
        materials: [{ document_id: stopped.run, version: expect.any(String) }],
        parallel: { run: stopped.parallel!.run, operation: { ...stopped.parallel!.operation, state: 'confirmed' }, receipts: stopped.parallel!.receipts,
          materials: [{ document_id: stopped.parallel!.run, version: expect.any(String) }] },
        writes: [{ work_id: stopped.work, operation_key: '1:0', attempt_id: reopened.ownOperation!.attempt_id }],
      })
      expect(reopened.ownOperation!.attempt_id).not.toBe(stopped.ownOperation!.attempt_id)
      expect(reopened.receipts).toHaveLength(1)
    } else if (point === 'unknown-after-dispatch') {
      expect(stopped).toMatchObject({ original: { state: 'dispatched', input: '{}' }, externalDispatches: 1, receipts: [] })
      expect(reopened).toMatchObject({ externalDispatches: 1, calls: 3, recovered: { state: 'unknown', operation_key: '1:0', call_id: 'send-once' },
        materials: [{ document_id: stopped.run, version: expect.any(String) }] })
      expect(reopened.receipts).toHaveLength(1)
    } else if (point === 'declared-wait' || point === 'declared-wait-early') {
      const early = point === 'declared-wait-early'
      expect(stopped.declaration).toBeDefined()
      expect(stopped.receipts).toHaveLength(1)
      expect(reopened).toMatchObject({ protocol: true, calls: early ? 2 : 3, consumed: 1, answers: 1,
        messages: [{ id: stopped.clarification, delivery: 'learning-clarification' }, { delivery: 'learning-sidebar', text: 'Following the exact clarification.' }], materials: [] })
      expect(reopened.receipts).toHaveLength(2)
      expect(reopened.receipts[0]).toEqual(stopped.receipts[0])
    } else if (point.startsWith('declared-')) {
      const before = point === 'declared-before-registration'
      expect(reopened).toMatchObject({ protocol: true, calls: before ? 2 : point === 'declared-before-finish' ? 0 : 1,
        materials: [{ document_id: stopped.run, version: expect.any(String) }] })
      expect(reopened.receipts).toHaveLength(1)
      if (before) expect(stopped.declaration).toBeUndefined()
      else expect(JSON.parse(stopped.declaration!)).toMatchObject({ source: 'tool_calls', attemptId: expect.any(String) })
      if (point === 'declared-confirmed' || point === 'declared-before-finish') {
        expect(stopped.original!.state).toBe(point === 'declared-confirmed' ? 'dispatched' : 'confirmed')
        expect(reopened.receipts).toEqual(stopped.receipts)
      } else expect(stopped.receipts).toEqual([])
    } else if (point === 'staged' || point === 'replied') {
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
    } else if (point === 'before-dispatch' || point === 'after-unsettled') {
      expect(reopened).toMatchObject({ calls: 1, materials: [{ document_id: stopped.run, version: expect.any(String) }] })
      expect(reopened.receipts).toHaveLength(1)
      expect(JSON.parse(stopped.original!.input)).not.toHaveProperty('after')
      if (point === 'before-dispatch') {
        expect(stopped.original!.state).toBe('prepared')
        expect(stopped.receipts).toEqual([])
      } else {
        expect(stopped.original!.state).toBe('confirmed')
        expect(stopped.followup).toBeNull()
        expect(reopened.receipts).toEqual(stopped.receipts)
      }
    } else if (point === 'confirmed-no-reply') {
      expect(stopped.original!.state).toBe('dispatched')
      expect(JSON.parse(stopped.original!.input).after).toBe('finish')
      expect(reopened).toMatchObject({ calls: 0, messages: [{ request_id: stopped.request, text: 'One confirmed message.' }], materials: [] })
      expect(reopened.receipts).toEqual(stopped.receipts)
      expect(reopened.receipts.map(item => item.business_ref)).toEqual(reopened.messages!.map(item => item.id))
    } else {
      expect(reopened).toMatchObject({ calls: 2, consumed: 1, messages: [{ id: stopped.clarification, delivery: 'learning-clarification' }, { delivery: 'learning-sidebar' }], materials: [] })
      expect(reopened.receipts).toHaveLength(2)
      expect(reopened.receipts[0]).toEqual(stopped.receipts[0])
      if (point === 'combo-waiting') expect(JSON.parse(stopped.original!.input).after).toBe('wait_for_answer')
    }
    const repeated = await run('reopen', stopped)
    expect(repeated).toEqual({ ...reopened, calls: 0, ...(handoffCrash ? { sentHandoffs: [] } : {}) })
    console.info('delivery hard-restart', JSON.stringify({ point, run: stopped.run, request: stopped.request, work: stopped.work, receipts: reopened.receipts, candidate: reopened.candidate, modelCallsOnRestore: reopened.calls, consumed: reopened.consumed, protocol: reopened.protocol, answers: reopened.answers }))
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 30_000)

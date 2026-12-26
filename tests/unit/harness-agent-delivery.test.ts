import { expect, it, vi } from 'vitest'
import { runModelWork, type HarnessTool, type ModelCheckpoint } from '../../src/runtime/harness/model-turn'
import type { ToolEvidence } from '../../src/runtime/harness/tool-contract'
import type { Completion, ToolCall } from '../../src/runtime/model/adapter'
import { ContractError } from '../../src/shared/validation'

const signal = new AbortController().signal
const stop: Completion = { text: '', finish: 'stop', calls: [] }
const group = (...calls: ToolCall[]): Completion => ({ text: 'Private preamble', finish: 'tool_calls', calls })
const call = (id: string, args: object, name = 'file_observation'): ToolCall => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const receipt = (state: ToolEvidence['state'], id = 'record'): ToolEvidence => ({ state, ...(state === 'confirmed' ? { results: [{ kind: 'observation', id, locator: `/observations/${id}` }] } : {}) })
const adapter = (run: HarnessTool['run'], allowed = () => true): HarnessTool => ({
  definition: { type: 'function', function: { name: 'file_observation', description: 'File an observation.',
    parameters: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } } } } },
  contract: { version: 1, effect: 'external', available: allowed, evidence: value => value as ToolEvidence,
    delivery: { location: 'Observations register.', answerEvent: effect => ({ kind: 'observation.review', subject: effect.results![0]!.id }) } },
  run,
})

it('repairs an empty answer once and never silently completes an undelivered request', async () => {
  const complete = vi.fn().mockResolvedValue(stop)
  const host = { optionalSilentFinish: true, canFinishSilently: () => false, complete, guard() {}, settle: vi.fn() }
  await expect(runModelWork([], [], host, signal, {})).resolves.toEqual({ state: 'blocked', reason: 'HARNESS_REPLY_MISSING' })
  expect(complete).toHaveBeenCalledTimes(2)
  complete.mockResolvedValueOnce(stop).mockResolvedValueOnce({ ...stop, text: 'Answer' })
  await expect(runModelWork([], [], host, signal, {})).resolves.toEqual({ state: 'completed', text: 'Answer' })
})

it.each([receipt('none'), { ...receipt('confirmed'), warnings: ['review required'] }])('keeps working when automatic completion lacks a clean delivery receipt: %o', async result => {
  const base = adapter(() => result)
  const tool = { ...base, contract: { ...base.contract!, delivery: { location: 'Practice quizzes', finishWhenAlone: true as const } } }
  const complete = vi.fn().mockResolvedValueOnce(group(call('publish', { text: 'exercise' })))
    .mockResolvedValueOnce(group(call('reviewed', {}, 'finish_work')))
  const settle = vi.fn()
  await expect(runModelWork([], [tool], { optionalSilentFinish: true, complete, guard() {}, settle }, signal, {})).resolves.toEqual({ state: 'completed' })
  expect(settle.mock.calls.map(([row]) => [row.tool, row.status])).toEqual([['file_observation', 'ok'], ['finish_work', 'ok']])
})

it('rejects changed skill catalogs or registered contracts before dispatching a recovered call', async () => {
  let checkpoint: ModelCheckpoint | undefined
  const effect = vi.fn(() => receipt('confirmed'))
  const tool = adapter(effect)
  const host = { skillRevision: 'first', guard() {}, settle: vi.fn(), complete: vi.fn().mockResolvedValue(group(call('selected', { text: 'test' }))),
    acceptModelTurn(state: ModelCheckpoint) { checkpoint = structuredClone(state); throw Error('interrupted') } }
  await expect(runModelWork([], [tool], host, signal, {})).rejects.toThrow('interrupted')
  expect(checkpoint?.group?.skillSnapshot?.revision).toBe('first')
  await expect(runModelWork([], [tool], { ...host, skillRevision: 'second' }, signal, {}, checkpoint)).rejects.toMatchObject({ code: 'SKILL_RESTORE_BLOCKED' })
  const changed = { ...tool, contract: { ...tool.contract!, version: 2 } }
  await expect(runModelWork([], [changed], host, signal, {}, checkpoint)).rejects.toMatchObject({ code: 'SKILL_RESTORE_BLOCKED' })
  expect(effect).not.toHaveBeenCalled()
  expect(host.complete).toHaveBeenCalledOnce()
})

it('uses the same declared protocol for independent completion, normal tool work and a confirmed combination', async () => {
  const settle = vi.fn(), effect = vi.fn(() => receipt('confirmed'))
  const complete = vi.fn().mockResolvedValueOnce(group(call('readied', { text: 'first' })))
    .mockResolvedValueOnce(group(call('finished', {}, 'finish_work')))
  await expect(runModelWork([], [adapter(effect)], { outcome: 'declared', complete, guard() {}, settle,
    deliveryComplete: () => { throw Error('Must not infer completion') } }, signal, {})).resolves.toEqual({ state: 'completed' })
  expect(complete.mock.calls[0]?.[1].map((tool: HarnessTool['definition']) => tool.function.name)).toEqual(['file_observation', 'finish_work'])
  expect(effect).toHaveBeenCalledOnce()
  expect(settle.mock.calls.map(([row]) => row.tool)).toEqual(['file_observation', 'finish_work'])
  complete.mockReset().mockResolvedValueOnce(group(call('combined', { text: 'last', after: 'finish' })))
  await expect(runModelWork([], [adapter(effect)], { outcome: 'declared', complete, guard() {}, settle }, signal, {})).resolves.toEqual({ state: 'completed' })
  expect(complete).toHaveBeenCalledOnce()
})

it('rejects an unbound stop without staging its text or rerunning, including after a confirmed effect', async () => {
  const settle = vi.fn(), stageTerminalText = vi.fn()
  const complete = vi.fn().mockResolvedValueOnce(group(call('public', { text: 'approved' }))).mockResolvedValueOnce({ ...stop, text: 'private' })
  const host = { outcome: 'declared' as const, complete, settle, guard() {}, stageTerminalText }
  await expect(runModelWork([], [adapter(() => receipt('confirmed'))], host, signal, {})).resolves.toEqual({ state: 'blocked', reason: 'HARNESS_OUTCOME_UNDECLARED' })
  expect(settle.mock.calls[0]?.[0].evidence.state).toBe('confirmed')
  expect(complete).toHaveBeenCalledTimes(2)
  expect(stageTerminalText).not.toHaveBeenCalled()
  await expect(runModelWork([], [], { ...host, outcome: 'bound-reply', complete: async () => ({ ...stop, text: 'formal' }) }, signal, {}))
    .resolves.toEqual({ state: 'completed', text: 'formal' })
  expect(stageTerminalText).toHaveBeenCalledExactlyOnceWith('formal', 1)
})

it('validates standalone waits before parking and returns a correlatable rejection to the Agent', async () => {
  const settle = vi.fn(), afterDeliveryWait = vi.fn()
  const complete = vi.fn().mockResolvedValueOnce(group(call('invalid', { event_id: 'foreign' }, 'wait_for_event')))
    .mockResolvedValueOnce(group(call('valid', { event_id: 'original' }, 'wait_for_event')))
  await expect(runModelWork([], [], { outcome: 'declared', complete, guard() {}, settle, afterDeliveryWait, park: () => afterDeliveryWait.mock.calls.length > 0,
    resolveOutcomeWait(id) {
      if (id !== 'original') throw new ContractError('HARNESS_OUTCOME_WAIT_UNAVAILABLE', 'Choose an authorized event.')
      return { kind: 'observation.review', subject: id }
    } }, signal, {})).resolves.toEqual({ state: 'waiting' })
  expect(complete.mock.calls[1]?.[0].at(-1)).toMatchObject({ tool_call_id: 'invalid', content: expect.stringContaining('HARNESS_OUTCOME_WAIT_UNAVAILABLE') })
  expect(afterDeliveryWait).toHaveBeenCalledExactlyOnceWith('2:0', { kind: 'observation.review', subject: 'original' }, expect.objectContaining({ nextRound: 3 }))
})

it('advertises typed after actions and honors a grant revoked between offer and invocation', async () => {
  let allowed = true
  const run = vi.fn(), settle = vi.fn()
  let round = 0
  await runModelWork([], [adapter(run, () => allowed)], { guard() {}, settle, async complete(_, tools) {
    if (round++ === 0) {
      expect(tools![0]!.function.description).toContain('Observations register.')
      expect(tools![0]!.function.parameters).toMatchObject({ properties: { after: { enum: ['continue', 'finish', 'wait_for_answer'] } } })
      allowed = false
      return group(call('forged', { text: 'x', after: 'finish' }), call('invalid', { text: 'x', after: 'publish' }))
    }
    return stop
  } }, signal, {})
  expect(run).not.toHaveBeenCalled()
  expect(settle.mock.calls.map(([value]) => [value.code, JSON.parse(value.resultJson).fields[0].path])).toEqual([
    ['HARNESS_TOOL_ACCESS_DENIED', '/arguments/name'], ['HARNESS_TOOL_ARGUMENTS', '/arguments/after'],
  ])
})

it('continues explicitly, processes a failure, then finishes in the same successful delivery call', async () => {
  const run = vi.fn((input: Readonly<Record<string, unknown>>, _signal, scope) => {
    expect(input).not.toHaveProperty('after')
    if (input.text === 'invalid') throw new ContractError('OBSERVATION_TARGET_INVALID', 'The specified register is closed.')
    return receipt('confirmed', scope.operationKey)
  })
  const complete = vi.fn().mockResolvedValueOnce(group(call('continue', { text: 'first', after: 'continue' })))
    .mockResolvedValueOnce(group(call('rejected', { text: 'invalid', after: 'finish' })))
    .mockResolvedValueOnce(group(call('finish', { text: 'last', after: 'finish' })))
  const settle = vi.fn()
  await expect(runModelWork([], [adapter(run)], { complete, settle, guard() {} }, signal, {})).resolves.toEqual({ state: 'completed' })
  expect(complete).toHaveBeenCalledTimes(3)
  expect(settle.mock.calls.map(([value]) => value.status)).toEqual(['ok', 'failed', 'ok'])
})

it('rejects conflicting state changes while preserving independent sends with identical text', async () => {
  const run = vi.fn((_input, _signal, scope) => receipt('confirmed', scope.operationKey))
  const settle = vi.fn(), wait = vi.fn()
  const complete = vi.fn().mockResolvedValueOnce(group(
    call('finish', { text: 'forbidden', after: 'finish' }), call('wait', { text: 'forbidden', after: 'wait_for_answer' }),
    call('independent-1', { text: 'same' }), call('independent-2', { text: 'same' }),
  )).mockResolvedValue(stop)
  await runModelWork([], [adapter(run)], { complete, settle, guard() {}, afterDeliveryWait: wait }, signal, {})
  expect(wait).not.toHaveBeenCalled()
  expect(run.mock.calls.map(([input, , scope]) => [input.text, scope.operationKey])).toEqual([['same', '1:2'], ['same', '1:3']])
  expect(settle.mock.calls.map(([value]) => value.code)).toEqual(['HARNESS_DELIVERY_AFTER_CONFLICT', 'HARNESS_DELIVERY_AFTER_CONFLICT', undefined, undefined])
})

it.each(['pending', 'unknown', 'not_applied'] as const)('returns %s without attaching a later state change', async status => {
  const complete = vi.fn().mockResolvedValueOnce(group(call('asked', { text: 'first', after: 'wait_for_answer' }))).mockResolvedValue(stop)
  const settle = vi.fn(), wait = vi.fn()
  const published = vi.fn(() => receipt(status))
  await expect(runModelWork([], [adapter(published)], { complete, settle, guard() {}, afterDeliveryWait: wait }, signal, {})).resolves.toEqual({ state: 'completed' })
  expect(complete).toHaveBeenCalledTimes(2)
  expect(wait).not.toHaveBeenCalled()
  expect(settle.mock.calls[0]![0].evidence.state).toBe(status)
  expect(settle.mock.calls[0]![3].group.followup).toBeUndefined()
})

it('waits only for the adapter event from confirmed evidence and advances the checkpoint before parking', async () => {
  const wait = vi.fn()
  const complete = vi.fn().mockResolvedValueOnce(group(call('ask', { text: 'check', after: 'wait_for_answer' })))
  await expect(runModelWork([], [adapter(() => receipt('confirmed', 'original'))], { complete, guard() {}, settle() {},
    afterDeliveryWait: wait, park: () => true }, signal, {})).resolves.toEqual({ state: 'waiting' })
  expect(wait).toHaveBeenCalledWith('1:0', { kind: 'observation.review', subject: 'original' }, expect.objectContaining({ nextRound: 2 }))
  expect(wait.mock.calls[0]![2].group).toBeUndefined()
  expect(complete).toHaveBeenCalledTimes(1)
})

it('does not apply a recovered finish after its grant has expired', async () => {
  let checkpoint: ModelCheckpoint | undefined
  const effect = vi.fn(() => receipt('confirmed'))
  const step = group(call('sent', { text: 'message', after: 'finish' }))
  const host = { guard() {}, settle: vi.fn((_receipt, _round, _ordinal, state) => { checkpoint = structuredClone(state); throw new Error('host interrupted') }) }
  await expect(runModelWork([], [adapter(effect)], { ...host, complete: async () => step }, signal, {})).rejects.toThrow('host interrupted')
  const complete = vi.fn(async messages => {
    expect(JSON.parse(messages.at(-1).content).harness_delivery_after.code).toBe('HARNESS_TOOL_ACCESS_DENIED')
    return stop
  })
  await runModelWork([], [adapter(effect, () => false)], { ...host, complete }, signal, {}, checkpoint)
  expect(complete).toHaveBeenCalledTimes(1)
  expect(effect).toHaveBeenCalledTimes(1)
})

it('rechecks visibility of the original result before applying a recovered followup', async () => {
  let checkpoint: ModelCheckpoint | undefined
  const original = receipt('confirmed', 'withdrawn')
  const effect = vi.fn(() => original)
  const tool = adapter(effect)
  await expect(runModelWork([], [tool], { guard() {}, complete: async () => group(call('sent', { text: 'message', after: 'wait_for_answer' })),
    afterDeliveryWait() {}, settle(_receipt, _round, _ordinal, state) { checkpoint = structuredClone(state); throw Error('host interrupted') },
  }, signal, {})).rejects.toThrow('host interrupted')
  const validateReplay = vi.fn((_input, output) => {
    expect(output).toEqual(original)
    throw new ContractError('OBSERVATION_WITHDRAWN', 'This result lost its original grant.')
  })
  const wait = vi.fn(), complete = vi.fn(async messages => {
    expect(JSON.parse(messages.at(-1).content).harness_delivery_after.code).toBe('OBSERVATION_WITHDRAWN')
    return stop
  })
  await expect(runModelWork([], [{ ...tool, validateReplay }], { guard() {}, complete, settle() {}, settledResult: () => ({ data: original }),
    afterDeliveryWait: wait }, signal, {}, checkpoint)).resolves.toEqual({ state: 'completed' })
  expect(effect).toHaveBeenCalledOnce()
  expect(wait).not.toHaveBeenCalled()
  expect(complete).toHaveBeenCalledOnce()
})

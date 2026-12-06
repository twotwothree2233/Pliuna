import { ContractError } from '../../shared/validation'
import type { DelegatedWork, HarnessKernel, HarnessRun, HarnessWork } from './kernel'
import type { HarnessTool } from './model-turn'

export function workTools(kernel: HarnessKernel, run: HarnessRun, work: HarnessWork, liveGrants: () => ReadonlySet<string>, wake: () => void): HarnessTool[] {
  const key = { type: 'string', minLength: 1, maxLength: 256 }
  const resultKey = (operation: string) => `work-registration:${work.id}:${operation}`
  const workResult = (id: string) => `work-result:${id}`
  const status = (input: Readonly<Record<string, unknown>>) => {
    const works = kernel.work(run.taskId, run.id), selected = works.find(item => item.key === input.key)
    if (!selected) throw new ContractError('HARNESS_WORK_UNAVAILABLE', 'Use an available work key from this request.')
    const registration = kernel.workRegistration(run, selected, liveGrants())
    if (selected.id !== work.id && registration?.parentId !== work.id)
      throw new ContractError('HARNESS_WORK_UNAVAILABLE', 'Use an available work key from this request.')
    const result = kernel.binding<{ text: string; grants: string[] }>(run, workResult(selected.id))
    const failure = ['failed', 'blocked'].includes(selected.state) ? kernel.binding<{ code: string; message?: string }>(run, `work-error:${selected.id}`) : undefined
    const prerequisites = (registration?.needs ?? []).flatMap(key => {
      const dependency = works.find(item => item.key === key)
      return dependency && ['failed', 'blocked', 'cancelled'].includes(dependency.state) ? [{ key, state: dependency.state }] : []
    })
    return { key: selected.key, state: selected.state, ...(result && result.grants.every(grant => registration?.grants.includes(grant)) ? { text: result.text } : {}),
      ...(failure || ['failed', 'blocked', 'cancelled'].includes(selected.state) ? { error: failure ?? { code: 'HARNESS_WORK_OUTCOME_UNAVAILABLE', message: 'No further failure detail was recorded.' } } : {}),
      ...(prerequisites.length ? { prerequisites } : {}) }
  }
  return [{
    definition: { type: 'function', function: { name: 'register_work', description: 'Register independent work in this request. Specify instructions and exact delegable grants. Dependencies are optional work keys that must finish first.',
      parameters: { type: 'object', additionalProperties: false, required: ['items'], properties: { items: { type: 'array', minItems: 1, items: {
        type: 'object', additionalProperties: false, required: ['key', 'instruction', 'grants'], properties: { key, instruction: { type: 'string', pattern: '\\S' },
          lane: { enum: ['foreground', 'background'] }, grants: { type: 'array', items: key, uniqueItems: true }, needs: { type: 'array', items: key, uniqueItems: true } },
      } } } } } },
    refreshResult: true,
    run: (input, _signal, scope) => {
      const items = (input.items as (Omit<DelegatedWork, 'kind' | 'lane'> & { lane?: DelegatedWork['lane'] })[])
        .map(item => ({ ...item, kind: 'agent', lane: item.lane ?? 'background' as const }))
      const result = kernel.bind(run, resultKey(scope.operationKey), () => ({ items: kernel.registerWork(run, work, items, liveGrants(), scope.valid)
        .map(({ id, key, state }) => ({ id, key, state })) }))
      wake()
      return result
    },
    reconcile: operation => {
      const result = kernel.binding(run, resultKey(operation))
      if (!result) return { confirmed: false }
      wake()
      return { confirmed: true, result }
    },
  }, {
    definition: { type: 'function', function: { name: 'work_status', description: 'Read the status and authorized result of a work item you registered, using its key.',
      parameters: { type: 'object', additionalProperties: false, required: ['key'], properties: { key } } } },
    run: status, interruptibleRead: true, refreshResult: true,
    validateReplay: (input, previous) => {
      const current = status(input), saved = previous as Partial<typeof current> | undefined
      if (saved?.text !== undefined && saved.text !== current.text) throw new ContractError('HARNESS_WORK_UNAVAILABLE', 'The previous work result is no longer authorized.')
    },
  }, {
    definition: { type: 'function', function: { name: 'await_work', description: 'Explicitly wait for a work item you registered. Independent work continues. Use work_status if you do not want to wait.',
      parameters: { type: 'object', additionalProperties: false, required: ['key'], properties: { key } } } },
    permitsIndependentReads: true, refreshResult: true,
    run: (input, _signal, scope) => {
      const current = status(input)
      if (current.key === work.key) throw new ContractError('HARNESS_WORK_DEPENDENCY_INVALID', 'Work cannot wait for itself.')
      const selected = kernel.work(run.taskId, run.id).find(item => item.key === current.key)!
      scope.valid()
      kernel.declareWorkWait(run, work, selected, scope.operationKey)
      return current.error ? { ...current, wait: scope.operationKey } : { key: selected.key, wait: scope.operationKey, state: 'registered' }
    },
    reconcile: operation => {
      const key = kernel.workWaitKey(run, work, operation)
      if (!key) return { confirmed: false }
      const current = status({ key })
      return { confirmed: true, result: current.error ? { ...current, wait: operation } : { key, wait: operation, state: 'registered' } }
    },
  }]
}

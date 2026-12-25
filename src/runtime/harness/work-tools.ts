import defaults from '../../shared/contracts/development-defaults.json'
import { ContractError } from '../../shared/validation'
import { parentQuestionWait } from './kernel'
import type { ChildQuestionResponse, DelegatedWork, HarnessKernel, HarnessRun, HarnessWork } from './kernel'
import type { HarnessTool } from './model-turn'

const activeWork = ({ state }: HarnessWork) => ['ready', 'running', 'waiting'].includes(state)

function childAccess(kernel: HarnessKernel, run: HarnessRun, parent: HarnessWork, key: string, live: ReadonlySet<string>) {
  kernel.guard(run, parent)
  kernel.assertParentWork(run, parent)
  const works = kernel.work(run.taskId, run.id), selected = works.find(item => item.key === key)
  const registration = selected && kernel.workRegistration(run, selected)
  if (!selected || registration?.parentId !== parent.id)
    throw new ContractError('HARNESS_WORK_UNAVAILABLE', 'Use an available work key from this request.')
  const authorized = registration.grants.every(grant => live.has(grant))
  return { works, selected, registration, authorized }
}

function readChildWork(kernel: HarnessKernel, run: HarnessRun, parent: HarnessWork, key: string, live: ReadonlySet<string>, direct: boolean) {
  const { works, selected, registration, authorized } = childAccess(kernel,run,parent,key,live)
  const result = kernel.binding<{ text: string; grants: string[] }>(run, `work-result:${selected.id}`)
  const text = result?.grants.every(grant => live.has(grant) && registration.grants.includes(grant)) ? result.text : undefined
  const error = ['failed', 'blocked'].includes(selected.state) ? authorized
    ? kernel.binding<{ code: string; message?: string }>(run, `work-error:${selected.id}`)
    : { code: 'HARNESS_WORK_ACCESS_REVOKED', message: 'The original work details are no longer authorized.' } : undefined
  const candidates = kernel.childWorkCandidates(run, parent, selected, live)
  const prerequisites = registration.needs.flatMap(key => {
    const dependency = works.find(item => item.key === key)
    return dependency && ['failed', 'blocked', 'cancelled'].includes(dependency.state) ? [{ key, state: dependency.state }] : []
  })
  const questions = direct ? kernel.parentQuestionContext(run, parent, kernel.blockingChildQuestions(run, parent, selected), live) : []
  return { key, state: selected.state, ...(text ? { text } : {}),
    ...(direct && selected.state === 'completed' ? { outcome: text || candidates.length ? 'result' : authorized ? 'no_result' : 'unavailable' } : {}),
    ...(error || ['failed', 'blocked', 'cancelled'].includes(selected.state) ? { error: error ?? { code: 'HARNESS_WORK_OUTCOME_UNAVAILABLE', message: 'No further failure detail was recorded.' } } : {}),
    ...(prerequisites.length ? { prerequisites } : {}), ...(candidates.length ? { candidate_ids: candidates } : {}), ...(questions.length ? { questions } : {}) }
}

/** Assemble the private inbox from durable identities under the receiver's current grants. */
export function delegatedInput(kernel: HarnessKernel, run: HarnessRun, work: HarnessWork, live: ReadonlySet<string>, previousRound: number, resumedFromUser: boolean) {
  const notices = kernel.parentNotices(run, work)
  const waits = kernel.parentWorkWaitContext(run, work, previousRound)
  if (kernel.delegationProtocol(run) === 'legacy') return { notices, acceptedResults: [],
    context: notices.length || waits.some(wait => wait.questions.length) ? { questions: notices, waiting_for: waits, tool: 'list_child_questions' } : undefined }

  const pending = kernel.pendingWorkResults(run, work)
  const results = [...new Set(pending.map(item => item.key))].map(key => {
    const { text, ...result } = readChildWork(kernel, run, work, key, live, true)
    if (!text) return result
    // Keep the full result in its existing authorized reader and paging path.
    return Buffer.byteLength(text) <= defaults.read.content_response_bytes ? { ...result, text }
      : { ...result, result_ref: { tool: 'work_status', key } }
  })
  const waiting = waits.filter(wait => wait.questions.length)
  const ids = new Set([...notices, ...waiting.flatMap(wait => wait.questions), ...(resumedFromUser ? kernel.parentNotices(run, work, true) : [])])
  const questions = kernel.parentQuestionContext(run, work, [...ids], live)
  return { notices, acceptedResults: pending.map(item => item.operation), context: questions.length || results.length
    ? { questions, ...(waiting.length ? { waiting_for: waiting } : {}), ...(results.length ? { results } : {}) } : undefined }
}

const awaitDescription = 'Explicitly wait for a work item you registered. Independent work continues. Use work_status if you do not want to wait.'

export function workTools(kernel: HarnessKernel, run: HarnessRun, work: HarnessWork, liveGrants: () => ReadonlySet<string>, wake: () => void): HarnessTool[] {
  if (kernel.workParent(run, work)) return []
  const key = { type: 'string', minLength: 1, maxLength: 256 }
  const resultKey = (operation: string) => `work-registration:${work.id}:${operation}`
  const direct = kernel.delegationProtocol(run) === 'direct'
  const status = (input: Readonly<Record<string, unknown>>) => readChildWork(kernel, run, work, String(input.key), liveGrants(), direct)
  const validateStatusReplay = (input: Readonly<Record<string, unknown>>, previous: unknown) => {
    const live = liveGrants(), saved = previous as Partial<ReturnType<typeof status>> | undefined
    const { selected, registration, authorized } = childAccess(kernel,run,work,String(input.key),live)
    if (saved?.text !== undefined) {
      const result = kernel.binding<{ grants:string[] }>(run,`work-result:${selected.id}`)
      if (!result?.grants.every(grant => live.has(grant) && registration.grants.includes(grant)))
        throw new ContractError('HARNESS_WORK_UNAVAILABLE', 'The previous work result is no longer authorized.')
    }
    if (saved?.candidate_ids?.length) {
      const allowed = kernel.childWorkCandidates(run,work,selected,live)
      if (saved.candidate_ids.some(candidate => !allowed.includes(candidate))) throw new ContractError('HARNESS_WORK_UNAVAILABLE', 'A previous candidate is no longer authorized.')
    }
    if (saved?.questions?.some(item => item.reason !== 'HARNESS_WORK_ACCESS_REVOKED' &&
      kernel.parentQuestionContext(run, work, [item.question_id], liveGrants())[0]?.reason === 'HARNESS_WORK_ACCESS_REVOKED'))
      throw new ContractError('HARNESS_WORK_ACCESS_REVOKED', 'The previous question is no longer authorized.')
    if (saved?.error && !authorized && saved.error.code !== 'HARNESS_WORK_ACCESS_REVOKED') throw new ContractError('HARNESS_WORK_UNAVAILABLE', 'The previous work diagnostic is no longer authorized.')
  }
  const waiting = (selected: HarnessWork, current: ReturnType<typeof status>, operation: string) => {
    if (direct) {
      if (!activeWork(selected)) return current
      return { key: selected.key, state: current.state, wait: operation, ...(current.questions?.length ? { questions: current.questions } : {}) }
    }
    const notices = [...new Set([...kernel.blockingChildQuestions(run, work, selected), ...kernel.parentNotices(run, work)])]
    return notices.length ? { ...current, wait: operation, parent_input_required: notices }
      : current.error ? { ...current, wait: operation } : { key: selected.key, wait: operation, state: 'registered' }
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
    validateReplay: validateStatusReplay,
  }, {
    definition: { type: 'function', function: { name: 'await_work', description: awaitDescription,
      parameters: { type: 'object', additionalProperties: false, required: ['key'], properties: { key } } } },
    modelDescription: direct ? () => kernel.hasDirectChildren(work)
      ? 'Wait for a work item you registered and receive its result. Independent work continues.' : awaitDescription : undefined,
    contract: { version: 1, effect: 'internal', controlsWork: () => true },
    permitsIndependentReads: true, refreshResult: true, validateReplay: validateStatusReplay,
    run: (input, _signal, scope) => {
      const current = status(input)
      if (current.key === work.key) throw new ContractError('HARNESS_WORK_DEPENDENCY_INVALID', 'Work cannot wait for itself.')
      const selected = kernel.work(run.taskId, run.id).find(item => item.key === current.key)!
      scope.valid()
      kernel.declareWorkWait(run, work, selected, scope.operationKey, direct && !activeWork(selected))
      return waiting(selected, current, scope.operationKey)
    },
    reconcile: operation => {
      const key = kernel.workWaitKey(run, work, operation)
      if (!key) return { confirmed: false }
      const current = status({ key })
      return { confirmed: true, result: waiting(kernel.work(run.taskId, run.id).find(item => item.key === key)!, current, operation) }
    },
  }]
}

export function workQuestionTools(kernel: HarnessKernel, run: HarnessRun, work: HarnessWork, live: () => ReadonlySet<string>, wake: () => void): HarnessTool[] {
  const child = !!kernel.workParent(run, work), direct = kernel.delegationProtocol(run) === 'direct'
  const id = { type: 'string', minLength: 1 }, text = { type: 'string', pattern: '\\S' }
  const definition = (name: string, description: string, properties: Record<string, object>, required: string[] = Object.keys(properties)): HarnessTool['definition'] => ({
    type: 'function', function: { name, description, parameters: { type: 'object', additionalProperties: false, required, properties } },
  })
  const read = (input: Readonly<Record<string, unknown>>) => kernel.readWorkQuestion(run, work, String(input.question_id), live())
  const reconcile = (operation: string) => {
    const result = kernel.workQuestionReceipt(run, work, operation, live())
    if (result) wake()
    return result ? { confirmed: true as const, result } : { confirmed: false as const }
  }
  const check = (questionId: string) => {
    const current = read({ question_id: questionId })
    if (current.reason === 'HARNESS_WORK_ACCESS_REVOKED') throw new ContractError(current.reason, 'This question is no longer authorized.')
  }
  const validateReceipt = (_input: unknown, previous: unknown) => {
    const question = (previous as { question_id?: string } | undefined)?.question_id
    if (question) check(question)
  }
  const waitReceipt = (question_id: string) => {
    const { state, reason } = read({ question_id })
    return { question_id, state, continuation: state === 'pending' ? 'waiting_for_answer' : 'answer_event_ready', ...(reason ? { reason } : {}) }
  }
  const askReceipt = (operation: string, question_id: string) => direct ? { question_id, continuation: 'waiting_for_answer' }
    : kernel.inputWait(run, work, operation)
    ? waitReceipt(question_id) : { question_id, continuation: 'continue' }
  const internal = { version: 1, effect: 'internal', delegatedInternal: true } as const
  const tools: HarnessTool[] = child ? [{
    definition: definition('ask_parent', direct ? 'Ask your parent for what you need to continue. This pauses your work until the parent answers or closes the question.' : 'Ask your parent. Use after: wait_for_answer if you need the answer before continuing. Otherwise keep working or wait later with the question_id.',
      direct ? { question: text } : { question: text, after: { type: 'string', enum: ['continue', 'wait_for_answer'] } }, ['question']),
    contract: { ...internal, controlsWork: input => direct || input.after === 'wait_for_answer' ? 'explicit' : false }, refreshResult: true, validateReplay: validateReceipt,
    reconcile: operation => {
      const result = reconcile(operation)
      return result.confirmed ? { confirmed: true, result: askReceipt(operation, result.result.question_id) } : { confirmed: false, notDispatched: true }
    },
    run: (input, _signal, scope) => {
      const result = kernel.askParent(run, work, scope.operationKey, String(input.question), live(), scope.valid, direct || input.after === 'wait_for_answer')
      wake(); return askReceipt(scope.operationKey, result.question_id)
    },
  }, {
    definition: definition('read_parent_answer', 'Read your question’s state, latest private progress, or formal reply. Formal answers and closure are also supplied when a wait resumes.', { question_id: id }),
    interruptibleRead: true, refreshResult: true, run: read,
    validateReplay: (input, previous) => { if ((previous as { question?: string } | undefined)?.question) check(String(input.question_id)) },
  }, {
    definition: definition('await_parent_answer', 'Wait for a reply to a question you already asked. The reply or closure is supplied when you resume.', { question_id: id }),
    contract: { ...internal, controlsWork: () => true }, refreshResult: true, permitsIndependentReads: true,
    run: (input, _signal, scope) => {
      const { question_id } = read(input)
      scope.valid(); kernel.declareInputWait(run, work, scope.operationKey, { kind: parentQuestionWait, subject: question_id })
      return waitReceipt(question_id)
    },
    reconcile: operation => {
      const key = kernel.inputWait(run, work, operation)
      return key?.kind === parentQuestionWait ? { confirmed: true, result: waitReceipt(key.subject) }
        : { confirmed: false, notDispatched: true }
    },
    validateReplay: validateReceipt,
  }] : [{
    definition: definition('list_child_questions', 'List pending questions and their latest private progress, or read a question by question_id. Pass next_cursor as cursor to continue the list.', { cursor: id, question_id: id }, []),
    contract: { version: 1, effect: 'read', available: () => kernel.hasDirectChildren(work) },
    interruptibleRead: true, refreshResult: true,
    run: input => {
      if (input.question_id && input.cursor) throw new ContractError('HARNESS_CURSOR_INVALID', 'Use question_id alone to read one question, or cursor alone to list pending questions.')
      return input.question_id ? read(input) : kernel.listChildQuestions(run, work, typeof input.cursor === 'string' ? input.cursor : undefined, live())
    },
    validateReplay: (input, previous) => {
      if (input.question_id && (previous as { question?: string } | undefined)?.question) check(String(input.question_id))
      for (const item of (previous as { items?: { question_id: string; question?: string }[] } | undefined)?.items ?? []) if (item.question) check(item.question_id)
    },
  }, {
    definition: { type: 'function', function: { name: 'respond_to_child_question',
      description: direct ? 'Respond privately to a direct child’s question. Answer to resume with information, or close to resume without an answer. Leave it pending if you need more information.' : 'Respond privately to a direct child. action=progress records an optional update and leaves the child waiting. action=answer supplies the formal answer and resolves the question. action=close ends it without an answer. If waiting for more information, you can leave the question pending without sending an update.',
      parameters: { type: 'object', additionalProperties: false, required: ['question_id', 'action'],
        properties: { question_id: id, action: { type: 'string', enum: direct ? ['answer', 'close'] : ['progress', 'answer', 'close'] }, ...(!direct ? { progress: text } : {}), answer: text, closure_note: text },
        allOf: [
          ...(!direct ? [{ if: { required: ['action'], properties: { action: { const: 'progress' } } }, then: { required: ['progress'], properties: { answer: false, closure_note: false } } }] : []),
          { if: { required: ['action'], properties: { action: { const: 'answer' } } }, then: { required: ['answer'], properties: { progress: false, closure_note: false } } },
          { if: { required: ['action'], properties: { action: { const: 'close' } } }, then: { properties: { progress: false, answer: false } } },
        ],
      },
    } },
    contract: { ...internal, available: () => kernel.hasDirectChildren(work), authorize: input => check(String(input.question_id)) },
    modelAvailable: direct ? () => kernel.parentQuestionContext(run, work, kernel.parentNotices(run, work, true), live())
      .some(question => question.reason !== 'HARNESS_WORK_ACCESS_REVOKED') : undefined,
    refreshResult: true, validateReplay: validateReceipt,
    reconcile: operation => {
      const result = kernel.childQuestionResponseReceipt(run, work, operation, live())
      if (result && result.action !== 'progress') wake()
      return result ? { confirmed: true, result } : { confirmed: false, notDispatched: true }
    },
    run: (input, _signal, scope) => {
      const action = input.action as ChildQuestionResponse['action']
      const response: ChildQuestionResponse = action === 'close' ? { action, body: typeof input.closure_note === 'string' ? input.closure_note : null }
        : { action, body: String(input[action]) }
      const result = kernel.respondToChildQuestion(run, work, scope.operationKey, String(input.question_id), response, live(), scope.valid)
      if (result.action !== 'progress') wake()
      return result
    },
  }, {
    replayOnly: true,
    definition: definition('answer_child', 'Answer a question from your direct child work. Omit answer to close it without an answer.', { question_id: id, answer: text }, ['question_id']),
    contract: { ...internal, available: () => kernel.hasDirectChildren(work), authorize: input => check(String(input.question_id)) }, refreshResult: true, validateReplay: validateReceipt,
    reconcile: operation => { const result = reconcile(operation); return result.confirmed ? result : { confirmed: false, notDispatched: true } },
    run: (input, _signal, scope) => {
      const result = kernel.answerChild(run, work, scope.operationKey, String(input.question_id), typeof input.answer === 'string' ? input.answer : null, live(), scope.valid)
      wake(); return result
    },
  }]
  return direct ? tools.filter(tool => ['ask_parent', 'respond_to_child_question'].includes(tool.definition.function.name)) : tools
}

export function workCandidateTools(kernel: HarnessKernel, run: HarnessRun, work: HarnessWork, live: () => ReadonlySet<string>): HarnessTool[] {
  const delegated = !!kernel.workParent(run, work)
  const read = (input: Readonly<Record<string, unknown>>) => kernel.readWorkCandidate(run, work, String(input.candidate_id), live())
  const result: HarnessTool[] = [{ definition: { type: 'function', function: {
    name: 'read_work_candidate', description: 'Read an authorized private candidate by candidate_id. This does not apply it.',
    parameters: { type: 'object', additionalProperties: false, required: ['candidate_id'], properties: { candidate_id: { type: 'string' } } },
  } }, contract: { version: 1, effect: 'read', available: () => delegated || kernel.hasDirectChildren(work) },
  interruptibleRead: true, refreshResult: true, run: read, validateReplay: input => { read(input) } }]
  if (delegated) result.push({ definition: { type: 'function', function: {
    name: 'save_work_candidate', description: 'Save a private proposal for your parent. Saving does not end or suspend work. Include the target, version, edits or draft body, and source references when applicable.',
    parameters: { type: 'object', additionalProperties: false, required: ['proposal'], properties: { proposal: { type: 'object', additionalProperties: true } } },
  } }, contract: { version: 1, effect: 'internal', delegatedInternal: true }, refreshResult: true,
  run: (input, _signal, scope) => ({ ...kernel.saveWorkCandidate(run, work, scope.operationKey, input.proposal, live(), scope.valid), work_transition: 'unchanged' }),
  reconcile: operation => { const result = kernel.workCandidateReceipt(run, work, operation, live()); return result ? { confirmed: true, result: { ...result, work_transition: 'unchanged' } } : { confirmed: false } },
  validateReplay: (_input, output) => { const id = (output as { candidate_id?: string } | undefined)?.candidate_id; if (id) kernel.readWorkCandidate(run, work, id, live()) } })
  return result
}

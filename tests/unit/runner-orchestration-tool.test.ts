import { describe, expect, it, vi } from 'vitest'
import { modelToolRequest } from '../../src/runtime/model/tool-input'
import { DISCOVER_INPUTS, dispatchOrchestrationTool, InitialWorkDraft, READ_BOUND_INPUT, READ_WORK_OUTPUT, REPORT_MISSING_INPUT, ROUTE_WORK, validateWorkOutputInput } from '../../src/runtime/runner/orchestration-tool'
import { validateBoundInput } from '../../src/runtime/runner/assignment-content'
import { RoutingInputCatalog } from '../../src/runtime/runner/routing-input-catalog'
import { CONTENT_OPERATIONS, parseContentRequest } from '../../src/runtime/runner/content-tree-host'
import { MONTY_ID, validateMontyInput } from '../../src/runtime/monty/contract'
import { createConversationRouterProfile, createWorkRouterProfile } from '../../src/runtime/runner/chapter-router'
import { createWorkerProfile } from '../../src/runtime/runner/worker-profile'
import type { ContentPlan, ExecutionScope, ModelRequest, RouteWork } from '../../src/shared/contracts.generated'
import { assignmentRevisions, checkAssignmentRequirements, installableAssignments } from '../../src/runtime/runner/orchestration-plan'
import { validateRunnerContract } from '../../src/shared/runner-validation'
import { assertContract, ContractError } from '../../src/shared/validation'

type Owner = Extract<ExecutionScope, { purpose: 'production' }>
const owner: Owner = { task_id: 'task', run_id: 'run', request_id: 'request', intent_revision: 1, work_id: 'router', attempt_id: 'attempt', purpose: 'production', role: 'router' }
const worker: Owner = { ...owner, work_id: 'worker', role: 'producer' }
const answer = { output_key: 'answer', kind: 'answer' as const }
const assignment = { assignment_key: 'writer', instructions: 'Answer the user', required: true, requirement_ids: ['answer'], outputs: [answer] }
const dispatch = { action: 'dispatch', base_revision: 0, assignments: [assignment], final_answer: 'writer' } satisfies RouteWork
const binding = { work_id: 'source', plan_revision: 1, result_revision: 2, output_key: 'answer' }
const material = { kind: 'material', resource_id: 'notes' } as const
const published = { kind: 'published', view_id: 'view', view_revision: 2, node_id: 'section', revision: 1, tree_revision: 2 } as const

function call(capability: string, input: unknown): Extract<ModelRequest, { type: 'call' }> {
  const request = modelToolRequest('call', { capability, input_json: JSON.stringify(input) })
  if (request.type !== 'call') throw Error('Expected a capability call')
  return request
}

function fixture(revision = 0) {
  return { revision, route: vi.fn(() => ({ revision: revision + 1 })), report: vi.fn(() => ({ report_id: 'missing' })) }
}

describe('orchestration capability dispatch', () => {
  it('pinpoints malformed inputs for each builtin before applying it', () => {
    const host = fixture()
    const catalog = new RoutingInputCatalog(null!, null!, () => [])
    const cases = [
      [MONTY_ID, '/inputs', () => validateMontyInput({ code: 'result = 1', inputs: [] })],
      [ROUTE_WORK, '/assignments/0/required', () => dispatchOrchestrationTool(call(ROUTE_WORK, { ...dispatch, assignments: [{ ...assignment, required: 'yes' }] }).input, owner, host)],
      [DISCOVER_INPUTS, '/limit', () => catalog.page({ limit: 100 })],
      [REPORT_MISSING_INPUT, '/wait', () => dispatchOrchestrationTool(call(REPORT_MISSING_INPUT, { missing: 'data', impact: 'incomplete', wait: 'yes' }).input, worker, host)],
      [READ_WORK_OUTPUT, '/result_revision', () => validateWorkOutputInput({ ...binding, result_revision: '2' })],
      [READ_BOUND_INPUT, '/input_ref', () => validateBoundInput({ input_ref: [] })],
      [CONTENT_OPERATIONS, '/operations/0/html', () => parseContentRequest({ action: 'register', operations: [{ type: 'replace', html: 'private' }] })]
    ] as const
    for (const [contract, path, execute] of cases) expect(execute).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ contract, layer: 'capability_input', issues: expect.arrayContaining([expect.objectContaining({ path })]) }) }))
    expect(host.route).not.toHaveBeenCalled()
    expect(host.report).not.toHaveBeenCalled()
  })
  it('keeps truncation evidence when a nested content operation diagnostic is rebased', () => {
    const operations = [{ type: 'replace', node_ids: ['valid'] }, { type: 'replace', node_ids: Array.from({ length: 9 }, () => 0) }]
    expect(() => parseContentRequest({ action: 'register', operations })).toThrow(expect.objectContaining({ code: 'CONTENT_OPERATION_INVALID', diagnostic: expect.objectContaining({
      issues_truncated: true,
      issues: Array.from({ length: 8 }, (_, index) => expect.objectContaining({ path: `/operations/1/node_ids/${index}` }))
    }) }))
  })
  it('offers metadata discovery to both Router roles without requiring it for dispatch', () => {
    const host = { ...fixture(), catalog: vi.fn(() => ({ items: [], next_cursor: null })) }
    const discovery = call(DISCOVER_INPUTS, { kind: 'material' }), read = call(READ_BOUND_INPUT, { input_ref: 'attempt:0' })
    for (const profile of [createConversationRouterProfile([], []), createWorkRouterProfile(), createWorkRouterProfile('feedback')]) {
      expect(() => profile.authorize(discovery)).not.toThrow()
      expect(() => profile.authorize(call(ROUTE_WORK, dispatch))).not.toThrow()
    }
    expect(dispatchOrchestrationTool(discovery.input, owner, host)).toEqual({ items: [], next_cursor: null })
    expect(host.route).not.toHaveBeenCalled()
    const collator = createWorkerProfile({ id: 'collator', role: 'collator', system: 'Structure only', grants: [], parseResult: () => null })
    for (const request of [discovery, read, modelToolRequest('read', { kind: 'content_node', id: 'section' })]) expect(() => collator.authorize(request)).toThrow(expect.objectContaining({ code: 'WORKER_CAPABILITY_DENIED' }))
    expect(() => dispatchOrchestrationTool(discovery.input, { ...owner, role: 'collator' }, host)).toThrow(expect.objectContaining({ code: 'WORKER_CAPABILITY_DENIED' }))
  })

  it('does not accept user clarification from a feedback Router', () => {
    const result = { kind: 'clarification', question: 'Which format?' }
    const complete = (value: unknown) => ({ text: JSON.stringify(value), finish: 'stop' as const, calls: [] })
    const feedback = createWorkRouterProfile('feedback')
    expect(() => feedback.parseResult(complete(result))).toThrow(expect.objectContaining({
      code: 'INVALID_WORKER_RESULT', path: 'kind', message: expect.stringContaining('Feedback routing cannot deliver a user clarification')
    }))
    expect(feedback.parseResult(complete({ kind: 'blocked' }))).toEqual({ kind: 'blocked' })
    expect(createWorkRouterProfile().parseResult(complete(result))).toEqual(result)
  })

  it('preserves new content bindings alongside legacy output edges in a persisted assignment', () => {
    const draft = new InitialWorkDraft()
    draft.propose(call(ROUTE_WORK, { ...dispatch, assignments: [
      { ...assignment, assignment_key: 'extract', requirement_ids: [], required: false },
      { ...assignment, inputs: [material, published, { assignment_key: 'extract', output_key: 'answer' }, binding] }
    ] }).input)
    const ownerSource = { task_id: 'task', run_id: 'run', request_id: 'request', intent_revision: 1, dependencies: [] }
    const goal = { task_id: 'task', request_id: 'request', intent_revision: 1, input_event_id: 'input', state: 'active', requirements: [{ requirement_id: 'answer', kind: 'answer', required: true, provenance_required: false }] } satisfies ContentPlan
    const lookup = () => ({ ...ownerSource, purpose: 'production' as const, role: 'producer' as const, work_id: 'source', plan_revision: 1, state: 'succeeded' as const, result_revision: 2, required: false, requirement_ids: [], max_attempts: 1, assignment: { instructions: 'Extract', inputs: [], outputs: [answer] } })
    const ids = ['extract-id', 'writer-id'], checkContent = vi.fn()
    const [, writer] = installableAssignments(draft.decision()!, goal, ownerSource, () => ids.shift()!, lookup, [], undefined, checkContent)
    expect(validateRunnerContract('runner_logical_work', writer)).toMatchObject({ assignment: { inputs: [material, published, { work_id: 'extract-id', plan_revision: 1, output_key: 'answer' }, binding] } })
    expect(checkContent.mock.calls).toEqual([[material, 'writer'], [published, 'writer']])
  })

  it('rejects duplicate or malformed content references and preserves local cycle checks', () => {
    const draft = new InitialWorkDraft()
    for (const inputs of [[material, material], [published, { ...published, revision: 2 }], [{ ...material, task_id: 'other' }], [{ ...published, bundle_resource_id: 'file' }]]) {
      expect(() => draft.propose(call(ROUTE_WORK, { ...dispatch, assignments: [{ ...assignment, inputs }] }).input)).toThrow(expect.objectContaining({ code: 'INVALID_RUNNER_CONTRACT' }))
    }
    const cyclic = { ...dispatch, assignments: [{ ...assignment, inputs: [material, { assignment_key: 'writer', output_key: 'answer' }] }] }
    expect(() => draft.propose(call(ROUTE_WORK, cyclic).input)).toThrow(expect.objectContaining({ code: 'RUNNER_DEPENDENCY_CYCLE', diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ path: '/assignments/0/inputs/1/assignment_key' })] }) }))
    expect(draft.decision()).toBeUndefined()
  })

  it('locates a cycle in the incoming draft rather than in the saved assignments', () => {
    const draft = new InitialWorkDraft()
    draft.propose(call(ROUTE_WORK, dispatch).input)
    const next = { action: 'dispatch', base_revision: 1, assignments: [
      { ...assignment, assignment_key: 'first', requirement_ids: [], inputs: [{ assignment_key: 'second', output_key: 'answer' }] },
      { ...assignment, assignment_key: 'second', requirement_ids: [], inputs: [{ assignment_key: 'first', output_key: 'answer' }] }
    ] }
    expect(() => draft.propose(call(ROUTE_WORK, next).input)).toThrow(expect.objectContaining({
      code: 'RUNNER_DEPENDENCY_CYCLE', diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ path: '/assignments/1/inputs/0/assignment_key' })] })
    }))
    expect(draft.decision()).toEqual(dispatch)
  })

  it('passes direct assignments, local edges and exact installed results to the host', () => {
    const initial = fixture()
    expect(dispatchOrchestrationTool(call(ROUTE_WORK, dispatch).input, owner, initial)).toEqual({ revision: 1 })
    const producer = { ...assignment, assignment_key: 'source', inputs: [binding] }
    const plan = { ...dispatch, assignments: [producer, { ...assignment, inputs: [{ assignment_key: 'source', output_key: 'answer' }] }] }
    dispatchOrchestrationTool(call(ROUTE_WORK, plan).input, owner, initial)
    expect(initial.route.mock.calls[1]).toEqual([plan, owner])
  })

  it('checks every artifact requirement claim against the output of that assignment', () => {
    const needs: ContentPlan['requirements'] = [{ requirement_id: 'report', kind: 'artifact', required: true, provenance_required: false }]
    const draft = { assignment_key: 'prepare', instructions: 'Prepare an internal draft', required: false, requirement_ids: ['report'], outputs: [{ output_key: 'draft', kind: 'artifact', exposure: 'handoff' }] } as const
    const publisher = { ...draft, assignment_key: 'publish', required: true, outputs: [{ output_key: 'final', kind: 'artifact', exposure: 'publish' }] as const }
    const plan = (outputs: typeof draft.outputs[number][] | typeof answer[], requirement_ids: string[]) => ({ action: 'dispatch', base_revision: 0, assignments: [
      { ...draft, outputs, requirement_ids }, { ...publisher, requirement_ids: ['report'], outputs: [...publisher.outputs], inputs: [{ assignment_key: 'prepare', output_key: outputs[0]!.output_key }] }
    ] }) satisfies Extract<RouteWork, { action: 'dispatch' }>
    for (const outputs of [[...draft.outputs], [answer]]) {
      expect(() => checkAssignmentRequirements(plan(outputs, ['report']), needs)).toThrow(expect.objectContaining({
        code: 'RUNNER_PLAN_CONFLICT', message: expect.stringContaining('Assignment 1 claims final artifact requirements')
      }))
      expect(() => checkAssignmentRequirements(plan(outputs, []), needs)).not.toThrow()
    }
    expect(() => checkAssignmentRequirements(plan([...draft.outputs], ['unknown']), needs)).toThrow(expect.objectContaining({
      code: 'RUNNER_PLAN_CONFLICT', message: '/assignments/0/requirement_ids contains an undeclared requirement. Use "report"; use [] for internal handoffs'
    }))
    const valid = plan([...draft.outputs], []), append = { ...valid, assignments: [valid.assignments[0]!] }
    const source = { task_id: 'task', run_id: 'run', request_id: 'request', intent_revision: 1, dependencies: [] }
    const goal = { ...source, input_event_id: 'input', state: 'active', requirements: needs } satisfies ContentPlan
    const ids = ['preparation', 'publication']
    const [internal, published] = installableAssignments(valid, goal, source, () => ids.shift()!, () => { throw Error('Expected only local inputs') })
    expect(() => checkAssignmentRequirements(append, needs, [{ ...internal!, required: true, requirement_ids: ['report'] }])).toThrow('The draft must preserve each required user outcome')
    expect(() => checkAssignmentRequirements(append, needs, [published!])).not.toThrow()
  })

  it('installs binding and local revision actions only against the current baseline', () => {
    const host = fixture(2)
    const bind = { action: 'bind', base_revision: 2, work_id: 'consumer', input: material } satisfies RouteWork
    const revise = { action: 'revise', base_revision: 2, changes: [{ work_id: 'consumer', instructions: 'Combine the verified results', inputs: [published, binding] }] } satisfies RouteWork
    for (const decision of [bind, revise]) {
      expect(dispatchOrchestrationTool(call(ROUTE_WORK, decision).input, owner, host)).toEqual({ revision: 3 })
      expect(() => dispatchOrchestrationTool(call(ROUTE_WORK, { ...decision, base_revision: 1 }).input, owner, host)).toThrow(expect.objectContaining({ code: 'RUNNER_PLAN_CONFLICT' }))
    }
    expect(host.route).toHaveBeenCalledTimes(2)
  })

  it('rejects ambiguous local references and fields that override user authority', () => {
    const host = fixture()
    const invalid = [
      { ...dispatch, request_id: 'other' },
      { ...dispatch, final_answer: 'unknown' },
      { ...dispatch, assignments: [assignment, assignment] },
      { ...dispatch, assignments: [{ ...assignment, inputs: [{ assignment_key: 'unknown', output_key: 'answer' }] }] },
      { action: 'revise', base_revision: 0, changes: [{ work_id: 'consumer', required: false }] }
    ]
    for (const decision of invalid) expect(() => dispatchOrchestrationTool(call(ROUTE_WORK, decision).input, owner, host)).toThrow(expect.objectContaining({ code: 'INVALID_RUNNER_CONTRACT' }))
    expect(host.route).not.toHaveBeenCalled()
  })

  it('identifies exactly which output has invalid exposure', () => {
    const host = fixture()
    const text = { ...dispatch, assignments: [{ ...assignment, outputs: [{ ...answer, exposure: 'handoff' }] }] }
    const artifact = { ...dispatch, assignments: [{ ...assignment, outputs: [answer, { output_key: 'card', kind: 'artifact' }] }] }
    expect(() => dispatchOrchestrationTool(call(ROUTE_WORK, text).input, owner, host)).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ path: '/assignments/0/outputs/0/exposure' })] }) }))
    expect(() => dispatchOrchestrationTool(call(ROUTE_WORK, artifact).input, owner, host)).toThrow('Artifact output requires exposure')
    expect(host.route).not.toHaveBeenCalled()
  })

  it('explains how to repair a final answer object or invalid assignment reference', () => {
    const host = fixture(), draft = new InitialWorkDraft()
    for (const final_answer of [{ instructions: 'Do not echo this', outputs: [answer] }, 'unknown']) {
      const invalid = call(ROUTE_WORK, { ...dispatch, assignments: [{ ...assignment, required: 'yes' }], final_answer })
      if (typeof final_answer === 'object') {
        expect(() => draft.propose(invalid.input)).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({
          issues: expect.arrayContaining([expect.objectContaining({ path: '/assignments/0/required' }), expect.objectContaining({ path: '/final_answer' })])
        }) }))
      }
      const request = call(ROUTE_WORK, { ...dispatch, final_answer })
      const diagnostic = expect.objectContaining({ code: 'INVALID_RUNNER_CONTRACT', message: expect.not.stringContaining('Do not echo this'), diagnostic: expect.objectContaining({
        contract: ROUTE_WORK, next_action: expect.objectContaining({ kind: 'resubmit_tool_call', router_action: 'retry_call' }), issues: [expect.objectContaining({
          path: '/final_answer', expected: expect.stringContaining('assignment_key'), fix: expect.stringContaining('"final_answer":"reply"')
        })]
      }) })
      expect(() => draft.propose(request.input)).toThrow(diagnostic)
      expect(() => dispatchOrchestrationTool(request.input, owner, host)).toThrow(diagnostic)
    }
    expect(draft.decision()).toBeUndefined()
    expect(host.route).not.toHaveBeenCalled()
    expect(draft.propose(call(ROUTE_WORK, dispatch).input)).toMatchObject({ revision: 1, assignment_keys: ['writer'], status: 'ready', eligible_routes: ['delegate'], plan_installed: false })
  })

  it('points to the offending entry in both initial and installed routing', () => {
    const draft = new InitialWorkDraft(), host = fixture()
    const cases = [
      [{ ...dispatch, assignments: [assignment, assignment] }, '/assignments/1/assignment_key'],
      [{ ...dispatch, assignments: [{ ...assignment, outputs: [answer, answer] }] }, '/assignments/0/outputs/1/output_key'],
      [{ ...dispatch, assignments: [{ ...assignment, outputs: [answer, { ...answer, output_key: 'extra' }] }] }, '/assignments/0/outputs/1/kind'],
      [{ ...dispatch, assignments: [{ ...assignment, inputs: [material, material] }] }, '/assignments/0/inputs/1'],
      [{ ...dispatch, assignments: [{ ...assignment, inputs: [{ assignment_key: 'missing', output_key: 'answer' }] }] }, '/assignments/0/inputs/0/assignment_key'],
      [{ ...dispatch, assignments: [{ ...assignment, inputs: [{ assignment_key: 'writer', output_key: 'missing' }] }] }, '/assignments/0/inputs/0/output_key']
    ] as const
    const diagnostic = (path: string) => expect.objectContaining({ code: 'INVALID_RUNNER_CONTRACT', diagnostic: expect.objectContaining({ contract: ROUTE_WORK,
      next_action: expect.objectContaining({ kind: 'resubmit_tool_call', router_action: 'retry_call' }), issues: [expect.objectContaining({ path, fix: expect.any(String) })]
    }) })
    for (const [input, path] of cases) {
      const request = call(ROUTE_WORK, input)
      expect(() => draft.propose(request.input)).toThrow(diagnostic(path))
      expect(() => dispatchOrchestrationTool(request.input, owner, host)).toThrow(diagnostic(path))
    }
    expect(draft.decision()).toBeUndefined()
    expect(host.route).not.toHaveBeenCalled()
    expect(draft.propose(call(ROUTE_WORK, dispatch).input)).toMatchObject({ revision: 1, assignment_keys: ['writer'], status: 'ready', eligible_routes: ['delegate'], plan_installed: false })
    expect(() => draft.propose(call(ROUTE_WORK, { ...dispatch, base_revision: 1 }).input)).toThrow(diagnostic('/assignments/0/assignment_key'))
    expect(draft.decision()).toEqual(dispatch)
    const revise = call(ROUTE_WORK, { action: 'revise', base_revision: 0, changes: [{ work_id: 'writer', inputs: [{ assignment_key: 'local', output_key: 'answer' }] }] })
    expect(() => dispatchOrchestrationTool(revise.input, owner, host)).toThrow(diagnostic('/changes/0/inputs/0'))
  })

  it('accepts a bounded Worker report but never grants it dispatch authority', () => {
    const host = fixture()
    const report = { missing: 'Source table', impact: 'Cannot confirm totals', wait: true, references: [{ task_id: 'task', kind: 'record', id: 'evidence' }] }
    const request = call(REPORT_MISSING_INPUT, report)
    const input = { id: 'profile', system: 'Bound work', parseResult: () => null }
    const profile = createWorkerProfile({ ...input, role: 'producer', grants: [{ type: 'call', capability: REPORT_MISSING_INPUT }] })
    expect(() => profile.authorize(request)).not.toThrow()
    expect(() => profile.authorize(call(ROUTE_WORK, dispatch))).toThrow(expect.objectContaining({ code: 'WORKER_CAPABILITY_DENIED' }))
    for (const role of ['producer', 'collator', 'diagnostic'] as const) {
      expect(() => createWorkerProfile({ ...input, role, grants: [{ type: 'call', capability: ROUTE_WORK }] })).toThrow(expect.objectContaining({ code: 'INVALID_WORKER_PROFILE' }))
      expect(() => dispatchOrchestrationTool(call(ROUTE_WORK, dispatch).input, { ...owner, role }, host)).toThrow(expect.objectContaining({ code: 'WORKER_CAPABILITY_DENIED' }))
    }
    expect(() => dispatchOrchestrationTool(request.input, owner, host)).toThrow(expect.objectContaining({ code: 'WORKER_CAPABILITY_DENIED' }))
    expect(() => dispatchOrchestrationTool(request.input, worker)).toThrow(expect.objectContaining({ code: 'WORKER_CAPABILITY_DENIED' }))
    expect(() => dispatchOrchestrationTool(call(REPORT_MISSING_INPUT, { ...report, references: [{ ...report.references[0], task_id: 'other' }] }).input, worker, host)).toThrow(expect.objectContaining({ code: 'RUNNER_OWNERSHIP_INVALID' }))
    expect(dispatchOrchestrationTool(request.input, worker, host)).toEqual({ report_id: 'missing' })
    expect(host.report).toHaveBeenCalledExactlyOnceWith(report, worker)
  })
})


it('rejects three independent handoff coverage claims without advancing the draft', () => {
  const host = new InitialWorkDraft()
  const handoffs = ['ch01_02', 'ch03', 'ch04_05'].map(assignment_key => ({ ...assignment, assignment_key, requirement_ids: ['content'], outputs: [{ kind: 'artifact', output_key: 'draft', exposure: 'handoff' }] }))
  const publish = { ...assignment, assignment_key: 'assemble', requirement_ids: ['content'], outputs: [{ kind: 'artifact', output_key: 'view', exposure: 'publish' }], inputs: handoffs.map(item => ({ assignment_key: item.assignment_key, output_key: 'draft' })) }
  const propose = (assignments: unknown[]) => host.propose(call(ROUTE_WORK, { action: 'dispatch', base_revision: 0, assignments }).input)
  expect(() => propose([...handoffs, publish])).toThrow(expect.objectContaining({ code: 'RUNNER_PLAN_CONFLICT', diagnostic: expect.objectContaining({
    issues: handoffs.map(({ assignment_key }, i) => expect.objectContaining({ code: 'CONTENT_COVERAGE_NOT_PUBLISHING', document: 'submitted_input', path: `/assignments/${i}/requirement_ids`, assignment_key, repair: { op: 'replace', value: [] } })),
    router_state: expect.objectContaining({ status: 'empty', revision: 0, plan_installed: false })
  }) }))
  expect(propose([...handoffs.map(item => ({ ...item, requirement_ids: [] })), publish])).toMatchObject({ status: 'ready', revision: 1, eligible_routes: ['new'], plan_installed: false, next_action: { router_action: 'return_route', route: { kind: 'new' } } })
})

it('checks merged limits and only reuses a receipt for the current draft and exact parameters', () => {
  const host = new InitialWorkDraft()
  const handoffs = Array.from({ length: 15 }, (_, i) => ({ ...assignment, assignment_key: `chunk-${i}`, required: false, requirement_ids: [] }))
  const first = call(ROUTE_WORK, { action: 'dispatch', base_revision: 0, assignments: handoffs }).input
  const receipt = host.propose(first)
  expect(receipt).toMatchObject({ status: 'incomplete', revision: 1, plan_installed: false, next_action: { router_action: 'append_draft', base_revision: 1 } })
  expect(host.propose(first)).toMatchObject(receipt)
  const append = (assignments: unknown[], final_answer: unknown = 'writer') => call(ROUTE_WORK, { ...dispatch, base_revision: 1, assignments, final_answer }).input
  expect(() => host.propose(append([assignment], null))).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ path: '/final_answer', code: 'FINAL_ANSWER_INVALID' })] }) }))
  expect(() => host.propose(append([assignment, { ...assignment, assignment_key: 'more', requirement_ids: [] }]))).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ path: '/assignments', code: 'SIZE_LIMIT', observed: 17 })] }) }))
  expect(host.state()).toMatchObject({ revision: 1, draft_retained: true })
  expect(host.propose(append([assignment]))).toMatchObject({ status: 'ready', revision: 2, eligible_routes: ['delegate'] })
  expect(() => host.propose(first)).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ path: '/base_revision', code: 'DRAFT_REVISION_CONFLICT' })] }) }))
})

it('reports independent draft issues across validators before saving anything', () => {
  const host = new InitialWorkDraft(undefined, () => { throw new ContractError('RUNNER_CHECKPOINT_UNAVAILABLE', 'Not available') },
    () => { throw new ContractError('RUNNER_DEPENDENCY_INVALID', 'Material removed') },
    () => { throw new ContractError('RUNNER_OUTPUT_UNAVAILABLE', 'Not accepted') })
  const plan = call(ROUTE_WORK, { action: 'dispatch', base_revision: 0, assignments: [{ ...assignment, requirement_ids: ['content'],
    inputs: [material, binding], checkpoint_id: 'old' }] })
  expect(() => host.propose(plan.input)).toThrow(expect.objectContaining({ code: 'RUNNER_PLAN_CONFLICT', diagnostic: expect.objectContaining({
    issues: [
      expect.objectContaining({ code: 'MATERIAL_UNAVAILABLE', path: '/assignments/0/inputs/0', document: 'submitted_input' }),
      expect.objectContaining({ code: 'CONTENT_COVERAGE_NOT_PUBLISHING', path: '/assignments/0/requirement_ids' }),
      expect.objectContaining({ code: 'OUTPUT_NOT_ACCEPTED', path: '/assignments/0/inputs/1' }),
      expect.objectContaining({ code: 'RUNNER_CHECKPOINT_UNAVAILABLE', path: '/assignments/0/checkpoint_id' })
    ],
    next_action: expect.objectContaining({ router_action: 'discover_input', base_revision: 0, after_discovery: 'retry_call',
      query: { capability: DISCOVER_INPUTS, arguments: { kind: 'material' } }, additional_queries: [{ capability: DISCOVER_INPUTS, arguments: { kind: 'output' } }] })
  }) }))
  expect(host.state()).toMatchObject({ revision: 0, draft_retained: false, plan_installed: false })
})

it('replays the current receipt after a delegate draft is kept for a new publication', () => {
  const draft = new InitialWorkDraft()
  const submit = call(ROUTE_WORK, dispatch).input
  expect(draft.propose(submit)).toMatchObject({ status: 'ready', revision: 1, next_action: { router_action: 'return_route', route: { kind: 'delegate' } } })
  const append = { router_action: 'append_draft', base_revision: 1, route: { kind: 'new' } }
  expect(() => draft.checkedRoute('new')).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ next_action: expect.objectContaining(append) }) }))
  expect(draft.propose(submit)).toMatchObject({ status: 'incomplete', revision: 1, eligible_routes: [], assignment_keys: ['writer'], next_action: append })
  const publish = { ...assignment, assignment_key: 'publish', requirement_ids: ['content'], outputs: [{ kind: 'artifact', output_key: 'view', exposure: 'publish' }] }
  expect(draft.propose(call(ROUTE_WORK, { action: 'dispatch', base_revision: 1, assignments: [publish] }).input))
    .toMatchObject({ status: 'ready', revision: 2, assignment_keys: ['writer', 'publish'], next_action: { router_action: 'return_route', route: { kind: 'new' } } })
})

it('invalidates an accepted stale binding even when new errors exceed the issue budget', () => {
  let expired = false
  const host = new InitialWorkDraft(undefined, undefined, () => { if (expired) throw new ContractError('RUNNER_DEPENDENCY_INVALID', 'Removed') })
  const planned = call(ROUTE_WORK, { ...dispatch, assignments: [{ ...assignment, inputs: [material] }] })
  host.propose(planned.input)
  expired = true
  const many = Array.from({ length: 9 }, (_, i) => ({ ...assignment, assignment_key: `chunk-${i}`, requirement_ids: ['unknown'] }))
  expect(() => host.propose(call(ROUTE_WORK, { action: 'dispatch', base_revision: 1, assignments: many }).input)).toThrow(expect.objectContaining({
    code: 'RUNNER_PLAN_CONFLICT', diagnostic: expect.objectContaining({ issues_truncated: true,
      issues: expect.arrayContaining([expect.objectContaining({ document: 'accepted_draft', path: '/assignments/0/inputs/0' })]),
      router_state: expect.objectContaining({ revision: 2, draft_retained: false }),
      next_action: expect.objectContaining({ router_action: 'discover_input', after_discovery: 'replace_draft', base_revision: 2 }) })
  }))
  expect(() => host.propose(planned.input)).toThrow(expect.objectContaining({ code: 'RUNNER_PLAN_CONFLICT' }))
  expect(host.state().revision).toBe(2)
})

it('replaces a full incomplete draft without repeatedly consuming revisions', () => {
  const host = new InitialWorkDraft()
  const full = Array.from({ length: 16 }, (_, i) => ({ ...assignment, assignment_key: `chunk-${i}`, required: false, requirement_ids: [],
    outputs: [{ kind: 'artifact', output_key: 'chunk', exposure: 'handoff' }] }))
  const propose = (assignments: unknown[], base_revision: number) => host.propose(call(ROUTE_WORK, { action: 'dispatch', assignments, base_revision }).input)
  const replace = (base_revision: number) => expect.objectContaining({ code: 'RUNNER_PLAN_CONFLICT', diagnostic: expect.objectContaining({
    issues: [expect.objectContaining({ code: 'REQUIRED_DELIVERY_MISSING', observed: 'content' })],
    next_action: expect.objectContaining({ router_action: 'replace_draft', base_revision, route: { kind: 'new' } }) }) })
  expect(() => propose(full, 0)).toThrow(replace(0))
  expect(propose(full.slice(0, 15), 0)).toMatchObject({ revision: 1, next_action: { router_action: 'append_draft' } })
  expect(() => propose(full.slice(15), 1)).toThrow(replace(2))
  expect(host.state()).toMatchObject({ revision: 2, draft_retained: false, plan_installed: false })
  expect(() => propose(full.slice(15), 1)).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ code: 'DRAFT_REVISION_CONFLICT' })] }) }))
  expect(() => propose(full, 2)).toThrow(replace(2))
  const publisher = { ...full[15], required: true, requirement_ids: ['content'], outputs: [{ kind: 'artifact', output_key: 'view', exposure: 'publish' }] }
  expect(propose([...full.slice(0, 15), publisher], 2)).toMatchObject({ revision: 3, next_action: { router_action: 'return_route', route: { kind: 'new' } } })
  expect(host.checkedRoute('new').assignments).toHaveLength(16)
})

it('does not switch delivery after the selected final route rejects a full draft', () => {
  const host = new InitialWorkDraft()
  const notes = Array.from({ length: 15 }, (_, index) => ({ ...assignment, assignment_key: `notes-${index}`, required: false, requirement_ids: [] }))
  const plan = { ...dispatch, assignments: [...notes, assignment] }
  expect(host.propose(call(ROUTE_WORK, plan).input)).toMatchObject({ revision: 1, eligible_routes: ['delegate'] })
  const replacement = (base_revision: number) => expect.objectContaining({ diagnostic: expect.objectContaining({ next_action: expect.objectContaining({
    router_action: 'replace_draft', base_revision, route: { kind: 'new' }
  }) }) })
  expect(() => host.checkedRoute('new')).toThrow(replacement(2))
  expect(() => host.propose(call(ROUTE_WORK, { ...plan, base_revision: 2 }).input)).toThrow(replacement(2))
  expect(host.state()).toMatchObject({ revision: 2, missing_delivery: ['content'] })
})

it('targets an installed binding by work version and repairs it without replacing other inputs', () => {
  const source = { task_id: 'task', run_id: 'run', request_id: 'request', intent_revision: 1, dependencies: [], purpose: 'production', role: 'producer',
    state: 'waiting', work_id: 'consumer', plan_revision: 4, required: true, requirement_ids: ['answer'], max_attempts: 2 } as const
  const work = { ...source, dependencies: [], requirement_ids: [...source.requirement_ids], assignment: { instructions: 'Answer', inputs: [binding, published], outputs: [answer] } }
  const bind = { action: 'bind', base_revision: 8, work_id: work.work_id, input: material } satisfies RouteWork
  const replacement = { ...material, resource_id: 'other-notes' }
  const lookup = () => { throw new ContractError('RUNNER_OUTPUT_UNAVAILABLE', 'Not accepted') }
  const execute = (decision: typeof bind | Extract<RouteWork, { action: 'revise' }>) => assignmentRevisions(decision, [work], lookup, undefined, () => {})
  try { execute(bind); throw Error('Expected rejection') } catch (error) {
    expect(error).toMatchObject({ code: 'RUNNER_OUTPUT_UNAVAILABLE', diagnostic: {
      issues: [expect.objectContaining({ document: 'installed_work', path: '/assignment/inputs/0', work_id: 'consumer', plan_revision: 4 })],
      next_action: { router_action: 'discover_input', tool_action: 'revise', base_revision: 8,
        target: { document: 'installed_work', path: '/assignment/inputs/0', work_id: 'consumer', plan_revision: 4 } }
    } })
    assertContract('input_diagnostic', (error as ContractError).diagnostic)
  }
  const revise = { action: 'revise', base_revision: 8, changes: [{ work_id: 'consumer', plan_revision: 4, input_edits: [
    { op: 'replace', index: 0, input: replacement }, { op: 'append', input: material }
  ] }] } satisfies RouteWork
  expect(dispatchOrchestrationTool(call(ROUTE_WORK, revise).input, owner, fixture(8))).toEqual({ revision: 9 })
  expect(execute(revise)).toMatchObject([{ plan_revision: 5, assignment: { inputs: [replacement, published, material] } }])
  expect(() => execute({ ...revise, changes: [{ ...revise.changes[0]!, plan_revision: 3 }] })).toThrow(expect.objectContaining({ diagnostic: expect.objectContaining({
    issues: [expect.objectContaining({ code: 'WORK_REVISION_CONFLICT', path: '/changes/0/plan_revision', repair: { op: 'replace', value: 4 } })]
  }) }))
  expect(() => assignmentRevisions({ ...bind, input: binding }, [{ ...work, assignment: { ...work.assignment, inputs: [] } }], lookup)).toThrow(expect.objectContaining({
    diagnostic: expect.objectContaining({ issues: [expect.objectContaining({ document: 'submitted_input', path: '/input' })] })
  }))
})

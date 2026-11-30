import type { ExecutionScope, ModelRequest, ReportMissingInput, RouteWork, RouteWorkRunnerOutputBinding } from '../../shared/contracts.generated'
import { isDeepStrictEqual } from 'node:util'
import { inputDiagnostic, inputTarget, issue, type DeliveryRoute, type DiagnosticAction, type DiagnosticQuery, type InputIssue, type InputTarget, type RouterState } from '../../shared/input-diagnostic'
import { assignmentInputKey, validateRunnerContract } from '../../shared/runner-validation'
import { assignmentDelivery, initialDeliveryRequirements, type ContentInput } from './orchestration-plan'
import { ContractError, structuredError } from '../../shared/validation'
import { capabilityFormat, capabilityValidator } from '../model/capability-input'
import { submittedRouterInput } from '../model/tool-input'

export const DRAFT_REPLAY = Symbol('current initial draft receipt replay')
export const ROUTE_WORK = 'builtin:route-work:v1'
export const REPORT_MISSING_INPUT = 'builtin:report-missing-input:v1'
export const READ_WORK_OUTPUT = 'builtin:read-work-output:v1'
export const WORK_OUTPUT_REPEAT_NOTICE = 'This exact page was already delivered in this attempt. It contains no new data; reuse the text for your assignment.'
export const READ_BOUND_INPUT = 'builtin:read-bound-input:v1'
export const DISCOVER_INPUTS = 'builtin:discover-inputs:v1'

export const validateWorkOutputInput = capabilityValidator<{ work_id: string; output_key: string; plan_revision: number; result_revision: number; offset?: number }>(READ_WORK_OUTPUT, 'INVALID_RUNNER_CONTRACT', {
  type: 'object', additionalProperties: false, required: ['work_id', 'output_key', 'plan_revision', 'result_revision'],
  properties: { work_id: { type: 'string', minLength: 1 }, output_key: { type: 'string', minLength: 1 }, plan_revision: { type: 'integer', minimum: 1 }, result_revision: { type: 'integer', minimum: 1 }, offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }
})

type Call = Extract<ModelRequest, { type: 'call' }>['input']
type Owner = Extract<ExecutionScope, { purpose: 'production' }>
export type DispatchWork = Extract<RouteWork, { action: 'dispatch' }>
export type WorkRoutingResult = { kind: 'updated' | 'blocked' } | { kind: 'clarification'; question: string }
export interface OrchestrationInstallation {
  readonly revision: number
  route(decision: RouteWork, owner: Owner): unknown
  report(report: ReportMissingInput, owner: Owner): unknown
  catalog?(query: unknown): unknown
}

export function orchestrationCapability(capability: string): boolean {
  return capability === ROUTE_WORK || capability === REPORT_MISSING_INPUT || capability === DISCOVER_INPUTS
}

export function orchestrationRoleAllows(capability: string, role: ExecutionScope['role']): boolean {
  if (capability === ROUTE_WORK || capability === DISCOVER_INPUTS) return role === 'router'
  if (capability === REPORT_MISSING_INPUT || capability === READ_WORK_OUTPUT || capability === READ_BOUND_INPUT) return role === 'producer' || role === 'integrator' || role === 'lightweight'
  return !orchestrationCapability(capability)
}

export function routeWorkFormat(next: Partial<DiagnosticAction> = {}, router_state?: RouterState) {
  const format = capabilityFormat(ROUTE_WORK)
  return { ...format, next_action: { ...format.next_action, router_action: 'retry_call' as const, ...next }, ...(router_state ? { router_state } : {}) }
}

export function routeWorkError(code: string, issues: readonly InputIssue[], next?: Partial<DiagnosticAction>, state?: RouterState) {
  return structuredError(code, routeWorkFormat(next, state), issues)
}

type ReferenceKind = DiagnosticQuery['arguments']['kind']
const catalogQuery = (kind: ReferenceKind): DiagnosticQuery => ({ capability: DISCOVER_INPUTS, arguments: { kind } })
function catalogAction(kind: ReferenceKind, target: InputTarget, after_discovery: 'retry_call' | 'replace_draft' = 'retry_call'): Partial<DiagnosticAction> {
  return { router_action: 'discover_input', target, after_discovery, query: catalogQuery(kind) }
}

function bindingIssue(error: ContractError, source: InputTarget, kind?: ReferenceKind, assignment_key?: string): InputIssue {
  const detail = error.diagnostic?.issues[0] ?? (error.code === 'RUNNER_DEPENDENCY_CYCLE'
    ? issue('RUNNER_DEPENDENCY_CYCLE', '', 'An acyclic work dependency', 'Remove this input or replace it with an upstream source that does not depend on this work.')
    : kind ? issue(kind === 'material' ? 'MATERIAL_UNAVAILABLE' : kind === 'published' ? 'PUBLISHED_SNAPSHOT_UNAVAILABLE' : error.code === 'RUNNER_OUTPUT_UNAVAILABLE' ? 'OUTPUT_NOT_ACCEPTED' : 'OUTPUT_SOURCE_INELIGIBLE', '', `A current authorized ${kind} reference`, 'Copy an equivalent authorized reference from the input catalog or request the missing input.')
      : issue('RUNNER_CHECKPOINT_UNAVAILABLE', '', 'An eligible checkpoint in the work table', 'Select an eligible checkpoint or omit checkpoint_id.'))
  return { ...detail, ...source, path: source.path + detail.path, ...(assignment_key ? { assignment_key } : {}) }
}

export function routedBindingError(error: unknown, path: string, assignment_key?: string, kind?: ReferenceKind, source?: InputTarget, next?: Partial<DiagnosticAction>): never {
  if (!(error instanceof ContractError) || !['RUNNER_DEPENDENCY_INVALID', 'RUNNER_OUTPUT_UNAVAILABLE', 'RUNNER_DEPENDENCY_CYCLE', 'RUNNER_CHECKPOINT_UNAVAILABLE', 'REPAIR_SCOPE_INVALID'].includes(error.code)) throw error
  const problem = bindingIssue(error, source ?? { document: 'submitted_input', path }, kind, assignment_key)
  const target = inputTarget(problem)!
  const fix = next?.router_action === 'wait_host' ? 'The Host must handle this dependent assignment. Do not revise it.' : problem.fix
  throw routeWorkError(error.code, [{ ...problem, fix }], {
    target, ...(kind && error.code !== 'RUNNER_DEPENDENCY_CYCLE' ? catalogAction(kind, target) : {}), ...next
  })
}

const referencesError = () => routeWorkError('INVALID_RUNNER_CONTRACT', [{ ...issue('REFERENCES_MUST_BE_EMPTY', '/references', 'An empty array or omitted references', 'Put exact input bindings inside input_json; remove the outer references.'), document: 'tool_arguments' }])
const finalAnswerExpected = 'An assignment_key string for an assignment with kind:"answer" in outputs'
const finalAnswerFix = 'Put the full reply assignment in assignments with required:true, then copy its assignment_key into final_answer, for example "final_answer":"reply". Omit final_answer if the plan does not need a chat reply.'
function validateRouteWork(raw: unknown): RouteWork {
  try { return validateRunnerContract('runner_route_work', raw, routeWorkFormat()) } catch (error) {
    if (!(error instanceof ContractError) || !error.diagnostic?.issues.some(problem => problem.path === '/final_answer')) throw error
    const diagnostic = inputDiagnostic(error.diagnostic, error.diagnostic.issues.map(problem => problem.path === '/final_answer'
      ? { ...problem, code: 'FINAL_ANSWER_INVALID', expected: finalAnswerExpected, fix: finalAnswerFix } : problem))
    throw new ContractError(error.code, `/final_answer ${finalAnswerExpected}. ${finalAnswerFix}`, undefined, diagnostic)
  }
}

type Assignment = DispatchWork['assignments'][number]
type Pointer = Exclude<InputTarget, { document: 'installed_work' }>
type AssignmentInput = NonNullable<Assignment['inputs']>[number]
const MAX_DRAFT_ASSIGNMENTS = 16
const draftCanAppend = (plan: DispatchWork) => plan.assignments.length < MAX_DRAFT_ASSIGNMENTS

function duplicateIssues<T>(items: readonly T[], key: (item: T) => string, pointer: (index: number) => Pointer, expected: string, fix: string, conflicts = false): InputIssue[] {
  const seen = new Map<string, number>(), problems: InputIssue[] = []
  for (const [index, item] of items.entries()) {
    const identity = key(item), first = seen.get(identity)
    if (first === undefined) seen.set(identity, index)
    else {
      const target = pointer(index), mismatch = conflicts && !isDeepStrictEqual(items[first], item)
      problems.push({ ...issue(mismatch ? 'UPSTREAM_VERSION_CONFLICT' : 'DUPLICATE_ENTRY', target.path, expected, mismatch ? 'Choose one current reference; use the same version for this source.' : fix), document: target.document, related_paths: [pointer(first)] })
    }
  }
  return problems
}

function inputIssues(inputs: readonly AssignmentInput[], path: (index: number) => Pointer): InputIssue[] {
  const problems = duplicateIssues(inputs, assignmentInputKey, path, 'A distinct input reference', 'Keep each input reference only once.', true)
  const versions = new Map<string, { index: number; binding: RouteWorkRunnerOutputBinding }>()
  for (const [index, input] of inputs.entries()) if ('work_id' in input) {
    const source = versions.get(input.work_id)
    if (!source) versions.set(input.work_id, { index, binding: input })
    else if (source.binding.output_key !== input.output_key) {
      const field = input.plan_revision !== source.binding.plan_revision ? 'plan_revision' : input.result_revision !== source.binding.result_revision ? 'result_revision' : undefined
      if (field) {
        const at = path(index), first = path(source.index)
        problems.push({ ...issue('UPSTREAM_VERSION_CONFLICT', `${at.path}/${field}`, 'The same version constraint for every output from one installed work', 'Copy current references for this work from the output catalog.'), document: at.document, related_paths: [{ ...first, path: `${first.path}/${field}` }] })
      }
    }
  }
  return problems
}

function dispatchIssues(decision: DispatchWork, previous?: DispatchWork) {
  const proposed = [...previous?.assignments ?? [], ...decision.assignments], offset = previous?.assignments.length ?? 0
  const pointer = (index: number, suffix = ''): Pointer => ({ document: index < offset ? 'accepted_draft' : 'submitted_input', path: `/assignments/${index < offset ? index : index - offset}${suffix}` })
  const structural = duplicateIssues(proposed, item => item.assignment_key, index => pointer(index, '/assignment_key'), 'An assignment_key unique to this plan', 'Choose a new key and update any references to it, or omit the repeated assignment.')
  if (proposed.length > MAX_DRAFT_ASSIGNMENTS) structural.unshift({ ...issue('SIZE_LIMIT', '/assignments', `At most ${MAX_DRAFT_ASSIGNMENTS} assignments in the merged draft`, `Keep at most ${MAX_DRAFT_ASSIGNMENTS - offset} assignments in this batch. Existing assignments count toward the limit.`), observed: proposed.length })
  const assignments = new Map<string, { assignment: Assignment; index: number }>()
  const ambiguous = new Set<string>()
  for (const [index, assignment] of proposed.entries()) {
    if (assignments.has(assignment.assignment_key)) ambiguous.add(assignment.assignment_key)
    else assignments.set(assignment.assignment_key, { assignment, index })
  }
  if (decision.final_answer !== undefined && !ambiguous.has(decision.final_answer) && !assignments.get(decision.final_answer)?.assignment.outputs.some(output => output.kind === 'answer')) structural.push(issue('FINAL_ANSWER_INVALID', '/final_answer', finalAnswerExpected, finalAnswerFix))
  if (previous?.final_answer && decision.final_answer !== undefined && previous.final_answer !== decision.final_answer) structural.push({ ...issue('FINAL_ANSWER_INVALID', '/final_answer', 'Preserve the accepted final_answer when appending', 'Omit final_answer or keep the key in the accepted draft.'), related_paths: [{ document: 'accepted_draft', path: '/final_answer' }] })
  for (const [index, assignment] of proposed.entries()) {
    if (index < offset) continue
    const at = (suffix: string) => pointer(index, suffix)
    const add = (part: Pointer, code: string, expected: string, fix: string) => structural.push({ ...issue(code, part.path, expected, fix), document: part.document, assignment_key: assignment.assignment_key })
    structural.push(...duplicateIssues(assignment.outputs, output => output.output_key, position => at(`/outputs/${position}/output_key`), 'An output_key unique to this assignment', 'Choose a unique key or remove the repeated output.'))
    structural.push(...inputIssues(assignment.inputs ?? [], position => at(`/inputs/${position}`)))
    let hasAnswer = false
    const keys = new Set<string>()
    for (const [position, output] of assignment.outputs.entries()) {
      if (keys.has(output.output_key)) continue
      keys.add(output.output_key)
      const outputPath = `/outputs/${position}`
      if (output.kind === 'answer' && hasAnswer) add(at(`${outputPath}/kind`), 'ANSWER_OUTPUT_LIMIT', 'At most one answer output per assignment', 'Remove the extra answer output or place it in another assignment.')
      if (output.kind === 'answer' && output.exposure !== undefined) add(at(`${outputPath}/exposure`), 'ANSWER_EXPOSURE_FORBIDDEN', 'No exposure on answer outputs', 'Remove exposure; use an input reference for handoff or final_answer for a user reply.')
      if (output.kind === 'answer') hasAnswer = true
      if (output.kind === 'artifact' && output.exposure === undefined) add(at(`${outputPath}/exposure`), 'ARTIFACT_EXPOSURE_REQUIRED', 'Artifact output requires exposure: handoff or publish', 'Add exposure with the intended audience.')
    }
    for (const [position, input] of (assignment.inputs ?? []).entries()) if ('assignment_key' in input) {
      if (ambiguous.has(input.assignment_key)) continue
      const source = assignments.get(input.assignment_key)?.assignment, part = `/inputs/${position}`
      if (!source) add(at(`${part}/assignment_key`), 'UPSTREAM_ASSIGNMENT_UNKNOWN', 'An assignment_key declared in this plan', `Copy a producer key: ${[...assignments.keys()].map(key => JSON.stringify(key)).join(', ')}.`)
      else if (!source.outputs.some(output => output.output_key === input.output_key)) add(at(`${part}/output_key`), 'UPSTREAM_OUTPUT_UNKNOWN', 'An output_key declared by the referenced assignment', `Use one of: ${source.outputs.map(output => JSON.stringify(output.output_key)).join(', ')}.`)
    }
  }
  const cycles: InputIssue[] = []
  const edges: { key: string; at: Pointer }[] = [], visited = new Set<string>()
  function visit(key: string): void {
    const entry = assignments.get(key)
    if (!entry || visited.has(key) || ambiguous.has(key)) return
    for (const [position, input] of (entry.assignment.inputs ?? []).entries()) if ('assignment_key' in input) {
      if (ambiguous.has(input.assignment_key) || !assignments.get(input.assignment_key)?.assignment.outputs.some(output => output.output_key === input.output_key)) continue
      const at = pointer(entry.index, `/inputs/${position}/assignment_key`)
      const cycle = edges.findIndex(edge => edge.key === input.assignment_key)
      if (input.assignment_key === key || cycle >= 0) {
        const chain = input.assignment_key === key ? [] : edges.slice(cycle)
        cycles.push({ ...issue('RUNNER_DEPENDENCY_CYCLE', at.path, 'An acyclic dependency graph', `Break this cycle: ${[...chain.map(edge => edge.key), key, input.assignment_key].join(' → ')}.`), document: at.document, assignment_key: key, related_paths: [...chain.map(edge => edge.at), at] })
      } else {
        edges.push({ key, at }); visit(input.assignment_key); edges.pop()
      }
    }
    visited.add(key)
  }
  for (const key of assignments.keys()) visit(key)
  return { structural, cycles, ambiguous }
}

function checkInstalledShape(decision: RouteWork): void {
  if (decision.action === 'dispatch') {
    const { structural, cycles } = dispatchIssues(decision)
    if (structural.length || cycles.length) throw routeWorkError(structural.length ? 'INVALID_RUNNER_CONTRACT' : 'RUNNER_DEPENDENCY_CYCLE', [...structural, ...cycles])
  } else if (decision.action === 'revise') {
    const at = (path: string): Pointer => ({ document: 'submitted_input', path })
    const problems = duplicateIssues(decision.changes, change => change.work_id, index => at(`/changes/${index}/work_id`), 'One change per work_id', 'Merge or remove repeated changes for the same work.')
    for (const [index, change] of decision.changes.entries()) {
      if (change.inputs && change.input_edits) problems.push(issue('FIELD_COMBINATION', `/changes/${index}/inputs`, 'Either inputs or input_edits', 'Remove inputs to keep the indexed edits.'))
      for (const [position, input] of (change.inputs ?? []).entries()) if ('assignment_key' in input) problems.push(issue('INPUT_REFERENCE_SHAPE', `/changes/${index}/inputs/${position}`, 'An installed work output or content reference', 'Use work_id, output_key and plan_revision for installed work instead of assignment_key.'))
      problems.push(...inputIssues(change.inputs ?? [], position => at(`/changes/${index}/inputs/${position}`)))
    }
    if (problems.length) throw routeWorkError('INVALID_RUNNER_CONTRACT', problems)
  }
}

export type DeliveryConstraint = { kind: DeliveryRoute; final_answer: boolean }
export type DraftReceipt = RouterState & { assignment_keys: string[]; next_action: Pick<DiagnosticAction, 'router_action' | 'base_revision' | 'route'>; [DRAFT_REPLAY]?: true }
type ReferenceFailure = { code: string; problem: InputIssue; kind?: ReferenceKind }
export class InitialWorkDraft {
  private draft?: DispatchWork
  private revision = 0
  private requestedRoute?: DeliveryRoute
  private last?: { input: DispatchWork; wire?: string }

  constructor(saved?: unknown, private readonly checkpoint?: (id: string) => void, private readonly checkContent?: (input: ContentInput, assignment: string) => void, private readonly checkOutput?: (input: RouteWorkRunnerOutputBinding, assignment: string) => void, private readonly delivery?: DeliveryConstraint) {
    if (saved !== undefined) {
      const plan = validateRouteWork(saved)
      checkInstalledShape(plan)
      if (plan.action !== 'dispatch' || plan.base_revision !== 0) throw routeWorkError('INVALID_RUNNER_CONTRACT', [issue('ACTION_NOT_ALLOWED_IN_PHASE', '/action', 'Persisted dispatch from baseline zero', 'Submit a replacement initial draft.')])
      this.draft = plan
    }
  }

  decision(): DispatchWork | undefined { return this.draft }

  get intendedRoute(): DeliveryRoute | undefined { return this.delivery?.kind ?? this.requestedRoute }

  private discard(): void {
    if (!this.draft) return
    this.draft = undefined
    this.last = undefined
    ++this.revision
  }

  private assess(kind: DeliveryRoute, plan = this.draft) {
    const candidate: DispatchWork = plan ?? { action: 'dispatch', base_revision: 0, assignments: [] }
    const needs = initialDeliveryRequirements(kind, kind === this.delivery?.kind && this.delivery.final_answer && !candidate.final_answer ? { ...candidate, final_answer: 'required' } : candidate)
    const assessment = assignmentDelivery(candidate, needs)
    if (kind === this.delivery?.kind && !this.delivery.final_answer && candidate.final_answer) assessment.incompatible.push({ ...issue('DELIVERY_ROUTE_CHANGED', '/final_answer', 'Preserve the original content-only delivery', 'Omit final_answer.'), repair: { op: 'remove' } })
    return assessment
  }

  state(): RouterState {
    const intended = this.intendedRoute
    const routes: DeliveryRoute[] = intended ? [intended] : ['new', 'delegate']
    const assessments = routes.map(kind => ({ kind, ...this.assess(kind) }))
    const eligible_routes = this.draft ? assessments.filter(({ declarations, incompatible, missing }) => !(declarations.length || incompatible.length || missing.length)).map(({ kind }) => kind) : []
    const missing_delivery = eligible_routes.length ? [] : [...new Set(assessments.filter(({ declarations, incompatible }) => !declarations.length && !incompatible.length).flatMap(({ missing }) => missing.map(problem => String(problem.observed))))]
    return { status: !this.draft ? 'empty' : eligible_routes.length ? 'ready' : 'incomplete', revision: this.revision, draft_retained: !!this.draft,
      plan_installed: false, eligible_routes, ...(missing_delivery.length ? { missing_delivery } : {}) }
  }

  private hintedRoute(plan: DispatchWork): DeliveryRoute | undefined {
    return this.intendedRoute ?? (plan.assignments.some(item => item.outputs.some(output => output.kind === 'artifact')) ? 'new' : plan.final_answer ? 'delegate' : undefined)
  }

  private receipt(plan: DispatchWork): DraftReceipt {
    const state = this.state(), route = state.eligible_routes[0], hinted = this.hintedRoute(plan)
    return { ...state, assignment_keys: plan.assignments.map(assignment => assignment.assignment_key), next_action: route
      ? { router_action: 'return_route', route: { kind: route } } : { router_action: 'append_draft', base_revision: state.revision, ...(hinted ? { route: { kind: hinted } } : {}) } }
  }

  private inputFailures(plan: DispatchWork, document: 'submitted_input' | 'accepted_draft'): ReferenceFailure[] {
    const failures: ReferenceFailure[] = []
    const collect = (error: unknown, path: string, assignment_key: string, kind?: ReferenceKind) => {
      if (!(error instanceof ContractError) || !['RUNNER_DEPENDENCY_INVALID', 'RUNNER_OUTPUT_UNAVAILABLE', 'RUNNER_CHECKPOINT_UNAVAILABLE'].includes(error.code)) throw error
      failures.push({ code: error.code, kind, problem: bindingIssue(error, { document, path }, kind, assignment_key) })
    }
    for (const [index, assignment] of plan.assignments.entries()) {
      const at = `/assignments/${index}`
      for (const [position, input] of (assignment.inputs ?? []).entries()) {
        try {
          if ('kind' in input) this.checkContent?.(input, assignment.assignment_key)
          else if ('work_id' in input) this.checkOutput?.(input, assignment.assignment_key)
        } catch (error) { collect(error, `${at}/inputs/${position}`, assignment.assignment_key, 'kind' in input ? input.kind : 'output') }
      }
      if (assignment.checkpoint_id) try {
        if (!this.checkpoint) throw new ContractError('RUNNER_CHECKPOINT_UNAVAILABLE', 'No checkpoint is available in this routing context')
        this.checkpoint(assignment.checkpoint_id)
      } catch (error) { collect(error, `${at}/checkpoint_id`, assignment.assignment_key) }
    }
    return failures
  }

  private reject(code: string, issues: readonly InputIssue[], references: readonly ReferenceFailure[], action: 'retry_call' | 'append_draft' | 'replace_draft', route?: DeliveryRoute): never {
    const query = references.find(item => item.kind)
    const additionalQueries = [...new Set(references.flatMap(item => item.kind && item.kind !== query?.kind ? [item.kind] : []))].map(catalogQuery)
    const first = query?.problem ?? (action === 'replace_draft' ? references[0]?.problem : undefined) ?? issues[0] ?? references[0]!.problem
    const target = inputTarget(first) ?? { document: 'submitted_input' as const, path: first.path }
    const problems = [...issues, ...references.map(item => item.problem)]
    // The issue driving the next action must survive the diagnostic budget.
    if (first !== problems[0]) {
      problems.splice(problems.indexOf(first), 1)
      problems.unshift(first)
    }
    throw routeWorkError(code, problems, { router_action: action, target, ...(query?.kind ? catalogAction(query.kind, target, action === 'replace_draft' ? action : 'retry_call') : {}),
      ...(additionalQueries.length ? { additional_queries: additionalQueries } : {}),
      base_revision: this.revision, ...(route ? { route: { kind: route } } : {}) }, this.state())
  }

  checkedRoute(kind: DeliveryRoute): DispatchWork {
    const decision = this.draft
    if (!decision) {
      this.requestedRoute = kind
      this.reject('RUNNER_PLAN_CONFLICT', [{ ...issue('DRAFT_REQUIRED', '/kind', 'A ready draft for this route', 'Submit an initial work draft before returning this route.'), document: 'route' }], [], 'replace_draft', kind)
    }
    const { declarations, incompatible, missing } = this.assess(kind)
    const deliveryIssues = declarations.length || incompatible.length ? [...declarations, ...incompatible] : missing
    const references = this.inputFailures(decision, 'accepted_draft')
    if (!deliveryIssues.length && !references.length) return decision
    this.requestedRoute = kind
    const append = !references.length && !declarations.length && !incompatible.length && draftCanAppend(decision)
    if (!append) this.discard()
    const problems = deliveryIssues.map((problem): InputIssue => ({ ...problem, document: 'accepted_draft',
      ...(problem.code === 'REQUIRED_DELIVERY_MISSING' && !append ? { fix: 'Replace the full draft with a complete plan that provides this delivery.' } : {}) }))
    this.reject(deliveryIssues.length ? 'RUNNER_PLAN_CONFLICT' : references[0]!.code, problems, references, append ? 'append_draft' : 'replace_draft', kind)
  }

  propose(call: Call): DraftReceipt {
    try {
      if (call.capability !== ROUTE_WORK) throw routeWorkError('WORKER_CAPABILITY_DENIED', [{ ...issue('WORKER_CAPABILITY_DENIED', '/capability', 'The Router draft capability', 'Stop this call; the current role cannot execute it.'), document: 'tool_arguments' }], { kind: 'stop', router_action: 'stop' })
      if (call.references.length) throw referencesError()
      const decision = validateRouteWork(call.arguments)
      if (decision.action !== 'dispatch') throw routeWorkError('INVALID_RUNNER_CONTRACT', [issue('ACTION_NOT_ALLOWED_IN_PHASE', '/action', 'dispatch', 'Use dispatch to draft initial work; there is no installed plan to modify.')])
      const wire = submittedRouterInput(call)
      if (this.last && wire === this.last.wire && isDeepStrictEqual(decision, this.last.input)) {
        const failures = this.inputFailures(this.draft!, 'accepted_draft')
        if (failures.length) {
          this.discard()
          this.reject(failures[0]!.code, [], failures, 'replace_draft', this.intendedRoute)
        }
        return { ...this.receipt(this.draft!), [DRAFT_REPLAY]: true }
      }
      if (decision.base_revision !== this.revision) this.reject('RUNNER_PLAN_CONFLICT', [{ ...issue('DRAFT_REVISION_CONFLICT', '/base_revision', `Current draft revision ${this.revision}`,
        this.draft ? 'Use the reported base_revision and submit only the assignments to append.' : 'Use the reported base_revision and submit the full replacement plan.'),
        observed: decision.base_revision, repair: { op: 'replace', value: this.revision } }], [], this.draft ? 'retry_call' : 'replace_draft', this.intendedRoute)
      const { structural, cycles, ambiguous } = dispatchIssues(decision, this.draft)
      const finalAnswer = decision.final_answer ?? this.draft?.final_answer
      const offset = this.draft?.assignments.length ?? 0
      const merged: DispatchWork = { action: 'dispatch', base_revision: 0, assignments: [...this.draft?.assignments ?? [], ...decision.assignments], ...(finalAnswer ? { final_answer: finalAnswer } : {}) }
      const draftIssue = (problem: InputIssue): InputIssue => {
        if (problem.path === '/final_answer' && decision.final_answer === undefined && this.draft?.final_answer) return { ...problem, document: 'accepted_draft' }
        const match = /^\/assignments\/(\d+)(.*)$/.exec(problem.path)
        if (!match) return problem
        const index = Number(match[1])
        return { ...problem, path: `/assignments/${index < offset ? index : index - offset}${match[2]}`, document: index < offset ? 'accepted_draft' as const : 'submitted_input' as const }
      }
      const declarations = assignmentDelivery(merged, initialDeliveryRequirements('new', { ...merged, final_answer: finalAnswer ?? 'allowed' }), [], true).declarations.map(draftIssue)
      if (this.delivery && !this.delivery.final_answer && finalAnswer) declarations.push({ ...issue('FINAL_ANSWER_INVALID', '/final_answer', 'No final_answer for the original publication', 'Omit final_answer and preserve content-only delivery.'), repair: { op: 'remove' } })
      if (this.intendedRoute === 'delegate') declarations.push(...this.assess('delegate', merged).incompatible.map(draftIssue))
      const finalInvalid = structural.some(problem => problem.path === '/final_answer')
      const finalAmbiguous = finalAnswer !== undefined && ambiguous.has(finalAnswer)
      const deliveryProblems = declarations.filter(problem => {
        if ((finalInvalid || finalAmbiguous) && ['ANSWER_COVERAGE_MISPLACED', 'FINAL_ANSWER_NOT_REQUIRED'].includes(problem.code)) return false
        if (problem.code !== 'CONTENT_COVERAGE_NOT_PUBLISHING') return true
        const sameAssignment = `${problem.path.slice(0, -'/requirement_ids'.length)}/outputs/`
        return !structural.some(shape => shape.document === problem.document && shape.code === 'ARTIFACT_EXPOSURE_REQUIRED' && shape.path.startsWith(sameAssignment))
      })
      const problems = [...structural, ...cycles, ...deliveryProblems]
      const submitted = this.inputFailures(decision, 'submitted_input')
      const accepted = this.draft ? this.inputFailures(this.draft, 'accepted_draft') : []
      if (accepted.length) this.discard()
      if (problems.length || accepted.length || submitted.length) {
        const code = structural.length ? 'INVALID_RUNNER_CONTRACT' : cycles.length ? 'RUNNER_DEPENDENCY_CYCLE' : deliveryProblems.length ? 'RUNNER_PLAN_CONFLICT' : (submitted[0] ?? accepted[0])!.code
        this.reject(code, problems, [...accepted, ...submitted], accepted.length ? 'replace_draft' : 'retry_call', this.intendedRoute)
      }
      if (!draftCanAppend(merged)) {
        const intended = this.intendedRoute
        const routes: DeliveryRoute[] = intended ? [intended] : ['new', 'delegate']
        const candidates = routes.map(kind => ({ kind, ...this.assess(kind, merged) }))
        if (candidates.every(({ declarations, incompatible, missing }) => declarations.length || incompatible.length || missing.length)) {
          const candidate = candidates.find(item => item.kind === this.hintedRoute(merged))
          const issues = candidate ? [...candidate.declarations, ...candidate.incompatible, ...candidate.missing].map(draftIssue) : [issue(
            'REQUIRED_DELIVERY_MISSING', '/assignments', 'A complete draft for the user’s intended delivery',
            'Replace the draft. For publication include required content coverage; for delegated chat include a required final_answer assignment.')]
          this.discard()
          this.reject('RUNNER_PLAN_CONFLICT', issues.map(problem => candidate && problem.code === 'REQUIRED_DELIVERY_MISSING' ? { ...problem, fix: `Replace the draft with at most ${MAX_DRAFT_ASSIGNMENTS} assignments that provide ${JSON.stringify(problem.observed)}.` } : problem), [], 'replace_draft', candidate?.kind)
        }
      }
      this.draft = merged
      ++this.revision
      this.last = { input: decision, wire }
      return this.receipt(merged)
    } catch (error) {
      if (!(error instanceof ContractError) || !error.diagnostic || error.diagnostic.router_state) throw error
      const next = error.diagnostic.next_action
      const diagnostic = inputDiagnostic({ ...error.diagnostic, router_state: this.state(), next_action: { ...next, base_revision: this.revision } }, error.diagnostic.issues)
      throw new ContractError(error.code, error.message, error.suggestion, diagnostic)
    }
  }
}

export function dispatchOrchestrationTool(call: Call, owner: ExecutionScope, installation?: OrchestrationInstallation): unknown {
  if (!installation || owner.purpose !== 'production' || owner.update_id || !orchestrationCapability(call.capability) || !orchestrationRoleAllows(call.capability, owner.role)) throw new ContractError('WORKER_CAPABILITY_DENIED', 'Orchestration requires an authorized production role')
  if (call.references.length) throw referencesError()
  if (call.capability === DISCOVER_INPUTS) {
    if (!installation.catalog) throw new ContractError('WORKER_CAPABILITY_DENIED', 'This routing execution has no input catalog')
    return installation.catalog(call.arguments)
  }
  if (call.capability === ROUTE_WORK) {
    const decision = validateRouteWork(call.arguments)
    if (decision.base_revision !== installation.revision) throw routeWorkError('RUNNER_PLAN_CONFLICT', [{ ...issue('INSTALLED_REVISION_CONFLICT', '/base_revision', `Current installed plan revision ${installation.revision}`, 'Review current work state and use the supplied baseline for an eligible change.'), observed: decision.base_revision }], { base_revision: installation.revision })
    checkInstalledShape(decision)
    return installation.route(decision, owner)
  }
  const report = validateRunnerContract('runner_report_missing_input', call.arguments, capabilityFormat(REPORT_MISSING_INPUT))
  if (report.references?.some(reference => reference.task_id !== owner.task_id)) throw new ContractError('RUNNER_OWNERSHIP_INVALID', 'Missing-input references must belong to this Task')
  return installation.report(report, owner)
}

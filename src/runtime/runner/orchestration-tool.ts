import type { ExecutionScope, ModelRequest, ReportMissingInput, RouteWork, RouteWorkRunnerOutputBinding } from '../../shared/contracts.generated'
import { diagnosticMessage, inputDiagnostic } from '../../shared/input-diagnostic'
import { assignmentInputKey, validateRunnerContract } from '../../shared/runner-validation'
import type { ContentInput } from './orchestration-plan'
import { ContractError } from '../../shared/validation'
import { capabilityFormat, capabilityInputError, capabilityValidator } from '../model/capability-input'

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

function invalid(message: string): never { throw new ContractError('INVALID_RUNNER_CONTRACT', message) }
function unique(ids: readonly string[], path: (index: number) => string, expected: string, fix: string, existing: readonly string[] = []): void {
  const seen = new Set(existing)
  for (const [index, id] of ids.entries()) {
    if (seen.has(id)) throw capabilityInputError(ROUTE_WORK, 'INVALID_RUNNER_CONTRACT', path(index), expected, fix, 'DUPLICATE_ENTRY')
    seen.add(id)
  }
}

const finalAnswerExpected = 'An assignment_key string for an assignment with kind:"answer" in outputs'
const finalAnswerFix = 'Put the full reply assignment in assignments with required:true, then copy its assignment_key into final_answer, for example "final_answer":"reply". Omit final_answer if the plan does not need a chat reply.'
function validateDispatchDependencies(decision: DispatchWork): void {
  const assignments = new Map(decision.assignments.map((assignment, index) => [assignment.assignment_key, { assignment, index }]))
  const visiting = new Set<string>(), visited = new Set<string>()
  function visit(key: string): void {
    const entry = assignments.get(key)
    if (!entry || visited.has(key)) return
    visiting.add(key)
    for (const [position, input] of (entry.assignment.inputs ?? []).entries()) if ('assignment_key' in input) {
      if (visiting.has(input.assignment_key)) throw capabilityInputError(ROUTE_WORK, 'RUNNER_DEPENDENCY_CYCLE', `/assignments/${entry.index}/inputs/${position}/assignment_key`, 'An assignment that is not already on this dependency path', 'Remove the self-reference or cycle and bind this input to an upstream assignment.', 'DEPENDENCY_CYCLE')
      visit(input.assignment_key)
    }
    visiting.delete(key); visited.add(key)
  }
  for (const key of assignments.keys()) visit(key)
}

function validateRouteWork(raw: unknown): RouteWork {
  const format = capabilityFormat(ROUTE_WORK)
  try { return validateRunnerContract('runner_route_work', raw, format) } catch (error) {
    if (!(error instanceof ContractError) || !error.diagnostic?.issues.some(issue => issue.path === '/final_answer')) throw error
    const diagnostic = inputDiagnostic(format, error.diagnostic.issues.map(issue => issue.path === '/final_answer'
      ? { ...issue, expected: finalAnswerExpected, fix: finalAnswerFix } : issue))
    if (error.diagnostic.issues_truncated) diagnostic.issues_truncated = true
    throw new ContractError(error.code, diagnosticMessage(diagnostic), undefined, diagnostic)
  }
}

function routeWork(raw: unknown, previous?: DispatchWork): RouteWork {
  const decision = validateRouteWork(raw)
  if (decision.action === 'dispatch') {
    const proposed = [...previous?.assignments ?? [], ...decision.assignments]
    const assignments = new Map(proposed.map(assignment => [assignment.assignment_key, assignment]))
    unique(decision.assignments.map(assignment => assignment.assignment_key), index => `/assignments/${index}/assignment_key`, 'An assignment_key unique to this plan', 'Choose a new key and update any references to it, or omit the repeated assignment.', previous?.assignments.map(assignment => assignment.assignment_key))
    if (decision.final_answer !== undefined && !assignments.get(decision.final_answer)?.outputs.some(output => output.kind === 'answer')) {
      throw capabilityInputError(ROUTE_WORK, 'INVALID_RUNNER_CONTRACT', '/final_answer', finalAnswerExpected, finalAnswerFix)
    }
    for (const [index, assignment] of decision.assignments.entries()) {
      unique(assignment.outputs.map(output => output.output_key), position => `/assignments/${index}/outputs/${position}/output_key`, 'An output_key unique to this assignment', 'Choose a unique key or remove the repeated output.')
      unique((assignment.inputs ?? []).map(assignmentInputKey), position => `/assignments/${index}/inputs/${position}`, 'A distinct input reference', 'Keep each input reference only once.')
      let hasAnswer = false
      for (const [position, output] of assignment.outputs.entries()) {
        const path = `/assignments/${index}/outputs/${position}/exposure`
        if (output.kind === 'answer') {
          if (hasAnswer) throw capabilityInputError(ROUTE_WORK, 'INVALID_RUNNER_CONTRACT', `/assignments/${index}/outputs/${position}/kind`, 'At most one answer output per assignment', 'Remove the extra answer output or place it in another assignment.')
          hasAnswer = true
        }
        if (output.kind === 'answer' && output.exposure !== undefined) throw capabilityInputError(ROUTE_WORK, 'INVALID_RUNNER_CONTRACT', path, 'No exposure on answer outputs', 'Remove exposure; use an input reference for handoff or final_answer for a user reply.')
        if (output.kind === 'artifact' && output.exposure === undefined) throw capabilityInputError(ROUTE_WORK, 'INVALID_RUNNER_CONTRACT', path, 'Artifact output requires exposure: handoff or publish', 'Add exposure with the intended audience.')
      }
      for (const [position, input] of (assignment.inputs ?? []).entries()) if ('assignment_key' in input) {
        const source = assignments.get(input.assignment_key), path = `/assignments/${index}/inputs/${position}`
        if (!source) throw capabilityInputError(ROUTE_WORK, 'INVALID_RUNNER_CONTRACT', `${path}/assignment_key`, 'An assignment_key declared in this plan', 'Copy the key of the assignment that produces the input.')
        if (!source.outputs.some(output => output.output_key === input.output_key)) throw capabilityInputError(ROUTE_WORK, 'INVALID_RUNNER_CONTRACT', `${path}/output_key`, 'An output_key declared by the referenced assignment', 'Copy a key from the outputs of the assignment identified by assignment_key.')
      }
    }
    validateDispatchDependencies(decision)
  } else if (decision.action === 'revise') {
    unique(decision.changes.map(change => change.work_id), index => `/changes/${index}/work_id`, 'One change per work_id', 'Merge or remove repeated changes for the same work.')
    for (const [index, change] of decision.changes.entries()) {
      for (const [position, input] of (change.inputs ?? []).entries()) if ('assignment_key' in input) {
        throw capabilityInputError(ROUTE_WORK, 'INVALID_RUNNER_CONTRACT', `/changes/${index}/inputs/${position}`, 'An installed work output or content reference', 'Use work_id, output_key and plan_revision for installed work instead of assignment_key.')
      }
      unique((change.inputs ?? []).map(assignmentInputKey), position => `/changes/${index}/inputs/${position}`, 'A distinct input reference', 'Keep each input reference only once.')
    }
  }
  return decision
}

export class InitialWorkDraft {
  private draft?: DispatchWork
  private revision = 0

  constructor(saved?: unknown, private readonly checkpoint?: (id: string) => void, private readonly checkContent?: (input: ContentInput, assignment: string) => void, private readonly checkOutput?: (input: RouteWorkRunnerOutputBinding, assignment: string) => void) {
    if (saved !== undefined) this.draft = this.validate(saved)
  }

  decision(): DispatchWork | undefined { return this.draft }

  discard(): number { this.draft = undefined; return ++this.revision }

  propose(call: Call): { revision: number; assignment_keys: string[] } {
    if (call.capability !== ROUTE_WORK) throw new ContractError('WORKER_CAPABILITY_DENIED', 'This Router can only draft initial work')
    if (call.references.length) invalid('Put references in the orchestration arguments')
    const decision = routeWork(call.arguments, this.draft)
    if (decision.action !== 'dispatch') throw capabilityInputError(ROUTE_WORK, 'INVALID_RUNNER_CONTRACT', '/action', 'dispatch', 'Use dispatch to draft the initial plan; there is no installed plan to modify.')
    if (decision.base_revision !== this.revision) throw new ContractError('RUNNER_PLAN_CONFLICT', `Draft changed; current revision is ${this.revision}`)
    for (const assignment of decision.assignments) for (const input of assignment.inputs ?? []) {
      if ('kind' in input) this.checkContent?.(input, assignment.assignment_key)
      else if ('work_id' in input) this.checkOutput?.(input, assignment.assignment_key)
    }
    for (const assignment of decision.assignments) if (assignment.checkpoint_id) {
      if (!this.checkpoint) throw new ContractError('RUNNER_CHECKPOINT_UNAVAILABLE', 'No checkpoint is available in this routing context')
      this.checkpoint(assignment.checkpoint_id)
    }
    const finalAnswer = decision.final_answer ?? this.draft?.final_answer
    this.draft = this.validate({ action: 'dispatch', base_revision: 0, assignments: [...this.draft?.assignments ?? [], ...decision.assignments], ...(finalAnswer ? { final_answer: finalAnswer } : {}) })
    return { revision: ++this.revision, assignment_keys: decision.assignments.map(assignment => assignment.assignment_key) }
  }

  private validate(raw: unknown): DispatchWork {
    const decision = routeWork(raw)
    if (decision.action !== 'dispatch' || decision.base_revision !== 0) return invalid('Initial production requires a dispatch from baseline zero')
    return decision
  }
}

export function dispatchOrchestrationTool(call: Call, owner: ExecutionScope, installation?: OrchestrationInstallation): unknown {
  if (!installation || owner.purpose !== 'production' || owner.update_id || !orchestrationCapability(call.capability) || !orchestrationRoleAllows(call.capability, owner.role)) throw new ContractError('WORKER_CAPABILITY_DENIED', 'Orchestration requires an authorized production role')
  if (call.references.length) invalid('Put references in the orchestration arguments')
  if (call.capability === DISCOVER_INPUTS) {
    if (!installation.catalog) throw new ContractError('WORKER_CAPABILITY_DENIED', 'This routing execution has no input catalog')
    return installation.catalog(call.arguments)
  }
  if (call.capability === ROUTE_WORK) {
    const decision = routeWork(call.arguments)
    if (decision.base_revision !== installation.revision) throw new ContractError('RUNNER_PLAN_CONFLICT', `Work plan changed; current revision is ${installation.revision}`)
    return installation.route(decision, owner)
  }
  const report = validateRunnerContract('runner_report_missing_input', call.arguments, capabilityFormat(REPORT_MISSING_INPUT))
  if (report.references?.some(reference => reference.task_id !== owner.task_id)) throw new ContractError('RUNNER_OWNERSHIP_INVALID', 'Missing-input references must belong to this Task')
  return installation.report(report, owner)
}

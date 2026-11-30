import { isDeepStrictEqual } from 'node:util'
import type { ContentPlan, LogicalWork, RouteWork, RouteWorkRunnerInstalledInput, RouteWorkRunnerOutputBinding } from '../../shared/contracts.generated'
import { assignmentInputKey } from '../../shared/runner-validation'
import { issue, type InputIssue, type InputTarget } from '../../shared/input-diagnostic'
import { ContractError, structuredError } from '../../shared/validation'
import { capabilityFormat } from '../model/capability-input'
import { ROUTE_WORK, routeWorkError, routedBindingError, type DispatchWork } from './orchestration-tool'

type ProductionWork = Extract<LogicalWork, { purpose: 'production' }>
type PlanSource = Pick<ProductionWork, 'task_id' | 'run_id' | 'request_id' | 'intent_revision' | 'dependencies' | 'message_id'>
type Lookup = (binding: RouteWorkRunnerOutputBinding) => ProductionWork
type Checkpoint = (checkpointId: string) => void
export type ContentInput = Exclude<RouteWorkRunnerInstalledInput, RouteWorkRunnerOutputBinding>
type CheckContent = (input: ContentInput, assignment: string) => void

function withInputs(source: PlanSource, inputs: readonly RouteWorkRunnerInstalledInput[]): ProductionWork['dependencies'] {
  if (new Set(inputs.map(assignmentInputKey)).size !== inputs.length) throw new ContractError('RUNNER_PLAN_CONFLICT', 'Duplicate assignment input')
  const outputs = inputs.filter(input => 'work_id' in input)
  const dependencies = [...new Map(outputs.map(input => [input.work_id, { kind: 'work' as const, task_id: source.task_id, work_id: input.work_id, result_revision: input.result_revision ?? 1 }])).values()]
  if (outputs.some(input => dependencies.find(dependency => dependency.work_id === input.work_id)?.result_revision !== (input.result_revision ?? 1))) throw new ContractError('RUNNER_PLAN_CONFLICT', 'One assignment cannot depend on two versions of the same work')
  return [...source.dependencies.filter(dependency => dependency.kind !== 'work'), ...dependencies]
}

export function initialDeliveryRequirements(route: 'new' | 'delegate', decision?: DispatchWork): ContentPlan['requirements'] {
  const kinds = route === 'delegate' ? ['answer'] as const : decision?.final_answer ? ['artifact', 'answer'] as const : ['artifact'] as const
  return kinds.map(kind => ({ requirement_id: kind === 'answer' ? 'answer' : 'content', kind, required: true, provenance_required: false }))
}

function publishesArtifact(outputs: NonNullable<ProductionWork['assignment']>['outputs']): boolean {
  return outputs.some(output => output.kind === 'artifact' && output.exposure === 'publish')
}

export function assignmentDelivery(decision: DispatchWork, needs: ContentPlan['requirements'], existing: readonly ProductionWork[] = [], partial = false) {
  const final = decision.assignments.find(item => item.assignment_key === decision.final_answer)
  const declarations: InputIssue[] = [], incompatible: InputIssue[] = [], missing: InputIssue[] = []
  const allowed = needs.length > 8 ? 'only requirement IDs from the request' : needs.map(need => JSON.stringify(need.requirement_id)).join(', ') || 'no requirement IDs'
  const answer = needs.find(need => need.kind === 'answer')
  const requirements = (item: DispatchWork['assignments'][number]) => item === final && answer && !item.requirement_ids.includes(answer.requirement_id) ? [...item.requirement_ids, answer.requirement_id] : item.requirement_ids
  if (final && existing.some(work => work.assignment?.final_answer)) declarations.push(issue('FINAL_ANSWER_INVALID', '/final_answer', 'One final answer', 'Omit final_answer; one is already installed.'))
  for (const [index, item] of decision.assignments.entries()) {
    const path = `/assignments/${index}`
    const add = (problem: InputIssue) => declarations.push({ ...problem, assignment_key: item.assignment_key })
    if (item === final && !item.required) add(issue('FINAL_ANSWER_NOT_REQUIRED', `${path}/required`, 'required:true on the final answer assignment', 'Set required:true, or designate a different required answer assignment.'))
    for (const [position, requirement] of item.requirement_ids.entries()) {
      if (answer?.requirement_id === requirement && item !== final) add(issue('ANSWER_COVERAGE_MISPLACED', `${path}/requirement_ids/${position}`, 'Answer coverage only on the final assignment', 'Remove this answer claim or designate this required assignment as final_answer.'))
      else if (!needs.some(need => need.requirement_id === requirement)) add(issue('REQUIREMENT_UNKNOWN', `${path}/requirement_ids/${position}`, allowed, `${path}/requirement_ids contains an undeclared requirement. Use ${allowed}; use [] for internal handoffs`))
    }
    const artifactIds = needs.filter(need => need.kind === 'artifact' && item.requirement_ids.includes(need.requirement_id)).map(need => need.requirement_id)
    if (artifactIds.length && !publishesArtifact(item.outputs)) {
      const retained = item.requirement_ids.filter(id => !artifactIds.includes(id))
      add({ ...issue('CONTENT_COVERAGE_NOT_PUBLISHING', `${path}/requirement_ids`, 'Final artifact coverage only on publishing assignments', `Assignment ${index + 1} claims final artifact requirements but has no artifact output with exposure:"publish". For an internal handoff, set requirement_ids to ${JSON.stringify(retained)}; keep the separate publishing assignment.`),
        repair: { op: 'replace', value: retained } })
    }
    if (!partial && needs.every(need => need.kind === 'answer')) for (const [position, output] of item.outputs.entries()) if (output.kind !== 'answer') {
      incompatible.push({ ...issue('DELEGATE_ARTIFACT_FORBIDDEN', `${path}/outputs/${position}/kind`, 'An answer output', 'Use kind:"answer" without exposure, or choose new for intended publication.'), assignment_key: item.assignment_key })
    }
  }
  if (!partial) for (const need of needs) if (need.required && !existing.some(work => work.required && work.requirement_ids.includes(need.requirement_id)
    && (need.kind !== 'artifact' || !work.assignment || publishesArtifact(work.assignment.outputs))) && !decision.assignments.some(item => item.required && requirements(item).includes(need.requirement_id)
    && (need.kind === 'artifact' ? publishesArtifact(item.outputs) : item === final && item.outputs.some(output => output.kind === 'answer')))) {
    missing.push({ ...issue('REQUIRED_DELIVERY_MISSING', '/assignments', `A required assignment that covers ${JSON.stringify(need.requirement_id)}`, need.kind === 'artifact' && need.requirement_id === 'content'
      ? 'Append a required assignment with an artifact output exposed as publish and "content" in requirement_ids.' : need.kind === 'answer'
        ? 'Append a required assignment with an answer output and designate its key as final_answer.' : 'The draft must preserve each required user outcome'), observed: need.requirement_id })
  }
  return { final, requirements, declarations, incompatible, missing }
}

export function checkAssignmentRequirements(decision: DispatchWork, needs: ContentPlan['requirements'], existing: readonly ProductionWork[] = []) {
  const assessment = assignmentDelivery(decision, needs, existing)
  const problems = assessment.declarations.length ? assessment.declarations : assessment.incompatible.length ? assessment.incompatible : assessment.missing
  if (problems.length) throw structuredError('RUNNER_PLAN_CONFLICT', capabilityFormat(ROUTE_WORK), problems, problems[0]!.fix)
  return assessment
}

export function installableAssignments(decision: DispatchWork, goal: ContentPlan, source: PlanSource, id: () => string, lookup: Lookup, existing: readonly ProductionWork[] = [], checkpoint?: Checkpoint, checkContent?: CheckContent): ProductionWork[] {
  const { final, requirements } = checkAssignmentRequirements(decision, goal.requirements, existing)
  const ids = new Map(decision.assignments.map(item => [item.assignment_key, id()]))
  return decision.assignments.map((item, index) => {
    const path = `/assignments/${index}`
    if (item.checkpoint_id) try { validateCheckpoint(item.checkpoint_id, checkpoint) } catch (error) { routedBindingError(error, `${path}/checkpoint_id`, item.assignment_key) }
    const inputs = (item.inputs ?? []).map<RouteWorkRunnerInstalledInput>((input, position) => {
      if ('assignment_key' in input) return { work_id: ids.get(input.assignment_key)!, plan_revision: 1, output_key: input.output_key }
      const kind = 'kind' in input ? input.kind : 'output'
      try { return 'kind' in input ? checkedContent(input, item.assignment_key, checkContent) : bindOutput(source.task_id, lookup(input), input) }
      catch (error) { return routedBindingError(error, `${path}/inputs/${position}`, item.assignment_key, kind) }
    })
    return {
      task_id: source.task_id, run_id: source.run_id, request_id: source.request_id, intent_revision: source.intent_revision,
      ...(source.message_id ? { message_id: source.message_id } : {}), purpose: 'production', work_id: ids.get(item.assignment_key)!, plan_revision: 1,
      role: 'producer', required: item.required, requirement_ids: requirements(item), state: 'planned', max_attempts: 2,
      dependencies: withInputs(source, inputs),
      assignment: { instructions: item.instructions, inputs, outputs: item.outputs, ...(item.checkpoint_id ? { checkpoint_id: item.checkpoint_id } : {}), ...(item === final ? { final_answer: true as const } : {}) }
    }
  })
}

export function bindOutput(task: string, work: ProductionWork, input: RouteWorkRunnerOutputBinding): RouteWorkRunnerOutputBinding {
  if (work.task_id !== task || work.plan_revision !== input.plan_revision || !work.assignment?.outputs.some(output => output.output_key === input.output_key)
    || !['planned', 'queued', 'running', 'waiting', 'succeeded'].includes(work.state)
    || input.result_revision !== undefined && (work.state !== 'succeeded' || input.result_revision !== work.result_revision)) {
    throw new ContractError('RUNNER_DEPENDENCY_INVALID', `Output ${input.work_id}/${input.output_key} is not current or cannot become available`)
  }
  return { ...input, ...(work.state === 'succeeded' ? { result_revision: work.result_revision } : {}) }
}

function validateCheckpoint(id: string, checkpoint?: Checkpoint): void {
  if (!checkpoint) throw new ContractError('RUNNER_CHECKPOINT_UNAVAILABLE', 'No checkpoint is available in this routing context')
  checkpoint(id)
}

function checkedContent(input: ContentInput, assignment: string, check?: CheckContent): ContentInput {
  if (!check) throw new ContractError('RUNNER_DEPENDENCY_INVALID', 'Content inputs are unavailable in this routing context')
  check(input, assignment)
  return input
}

type Revision = Exclude<RouteWork, DispatchWork>
type InstalledWork = ProductionWork & { assignment: NonNullable<ProductionWork['assignment']> }
type SubmittedBinding = NonNullable<Extract<Revision, { action: 'revise' }>['changes'][number]['inputs']>[number]
type RevisionInput = { input: SubmittedBinding; source: InputTarget }

export function revisionInputs(decision: Revision, previous: InstalledWork): RevisionInput[] {
  const existing = previous.assignment.inputs.map((input, index): RevisionInput => ({ input, source: {
    document: 'installed_work', path: `/assignment/inputs/${index}`, work_id: previous.work_id, plan_revision: previous.plan_revision
  } }))
  const submitted = (input: SubmittedBinding, path: string): RevisionInput => ({ input, source: { document: 'submitted_input', path } })
  if (decision.action === 'bind') return decision.work_id === previous.work_id ? [...existing, submitted(decision.input, '/input')] : existing
  const index = decision.changes.findIndex(change => change.work_id === previous.work_id)
  if (index < 0) return existing
  const change = decision.changes[index]!, path = `/changes/${index}`
  if (change.inputs) return change.inputs.map((input, position) => submitted(input, `${path}/inputs/${position}`))
  const replaced = new Set<number>(), appended: RevisionInput[] = []
  for (const [position, edit] of (change.input_edits ?? []).entries()) {
    const at = `${path}/input_edits/${position}`
    if (edit.op === 'append') { appended.push(submitted(edit.input, `${at}/input`)); continue }
    if (edit.index >= existing.length || replaced.has(edit.index)) throw routeWorkError('RUNNER_PLAN_CONFLICT', [issue(
      replaced.has(edit.index) ? 'DUPLICATE_ENTRY' : 'REVISION_INPUT_INDEX_INVALID', `${at}/index`, 'A unique index in the installed assignment inputs',
      existing.length ? `Select an installed input index from 0 to ${existing.length - 1} once.` : 'This assignment has no input to replace. Use append.')])
    replaced.add(edit.index)
    existing[edit.index] = submitted(edit.input, `${at}/input`)
  }
  return [...existing, ...appended]
}

export function routedRevisionInputFailure(error: unknown, entry: RevisionInput, decision: Revision, previous: InstalledWork): never {
  const { input, source } = entry
  const kind = 'kind' in input ? input.kind : 'work_id' in input ? 'output' : undefined
  const direct = decision.action === 'bind' ? decision.work_id === previous.work_id : decision.changes.some(change => change.work_id === previous.work_id)
  if (!direct) return routedBindingError(error, source.path, undefined, kind, source, { kind: 'stop', router_action: 'wait_host', query: undefined, after_discovery: undefined })
  return routedBindingError(error, source.path, undefined, kind, source, { base_revision: decision.base_revision,
    ...(source.document === 'installed_work' ? { tool_action: 'revise' } : {}) })
}

export function assignmentRevisions(decision: Revision, works: readonly ProductionWork[], lookup: Lookup, checkpoint?: Checkpoint, checkContent?: CheckContent): ProductionWork[] {
  const changes = decision.action === 'bind' ? [{ work_id: decision.work_id, input: decision.input }] : decision.changes
  const updated = changes.map((change, index) => {
    const path = decision.action === 'bind' ? '' : `/changes/${index}`
    const previous = works.find(item => item.work_id === change.work_id)
    if (!previous?.assignment || previous.update_id || !['planned', 'waiting'].includes(previous.state)) throw routeWorkError('RUNNER_PLAN_CONFLICT', [issue('REVISION_TARGET_INVALID', `${path}/work_id`, 'A pending production assignment in this Run', 'Choose an eligible target from the current work table.')])
    if ('plan_revision' in change && change.plan_revision !== undefined && change.plan_revision !== previous.plan_revision) throw routeWorkError('RUNNER_PLAN_CONFLICT', [{
      ...issue('WORK_REVISION_CONFLICT', `${path}/plan_revision`, `Current work plan revision ${previous.plan_revision}`, 'Review the current assignment inputs and use the reported work version.'),
      observed: change.plan_revision, repair: { op: 'replace', value: previous.plan_revision }
    }], { base_revision: decision.base_revision, tool_action: 'revise' })
    const { checkpoint_id: oldCheckpoint, ...assignment } = previous.assignment
    const nextCheckpoint = 'checkpoint_id' in change && change.checkpoint_id !== undefined ? change.checkpoint_id ?? undefined : oldCheckpoint
    if (nextCheckpoint && nextCheckpoint !== oldCheckpoint) try { validateCheckpoint(nextCheckpoint, checkpoint) } catch (error) { routedBindingError(error, `${path}/checkpoint_id`) }
    const target = { ...previous, assignment: previous.assignment }
    const rawInputs = revisionInputs(decision, target)
    if (rawInputs.length > 32) {
      const at = 'input' in change ? '/input' : `${path}/input_edits`
      throw routeWorkError('RUNNER_PLAN_CONFLICT', [{ ...issue('SIZE_LIMIT', at, 'At most 32 installed inputs', 'Keep the resulting assignment within 32 inputs.'), observed: rawInputs.length }], { base_revision: decision.base_revision })
    }
    const seen = new Map<string, RouteWorkRunnerInstalledInput>(), workVersions = new Map<string, RouteWorkRunnerOutputBinding>()
    const inputs = rawInputs.map(entry => {
      const { input: item, source } = entry
      const at = source.path
      if ('assignment_key' in item) throw routeWorkError('RUNNER_PLAN_CONFLICT', [{ ...issue('INPUT_REFERENCE_SHAPE', at, 'An installed input reference', 'Use an exact reference from the work table or catalog.'), ...source }])
      const key = assignmentInputKey(item), earlier = seen.get(key)
      if (earlier) {
        const duplicate = isDeepStrictEqual(earlier, item)
        if (duplicate && 'input' in change) throw routeWorkError('RUNNER_PLAN_CONFLICT', [issue('REVISION_NO_CHANGE', '/input', 'A new binding for the target work', 'This binding is already present. Bind a different input or return the routing outcome.')])
        throw routeWorkError('RUNNER_PLAN_CONFLICT', [{ ...issue(duplicate ? 'DUPLICATE_ENTRY' : 'UPSTREAM_VERSION_CONFLICT', at, 'A distinct current binding', 'Keep only one current version of this source.'), ...source }])
      }
      seen.set(key, item)
      let bound: RouteWorkRunnerInstalledInput
      try {
        bound = 'kind' in item ? assignment.inputs.some(input => isDeepStrictEqual(input, item)) ? item : checkedContent(item, previous.work_id, checkContent) : bindOutput(previous.task_id, lookup(item), item)
      } catch (error) { return routedRevisionInputFailure(error, entry, decision, target) }
      if ('work_id' in bound) {
        const earlier = workVersions.get(bound.work_id)
        if (earlier && (earlier.plan_revision !== bound.plan_revision || earlier.result_revision !== bound.result_revision)) throw routeWorkError('RUNNER_PLAN_CONFLICT', [{ ...issue('UPSTREAM_VERSION_CONFLICT', at, 'One exact version per upstream work', 'Use the same authorized version for these inputs.'), ...source }])
        workVersions.set(bound.work_id, bound)
      }
      return bound
    })
    const instructions = 'instructions' in change ? change.instructions ?? assignment.instructions : assignment.instructions
    if (instructions === assignment.instructions && isDeepStrictEqual(inputs, assignment.inputs) && nextCheckpoint === oldCheckpoint) throw routeWorkError('RUNNER_PLAN_CONFLICT', [issue('REVISION_NO_CHANGE', path || '/input', 'At least one substantive change', 'Change instructions, inputs or checkpoint for this work, or omit the change.')])
    const { current_attempt_id: _attempt, root_cause: _cause, result_revision: _result, ...source } = previous
    return { ...source, state: 'planned' as const, plan_revision: previous.plan_revision + 1, assignment: { ...assignment, instructions, inputs, ...(nextCheckpoint ? { checkpoint_id: nextCheckpoint } : {}) } }
  })
  return propagateAssignmentRevisions(updated, works)
}

export function propagateAssignmentRevisions(updated: (ProductionWork & { assignment: NonNullable<ProductionWork['assignment']> })[], works: readonly ProductionWork[]): ProductionWork[] {
  const changed = new Map(updated.map(work => [work.work_id, work.plan_revision]))
  let expanded = true
  while (expanded) {
    expanded = false
    for (const previous of works) {
      if (changed.has(previous.work_id) || previous.state !== 'planned' || previous.current_attempt_id || !previous.assignment?.inputs.some(input => 'work_id' in input && input.result_revision === undefined && changed.has(input.work_id))) continue
      updated.push({ ...previous, assignment: previous.assignment, plan_revision: previous.plan_revision + 1, state: 'planned' })
      changed.set(previous.work_id, previous.plan_revision + 1)
      expanded = true
    }
  }
  return updated.map(work => {
    const inputs = work.assignment.inputs.map(input => 'work_id' in input && input.result_revision === undefined ? { ...input, plan_revision: changed.get(input.work_id) ?? input.plan_revision } : input)
    return { ...work, assignment: { ...work.assignment, inputs }, dependencies: withInputs(work, inputs) }
  })
}

import { ContractError } from '../../shared/validation'
import { diagnosticContext, inputDiagnostic, issue } from '../../shared/input-diagnostic'
import type { ToolDefinition } from '../model/adapter'
import type { WaitKey } from './kernel'

export type ToolInput = Readonly<Record<string, unknown>>
export type ToolEffect = 'read' | 'internal' | 'communication' | 'content-write' | 'external'
export type EffectState = 'none' | 'pending' | 'not_applied' | 'confirmed' | 'unknown'
export type ToolResultRef = Readonly<{ kind: string; id: string; version?: string | number; locator?: string; anchor?: string }>
export type ToolEvidence = Readonly<{ state: EffectState; operationId?: string; results?: readonly ToolResultRef[] }>
export type ToolCheck = 'invoke' | 'commit' | 'replay'
export type DeliveryAfter = 'continue' | 'respond' | 'finish' | 'wait_for_answer'
export type DeliveryFollowup = { kind: 'finish'; ordinal: number; internalResult?: string } | { kind: 'wait'; ordinal: number; target: WaitKey } | { kind: 'respond'; ordinal: number }

export type ToolContract = Readonly<{
  version: number
  effect: ToolEffect
  /** An internal tool provided by the Harness or a trusted adapter for delegated work. */
  delegatedInternal?: true
  /** These checks use current grants, never the grants from the advertised catalog. */
  available?(): boolean
  authorize?(input: ToolInput, phase: ToolCheck): void
  /** For tools that take one of several named destinations. */
  target?: Readonly<{ parameter: string; choices: readonly Readonly<{
    value: string; description: string; effect: ToolEffect; advertise?: false; available(): boolean
  }>[] }>
  /** Only trusted adapters classify effects. A successful call is not evidence of a write. */
  evidence?(data: unknown, input: ToolInput): ToolEvidence
  delivery?: Readonly<{
    location: string
    /** An artifact receipt confirms the effect; it cannot end the work. */
    receiptOnly?: true
    allowResponse?: true
    finishOnlyAlone?: true
    allows?(after: DeliveryAfter, input: ToolInput): boolean
    answerEvent?(result: ToolEvidence): WaitKey | undefined
  }>
  /** Existing explicit lifecycle commands can be recognized without inferring intent. */
  controlsWork?(input: ToolInput): boolean | 'explicit'
}>

export function delegatedEffect(effect: ToolEffect | undefined): boolean {
  return effect === 'read' || effect === 'internal'
}

export function delegatedTool<T extends { definition: ToolDefinition; contract?: ToolContract; interruptibleRead?: boolean }>(tool: T): T | undefined {
  const contract = registeredTool(tool)
  const allowed = (effect: ToolEffect) => !contract.delivery && (effect === 'read' || effect === 'internal' && contract.delegatedInternal === true)
  const target = contract.target && { ...contract.target, choices: contract.target.choices.filter(choice => allowed(choice.effect)) }
  if (target ? !target.choices.length : !allowed(contract.effect)) return undefined
  return { ...tool, contract: { ...contract, ...(target ? { target } : {}), authorize(input, phase) {
    if (!allowed(effectFor(contract, input))) throw new ContractError('HARNESS_WORK_ROLE_DENIED', 'Return an internal result to your parent; only the main work can deliver it.')
    contract.authorize?.(input, phase)
  } } }
}

export function deliveryAfter(contract: ToolContract, input: ToolInput): DeliveryAfter | undefined {
  if (!contract.delivery) return
  const after = input.after
  if (after === 'continue' || after === 'respond' || after === 'finish' || after === 'wait_for_answer') return after
}

export function deliveryControlError(name: string, code: string, message: string): ContractError {
  return new ContractError(code, message, undefined, inputDiagnostic(diagnosticContext(name, 'tool_arguments', 'resubmit_tool_call'),
    [issue(code, '/after', 'One supported action after the specific delivery is confirmed', message)]))
}

export function authorizeDelivery(name: string, contract: ToolContract, input: ToolInput, canWait: boolean): void {
  const after = deliveryAfter(contract, input)
  if (!after) return
  if (contract.delivery?.receiptOnly && after === 'finish')
    throw deliveryControlError(name, 'HARNESS_DELIVERY_AFTER_INVALID', 'Submit the artifact without a finish action. Review its receipt, then use finish_work if no work remains.')
  if (contract.controlsWork?.(input) || after === 'respond' && !contract.delivery?.allowResponse || after === 'wait_for_answer' && (!canWait || !contract.delivery?.answerEvent) || contract.delivery?.allows?.(after, input) === false)
    throw deliveryControlError(name, 'HARNESS_DELIVERY_AFTER_INVALID', 'Use a supported after action for this destination and omit any other finish or wait argument.')
}

export function deliverySchema(parameters: unknown, contract: ToolContract): object {
  const schema = parameters as { properties?: Record<string, object> }
  if (!contract.delivery) return schema
  return { ...schema, properties: { ...schema.properties, after: { enum: ['continue', ...(contract.delivery.allowResponse ? ['respond'] : []), ...(contract.delivery.receiptOnly ? [] : ['finish']), ...(contract.delivery.answerEvent ? ['wait_for_answer'] : [])],
    description: (contract.delivery.allowResponse ? 'Omit or continue for more work. respond to explain the result. finish only for a single confirmed call completing the entire request.' : contract.delivery.receiptOnly ? 'Omit to receive the result and continue.' : 'Omit to continue. finish ends this work only after this delivery is confirmed.') +
      (contract.delivery.answerEvent ? ' For a clarification, wait_for_answer waits for that exact question when confirmed.' : '') } } }
}

export function toolAccessDenied(name: string, parameter?: string): never {
  const code = 'HARNESS_TOOL_ACCESS_DENIED'
  const message = parameter ? 'The requested target is unavailable to this work.' : 'This tool is unavailable to this work.'
  const path = parameter ? `/${parameter}` : '/name'
  throw new ContractError(code, message, undefined, inputDiagnostic(diagnosticContext(name, 'tool_arguments', 'resubmit_tool_call'),
    [issue(code, path, 'A target authorized for this work', message)]))
}

export function available(contract: ToolContract): boolean {
  return contract.available?.() !== false && (!contract.target || contract.target.choices.some(choice => choice.advertise !== false && choice.available()))
}

export function authorizeTool(name: string, contract: ToolContract, input: ToolInput, phase: ToolCheck): void {
  if (contract.available?.() === false) toolAccessDenied(name)
  if (contract.target) {
    const { parameter, choices } = contract.target
    if (!choices.some(choice => choice.value === input[parameter] && choice.available())) toolAccessDenied(name, parameter)
  }
  contract.authorize?.(input, phase)
}

export function effectFor(contract: ToolContract, input: ToolInput): ToolEffect {
  return contract.target?.choices.find(choice => choice.value === input[contract.target!.parameter])?.effect ?? contract.effect
}

export function effectEvidence(contract: ToolContract, input: ToolInput, result: unknown): ToolEvidence | undefined {
  if (effectFor(contract, input) === 'read') return { state: 'none' }
  return contract.evidence?.(result, input)
}

export function offerTool(definition: ToolDefinition, contract: ToolContract): ToolDefinition {
  if (contract.delivery) definition = { ...definition, function: { ...definition.function,
    description: `${definition.function.description} ${contract.delivery.location}`,
    parameters: deliverySchema(definition.function.parameters, contract) } }
  if (!contract.target) return definition
  const { parameter, choices } = contract.target
  const offered = choices.filter(choice => choice.advertise !== false && choice.available())
  const parameters = definition.function.parameters as { properties?: Record<string, object>; required?: string[] }
  return { ...definition, function: { ...definition.function, parameters: { ...parameters,
    required: [...new Set([...(parameters.required ?? []), parameter])],
    properties: { ...parameters.properties, [parameter]: { ...parameters.properties?.[parameter],
      enum: offered.map(choice => choice.value), description: offered.map(choice => `${choice.value}: ${choice.description}`).join(' ') } },
  } } }
}

export function registeredTool<T extends { definition: ToolDefinition; contract?: ToolContract; interruptibleRead?: boolean }>(tool: T): ToolContract {
  const contract = tool.contract ?? { version: 1, effect: tool.interruptibleRead ? 'read' : 'internal' }
  const target = contract.target
  if (!Number.isSafeInteger(contract.version) || contract.version < 1 || target &&
    (!target.choices.length || new Set(target.choices.map(choice => choice.value)).size !== target.choices.length))
    throw new ContractError('HARNESS_TOOL_INVALID', 'A tool contract must have a version and distinct target choices')
  if (contract.delivery && (!contract.evidence || contract.effect === 'read' || !contract.delivery.location.trim()))
    throw new ContractError('HARNESS_TOOL_INVALID', 'Delivery requires a write effect, confirmed result evidence and a visible location')
  return contract
}

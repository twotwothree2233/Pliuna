import { ContractError } from '../../shared/validation'
import { diagnosticContext, inputDiagnostic, issue } from '../../shared/input-diagnostic'
import type { ToolDefinition } from '../model/adapter'

export type ToolInput = Readonly<Record<string, unknown>>
export type ToolEffect = 'read' | 'internal' | 'communication' | 'content-write' | 'external'
export type EffectState = 'none' | 'pending' | 'not_applied' | 'confirmed' | 'unknown'
export type ToolResultRef = Readonly<{ kind: string; id: string; version?: string | number; locator?: string; anchor?: string }>
export type ToolEvidence = Readonly<{ state: EffectState; operationId?: string; results?: readonly ToolResultRef[] }>
export type ToolCheck = 'invoke' | 'commit' | 'replay'

export type ToolContract = Readonly<{
  version: number
  effect: ToolEffect
  /** These checks use current grants, never the grants from the advertised catalog. */
  available?(): boolean
  authorize?(input: ToolInput, phase: ToolCheck): void
  /** For tools that take one of several named destinations. */
  target?: Readonly<{ parameter: string; choices: readonly Readonly<{
    value: string; description: string; effect: ToolEffect; advertise?: false; available(): boolean
  }>[] }>
  /** Only trusted adapters classify effects. A successful call is not evidence of a write. */
  evidence?(data: unknown, input: ToolInput): ToolEvidence
}>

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
  return contract
}

import { createHash } from 'node:crypto'
import { messageEvidence } from './request-evidence'
import defaults from '../../shared/contracts/development-defaults.json'
import type { ModelConfiguration } from '../../shared/contracts.generated'
import type { ChatMessage, ToolDefinition } from './adapter'
import { ModelError, requestBody } from './adapter'

export type RejectionStage = 'main-input' | 'protected-input' | 'summary-input' | 'summary-correction' | 'summary-merge' | 'summary-install' | 'approval-input'
export function rejectedContext(config: ModelConfiguration, messages: ChatMessage[], tools: ToolDefinition[] | undefined, stage: RejectionStage, code = 'CONTEXT_BUDGET_EXCEEDED'): ContextRejectedError {
  const components = { rules: 0, tools: tools ? Buffer.byteLength(JSON.stringify(tools)) : 0, history: 0, summary: 0, current: 0, tool_results: 0, envelope: 0 }
  for (const message of messages) {
    let key: keyof typeof components = message.role === 'system' ? 'rules' : message.role === 'tool' ? 'tool_results' : 'history'
    if (messageEvidence(message)?.kind === 'host-state' || messageEvidence(message)?.kind === 'message.user') key = 'current'
    else if (messageEvidence(message)?.kind === 'summary') key = 'summary'
    else if (message.role === 'user') try {
      const body = JSON.parse(message.content ?? '{}')
      if (body?.working_summary) key = 'summary'
      else if (body?.host_context || body?.coverage || body?.source_format || body?.source) key = 'current'
    } catch { /* Plain messages stay history; no content enters the diagnostic. */ }
    components[key] += Buffer.byteLength(JSON.stringify(message))
  }
  const input_bytes = Buffer.byteLength(JSON.stringify({ messages, tools }))
  components.envelope = input_bytes - Object.values(components).reduce((sum, value) => sum + value, 0)
  const plan = capacityPlan(config, messages, tools)
  return new ContextRejectedError(code, { model_id: config.id, stage, code, measurement: plan.measurement, context_tokens: config.context_tokens ?? null, input_bytes, estimated_input: plan.estimated_input, available_input: plan.available_input, output_reserve: plan.output_reserve, safety_reserve: 0, estimation_overhead: 256, components })
}

export class ContextRejectedError extends ModelError {
  constructor(code: string, readonly diagnostic: { model_id: string; stage: RejectionStage; code: string; measurement: 'serialized-utf8-estimate'; context_tokens: number | null; input_bytes: number; estimated_input: number; available_input: number | null; output_reserve: number | null; safety_reserve: number; estimation_overhead: number; components: Record<'rules' | 'tools' | 'history' | 'summary' | 'current' | 'tool_results' | 'envelope', number> }, formatDiagnostic?: import('../../shared/input-diagnostic').InputDiagnostic) { super(code, false, false, undefined, undefined, formatDiagnostic) }
}

export function inputCapacity(config: ModelConfiguration): number | null {
  return config.context_tokens ?? null
}

export function serializedInput(messages: ChatMessage[], tools?: ToolDefinition[]): number {
  return Buffer.byteLength(JSON.stringify({ messages, tools })) + 256
}

export function capacityPlan(config: ModelConfiguration, messages: ChatMessage[], tools?: ToolDefinition[]) {
  const estimated_input = serializedInput(messages, tools), available_input = inputCapacity(config)
  return { estimated_input, available_input, remaining: available_input === null ? null : available_input - estimated_input, output_reserve: config.max_output_tokens ?? null, fits: available_input === null || estimated_input <= available_input, needsCompaction: available_input !== null && estimated_input >= available_input - Math.ceil(available_input * defaults.context.safety_fraction), measurement: 'serialized-utf8-estimate' as const }
}

export type UsageAnchor = { count:number; prefix:string; actual:number; tail:number; tools:number }

function estimate(text: string) {
  const ascii = text.match(/[\x00-\x7f]+/g)?.reduce((sum,part) => sum + part.length,0) ?? 0
  return Math.ceil(ascii / 4) + text.length - ascii
}

export function estimateToolTokens(tools?: ToolDefinition[]) {
  return estimate(JSON.stringify(tools ?? []))
}

function prefixHash(messages: ChatMessage[], count: number) {
  return createHash('sha256').update(JSON.stringify(messages.slice(0,count))).digest('hex')
}

export function usageAnchor(messages: ChatMessage[], tools: ToolDefinition[] | undefined, count: number, actual: number): UsageAnchor {
  return { count, prefix:prefixHash(messages,count), actual, tail:estimate(JSON.stringify(messages.slice(count))),
    tools:estimateToolTokens(tools) }
}

export function continuousCapacity(config: ModelConfiguration, messages: ChatMessage[], tools?: ToolDefinition[], anchor?: UsageAnchor, summarySource?: ChatMessage[]) {
  const body = requestBody(config,messages,tools)
  const input_bytes = Buffer.byteLength(body)
  const available_input = inputCapacity(config)
  const source = summarySource ?? messages
  const matched = anchor && anchor.count <= source.length && anchor.actual > anchor.tail &&
    prefixHash(source,anchor.count) === anchor.prefix
  const measured = matched ? anchor.actual - anchor.tail + (summarySource ? 0 : estimateToolTokens(tools) - anchor.tools) : 0
  const framing = summarySource ? Math.max(0,estimate(body) - estimate(JSON.stringify(summarySource.slice(1)))) : 0
  const estimated_input = measured > 0 && anchor ? measured + estimate(JSON.stringify(source.slice(anchor.count))) + framing : estimate(body)
  const remaining = available_input === null ? null : available_input - estimated_input
  return { input_bytes, estimated_input, available_input, remaining, fits: remaining === null || remaining >= 0,
    measurement:measured > 0 ? 'usage-plus-delta' : 'local-token-estimate', output_reserve:config.max_output_tokens ?? null,
    needsCompaction: remaining !== null && remaining <= Math.ceil(available_input! * defaults.context.safety_fraction) }
}

export function workSummaryCapacity(config:ModelConfiguration, input:ChatMessage[], main:ChatMessage[], anchor?:UsageAnchor) {
  const plan = continuousCapacity(config,input)
  const baseline = continuousCapacity(config,main,undefined,anchor)
  if (baseline.measurement !== 'usage-plus-delta') return plan
  const estimateDelta = plan.estimated_input - continuousCapacity(config,main).estimated_input
  const estimated_input = baseline.estimated_input + estimateDelta
  if (estimated_input <= 0) return plan
  const remaining = plan.available_input === null ? null : plan.available_input - estimated_input
  return { ...plan, estimated_input, measurement:baseline.measurement, remaining, fits:remaining === null || remaining >= 0,
    needsCompaction:remaining !== null && remaining <= Math.ceil(plan.available_input! * defaults.context.safety_fraction) }
}

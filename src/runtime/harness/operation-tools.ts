import { ContractError } from '../../shared/validation'
import type { HarnessKernel, HarnessRun, HarnessWork } from './kernel'
import type { HarnessTool } from './model-turn'
import { authorizeTool, effectEvidence, registeredTool } from './tool-contract'

export function operationStatusTool(kernel: HarnessKernel, run: HarnessRun, work: HarnessWork, tools: () => readonly HarnessTool[]): HarnessTool {
  const name = 'operation_status', pageSize = 2048
  const unavailable = (): never => { throw new ContractError('HARNESS_OPERATION_UNAVAILABLE', 'This original operation is unavailable to this work.') }
  const authorized = (input: Readonly<Record<string, unknown>>) => {
    const key = String(input.operation_key)
    const original = kernel.operation(run, work, key) ?? unavailable()
    if (original.tool === name) return unavailable()
    const tool = tools().find(entry => entry.definition.function.name === original.tool) ?? unavailable()
    const contract = registeredTool(tool), args = JSON.parse(original.input)
    if (original.version !== null && original.version !== contract.version) return unavailable()
    authorizeTool(original.tool, contract, args, 'replay')
    tool.validateReplay?.(args, original.result?.data)
    return { key, original, tool, contract, args }
  }
  const status = (input: Readonly<Record<string, unknown>>) => {
    const { key, original, tool, contract, args } = authorized(input)
    const observed = !['none', 'confirmed', 'not_applied'].includes(original.evidence?.state ?? '')
      ? tool.inspectOperation?.(key, work.id, args) : undefined
    if (observed !== undefined) tool.validateReplay?.(args, observed)
    const evidence = observed === undefined ? original.evidence : effectEvidence(contract, args, observed) ?? original.evidence
    const payload = observed === undefined ? original.result : { data: observed }
    const result = payload && JSON.stringify(payload)
    const offset = Number(input.offset ?? 0)
    if (result && offset > result.length || !result && offset) throw new ContractError('HARNESS_RESULT_OFFSET_INVALID', 'Use an offset returned by the original result query.')
    let end = Math.min(offset + pageSize, result?.length ?? 0)
    if (result && end < result.length && /[\uD800-\uDBFF]/.test(result[end - 1]!)) end--
    return { operation_key: key, tool: original.tool, call_status: original.callStatus, dispatch_state: original.state,
      ...(original.code ? { code: original.code } : {}), effect: evidence?.state ?? (original.state === 'prepared' ? 'pending' : 'unverified'),
      ...(evidence?.operationId ? { operation_id: evidence.operationId } : {}), ...(evidence?.results?.length ? { results: evidence.results } : {}),
      ...(input.details === true && result ? { visible_result_json: result.slice(offset, end), next_offset: end < result.length ? end : null } : {}) }
  }
  return { definition: { type: 'function', function: { name, description: 'Read the receipt for an original operation in this work. Use result_ref or the operation key from its feedback. Set details to page through the recorded result JSON.',
    parameters: { type: 'object', additionalProperties: false, required: ['operation_key'], properties: { operation_key: { type: 'string', pattern: '^\\d+:\\d+$' }, details: { type: 'boolean' }, offset: { type: 'integer', minimum: 0 } } } } },
  contract: { version: 1, effect: 'read' }, interruptibleRead: true, refreshResult: true,
  run: status, validateReplay: input => { authorized(input) } }
}

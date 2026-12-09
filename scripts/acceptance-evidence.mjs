const has = (values, value) => values?.includes(value) ?? false

export function classifyTurn(turn, rejected = []) {
  const wire = turn?.wire, usage = turn?.usage ?? wire?.usage
  const setLimit = wire?.capacity?.max_tokens ?? wire?.capacity?.max_completion_tokens ?? null
  const reached = setLimit !== null && usage?.completion_tokens === setLimit
  const basis = { finish: wire?.finishes ?? [], done: wire?.done ?? null, limit: setLimit, output: usage?.completion_tokens ?? null,
    arguments: wire?.arguments ?? [], fault: turn?.fault ?? null, http: wire?.http ?? null }
  if (turn?.localCapacity || ['MODEL_FRAME_LIMIT', 'MODEL_OUTPUT_LIMIT'].includes(turn?.fault))
    return { kind: 'local-transport-capacity', basis, capacity: turn.localCapacity ?? null }
  if (has(wire?.finishes, 'length') || turn?.fault === 'MODEL_OUTPUT_TOKEN_LIMIT')
    return { kind: 'confirmed-length', basis }
  if (reached && has(wire?.finishes, 'tool_calls') && basis.arguments.some(call => call.shape === 'incomplete-json'))
    return { kind: 'suspected-truncation', basis }
  const parameterErrors = rejected.filter(receipt => {
    const code = typeof receipt.error === 'string' ? receipt.error : receipt.error?.code ?? receipt.code
    return ['HARNESS_TOOL_ARGUMENTS', 'HARNESS_TOOL_CALL_INVALID', 'INVALID_TOOL_ARGUMENTS'].includes(code)
  })
  if (parameterErrors.length || basis.arguments.some(call => call.shape !== 'valid-json') || turn?.callIssues && Object.keys(turn.callIssues).length)
    return { kind: 'parameters', basis, parameterErrors }
  if (turn?.fault) return { kind: 'request-fault', basis }
  if (!wire || !wire.done || !wire.finishes?.length) return { kind: 'evidence-missing', basis }
  return { kind: 'normal', basis }
}

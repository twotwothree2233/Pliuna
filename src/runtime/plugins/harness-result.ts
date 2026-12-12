import type { InputDiagnostic } from '../../shared/input-diagnostic'
import { ToolOutcomeError } from '../harness/tool-feedback'
import type { ToolEvidence } from '../harness/tool-contract'

type PluginResult = { operation_id?: string; execution: string; dispatch?: string; delivery: string;
  error?: { code: string; message?: string; diagnostic?: InputDiagnostic; rpc_code?: number; details?: Record<string, string | number | boolean>; suggestion?: string } }

export function pluginEvidence(value: unknown): ToolEvidence {
  const result = value as Partial<PluginResult> & { state?: string }
  const state = result.execution === 'unknown' || result.state === 'unknown' ? 'unknown'
    : result.execution === 'success' ? 'confirmed' : result.dispatch === 'not_sent' || result.execution === 'not_executed' || result.state === 'not_executed' ? 'not_applied'
      : ['awaiting_approval', 'approved', 'executing'].includes(result.state ?? '') ? 'pending' : 'unknown'
  return { state, ...(result.operation_id ? { operationId: result.operation_id } : {}) }
}

export function usablePluginResult(result: PluginResult): PluginResult {
  if (result.execution !== 'success' || result.delivery !== 'delivered') {
    const { operation_id, execution, dispatch, delivery, error } = result
    const evidence = pluginEvidence(result), unknown = execution === 'unknown'
    throw new ToolOutcomeError(unknown ? 'HARNESS_OPERATION_UNKNOWN' : error?.code ?? 'HARNESS_PLUGIN_FAILED',
      error?.message ?? (unknown ? 'The original plugin operation has no confirmed outcome.' : 'The original plugin operation did not deliver a usable result.'),
      error?.suggestion ?? 'Use plugin_status with details.operation_id when available. Inspect the original outcome before deciding whether another call is appropriate.',
      { execution, delivery, ...(dispatch ? { dispatch } : {}), ...(operation_id ? { operation_id } : {}), ...error?.details,
        ...(unknown && error?.code ? { cause_code: error.code } : {}), ...(error?.rpc_code !== undefined ? { rpc_code: error.rpc_code } : {}) }, error?.diagnostic, evidence)
  }
  return result
}

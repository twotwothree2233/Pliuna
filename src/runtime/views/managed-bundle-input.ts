import type { Bundle } from '../../shared/contracts.generated'
import defaults from '../../shared/contracts/development-defaults.json'
import { diagnosticContext } from '../../shared/input-diagnostic'
import { ContractError, validateBundle } from '../../shared/validation'
import { checkExportFragments } from './export-fragments'

function invalid(): never { throw new ContractError('MODEL_RESULT_INVALID', 'Invalid managed bundle input; use finite JSON values') }
function finiteJson(value: unknown): string {
  try {
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === 'number' && !Number.isFinite(item) || !['object', 'string', 'boolean', 'number'].includes(typeof item)) throw Error()
      return item
    })
    if (json === undefined) return invalid()
    return json
  } catch { return invalid() }
}

const bundleWriteDiagnostic = diagnosticContext('write.resource.create', 'operation_input', 'resubmit_tool_call')

// The same 256 KiB bundle ceiling applies to a newly created resource and to a
// later immutable resource load. A larger output requires independent fragments.
export function validateManagedBundleInput(raw: unknown, operation?: 'resource.create' | Parameters<typeof validateBundle>[1]): Bundle {
  try {
    const json = finiteJson(raw)
    if (Buffer.byteLength(json) > defaults.surface.inline_bundle_bytes) throw new ContractError('BUNDLE_SIZE_LIMIT', 'Managed bundle exceeds the enabled fragment capacity; split it into independent fragments')
    const bundle = validateBundle(JSON.parse(json), operation === 'resource.create' ? {
      ...bundleWriteDiagnostic,
      path: pointer => `/content/value${pointer}`,
      misplacedFields: { '/compatibility_version': 'Remove this field here. Keep compatibility_version only at /content/value/state/compatibility_version. Resubmit the same resource.create call with the corrected bundle.' }
    } : operation)
    checkExportFragments(bundle)
    return bundle
  } catch (error) {
    if (!(error instanceof ContractError)) throw error
    const suggestion = typeof operation === 'object' ? undefined : JSON.stringify({ name: 'read', arguments: { kind: 'object_type', id: 'resource.create', selection: { view: 'schema', section: 'bundle' } } })
    throw new ContractError(error.code, error.message, error.suggestion ?? suggestion, error.diagnostic)
  }
}

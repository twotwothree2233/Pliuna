import type { RuntimeStore } from '../../src/runtime/store'
import type { PluginCalls } from '../../src/runtime/plugins/calls'
import { ContractError } from '../../src/shared/validation'

// Exercises the installed plugin transport and its storage callbacks directly.
// Invocation approval and model routing are covered through the learning Harness.
export function invokeInstalledPlugin(store: RuntimeStore, task: string, capability: string, args: unknown, signal = new AbortController().signal) {
  const runtime = store as unknown as { pluginCalls: PluginCalls; closed: boolean }
  const valid = () => {
    signal.throwIfAborted()
    if (runtime.closed) throw new ContractError('PLUGIN_SOURCE_INVALID', 'The fixture source has closed.')
  }
  const approval = () => { throw new ContractError('PLUGIN_APPROVAL_REQUIRED', 'A fixture cannot approve a plugin invocation.') }
  return runtime.pluginCalls.call(task, capability, args, [], { run_id: null, chain: [], signal, valid,
    approve: async () => approval(), checkApproval: approval }) as Promise<any>
}

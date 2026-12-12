const positive = (value: string | undefined, key: string): number | undefined => {
  if (value === undefined) return undefined
  const n = Number(value)
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(n) || n < 1) throw Error(`Invalid ${key}`)
  return n
}

export function requiresExplicitContext(schema: { $defs?: Record<string, { required?: string[] }> }, configuration: { context_tokens?: number }) {
  return configuration.context_tokens === undefined && schema.$defs?.model_configuration?.required?.includes('context_tokens') === true
}

/** Only explicit overrides change the model limits of an acceptance run. */
export function acceptanceCapacity(env: NodeJS.ProcessEnv = process.env) {
  const context = positive(env.PLIUNA_ACCEPTANCE_CONTEXT_TOKENS, 'PLIUNA_ACCEPTANCE_CONTEXT_TOKENS')
  const output = positive(env.PLIUNA_ACCEPTANCE_OUTPUT_TOKENS, 'PLIUNA_ACCEPTANCE_OUTPUT_TOKENS')
  const diagnostic = env.PLIUNA_ACCEPTANCE_CAPACITY_DIAGNOSTIC === '1'
  if (diagnostic && output === undefined && context === undefined) throw Error('Capacity diagnostics require an explicit capacity override')
  return {
    configuration: { compatibility_profile: 'chat-max-tokens' as const,
      ...(context === undefined ? {} : { context_tokens: context }), ...(output === undefined ? {} : { max_output_tokens: output }) },
    group: diagnostic ? 'capacity-diagnostic' as const : 'acceptance' as const,
    sources: { context_tokens: context === undefined ? 'unknown' : 'explicit', max_output_tokens: output === undefined ? 'service-default' : 'explicit' },
  }
}

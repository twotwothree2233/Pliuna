import { applicationEnvironment } from '../shared/branding'

export type RuntimeFeatures = {
  cardFlowReadOnly?: boolean
  contextPolicy?: 'legacy' | 'shadow' | 'continuous'
  skillLoading?: import('./skills/registry').SkillPolicy
  viewReplacement: boolean
  monty?: boolean
  prepareLearningHelp?: boolean
  declaredTurnOutcome?: boolean
  pluginReceiptProviders?: string
}

export function runtimeFeatures(env: NodeJS.ProcessEnv, _directory?: string): RuntimeFeatures {
  const skillLoading = applicationEnvironment(env, 'SKILL_LOADING')
  const context = applicationEnvironment(env, 'CONTEXT_POLICY')
  return {
    ...(applicationEnvironment(env, 'CARD_FLOW') === 'readonly' ? { cardFlowReadOnly: true } : {}),
    contextPolicy: context === 'shadow' || context === 'legacy' ? context : 'continuous',
    ...(skillLoading === 'progressive' || skillLoading === 'shadow' ? { skillLoading } : {}),
    monty: applicationEnvironment(env, 'ENABLE_MONTY') !== '0',
    viewReplacement: applicationEnvironment(env, 'ENABLE_VIEW_REPLACEMENT') !== '0',
    ...(applicationEnvironment(env, 'AGENT_TURN_OUTCOME') === 'declared-v1' ? { declaredTurnOutcome: true } : {}),
    ...(applicationEnvironment(env, 'PREPARE_LEARNING_HELP') === '0' ? { prepareLearningHelp: false } : {}),
    pluginReceiptProviders: env.PLIUNA_PLUGIN_RECEIPT_PROVIDERS,
  }
}

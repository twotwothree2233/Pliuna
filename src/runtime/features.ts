import { applicationEnvironment } from '../shared/branding'

export type RuntimeFeatures = {
  viewReplacement: boolean
  monty?: boolean
  prepareLearningHelp?: boolean
  legacyDataUpgrade?: boolean
  declaredTurnOutcome?: boolean
}

export function runtimeFeatures(env: NodeJS.ProcessEnv): RuntimeFeatures {
  return {
    monty: applicationEnvironment(env, 'ENABLE_MONTY') !== '0',
    viewReplacement: applicationEnvironment(env, 'ENABLE_VIEW_REPLACEMENT') !== '0',
    ...(applicationEnvironment(env, 'AGENT_TURN_OUTCOME') === 'declared-v1' ? { declaredTurnOutcome: true } : {}),
    ...(applicationEnvironment(env, 'PREPARE_LEARNING_HELP') === '0' ? { prepareLearningHelp: false } : {}),
    ...(applicationEnvironment(env, 'ALLOW_LEGACY_DATA_UPGRADE') === '1' ? { legacyDataUpgrade: true } : {}),
  }
}

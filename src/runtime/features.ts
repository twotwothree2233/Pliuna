import { applicationEnvironment } from '../shared/branding'
// Isolated tool and admission fixtures can opt into single-production runs.
export const productionRunsPerTask = 1
export type RuntimeFeatures = { viewReplacement: boolean; monty?: boolean; learningHarness?: boolean; learningMaterialWorkspace?: boolean; structuredContent?: boolean; prepareLearningHelp?: boolean; legacyDataUpgrade?: boolean; agentAuthority?: boolean; runner?: { productionRuns: 1 | 2; collator?: 'rule' | 'model'; diagnostics?: boolean; conversationRouting?: boolean } }
export function runtimeFeatures(env: NodeJS.ProcessEnv): RuntimeFeatures {
  // Release features still pass the original authorization and asset gates.
  const isolated = !!applicationEnvironment(env, 'TEST_DATA')
  const testRunner = isolated ? applicationEnvironment(env, 'TEST_RUNNER') : undefined
  const baselineFixture = isolated && (testRunner !== undefined || applicationEnvironment(env, 'TEST_LEARNING_BASELINE') === '1')
  const agentAuthority = applicationEnvironment(env, 'LEARNING_ENTRY') === 'agent-authority' || !baselineFixture
  const runner = agentAuthority ? undefined : testRunner === undefined
    ? { productionRuns: 2 as const, collator: 'model' as const, conversationRouting: true }
    : ['single', 'dual'].includes(testRunner)
      ? { productionRuns: testRunner === 'dual' ? 2 as const : 1 as const, collator: applicationEnvironment(env, 'TEST_RUNNER_COLLATOR') === 'model' ? 'model' as const : 'rule' as const }
      : undefined
  return {
    monty: applicationEnvironment(env, 'ENABLE_MONTY') !== '0', viewReplacement: applicationEnvironment(env, 'ENABLE_VIEW_REPLACEMENT') !== '0',
    ...(agentAuthority ? { agentAuthority: true } : {}),
    ...(agentAuthority || (applicationEnvironment(env, 'ENABLE_LEARNING_HARNESS') ?? '1') === '1' ? { learningHarness: true } : {}),
    ...(agentAuthority || (applicationEnvironment(env, 'ENABLE_LEARNING_MATERIAL_WORKSPACE') ?? '1') === '1' ? { learningMaterialWorkspace: true } : {}),
    ...(!agentAuthority && applicationEnvironment(env, 'ENABLE_STRUCTURED_CONTENT') === '0' ? { structuredContent: false } : {}),
    ...(applicationEnvironment(env, 'PREPARE_LEARNING_HELP') === '0' ? { prepareLearningHelp: false } : {}),
    ...(applicationEnvironment(env, 'ALLOW_LEGACY_DATA_UPGRADE') === '1' ? { legacyDataUpgrade: true } : {}), ...(runner ? { runner } : {}),
  }
}

import { expect, it } from 'vitest'
import { runtimeFeatures } from '../../src/runtime/features'

it('defaults to continuous context in production and allows explicit rollback', () => {
  expect(runtimeFeatures({}).contextPolicy).toBe('continuous')
  expect(runtimeFeatures({PLIUNA_TEST_DATA:'isolated'}).contextPolicy).toBe('continuous')
  for (const policy of ['continuous','legacy','shadow'])
    expect(runtimeFeatures({PLIUNA_CONTEXT_POLICY:policy}).contextPolicy).toBe(policy)
})

it('ignores retired execution and workspace selectors during launch', () => {
  const baseline = runtimeFeatures({})
  for (const prefix of ['PLIUNA', 'TRELLIS']) {
    expect(runtimeFeatures({ [`${prefix}_ENABLE_LEARNING_HARNESS`]: '0', [`${prefix}_LEARNING_MATERIAL_WORKSPACE`]: '0',
      [`${prefix}_TEST_DATA`]: 'isolated', [`${prefix}_TEST_LEARNING_BASELINE`]: '1', [`${prefix}_RUNNER_PROFILE`]: 'legacy' })).toEqual(baseline)
  }
})

it('ignores the retired data migration switch and retains current turn configuration', () => {
  expect(runtimeFeatures({ PLIUNA_ALLOW_LEGACY_DATA_UPGRADE: '1', PLIUNA_AGENT_TURN_OUTCOME: 'declared-v1', PLIUNA_PREPARE_LEARNING_HELP: '0' })).toEqual({
    monty: true, viewReplacement: true, declaredTurnOutcome: true, prepareLearningHelp: false, contextPolicy:'continuous',
  })
})

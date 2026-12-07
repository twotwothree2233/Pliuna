import { expect, it } from 'vitest'
import { productionRunsPerTask, runtimeFeatures } from '../../src/runtime/features'

const defaultLearning = { learningHarness: true, learningMaterialWorkspace: true, agentAuthority: true }
const fixture = { PLIUNA_TEST_DATA: 'isolated' }

it('selects the isolated candidate entry even with conflicting legacy launch flags', () => {
  expect(runtimeFeatures({ ...fixture, PLIUNA_LEARNING_ENTRY: 'agent-authority', PLIUNA_TEST_RUNNER: 'dual', PLIUNA_ENABLE_LEARNING_HARNESS: '0', PLIUNA_ENABLE_LEARNING_MATERIAL_WORKSPACE: '0' }))
    .toEqual({ viewReplacement: true, monty: true, ...defaultLearning })
})

it('retains single-production admission for compatibility launches', () => {
  expect(productionRunsPerTask).toBe(1)
})

it('uses only the Agent entry for ordinary launches, ignoring fixture flags without an isolated data directory', () => {
  expect(runtimeFeatures({})).toEqual({ viewReplacement: true, monty: true, ...defaultLearning })
  expect(runtimeFeatures({ PLIUNA_TEST_LEARNING_BASELINE: '1', PLIUNA_TEST_RUNNER: 'dual' })).toEqual(runtimeFeatures({}))
})
it('allows explicit diagnostic disabling independently of data-directory selection', () => {
  expect(runtimeFeatures({ PLIUNA_ENABLE_MONTY: '0' })).toEqual({ viewReplacement: true, monty: false, ...defaultLearning })
  expect(runtimeFeatures({ PLIUNA_ENABLE_VIEW_REPLACEMENT: '0', ...fixture, PLIUNA_TEST_VIEW_REPLACEMENT: '1' })).toEqual({ viewReplacement: false, monty: true, ...defaultLearning })
  expect(runtimeFeatures({ ...fixture, PLIUNA_TEST_LEARNING_BASELINE: '1', PLIUNA_ENABLE_LEARNING_MATERIAL_WORKSPACE: '0' })).not.toHaveProperty('learningMaterialWorkspace')
})
it('does not mutate the environment or restore test-only feature gating', () => {
  const env = { PLIUNA_TEST_DATA: 'isolated' }
  expect(runtimeFeatures(env)).toEqual(runtimeFeatures({}))
  expect(env).toEqual({ PLIUNA_TEST_DATA: 'isolated' })
})
it('preserves legacy diagnostic disabling while preferring explicit current settings', () => {
  expect(runtimeFeatures({ TRELLIS_ENABLE_MONTY: '0', TRELLIS_ENABLE_VIEW_REPLACEMENT: '0' })).toEqual({ viewReplacement: false, monty: false, ...defaultLearning })
  expect(runtimeFeatures({ PLIUNA_ENABLE_MONTY: '1', TRELLIS_ENABLE_MONTY: '0' })).toEqual({ viewReplacement: true, monty: true, ...defaultLearning })
})

it('allows explicit Runner limits and falls back to compatibility for legacy or invalid profiles', () => {
  expect(runtimeFeatures({ ...fixture, PLIUNA_TEST_RUNNER: 'single' }).runner).toEqual({ productionRuns: 1, collator: 'rule' })
  expect(runtimeFeatures({ ...fixture, PLIUNA_TEST_RUNNER: 'dual' }).runner).toEqual({ productionRuns: 2, collator: 'rule' })
  for (const value of ['legacy', '', '1', 'true', 'DUAL', 'production']) {
    expect(runtimeFeatures({ ...fixture, PLIUNA_TEST_RUNNER: value, PLIUNA_TEST_RUNNER_COLLATOR: 'model' }).runner).toBeUndefined()
  }
  expect(productionRunsPerTask).toBe(1)
})

it('changes the Collator via test settings only for an explicit Runner profile', () => {
  expect(runtimeFeatures({ ...fixture, PLIUNA_TEST_LEARNING_BASELINE: '1', PLIUNA_TEST_RUNNER_COLLATOR: 'rule' }).runner).toEqual({ productionRuns: 2, collator: 'model', conversationRouting: true })
  expect(runtimeFeatures({ TRELLIS_TEST_RUNNER_COLLATOR: 'rule' }).runner).toBeUndefined()
  for (const [profile, productionRuns] of [['single', 1], ['dual', 2]] as const) {
    expect(runtimeFeatures({ ...fixture, PLIUNA_TEST_RUNNER: profile, PLIUNA_TEST_RUNNER_COLLATOR: 'model' }).runner).toEqual({ productionRuns, collator: 'model' })
  }
  for (const value of ['', 'true', 'MODEL']) expect(runtimeFeatures({ ...fixture, PLIUNA_TEST_RUNNER: 'single', PLIUNA_TEST_RUNNER_COLLATOR: value }).runner).toEqual({ productionRuns: 1, collator: 'rule' })
})

it('prefers current controlled settings and does not mutate an explicit profile', () => {
  const env = { PLIUNA_TEST_RUNNER: 'single', TRELLIS_TEST_RUNNER: 'dual', PLIUNA_TEST_RUNNER_COLLATOR: 'rule', TRELLIS_TEST_RUNNER_COLLATOR: 'model' }
  expect(runtimeFeatures({ ...fixture, ...env }).runner).toEqual({ productionRuns: 1, collator: 'rule' })
  expect(runtimeFeatures({ ...fixture, TRELLIS_TEST_RUNNER: 'dual', TRELLIS_TEST_RUNNER_COLLATOR: 'model' }).runner).toEqual({ productionRuns: 2, collator: 'model' })
  for (const value of ['legacy', '']) expect(runtimeFeatures({ ...fixture, PLIUNA_TEST_RUNNER: value, TRELLIS_TEST_RUNNER: 'dual' }).runner).toBeUndefined()
  expect(env).toEqual({ PLIUNA_TEST_RUNNER: 'single', TRELLIS_TEST_RUNNER: 'dual', PLIUNA_TEST_RUNNER_COLLATOR: 'rule', TRELLIS_TEST_RUNNER_COLLATOR: 'model' })
})

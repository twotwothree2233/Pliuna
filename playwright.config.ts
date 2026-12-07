import { defineConfig } from '@playwright/test'

// Existing desktop fixtures exercise the legacy model protocol. Runner suites
// select their mode explicitly; default-mode acceptance clears this override.
process.env.PLIUNA_TEST_LEARNING_BASELINE ??= '1'
process.env.PLIUNA_TEST_RUNNER ??= process.env.TRELLIS_TEST_RUNNER ?? 'legacy'
process.env.PLIUNA_ENABLE_LEARNING_HARNESS ??= process.env.TRELLIS_ENABLE_LEARNING_HARNESS ?? '0'
process.env.PLIUNA_ENABLE_LEARNING_MATERIAL_WORKSPACE ??= process.env.TRELLIS_ENABLE_LEARNING_MATERIAL_WORKSPACE ?? '0'

export default defineConfig({ testDir: 'tests/electron', workers: 1, timeout: 30000 })

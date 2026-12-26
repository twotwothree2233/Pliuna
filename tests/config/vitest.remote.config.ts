import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/remote/**/*.test.ts'],
    testTimeout: 180_000
  }
})

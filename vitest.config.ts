import { configDefaults, defineConfig } from 'vitest/config'
import { nativeTests } from './tests/config/native-tests'
import { legacyRuntimePlugin } from './tests/helpers/legacy-runtime-plugin'

export default defineConfig({
  plugins: [legacyRuntimePlugin()],
  test: {
    include: ['tests/unit/**/*.test.ts'],
    exclude: [...configDefaults.exclude, ...nativeTests]
  }
})

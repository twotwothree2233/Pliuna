import { defineConfig } from 'vitest/config'
import { hostMontyTarget } from '../../src/shared/native-targets.mjs'
import { nativeTests } from './native-tests'

if (!hostMontyTarget()?.runtimeVerified) throw Error('Native acceptance is closed on this host; run test:portable for candidate targets')

export default defineConfig({
  test: { include: nativeTests }
})

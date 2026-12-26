import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { verifyDesktop } from './verify-desktop.mjs'

if (process.argv.length !== 3) throw Error('Usage: pnpm test:desktop:packaged /absolute/package-output')
const output = process.argv[2]
verifyDesktop(output)
const require = createRequire(import.meta.url)
mkdirSync('test-results', { recursive: true })
const results = mkdtempSync('test-results/packaged-')
console.log('Packaged desktop evidence:', results)
const suites = {
  shell: ['platform-smoke.spec.ts', 'shell-language.spec.ts', 'shell-accessibility.spec.ts', 'next-shell.spec.ts'],
  legacy: ['--workers=1', '--timeout=85000', 'agent-skills.spec.ts'],
  progressive: ['--workers=1', '--timeout=85000', 'agent-skills.spec.ts', 'practice-workspace.spec.ts'],
}
for (const [suite, args] of Object.entries(suites)) {
  const env = { ...process.env, PLIUNA_PACKAGED_OUTPUT: output }
  if (suite !== 'shell') env.PLIUNA_SKILL_LOADING = suite
  try {
    execFileSync(process.execPath, [require.resolve('@playwright/test/cli'), 'test', '--output', join(results, suite), ...args],
      { env, stdio: 'inherit', windowsHide: true })
  } catch (error) {
    console.error(`Packaged ${suite} failed:`, error.message)
    process.exitCode = 1
  }
}

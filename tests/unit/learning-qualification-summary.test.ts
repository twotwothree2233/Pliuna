import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('counts a practice publication marked complete without a usable form, before any feedback request exists', () => {
  const root = mkdtempSync(join(tmpdir(), 'pliuna-qualification-summary-'))
  try {
    const raw = join(root, 'samples'), output = join(root, 'output')
    for (const engine of ['legacy', 'harness']) {
      const directory = join(raw, engine)
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'learning-live-baseline.json'), JSON.stringify({
        plan: 'learning-stage06-db-v1', batch: 'a', pair: 'q06-01', scenario: 'L06', engine,
        inputs: { cluster: 'sample', prompt: 'Create a practice question.', anchors: ['question', 'evaluation', 'suggestion'], materials: [] },
        limits: { time_ms: 100 }, collection_finished: true, practice_submission: 'no_interactive_form_published',
        facts: [{ turn: 'initial', status: engine === 'legacy' ? { state: 'started', run_state: 'completed', delivery_state: 'complete' }
          : { state: 'started', run_state: 'failed', delivery_state: 'incomplete' }, views: [], replies: [] }],
      }))
    }
    const result = spawnSync(process.execPath, ['scripts/summarize-learning-qualification.mjs', output, raw], { encoding: 'utf8' })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(1) // The deliberately incomplete cohort fails release.
    const { summary: { L06 } } = JSON.parse(readFileSync(join(output, 'private-results.json'), 'utf8'))
    expect(L06.paired).toBe(1)
    expect(L06.rows.legacy).toMatchObject({ complete: 0, errors: { delivery: 1 } })
    expect(L06.rows.harness).toMatchObject({ complete: 0, errors: { delivery: 0 } })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

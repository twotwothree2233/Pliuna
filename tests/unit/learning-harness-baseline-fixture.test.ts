import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runtimeFeatures } from '../../src/runtime/features'
import { RuntimeStore } from '../../src/runtime/store'
import { RuntimeStore as FrozenLegacyStore } from 'legacy-trellis-runtime'

it('refuses the frozen old learning profile even with its retired launch flags', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pliuna-retired-learning-'))
  try {
    const legacy = new FrozenLegacyStore(directory)
    try { legacy.create('Synthetic legacy learning material') } finally { legacy.close() }
    const file = join(directory, 'trellis.sqlite'), before = readFileSync(file)
    expect(() => new RuntimeStore(directory, undefined, runtimeFeatures({ PLIUNA_ALLOW_LEGACY_DATA_UPGRADE: '1' })))
      .toThrow(expect.objectContaining({ code: 'SCHEMA_VERSION' }))
    expect(readFileSync(file)).toEqual(before)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

import { openWorkspaceTab } from '../helpers/workspace-ui'
import { expect, test } from '@playwright/test'
import { desktopPagePublication, staticPageBundle } from '../helpers/desktop-page-publication'

test('returns exact export fragment errors and commits no sibling of an invalid managed page', async () => {
  const valid = staticPageBundle('<section id="lesson"><h2>Approved revision</h2><p id="inner">A nested paragraph.</p></section>')
  const overlapping = { ...valid, export: [...valid.export, { id: 'nested', category: 'learning' as const, source: { type: 'element' as const, element_id: 'inner' } }] }
  const fixture = await desktopPagePublication('Managed fragment evidence', {
    'Publish independent pages': [{ slot: 'valid', bundle: valid }, { slot: 'invalid', bundle: overlapping }],
    'Publish corrected page': [{ slot: 'corrected', bundle: valid }],
  })
  try {
    const before = await fixture.snapshot()
    await fixture.submit('Publish independent pages')
    expect(fixture.diagnostics[0]).toMatchObject({ status: 'failed', code: 'EXPORT_FRAGMENT_OVERLAP' })
    const failed = await fixture.snapshot()
    expect(failed.surface).toEqual(before.surface)
    expect(failed.views).toEqual(before.views)
    await fixture.submit('Publish corrected page')
    expect((await fixture.snapshot()).views).toHaveLength(1)
    const count = fixture.exchanges()
    await fixture.restart()
    await openWorkspaceTab(fixture.page, '内容')
    await expect(fixture.page.getByRole('heading', { name: 'Approved revision' })).toBeVisible()
    expect(fixture.exchanges()).toBe(count)
  } finally { await fixture.clean() }
})

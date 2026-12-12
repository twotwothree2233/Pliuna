import { expect, test } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { desktopPagePublication, staticPageBundle } from '../helpers/desktop-page-publication'

test('paginates export diagnosis and saves the corrected independent page across restart', async () => {
  const table = '<table><tr><th>编号</th><th>数量</th></tr><tr><td>ROW-1</td><td>13</td></tr><tr><td>ROW-2</td><td>17</td></tr></table><p>合计30</p>'
  const incomplete = staticPageBundle(`<section id="lesson">${table}</section>${Array.from({ length: 55 }, (_, index) => `<p id="outside-${index}">Missing ${index}</p>`).join('')}`, 'unclassified')
  const corrected = staticPageBundle(`<section id="lesson">${table}<p>必须交付的口径说明</p></section>`)
  const fixture = await desktopPagePublication('Export diagnosis regression', { Diagnose: [{ slot: 'first', bundle: incomplete }], Correct: [{ slot: 'corrected', bundle: corrected }] })
  const { call, task_id } = fixture
  try {
    await fixture.submit('Diagnose')
    const first = (await fixture.snapshot()).views[0]!.id
    type Check = { complete: boolean; issues: { code: string; element_id?: string }[]; next_offset: number | null; issue_count: number }
    const readCheck = (view: string, offset = 0) => call<Check>({ type: 'export.check', task_id, view_ids: [view], answer_ids: [], offset })
    const firstCheck = await readCheck(first)
    expect(firstCheck).toMatchObject({ complete: false, next_offset: 50 })
    const continued = await readCheck(first, firstCheck.next_offset!)
    const issues = [...firstCheck.issues, ...continued.issues]
    expect(continued.next_offset).toBeNull()
    expect(issues).toHaveLength(firstCheck.issue_count)
    expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'UNCLASSIFIED_FRAGMENT' }), expect.objectContaining({ element_id: 'outside-54' })]))
    expect(await call({ type: 'export.list', task_id })).toEqual([])
    await fixture.submit('Correct')
    const before = await fixture.snapshot(), latest = before.views.find(view => view.id !== first)!.id
    expect(await readCheck(latest)).toMatchObject({ complete: true, issues: [] })
    const { id } = await call<{ id: string }>({ type: 'export.prepare', task_id, view_ids: [latest], answer_ids: [] })
    await expect.poll(async () => (await call<{ phase: string }>({ type: 'export.status', task_id, operation_id: id })).phase).toBe('preview')
    const target = join(fixture.root, 'complete.html')
    await fixture.app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, target)
    expect(await call({ type: 'export.save', task_id, operation_id: id, partial: false })).toMatchObject({ phase: 'saved' })
    const html = await readFile(target, 'utf8')
    for (const text of ['ROW-1', 'ROW-2', '合计30', '必须交付的口径说明']) expect(html).toContain(text)
    expect(html).not.toMatch(/<script|<input|<button|<iframe|Missing 54/)
    const count = fixture.exchanges()
    await fixture.restart()
    expect((await fixture.snapshot()).views).toEqual(before.views)
    expect(await readFile(target, 'utf8')).toBe(html)
    expect(fixture.exchanges()).toBe(count)
  } finally { await fixture.clean() }
})

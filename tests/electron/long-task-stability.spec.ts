import { showTaskTools } from '../helpers/workspace-ui'
import { expect, test } from '@playwright/test'
import { desktopPagePublication, staticPageBundle } from '../helpers/desktop-page-publication'

test('keeps cross-page export selections and their original preview across background completion', async () => {
  const goal = 'Publish twenty-two synthetic pages'
  const fixture = await desktopPagePublication('Long task acceptance', { [goal]: Array.from({ length: 22 }, (_, n) => ({
    slot: `v${n}`, bundle: staticPageBundle(`<section id="lesson"><h2>LONG_LESSON_${n}</h2></section>`),
  })) })
  const { call, task_id, page } = fixture
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  page.setDefaultTimeout(6_000)
  try {
    await fixture.submit(goal)
    expect(fixture.diagnostics[0]).toMatchObject({ status: 'ok' })
    expect((await fixture.snapshot()).view_page?.total).toBe(22)
    await expect(page.getByText('Pages checked.', { exact: true })).toBeVisible()
    const count = fixture.exchanges()
    await showTaskTools(page)
    await button('导出内容').click(); await button('下一页导出内容').click()
    await page.getByLabel('内容 22 · 版本 1', { exact: true }).check()
    await button('上一页导出内容').click(); await expect(page.getByLabel('内容 1 · 版本 1', { exact: true })).toBeChecked()
    await button('固定快照并预览').click(); await button('关闭导出').click()
    const [job] = await call<{ id: string }[]>({ type: 'export.list', task_id })
    await expect.poll(async () => (await call<{ phase: string }>({ type: 'export.status', task_id, operation_id: job!.id })).phase).toBe('preview')
    await showTaskTools(page)
    await button('导出内容').click(); await page.getByText('原导出作业（最近 20 项）', { exact: true }).click(); await button('查看此原作业').click()
    const preview = page.frameLocator('iframe[title="固定快照离线预览"]')
    await expect(preview.getByText('LONG_LESSON_21', { exact: true })).toBeVisible()
    await expect(preview.getByText('LONG_LESSON_0', { exact: true })).toBeVisible()
    await expect(preview.getByText('LONG_LESSON_10', { exact: true })).toHaveCount(0)
    await button('取消并释放本次快照').click(); await button('关闭导出').click()
    expect(fixture.exchanges()).toBe(count)
  } finally { await fixture.clean() }
})

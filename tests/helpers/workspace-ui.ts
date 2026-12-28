import { expect, type Page } from '@playwright/test'

export async function expectedTitlebarHeight(page: Page) {
  return page.evaluate(() => {
    if (window.pliuna.platform !== 'darwin' || window.pliuna.transport === 'web' || matchMedia('(display-mode: fullscreen)').matches) return 52
    const probe = document.createElement('div')
    probe.style.cssText = 'position: fixed; visibility: hidden; height: env(titlebar-area-height, 0px)'
    document.body.append(probe)
    const height = probe.getBoundingClientRect().height
    probe.remove()
    return Math.max(52, height)
  })
}

export async function showTaskTools(page: Page) {
  const main = page.getByRole('main')
  const tools = main.getByRole('button', { name: '任务工具' })
  await tools.waitFor()
  if (!await main.locator('#task-tools').isVisible()) await tools.click()
}

export async function openWorkspaceTab(page: Page, name: '学习' | '内容' | '材料' | '记录') {
  const main = page.getByRole('main')
  await showTaskTools(page)
  await main.getByRole('tab', { name, exact: true }).click()
  await expect(main.locator('.workspace-tabs [role=tab]').filter({ hasText: name })).toHaveAttribute('aria-selected', 'true')
}

export async function openTaskRecords(page: Page, category: '任务数据' | '作答记录' | '执行记录') {
  const main = page.getByRole('main')
  await openWorkspaceTab(page, '记录')
  await main.getByRole('navigation', { name: '记录分类' }).getByRole('button', { name: category, exact: true }).click()
}

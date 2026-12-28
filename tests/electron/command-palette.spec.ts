import { expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchShell } from '../helpers/shell-launch'

for (const transport of ['desktop', 'web'] as const) test(`grouped commands on ${transport}`, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-commands-'))
  const app = await launchShell(directory, transport)
  try {
    const page = await app.firstWindow()
    const trigger = page.locator('#pane-left .command-trigger')
    await trigger.focus()
    await page.keyboard.press('ControlOrMeta+k')
    const dialog = page.getByRole('dialog', { name: '命令面板' })
    const input = dialog.getByRole('searchbox')
    const groups = dialog.locator('h3')
    await expect(input).toBeFocused()
    await expect(groups).toHaveText(['导航', '操作', '外观与设置'])
    const current = dialog.locator('button[aria-current=true]')
    await input.press('ArrowUp')
    await expect(current).toBeInViewport()
    await input.press('ArrowDown')
    await expect(current).toHaveAttribute('id', 'shell-action-0')
    for (let index = 1; index <= 5; index++) {
      await input.press('ArrowDown')
      await expect(current).toHaveAttribute('id', `shell-action-${index}`)
      await expect(input).toHaveAttribute('aria-activedescendant', `shell-action-${index}`)
    }
    await expect(current).toHaveAccessibleName('新建任务')
    await input.press('ArrowUp')
    await expect(current).toHaveAccessibleName('学习 Agent')
    await input.fill('设置')
    await expect(groups).toHaveText(['外观与设置'])
    await expect(current).toHaveAttribute('id', 'shell-action-0')
    await expect(current.locator('kbd')).toHaveText(/^(⌘ |Ctrl\+),$/)
    await input.fill('zzzz不存在')
    await expect(groups).toHaveCount(0)
    await expect(current).toHaveCount(0)
    await input.press('Enter')
    await expect(dialog.getByRole('status')).toContainText('试试更短的关键词')
    await input.press('Escape')
    await expect(trigger).toBeFocused()
    await trigger.click()
    await input.fill('新建任务')
    await input.press('Enter')
    await expect(page.getByLabel('任务名称')).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

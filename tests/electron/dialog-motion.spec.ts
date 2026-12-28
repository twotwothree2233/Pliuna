import { expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchShell } from '../helpers/shell-launch'

for (const transport of ['web', 'desktop'] as const) test(`dialog motion: ${transport}`, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-dialog-'))
  const app = await launchShell(directory, transport)
  try {
    const page = await app.firstWindow()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const trigger = page.locator('#pane-left .command-trigger')
    await expect(trigger).toBeVisible()
    await page.evaluate(() => {
      document.addEventListener('transitionrun', event => {
        const target = event.target
        if (!(target instanceof HTMLElement)) return
        if (target.matches('.dialog-exiting[inert][aria-hidden=true]') && event.propertyName === 'opacity') {
          document.body.dataset.fadeOut = 'true'
        }
        if (target.matches('[role=dialog]') && event.propertyName === 'transform') {
          document.body.dataset.popIn = 'true'
        }
      })
    })
    await trigger.focus()
    await trigger.press('Enter')
    const dialog = page.getByRole('dialog')
    await expect(dialog).toHaveCSS('transition-duration', '0.28s, 0.25s')
    await expect(page.locator('body')).toHaveAttribute('data-pop-in', 'true')
    await expect(dialog).toHaveCSS('transform', 'none')
    await page.keyboard.press('Escape')
    await expect(trigger).toBeFocused()
    await expect(page.locator('body')).toHaveAttribute('data-fade-out', 'true')
    await page.keyboard.press('ControlOrMeta+,')
    await expect(dialog).toHaveCSS('transition-duration', '0.4s, 0.25s')
    await dialog.getByRole('button', { name: 'AI 模型', exact: true }).click()
    const addChannel = page.getByRole('button', { name: '＋ 添加渠道' })
    await addChannel.click()
    await expect(dialog).toHaveCount(2)
    const channel = page.locator('.model-modal')
    await channel.getByText('高级设置', { exact: true }).click()
    const profile = channel.getByRole('combobox')
    await profile.selectOption('chat-max-completion-tokens')
    await expect(profile).toHaveValue('chat-max-completion-tokens')
    await profile.focus()
    await trigger.evaluate(button => (button as HTMLElement).focus())
    await expect(profile).toBeFocused()
    await addChannel.evaluate(button => (button as HTMLElement).focus())
    await expect(profile).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(1)
    await expect(addChannel).toBeFocused()
    await dialog.locator('.settings-close').click()
    await expect(dialog).toHaveCount(0)
    await trigger.click()
    await expect(dialog).toBeVisible()
    await page.mouse.click(2, 2)
    await expect(page.locator('.overlay')).toHaveCount(0)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await trigger.click()
    await expect(dialog).toHaveCSS('transition-duration', '0s')
    await page.keyboard.press('Escape')
    expect(await page.locator('.overlay').count()).toBe(0)
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

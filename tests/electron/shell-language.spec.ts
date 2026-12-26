import { expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { launchShell } from '../helpers/shell-launch'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const transport of ['desktop', 'web'] as const) test(`shell language: ${transport}`, async ({}, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-language-'))
  const launch = () => launchShell(directory, transport)
  let app = await launch()
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(5000)
    await expect(page.locator('.shell-connection')).toHaveAttribute('title', /v\d+\./)
    expect(await page.evaluate(() => window.pliuna.transport ?? 'desktop')).toBe(transport)
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('外观')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const draft = page.locator('#message')
    await draft.fill('设置 {0} $&')
    await page.keyboard.press('ControlOrMeta+,')
    await page.locator('.settings-navigation').getByText('通用').click()
    await page.getByRole('button', { name: 'English' }).click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(page.getByRole('heading', { name: 'General' })).toBeVisible()
    expect((await page.locator('.application-settings').innerText()).replace('简体中文', '')).not.toMatch(/[一-龥]/)
    await page.screenshot({ path: info.outputPath('general-en.png') })
    const settings = page.locator('.settings-navigation')
    for (const button of await settings.getByRole('button').all()) {
      await button.click()
      await expect(button).toHaveAttribute('aria-current', 'page')
      const text = await page.locator('.settings-page').innerText()
      expect(text.replaceAll('简体中文', '').replaceAll('外观', '')).not.toMatch(/[一-龥]/)
    }
    await page.keyboard.press('Escape')
    await expect(draft).toHaveValue('设置 {0} $&')
    await expect(page.getByRole('heading', { name: 'No handouts yet' })).toBeVisible()
    await expect(page.locator('.task-list')).toContainText('外观')
    await draft.fill('/mod')
    await expect(page.getByRole('option', { selected: true })).toContainText('AI models')
    await draft.press('Tab')
    await expect(draft).toHaveValue('/model')
    await draft.press('Escape')
    for (const name of ['Library', 'Practice', 'Overview']) {
      const nav = page.getByRole('navigation', { name: name === 'Overview' ? 'Main navigation' : 'My studies' })
      await nav.getByRole('button', { name }).click()
      await expect(nav.getByRole('button', { name })).toHaveAttribute('aria-current', 'page')
      const main = page.locator('main')
      if (name === 'Overview') {
        await expect(main.locator('.home-recent button > span[aria-hidden=true]')).toHaveText('外')
        await expect(main.locator('.home-recent button > b')).toHaveText('外观')
      }
      const text = (await main.innerText()).replaceAll('外观', '')
      expect(name === 'Overview' ? text.replace('外', '') : text).not.toMatch(/[一-龥]/)
    }
    await expect(page.getByLabel('Study calendar')).toBeVisible()
    await page.screenshot({ path: info.outputPath('overview-en.png') })
    await page.keyboard.press('ControlOrMeta+2')
    await draft.fill('')
    await app.close()
    app = await launch()
    const reopened = await app.firstWindow()
    await expect(reopened.locator('html')).toHaveAttribute('lang', 'en')
    await reopened.setViewportSize({ width: 390, height: 844 })
    await reopened.keyboard.press('ControlOrMeta+,')
    await reopened.locator('.settings-navigation').getByText('General').click()
    await expect(reopened.getByRole('button', { name: 'English' })).toHaveAttribute('aria-pressed', 'true')
    await reopened.screenshot({ path: info.outputPath('narrow-en.png') })
    await reopened.getByRole('button', { name: '简体中文' }).click()
    await expect(reopened.locator('html')).toHaveAttribute('lang', 'zh-CN')
    await expect(reopened.getByRole('heading', { name: '通用' })).toBeVisible()
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

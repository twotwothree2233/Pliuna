import { expect, test } from '@playwright/test'
import { launchShell } from '../helpers/shell-launch'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accents, papers } from '../../src/renderer/src/shell-preferences'

for (const transport of ['desktop', 'web'] as const) test(`reading contrast and 200% zoom on ${transport}`, async ({}, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-contrast-'))
  const app = await launchShell(directory, transport)
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(5000)
    await expect(page.locator('.shell-connection')).toHaveAttribute('title', /v\d+\./)
    expect(await page.evaluate(() => window.pliuna.transport ?? 'desktop')).toBe(transport)
    const ratios = await page.evaluate(({ papers, accents }) => {
      const probe = document.createElement('body')
      document.documentElement.append(probe)
      probe.innerHTML = '<div class="material-workspace"><div class="learning-scroll"><article class="material-document"></article></div></div>'
      const reader = probe.querySelector('.learning-scroll')!
      const luminance = (hex: string) => {
        const digits = hex.trim().slice(1)
        const values = (digits.length === 3 ? digits.replace(/./g, '$&$&') : digits).match(/../g)!.map(pair => {
          const channel = parseInt(pair, 16) / 255
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
        })
        return values[0]! * 0.2126 + values[1]! * 0.7152 + values[2]! * 0.0722
      }
      const results: number[] = []
      try {
        probe.className = 'next-shell'
        for (const paper of papers) for (const theme of ['light', 'dark']) {
          for (const accent of accents) {
            Object.assign(probe.dataset, { theme, accent, paper })
            const css = getComputedStyle(probe)
            const text = luminance(css.getPropertyValue('--text'))
            const backgrounds = ['--bg', '--surf', '--raise', '--sunk'].map(token => luminance(css.getPropertyValue(token)))
            const reading = getComputedStyle(reader)
            const ink = luminance(reading.getPropertyValue('--read-fg'))
            const fill = luminance(reading.getPropertyValue('--read-bg'))
            results.push(Math.min((Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05),
              ...backgrounds.map(surface => (Math.max(surface, text) + 0.05) / (Math.min(surface, text) + 0.05))))
          }
        }
      } finally { probe.remove() }
      return results
    }, { papers: Object.keys(papers), accents: Object.keys(accents) })
    expect(ratios).toHaveLength(16)
    await info.attach('minimum-contrast', { body: String(Math.min(...ratios)), contentType: 'text/plain' })
    expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.5)
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]!
      window.setContentSize(1320, 800)
      window.webContents.setZoomFactor(2)
    })
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(660)
    const bottom = page.getByRole('navigation', { name: '主导航' })
    await expect(bottom.getByRole('button')).toHaveCount(4)
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('放大后检查导航和输入')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await expect(page.locator('#message')).toBeFocused()
    await expect(page.locator('.task-row')).toHaveCount(1)
    const openAgent = page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '学习 Agent' })
    await expect(page.locator('#pane-right')).toBeVisible()
    await page.locator('.shell-handle').click()
    await page.getByLabel('想从哪里开始？').fill('放大后保留的草稿')
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeInViewport({ ratio: 1 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath('zoom-200.png') })
    await page.getByLabel('收起Agent 栏').click()
    await expect(bottom.getByRole('button')).toHaveCount(6)
    await openAgent.click()
    await expect(page.getByLabel('想从哪里开始？')).toHaveValue('放大后保留的草稿')
    await page.getByLabel('想从哪里开始？').clear()
    await page.getByLabel('收起Agent 栏').click()
    await expect(openAgent).toBeFocused()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(1))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 390, height: 800 })
    const touch = await page.context().newCDPSession(page)
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    const tap = async (button: typeof openAgent) => {
      await expect(button).toBeInViewport()
      const bounds = (await button.boundingBox())!
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }] })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    await tap(openAgent)
    await tap(page.getByRole('button', { name: '全屏', exact: true }))
    const composer = page.getByLabel('想从哪里开始？')
    await tap(composer)
    await expect(composer).toBeFocused()
    await page.setViewportSize({ width: 390, height: 420 })
    await page.keyboard.insertText('触控输入草稿')
    await expect(composer).toHaveValue('触控输入草稿')
    await expect(composer).toBeInViewport({ ratio: 1 })
    await expect(page.getByRole('button', { name: '发送消息', exact: true })).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: info.outputPath('touch-resized.png') })
    await page.setViewportSize({ width: 390, height: 800 })
    await expect(composer).toHaveValue('触控输入草稿')
    await composer.clear()
    await touch.detach()
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

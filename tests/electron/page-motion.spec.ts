import { expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchShell } from '../helpers/shell-launch'

for (const transport of ['web', 'desktop'] as const) test(`page transitions: ${transport}`, async ({}, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-pages-'))
  const app = await launchShell(directory, transport)
  try {
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1400, height: 900 })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('页面切换')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const tabs = page.locator('#pane-left nav')
    const tab = (id: string) => tabs.locator(`[data-view=${id}]`)
    const moving = page.locator('[data-page-motion]')
    await expect(tab('learning')).toBeVisible()
    await expect(moving).toHaveCount(0)
    await page.evaluate(() => {
      document.addEventListener('animationstart', event => {
        const target = event.target
        if (!(target instanceof HTMLElement) || !target.dataset.pageMotion) return
        document.body.dataset.motion = `${target.dataset.pageMotion}:${event.animationName}:${getComputedStyle(target).animationDuration}`
      })
    })
    const body = page.locator('body')
    await tab('resources').click()
    await expect(body).toHaveAttribute('data-motion', 'forward:page-slide:0.46s')
    await tab('answers').click()
    await expect(body).toHaveAttribute('data-motion', 'back:page-slide:0.46s')
    await page.getByLabel('练习方式').getByText('错题本').click()
    await expect(body).toHaveAttribute('data-motion', 'up:page-up:0.35s')
    await expect(moving).toHaveCount(0)
    await expect(tabs).toHaveAttribute('data-indicator', 'on')
    await expect.poll(() => tabs.evaluate(bar => {
      const active = bar.querySelector<HTMLElement>('[aria-current=page]')!
      const pill = getComputedStyle(bar, '::before')
      const position = new DOMMatrix(pill.transform)
      return position.m41 === active.offsetLeft && position.m42 === active.offsetTop &&
        parseFloat(pill.width) === active.offsetWidth && parseFloat(pill.height) === active.offsetHeight
    })).toBe(true)
    await page.locator('.shell-main').screenshot({ path: info.outputPath('practice.png') })
    await tab('notes').click()
    await expect(body).toHaveAttribute('data-motion', 'forward:page-slide:0.46s')
    await tab('learning').click()
    await expect(body).toHaveAttribute('data-motion', 'back:page-slide:0.46s')
    await page.keyboard.press('ControlOrMeta+,')
    await page.getByRole('button', { name: 'AI 模型', exact: true }).click()
    await expect(body).toHaveAttribute('data-motion', 'spring:page-spring:0.4s')
    await page.keyboard.press('Escape')
    await page.locator('#pane-left').getByRole('button', { name: '概览', exact: true }).click()
    await expect(body).toHaveAttribute('data-motion', 'back:page-slide:0.46s')
    await expect(page.locator('.study-dashboard')).toBeVisible()
    await page.locator('#pane-left .task-list-item').first().click()
    await expect(body).toHaveAttribute('data-motion', 'forward:page-slide:0.46s')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await tab('resources').click()
    await expect(tab('resources')).toHaveAttribute('aria-current', 'page')
    expect(await moving.count()).toBe(0)
    expect(await tabs.evaluate(bar => getComputedStyle(bar, '::before').transitionDuration)).toBe('0s')
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

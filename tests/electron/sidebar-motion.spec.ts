import { expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchShell } from '../helpers/shell-launch'

for (const transport of ['web', 'desktop'] as const) test(`sidebar motion: ${transport}`, async ({}, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-sidebar-'))
  const app = await launchShell(directory, transport)
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(6000)
    await page.setViewportSize({width:1440, height:900})
    await page.emulateMedia({reducedMotion:'no-preference'})
    const left = page.locator('#pane-left'), right = page.locator('#pane-right')
    const draft = page.locator('#message')
    await page.getByRole('button', {name:'创建第一个任务'}).click()
    await page.getByLabel('任务名称').fill('侧栏动画')
    await page.getByRole('button', {name:'创建任务', exact:true}).click()
    await draft.fill('保留草稿')
    await page.evaluate(() => {
      document.addEventListener('transitionrun', event => {
        const panel = event.target
        if (!(panel instanceof HTMLElement) || !panel.matches('#pane-left,#pane-right,.shell-scrim')) return
        const state = panel.hidden || panel.dataset.compact ? 'exit' : 'enter'
        panel.setAttribute(`data-${state}-${event.propertyName}`, 'true')
      })
    })
    const row = left.locator('.task-row[aria-current=page]')
    await expect(row).toBeVisible()
    await expect(left.getByText('最近学习')).toHaveCount(0)
    const width = (await row.boundingBox())!.width
    await expect(row.locator('.sidebar-task-meta')).toHaveCSS('opacity', '1')
    await row.hover()
    await expect(row.locator('.sidebar-task-meta')).toHaveCSS('opacity', '0')
    await expect(left.getByRole('button',{ name:'更多任务操作' })).toBeVisible()
    expect((await row.boundingBox())!.width).toBe(width)
    await left.screenshot({path:info.outputPath('task-directory.png'),animations:'disabled'})
    await row.click()
    await left.locator('#toggle-left').hover()
    await expect(row.locator('.sidebar-task-meta')).toHaveCSS('opacity', '1')
    const logoPositions = await left.evaluate(async panel => {
      const logo = panel.querySelector('.sidebar-brand b')!
      const positions = [logo.getBoundingClientRect().left]
      panel.querySelector<HTMLButtonElement>('#toggle-left')!.click()
      const start = performance.now()
      while (performance.now() - start < 500) {
        await new Promise(requestAnimationFrame)
        positions.push(logo.getBoundingClientRect().left)
      }
      return positions
    })
    expect(logoPositions.at(-1)!).toBeLessThan(logoPositions[0]!)
    expect(logoPositions.every((position, index) => !index || position <= logoPositions[index - 1]! + 0.1)).toBe(true)
    await expect(left).toHaveAttribute('data-exit-width', 'true')
    await expect(left).toHaveCSS('width','56px')
    await expect(left.locator('.sidebar-directory')).toBeHidden()
    await expect(left.locator('.sidebar-avatar svg')).toBeVisible()
    await expect(left.locator('.sidebar-settings')).toBeHidden()
    await left.screenshot({path:info.outputPath('rail.png')})
    await left.getByRole('button',{name:'展开左栏'}).click()
    await expect(left).toHaveAttribute('data-enter-width','true')
    await expect(left).toHaveCSS('width','232px')
    await right.locator('#toggle-right').click()
    await expect(right).toHaveAttribute('data-exit-margin-right','true')
    await expect(right).toBeHidden()
    await page.locator('#toggle-right').click()
    await expect(right).toHaveAttribute('data-enter-margin-right','true')
    await expect(right).toHaveCSS('transform','none')
    await expect(draft).toHaveValue('保留草稿')
    const focus = page.locator('.shell-tabs').getByRole('button',{name:'专注'})
    await focus.click()
    await expect(left).toHaveCSS('width','56px')
    await expect(right).toBeHidden()
    await focus.click()
    await expect(left).toHaveCSS('width','232px')
    await expect(right).toHaveCSS('transform','none')
    await page.keyboard.press('ControlOrMeta+b')
    await page.keyboard.press('ControlOrMeta+b')
    await expect(left).toHaveCSS('width','232px')
    const grip = page.locator('.shell-split.left')
    await grip.hover()
    const bounds = (await grip.boundingBox())!
    await page.mouse.down()
    await page.mouse.move(bounds.x + bounds.width / 2 + 40, bounds.y + bounds.height / 2, {steps:4})
    await expect(left).toHaveCSS('width','272px')
    expect(await left.evaluate(panel => panel.getAnimations().some(animation => animation instanceof CSSTransition && animation.transitionProperty === 'width'))).toBe(false)
    await page.mouse.up()
    await page.setViewportSize({width:390,height:844})
    await expect(left).toBeHidden()
    await expect(right).toBeHidden()
    await page.getByRole('button',{name:'切换任务栏'}).click()
    await expect(left).toHaveAttribute('data-enter-transform','true')
    await expect(left).toHaveCSS('transform','none')
    await page.locator('.shell-scrim').click({position:{x:365,y:200}})
    await expect(page.locator('.shell-scrim')).toHaveAttribute('data-exit-opacity','true')
    await expect(left).toBeHidden()
    await page.locator('.shell-bottom').getByRole('button',{name:'学习 Agent'}).click()
    await right.locator('.shell-handle').click()
    await expect(right).toHaveAttribute('data-enter-height','true')
    await expect(right).toHaveCSS('height','844px')
    await page.keyboard.press('Escape')
    await expect(right).toBeHidden()
    await page.emulateMedia({reducedMotion:'reduce'})
    await page.getByRole('button',{name:'切换任务栏'}).click()
    await expect(left).toBeVisible()
    expect(await left.evaluate(panel => panel.getAnimations().length)).toBe(0)
    await page.keyboard.press('Escape')
    await expect(left).toBeHidden()
  } finally {
    await app.close()
    await rm(directory,{recursive:true,force:true})
  }
})

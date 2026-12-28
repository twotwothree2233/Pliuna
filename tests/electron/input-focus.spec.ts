import { expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchShell } from '../helpers/shell-launch'

for (const transport of ['web','desktop'] as const) test(`input boundaries: ${transport}`, async () => {
  const directory = await mkdtemp(join(tmpdir(),'pliuna-inputs-'))
  const app = await launchShell(directory,transport)
  try {
    const page = await app.firstWindow()
    await page.setViewportSize({width:1400,height:900})
    async function checkSearch(selector:string) {
      const frame = page.locator(selector), field = frame.getByRole('searchbox')
      await expect(field).toBeVisible()
      await field.blur()
      await frame.hover({position:{x:8,y:6}})
      await expect(field).toHaveCSS('cursor','text')
      const bounds = await frame.boundingBox()
      for (const position of [{x:17,y:16},{x:bounds!.width-8,y:bounds!.height/2}]) {
        await field.blur()
        await frame.click({position})
        await expect(field).toBeFocused()
        await expect(field).toHaveCSS('outline-style','none')
        await expect(field).toHaveCSS('box-shadow','none')
      }
      if (selector !== '.command-input') await expect(frame).toHaveCSS('outline-offset','-2px')
    }
    await page.locator('#pane-left .command-trigger').click()
    await checkSearch('.command-input')
    await page.keyboard.press('Escape')
    await page.keyboard.press('ControlOrMeta+,')
    await checkSearch('.settings-navigation > label')
    await page.keyboard.press('Escape')
    await page.getByRole('button',{name:'创建第一个任务'}).click()
    const name = page.getByLabel('任务名称')
    await name.fill('输入框测试')
    await expect(name).toHaveCSS('outline-offset','-2px')
    await page.getByRole('button',{name:'创建任务',exact:true}).click()
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button',{name:'笔记',exact:true}).click()
    await page.getByRole('button',{name:'筛选笔记'}).click()
    await checkSearch('.notebook-search')
  } finally {
    await app.close()
    await rm(directory,{recursive:true,force:true})
  }
})

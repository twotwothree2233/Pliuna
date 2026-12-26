import { expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchShell } from '../helpers/shell-launch'
import { frame, modelServer } from '../helpers/model-server'
import { configureModel } from '../helpers/settings-ui'

for (const transport of ['desktop','web'] as const) test(`M8.5 ${transport} thread usage and keyboard navigation`, async () => {
  const directory = await mkdtemp(join(tmpdir(),'pliuna-context-ui-'))
  const upstream = await modelServer((_,response) => {
    response.writeHead(200,{'content-type':'text/event-stream'})
    response.end(frame({role:'assistant',content:'已收到代号。'}) + frame({},'stop') +
      'data: {"choices":[],"usage":{"prompt_tokens":4200,"completion_tokens":8,"total_tokens":4208}}\n\ndata: [DONE]\n\n')
  })
  const app = await launchShell(directory,transport)
  try {
    const page = await app.firstWindow()
    await configureModel(page,{id:'context',url:upstream.url,key:'fixture',model:'context',context:48000})
    await page.reload()
    await page.getByRole('button',{name:'创建第一个任务'}).click()
    await page.getByLabel('任务名称').fill('上下文验收')
    await page.getByRole('button',{name:'创建任务',exact:true}).click()
    const ring = page.getByRole('button',{name:/上下文用量/})
    const panel = page.getByRole('group',{name:'上下文用量'})
    await expect(page.locator('#message')).toBeFocused()
    await expect(ring).toContainText('≈')
    await ring.press('Enter')
    await expect(panel).toContainText('空会话')
    await expect(panel).not.toContainText('上次模型输入')
    await expect(panel).toContainText('会话上下文（预计）')
    await page.keyboard.press('Escape')
    await expect(ring).toBeFocused()
    if (transport === 'web') await page.evaluate(() => {
      const original = window.fetch.bind(window)
      window.fetch = async (input,init) => {
        if (input !== '/_pliuna/request' || typeof init?.body !== 'string' || JSON.parse(init.body).type !== 'host.thread.context') return original(input,init)
        const state = document.body.dataset
        state.queries = String(Number(state.queries ?? 0) + 1)
        const response = await original(input,init)
        if (state.delay === 'yes') {
          state.delay = 'waiting'
          await new Promise<void>(resolve => window.addEventListener('release-context',() => resolve(),{once:true}))
          state.delay = 'released'
        }
        return response
      }
    })
    await page.locator('#message').pressSequentially('记住代号红松')
    if (transport === 'web') expect(await page.locator('body').getAttribute('data-queries')).toBeNull()
    await page.getByRole('button',{name:'发送消息'}).click()
    await expect(page.locator('.agent')).toContainText('已收到代号。')
    await ring.click()
    await expect(panel.getByText('上次模型输入').locator('b')).toHaveText(/4,?200/)
    await expect(panel).toContainText('剩余可输入')
    await page.keyboard.press('Escape')
    if (transport === 'web') {
      await page.evaluate(() => { document.body.dataset.delay = 'yes' })
      await ring.click()
      await expect(page.locator('body')).toHaveAttribute('data-delay','waiting')
      await page.keyboard.press('Escape')
    }
    await page.getByRole('button',{name:'新建会话'}).click()
    await expect(ring).toHaveAttribute('data-phase','empty')
    if (transport === 'web') {
      await page.evaluate(() => window.dispatchEvent(new Event('release-context')))
      await expect(page.locator('body')).toHaveAttribute('data-delay','released')
    }
    await app.evaluate(({BrowserWindow}) => {
      const window = BrowserWindow.getAllWindows()[0]!
      window.setMinimumSize(320,500)
      window.setContentSize(320,800)
    })
    await page.locator('.shell-bottom').getByRole('button',{name:'学习 Agent'}).click()
    await expect(ring).toHaveAttribute('data-phase','empty')
    await ring.click()
    await expect(panel).not.toContainText('上次模型输入')
    await expect(panel).toContainText('空会话')
    await expect.poll(() => panel.evaluate(element => {
      const bounds = element.getBoundingClientRect()
      return innerWidth === 320 && bounds.left >= 0 && bounds.right <= innerWidth && element.scrollWidth <= element.clientWidth
    })).toBe(true)
    expect(upstream.exchanges).toHaveLength(1)
  } finally {
    await app.close()
    await upstream.close()
    await rm(directory,{recursive:true,force:true})
  }
})

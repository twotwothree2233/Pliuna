import { expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchShell } from '../helpers/shell-launch'
import { modelServer, synthetic, textStream } from '../helpers/model-server'

for (const transport of ['web', 'desktop'] as const) test(`agent threads: ${transport}`, async ({}, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-threads-'))
  const histories: string[][] = []
  const server = await modelServer(({body}, response) => {
    if (synthetic(body, response)) return
    const navigation = body.messages.find((message: {content?:string}) => message.content?.startsWith('{"conversation_index":'))
    histories.push(navigation ? JSON.parse(navigation.content).conversation_index.items.map((item:{message_id:string}) => item.message_id) : [])
    textStream(response, `学习回复 ${histories.length}`)
  })
  const app = await launchShell(directory, transport)
  try {
    const page = await app.firstWindow()
    await page.setViewportSize({width:1400,height:900})
    await expect(page.locator('.shell-connection')).toBeVisible()
    const configured = await page.evaluate(base_url => window.pliuna.request({ type: 'model.configure', configuration: {
      id: 'threads', base_url, wire_model_id: 'threads', compatibility_profile: 'chat-max-tokens', context_tokens: 48000, max_output_tokens: 1800
    }, api_key: 'isolated', confirm_memory_only: true }), server.url)
    expect(configured.ok).toBe(true)
    await page.reload()
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('多会话测试')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const input = page.locator('#message'), chat = page.locator('#pane-right .agent-state-scroll')
    const composer = page.locator('#pane-right .composer-input')
    await input.blur()
    await composer.click({position:{x:9,y:12}})
    await expect(input).toBeFocused()
    await expect(input).toHaveCSS('outline-style','none')
    await expect(composer).toHaveCSS('outline-offset','-2px')
    const create = page.getByRole('button', { name: '新建会话' })
    async function send(text: string, ordinal: number) {
      await input.fill(text)
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect(chat).toContainText(`学习回复 ${ordinal}`)
      await expect(create).toBeEnabled()
    }
    await send('解释向量', 1)
    await input.fill('草稿甲')
    await create.click()
    await expect(input).toHaveValue('')
    await expect(chat).not.toContainText('解释向量')
    await send('解释矩阵', 2)
    expect(histories).toEqual([[], []])
    await input.fill('草稿乙')
    await page.getByRole('button', {name:'会话列表'}).click()
    const list = page.locator('#pane-right').getByRole('region', {name:'会话列表'})
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(input).toBeHidden()
    await list.getByRole('button', {name:'解释向量',exact:true}).click()
    await expect(input).toHaveValue('草稿甲')
    await expect(chat).toContainText('学习回复 1')
    await expect(chat).not.toContainText('解释矩阵')
    await send('再举个例子', 3)
    expect(histories[2]).toHaveLength(2)
    await page.locator('#pane-right').screenshot({path: info.outputPath('threads.png')})
    await page.reload()
    await page.locator('#pane-left').getByText('多会话测试', {exact:true}).first().click()
    await expect(chat).toContainText('学习回复 3')
    await expect(chat).not.toContainText('解释矩阵')
    await page.getByRole('button', {name:'会话列表'}).click()
    await list.getByRole('button', {name:'解释矩阵',exact:true}).click()
    await expect(chat).toContainText('学习回复 2')
    await expect(chat).not.toContainText('解释向量')
    const toggle = page.getByRole('button', {name:'会话列表'})
    await toggle.click()
    await list.getByRole('button',{name:'重命名会话「解释矩阵」'}).click()
    await list.getByLabel('会话名称').fill('矩阵计算')
    await list.getByLabel('会话名称').press('Enter')
    await expect(list.getByRole('button',{name:'矩阵计算',exact:true})).toBeVisible()
    const search = list.getByLabel('搜索会话')
    await search.blur()
    await list.locator('.thread-search').hover({position:{x:8,y:5}})
    await expect(search).toHaveCSS('cursor','text')
    await list.locator('.thread-search').click({position:{x:18,y:18}})
    await expect(search).toBeFocused()
    await expect(search).toHaveCSS('outline-style','none')
    await search.fill('矩阵')
    await expect(list.getByRole('button',{name:'解释向量',exact:true})).toHaveCount(0)
    await list.getByLabel('搜索会话').press('Escape')
    await list.getByLabel('搜索会话').fill('未匹配的标题')
    await expect(list.getByRole('status')).toContainText('未找到会话')
    await list.getByRole('status').getByRole('button',{name:'清除搜索'}).click()
    await expect(list.locator('.thread-open').first()).toHaveAttribute('aria-current','true')
    const remove = list.getByRole('button',{name:'删除会话「解释向量」'})
    await expect(remove.locator('..')).toHaveCSS('opacity','1')
    expect(await remove.evaluate(button => {
      const rect = button.getBoundingClientRect()
      return rect.width >= 34 && rect.height >= 34 && [rect.left+3,rect.right-3].every(point =>
        button.contains(document.elementFromPoint(point,rect.top+rect.height/2)))
    })).toBe(true)
    await remove.click({position:{x:3,y:17}})
    await list.getByRole('button',{name:'取消'}).click()
    await list.getByLabel('搜索会话').hover()
    await page.locator('#pane-right').screenshot({path:info.outputPath('list.png')})
    await search.fill('向量')
    await remove.click({position:{x:31,y:17}})
    if (transport === 'web') {
      await page.evaluate(() => {
        const original = window.fetch.bind(window)
        window.fetch = (input,init) => {
          if (input === '/_pliuna/request' && typeof init?.body === 'string' && JSON.parse(init.body).type === 'host.messages.thread') {
            window.fetch = original
            return Promise.reject(new TypeError('Simulated network failure'))
          }
          return original(input,init)
        }
      })
      await list.getByRole('button',{name:'确认删除'}).click()
      await expect(list.getByRole('alert')).toContainText('请重试')
      await expect(search).toHaveValue('向量')
    }
    await list.getByRole('button',{name:'确认删除'}).click()
    await expect(remove).toHaveCount(0)
    await expect(list.locator('.thread-row')).toHaveCount(0)
    await search.press('Escape')
    await expect(list.locator('.thread-row')).toHaveCount(1)
    await page.reload()
    await page.locator('#pane-left').getByText('多会话测试', {exact:true}).first().click()
    await expect(chat).toContainText('学习回复 2')
    await toggle.click()
    await expect(list.locator('.thread-row')).toHaveCount(1)
    await list.getByRole('button',{name:'删除会话「矩阵计算」'}).click()
    await list.getByRole('button',{name:'确认删除'}).click()
    await expect(list.getByRole('button',{name:'矩阵计算',exact:true})).toHaveCount(0)
    await page.getByRole('button',{name:'返回对话'}).click()
    await expect(chat.locator('.agent-ready')).toBeVisible()
    await send('全新问题',4)
    expect(histories[3]).toEqual([])
  } finally {
    await app.close()
    await server.close()
    await rm(directory, {recursive:true,force:true})
  }
})

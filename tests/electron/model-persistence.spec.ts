import { chooseModel, openSettings, closeSettings, addChannel, addModel } from '../helpers/settings-ui'
import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { modelServer, synthetic, textStream } from '../helpers/model-server'
const electronPath: string = createRequire(import.meta.url)('electron')

test('A remembered connection works without testing after restart and removing its credential persists', async () => {
  const server = await modelServer(({ body }, res) => {
    if (synthetic(body, res)) return
    const request = body.messages.findLast((m: { role: string }) => m.role === 'user').content
    expect(request).toBe('仅回复 RESTORED_CONNECTION_OK')
    textStream(res, 'RESTORED_CONNECTION_OK')
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-file-desktop-'))
  const profile = join(directory, '.pliuna')
  const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: profile } })
  let app = await launch()
  const sentinel = 'synthetic-file-desktop-key'
  try {
    let page = await app.firstWindow()
    await openSettings(page, '模型服务')
    await expect.poll(() => page.evaluate(() => window.pliuna.request({ type: 'model.list' }))).toMatchObject({ ok: true, data: { storage: { available: true, backend: 'plain-file' } } })
    await addChannel(page,{name:'Remembered',url:server.url,key:sentinel,remember:true})
    await addModel(page,{name:'Remembered main',model:'saved-wire',context:1000000,output:1024})
    const mainId=await page.evaluate(async()=>{const r:any=await window.pliuna.request({type:'model.list'});return r.data.models[0].id as string})
    expect(await readFile(join(profile, 'settings.json'), 'utf8')).not.toContain(sentinel)
    expect(await readFile(join(profile, 'auth.json'), 'utf8')).toContain(sentinel)
    const beforeRestart = server.exchanges.length
    await app.close(); app = await launch(); page = await app.firstWindow()
    await openSettings(page, '模型服务')
    await expect(page.locator('.model-connection-state')).toHaveText('未测试')
    await expect(page.locator('.channel-credentials')).toContainText('已记住连接')
    expect(server.exchanges).toHaveLength(beforeRestart)
    await page.getByRole('button',{name:'渠道设置',exact:true}).click()
    await expect(page.getByLabel('服务 Base URL')).toHaveValue(server.url)
    await expect(page.getByLabel('API Key',{exact:true})).toHaveValue('')
    await page.getByRole('button',{name:'关闭',exact:true}).click()
    await closeSettings(page)
    await page.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await page.getByLabel('任务名称').fill('记住连接重启测试')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await chooseModel(page, mainId)
    await page.getByLabel('想从哪里开始？').fill('仅回复 RESTORED_CONNECTION_OK')
    await page.getByRole('button', { name: /发送消息/ }).click()
    await expect(page.getByText('RESTORED_CONNECTION_OK', { exact: true })).toBeVisible()
    expect(server.exchanges.at(-1)!.authorization).toBe('Bearer ' + sentinel)
    const replayCount = server.exchanges.length
    await app.close(); app = await launch(); page = await app.firstWindow()
    await page.getByRole('button', { name: /记住连接重启测试/ }).click()
    await expect(page.getByText('RESTORED_CONNECTION_OK', { exact: true })).toHaveCount(1)
    expect(server.exchanges).toHaveLength(replayCount)
    await openSettings(page, '存储与恢复')
    const cacheRequests = server.exchanges.length
    const settingsBeforeClear = await readFile(join(profile, 'settings.json'), 'utf8')
    const authBeforeClear = await readFile(join(profile, 'auth.json'), 'utf8')
    await page.getByRole('button', { name: '清理缓存（保留数据与凭据）', exact: true }).click()
    await expect(page.getByRole('status').filter({hasText:'缓存已清理'})).toBeVisible()
    expect(await readFile(join(profile, 'settings.json'), 'utf8')).toBe(settingsBeforeClear)
    expect(await readFile(join(profile, 'auth.json'), 'utf8')).toBe(authBeforeClear)
    expect(server.exchanges).toHaveLength(cacheRequests)
    await openSettings(page)
    await page.getByRole('button',{name:'编辑模型 Remembered main',exact:true}).click()
    await page.getByLabel('输出上限（留空由服务决定）').fill('2048')
    await page.getByRole('button',{name:'保存模型',exact:true}).click()
    await expect(page.getByRole('dialog',{name:'编辑模型',exact:true})).toHaveCount(0)
    await expect(page.locator('.model-connection-state')).toHaveText('未测试')
    await page.getByRole('button',{name:'渠道设置',exact:true}).click()
    page.once('dialog',d=>d.accept())
    await page.getByRole('button',{name:'删除渠道凭据',exact:true}).click()
    await expect(page.getByRole('dialog',{name:'渠道设置',exact:true})).toHaveCount(0)
    await expect(page.locator('.channel-credentials')).toContainText('缺少凭据')
    await app.close();app=await launch();page=await app.firstWindow()
    await openSettings(page)
    await expect(page.locator('.channel-credentials')).toContainText('缺少凭据')
    await expect(page.getByRole('button',{name:'测试连接',exact:true})).toBeDisabled()
    await expect(page.getByLabel('本次模型').locator('option')).toHaveText(['尚无可用模型'])
    await page.getByRole('button',{name:'编辑模型 Remembered main',exact:true}).click()
    await expect(page.getByLabel('输出上限（留空由服务决定）')).toHaveValue('2048')
    const scan = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) await scan(path)
        else if (entry.isFile()) expect((await readFile(path)).includes(Buffer.from(sentinel)), entry.name).toBe(false)
      }
    }
    await app.close()
    await scan(directory)
  } finally { await app.close().catch(() => {}); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

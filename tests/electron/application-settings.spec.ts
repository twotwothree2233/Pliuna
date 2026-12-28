import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { modelServer, textStream, toolStream } from '../helpers/model-server'
import { openSettings } from '../helpers/settings-ui'
const executablePath: string = createRequire(import.meta.url)('electron')
test('application settings groups channels, preserves workspace and restores shared credentials', async()=>{
 test.setTimeout(90000)
 const root=await mkdtemp(join(tmpdir(),'pliuna-app-settings-'))
 const server=await modelServer(({body,url},res)=>{
   if(url==='/v1/models'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({data:[{id:'wire-main',context_length:128000,max_output_tokens:8192},{id:'wire-compact',context_length:64000,max_output_tokens:4096}]}));return}
   if(body.stream===false){res.writeHead(200,{'content-type':'application/json'});res.end('{"choices":[{"message":{"role":"assistant","content":"OK"}}]}');return}
   if(body.tools) return toolStream(res,'list',{kind:'capability'})
   const last=body.messages.at(-1)
   if(last.role==='tool') return textStream(res,JSON.parse(last.content).code)
   if(body.response_format) return textStream(res,JSON.stringify({result:body.response_format.json_schema.schema.properties.result.enum[0]}))
   textStream(res,'PLIUNA_OK')
 })
 const launch=()=>electron.launch({executablePath,args:['.'],env:{...process.env,ELECTRON_RUN_AS_NODE:'',ELECTRON_RENDERER_URL:'',PLIUNA_TEST_DATA:root}})
 let app=await launch()
 try{
 let page=await app.firstWindow();const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message))
 await expect(page.locator('.shell-grid')).toBeVisible()
 await expect(page.getByRole('complementary',{name:'Agent 面板'})).toBeHidden();await expect(page.getByRole('button',{name:'布局',exact:true})).toHaveCount(0)
 for (const query of ['技能', 'Skill']) {
   await page.keyboard.press('ControlOrMeta+,')
   const dialog = page.getByRole('dialog', { name: '应用设置' })
   const search = dialog.getByRole('searchbox', { name: '搜索设置' })
   await search.fill(query)
   await search.press('Enter')
   await expect(dialog.getByRole('heading', { name: '技能', exact: true })).toBeVisible()
   await expect(dialog.getByText(/还没有自定义技能/)).toBeVisible()
   await dialog.getByRole('button', { name: '内置技能' }).click()
   await dialog.getByRole('button', { name: '查看技能 /socratic' }).click()
   await expect(dialog.getByLabel('技能指令')).not.toBeEditable()
   await expect(dialog.getByRole('button', { name: '删除' })).toHaveCount(0)
   await dialog.getByRole('button', { name: '返回', exact: true }).click()
   await expect(dialog.locator('[data-skill-focus="builtin:socratic"]')).toBeFocused()
   await page.keyboard.press('Escape')
   await expect(page.locator('.settings-scrim')).toHaveCount(0)
 }
 await page.getByRole('button',{name:'新建学习任务',exact:true}).click();await page.getByLabel('任务名称').fill('设置回归任务');await page.getByRole('button',{name:'创建任务',exact:true}).click()
 await expect(page.getByRole('complementary',{name:'Agent 面板'})).toBeVisible()
 await page.locator('#message').fill('打开设置后仍保留的草稿')
 await openSettings(page, '外观')
 const settings=page.getByRole('dialog',{name:'应用设置',exact:true});await expect(settings.getByRole('heading',{name:'外观',exact:true})).toBeVisible();await page.getByRole('button',{name:'AI 模型',exact:true}).click()
 await page.getByRole('button',{name:'＋ 添加渠道',exact:true}).click();await page.getByLabel('渠道名称').fill('共享测试渠道');await page.getByLabel('服务 Base URL').fill(server.url);await page.getByLabel('API Key',{exact:true}).fill('shared-test-key');await page.getByRole('checkbox',{name:/记住渠道连接/}).check();await page.getByRole('button',{name:'保存渠道',exact:true}).click()
 await expect(page.getByRole('region',{name:'共享测试渠道',exact:true})).toContainText('共享测试渠道');await expect(page.getByRole('region',{name:'共享测试渠道',exact:true})).toContainText('此渠道还没有模型。')
 const count=server.exchanges.length;expect(count).toBe(0)
 await page.getByRole('button',{name:'发现模型',exact:true}).click();const discovery=page.getByRole('dialog',{name:'服务可用模型',exact:true});await expect(discovery).toContainText('wire-main');expect(server.exchanges.at(-1)?.authorization).toBe('Bearer shared-test-key')
 await discovery.getByRole('button',{name:'添加此模型',exact:true}).first().click();const model=page.getByRole('dialog',{name:'添加模型',exact:true});await expect(model.getByLabel('上下文长度')).toHaveValue('128000');await expect(model.locator('input[type=password],input[type=url]')).toHaveCount(0);await model.getByLabel('模型名称').fill('主推理模型');await model.getByRole('button',{name:'保存模型',exact:true}).click();await expect(page.locator('.channel-model')).toHaveCount(1)
 await expect(page.locator('.model-modal')).toHaveCount(0)
 await page.getByRole('button',{name:'＋ 添加模型',exact:true}).click();await model.getByLabel('模型名称').fill('整理模型');await model.getByLabel('模型 ID').fill('wire-compact');await model.getByLabel('上下文长度').fill('64000');await model.getByLabel('最大输出长度').fill('4096');await model.getByRole('button',{name:'保存模型',exact:true}).click();await expect(page.locator('.channel-model')).toHaveCount(2)
 const main=page.locator('.channel-model').filter({has:page.getByText('主推理模型',{exact:true})});await main.getByRole('button',{name:'测试连接',exact:true}).click();await expect(main.locator('.model-connection-state')).toHaveText('已连通')
 await expect(page.getByLabel('本次模型').locator('option:checked')).toHaveText('共享测试渠道 / 主推理模型')
 await expect(page.getByLabel('本次模型')).toContainText('共享测试渠道 / 整理模型')
 expect((await page.getByLabel('本次模型').boundingBox())!.y).toBeLessThan((await page.getByRole('region',{name:'共享测试渠道',exact:true}).boundingBox())!.y)
 const channel=page.getByRole('region',{name:'共享测试渠道',exact:true});await channel.getByRole('button',{name:'渠道设置',exact:true}).click();await expect(page.getByLabel('API Key',{exact:true})).toHaveValue('');await page.getByRole('button',{name:'保存渠道',exact:true}).click();await expect(main.locator('.model-current-tag')).toHaveText('当前主模型')
 const settingsFile=JSON.parse(await readFile(join(root,'settings.json'),'utf8')),auth=JSON.parse(await readFile(join(root,'auth.json'),'utf8'));expect(settingsFile.version).toBe(4);expect(settingsFile.channels).toHaveLength(1);expect(settingsFile.connections).toHaveLength(2);expect(Object.keys(auth.credentials)).toHaveLength(1)
 await settings.getByRole('button',{name:'外观',exact:true}).click()
 const modes=settings.getByRole('group',{name:'模式',exact:true}).getByRole('button')
 await expect(modes).toHaveCount(3)
 await modes.filter({hasText:'深色'}).click()
 await settings.getByRole('button',{name:'青绿',exact:true}).click()
 await expect(page.locator('body')).toHaveAttribute('data-theme','dark')
 const colors=settings.getByRole('group',{name:'强调色',exact:true}).getByRole('button')
 await colors.first().hover()
 await expect(page.locator('body')).toHaveAttribute('data-accent','indigo')
 await settings.getByRole('heading',{name:'外观'}).hover()
 await expect(page.locator('body')).toHaveAttribute('data-accent','teal')
 await expect(colors).toHaveCount(4)
 for(const color of await colors.all()){await color.click();await expect(color).toHaveAttribute('aria-pressed','true')}
 await settings.getByRole('button',{name:'靛蓝',exact:true}).click()
 await page.screenshot({path:test.info().outputPath('pliuna-settings-real-appearance.png')})
 await settings.getByRole('button',{name:'数据与隐私',exact:true}).click()
 await page.getByRole('button',{name:'存储与恢复',exact:true}).click();await expect(page.getByRole('heading',{name:'一致性恢复点',exact:true})).toBeVisible();await expect(settings.getByRole('button',{name:/^返回工作台/})).toBeEnabled();await page.getByRole('button',{name:'创建一致性恢复点',exact:true}).click();await expect(page.getByRole('status').filter({hasText:'维护状态：'})).toContainText('有效点')
 await settings.getByRole('button',{name:'AI 模型',exact:true}).click()
 await settings.getByRole('button',{name:'详细',exact:true}).click()
 await expect(settings.getByRole('button',{name:'详细',exact:true})).toHaveAttribute('aria-pressed','true')
 await expect(settings.getByRole('radiogroup',{name:'审批方式'})).toBeVisible()
 await expect(settings.getByRole('radio',{name:'手动',exact:true})).toBeChecked()
 await expect(settings.locator('.settings-subpages')).toHaveCount(0)
 const navigation = settings.getByRole('navigation',{name:'设置分类'})
 await navigation.getByRole('button',{name:'插件',exact:true}).click();await expect(settings.getByText('暂无插件',{exact:true})).toBeVisible()
 await settings.getByRole('searchbox').fill('审批方式')
 await navigation.getByRole('button',{name:'AI 模型',exact:true}).click()
 await page.keyboard.press('Escape');await expect(settings).toHaveCount(0);await expect(page.locator('#message')).toHaveValue('打开设置后仍保留的草稿');await expect(page.getByLabel('本次模型')).toHaveCount(0)
 await page.locator('#toggle-left').click();await page.locator('#toggle-right').click();await expect(page.locator('.sidebar-directory')).toBeHidden();await expect(page.locator('#pane-right')).toBeHidden();await openSettings(page);await expect(settings.getByRole('heading',{name:'审批方式',exact:true})).toBeVisible();await page.keyboard.press('Escape');await expect(page.locator('.sidebar-directory')).toBeHidden();await expect(page.locator('#pane-right')).toBeHidden();await page.locator('#toggle-right').click();await expect(page.locator('#message')).toHaveValue('打开设置后仍保留的草稿')
 await page.keyboard.press('ControlOrMeta+,');await expect(settings).toBeVisible();await page.getByRole('button',{name:'AI 模型',exact:true}).click();await page.screenshot({path:test.info().outputPath('pliuna-settings-real-models.png')})
 for(const width of [760,390]) {
   await app.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows()[0]!.setContentSize(width,850),width)
   for(const name of ['通用','外观','AI 模型','技能','插件','学习','数据与隐私','归档','存储与恢复','关于']) {
     await settings.getByRole('button',{name,exact:true}).click()
     expect(await page.locator('.settings-content').evaluate(element=>element.scrollWidth<=element.clientWidth+1),name).toBe(true)
     await page.screenshot({path:test.info().outputPath(`settings-${width}-${name}.png`)})
   }
 }
 await page.getByRole('button',{name:'AI 模型',exact:true}).click();await page.screenshot({path:test.info().outputPath('pliuna-settings-real-mobile.png')});expect(errors).toEqual([])
 const beforeRestart=server.exchanges.length;await app.close();app=await launch();page=await app.firstWindow();await openSettings(page);await expect(page.getByRole('region',{name:'共享测试渠道',exact:true})).toContainText('共享测试渠道');await expect(page.locator('.channel-model')).toHaveCount(2);expect(server.exchanges).toHaveLength(beforeRestart)
 }finally{await app.close();await server.close();await rm(root,{recursive:true,force:true})}
})

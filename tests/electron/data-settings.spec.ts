import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { modelServer, synthetic, textStream } from '../helpers/model-server'
import type { HostRequest } from '../../src/shared/types'

const executablePath:string=createRequire(import.meta.url)('electron')
for (const transport of ['desktop','web']) test(`data settings on ${transport}`,async({},info)=>{
  const directory=await mkdtemp(join(tmpdir(),'pliuna-settings-'))
  const answer='用于历史清理的独立回答。'
  const server=await modelServer(({body},response)=>{ if (!synthetic(body,response)) textStream(response,answer) })
  const app=await electron.launch({executablePath,args:['.'],env:{...process.env,ELECTRON_RUN_AS_NODE:'',ELECTRON_RENDERER_URL:'',PLIUNA_TEST_DATA:directory,PLIUNA_WEB:transport==='web'?'1':'',PLIUNA_WEB_PORT:'0'}})
  try {
    const page=await app.firstWindow(), errors:string[]=[]
    page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(6000)
    const call=async <Result,>(request:HostRequest)=>page.evaluate(async input=>{
      const result=await window.pliuna.request(input)
      if (!result.ok) throw Error(result.error.code)
      return result.data
    },request) as Promise<Result>
    const button=(name:string)=>page.getByRole('button',{name,exact:true})
    const open=async()=>{await page.keyboard.press('Control+,');await button('数据与隐私').click()}
    await expect(page.locator('.shell-connection')).toHaveAttribute('title',/v\d+\./)
    await button('创建第一个任务').click()
    await page.getByLabel('任务名称').fill('备份验证')
    await button('创建任务').click()
    await expect(page.getByRole('heading',{name:'还没有讲义'})).toBeVisible()
    await open()
    await expect(page.getByLabel('存储占用')).toContainText('磁盘可用')
    await expect(page.getByLabel('存储占用')).toContainText('对话与事件')
    await page.screenshot({path:info.outputPath('privacy.png')})
    await page.setViewportSize({width:390,height:800})
    expect(await page.locator('.settings-content').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true)
    await page.screenshot({path:info.outputPath('compact.png')})
    await page.setViewportSize({width:1320,height:820})
    let failRefresh = false, confirmations = 0
    if (transport === 'web') {
      const failures = new Set(['preview', 'confirm'])
      await page.route('**/_pliuna/request', async route => {
        const input = route.request().postDataJSON()
        if (failRefresh && input.type === 'host.tasks.page') {
          return route.fulfill({ json: { ok: false, error: { code: 'BUSY', message: 'refresh unavailable' } } })
        }
        if (input.type !== 'host.messages.clear') return route.continue()
        if (input.action === 'confirm') confirmations++
        if (failures.delete(input.action)) {
          return route.fulfill({ json: { ok: false, error: { code: 'UNKNOWN_RESULT', requestDispatch: 'unknown', message: 'lost reply' } } })
        }
        if (input.action !== 'confirm') return route.continue()
        const response = await route.fetch()
        failRefresh = true
        await route.fulfill({ response })
      })
      await button('预览清理').click()
      await expect(page.locator('.data-result')).toContainText('UNKNOWN_RESULT')
      await expect(button('已核对原结果，解除暂停')).toHaveCount(0)
      await expect(button('预览清理')).toBeEnabled()
    }
    await button('预览清理').click()
    await expect(button('确认清空对话')).toBeDisabled()
    await button('取消清理').click()
    if (transport==='desktop') {
      const path=join(directory,'test.zip')
      await app.evaluate(({app,dialog},filePath)=>{
        dialog.showSaveDialog=async()=>{
          await new Promise<void>(resolve=>(app as NodeJS.EventEmitter).once('test-export-ready',resolve))
          return {canceled:false,filePath}
        }
        dialog.showOpenDialog=async()=>({canceled:false,filePaths:[filePath]})
      },path)
      await page.emulateMedia({reducedMotion:'reduce'})
      await button('导出 ZIP').click()
      try {
        await expect(button('导出 ZIP')).toBeDisabled()
        await expect(page.locator('.data-controls')).toHaveAttribute('aria-busy','true')
        await expect(page.locator('.data-result')).toHaveText('正在等待数据操作结果…')
        await expect(page.locator('.data-result')).not.toContainText('%')
        await expect(page.locator('.data-result button')).toHaveCount(0)
      } finally {
        await app.evaluate(({app})=>app.emit('test-export-ready'))
      }
      await expect(page.getByText(/备份已导出/)).toBeVisible()
      await expect(page.locator('.pl-toast [role=status]')).toHaveText('数据操作已完成')
      await expect(page.locator('.pl-toast button').first()).toBeHidden()
      expect((await readFile(path)).toString('ascii',0,2)).toBe('PK')
      await call({type:'task.create',title:'导出后新增'})
      expect(await call({type:'host.tasks'})).toHaveLength(2)
      const archiveCalls = await app.evaluateHandle(({ ipcMain }) => {
        const handlers = (ipcMain as any)._invokeHandlers
        const request = handlers.get('pliuna:request')
        const counts = { restores: 0, failRefresh: true }
        handlers.set('pliuna:request', async (event: unknown, input: { type: string; action?: string }) => {
          if (input.type === 'model.list' && counts.restores && counts.failRefresh) {
            return { ok: false, error: { code: 'BUSY', message: 'model list unavailable' } }
          }
          const result = await request(event, input)
          if (input.type === 'host.workspace.archive' && input.action === 'restore' && result.ok) counts.restores++
          return result
        })
        return counts
      })
      await button('选择 ZIP 并恢复').click()
      await expect(page.locator('.data-result[role=alert]')).toContainText('恢复已完成，但刷新失败')
      await expect(page.locator('.data-result')).toContainText('已恢复备份')
      await expect(page.locator('.pl-toast [role=alert]')).toHaveCount(0)
      await button('重试刷新').click()
      await expect(page.locator('.data-result[role=alert]')).toContainText('model list unavailable')
      await archiveCalls.evaluate(counts => { counts.failRefresh = false })
      await button('重试刷新').click()
      await expect(page.locator('.data-result[role=status]')).toContainText('已恢复备份')
      await expect(button('重试刷新')).toHaveCount(0)
      expect((await archiveCalls.jsonValue()).restores).toBe(1)
      expect(await call({type:'host.tasks'})).toHaveLength(1)
    } else {
      await expect(button('导出 ZIP')).toBeDisabled()
      await expect(call({type:'host.application',action:'reveal_data'})).rejects.toThrow('FORBIDDEN')
      await expect(call({type:'host.workspace.archive',action:'inspect'})).rejects.toThrow('FORBIDDEN')
    }
    await button('关于').click();await button('检查更新').click()
    await expect(page.getByText(/未配置发布源/)).toBeVisible()
    await page.screenshot({path:info.outputPath('about.png')})
    await page.keyboard.press('Escape')
    await call({type:'model.configure',configuration:{id:'settings',base_url:server.url,wire_model_id:'test',compatibility_profile:'chat-max-tokens',context_tokens:48000,max_output_tokens:1800},api_key:'isolated',confirm_memory_only:true})
    await page.reload()
    await expect(page.locator('.shell-connection')).toHaveAttribute('title',/v\d+\./)
    const [{id:task_id}]=await call<[{id:string}]>({type:'host.tasks'})
    await page.locator('.sidebar').getByText('备份验证',{exact:true}).first().click()
    const {runtime_epoch,workspace_generation}=await call<{runtime_epoch:string;workspace_generation:string}>({type:'host.capabilities'})
    await call({type:'request.submit',task_id,expected_epoch:runtime_epoch,request_key:crypto.randomUUID(),model_config_id:'settings',text:'短问题',resource_ids:[],import_ids:[],learning_workspace:{delivery:'sidebar'}})
    await expect(page.locator('.agent')).toContainText(answer)
    await page.evaluate(()=>{
      Object.defineProperty(window,'SpeechSynthesisUtterance',{value:class { constructor(public text:string){} }})
      Object.defineProperty(window,'speechSynthesis',{value:{
        getVoices:()=>[{localService:true,lang:'zh-CN'}],
        speak:(speech:SpeechSynthesisUtterance)=>{document.body.dataset.spoken=speech.text},
        cancel:()=>{delete document.body.dataset.spoken}
      }})
      Object.defineProperty(window,'Notification',{value:class {
        static permission='default'
        static async requestPermission(){return 'denied'}
        onclick?:()=>void
        constructor(title:string, options:NotificationOptions){
          const target=document.body.dataset
          target.notice=options.body
          target.count=String(Number(target.count??0)+1)
          window.addEventListener('click-notice',()=>this.onclick?.(),{once:true})
        }
        close(){}
      }})
    })
    await button('朗读').click()
    await expect(page.locator('body')).toHaveAttribute('data-spoken',answer)
    await page.screenshot({path:info.outputPath('speech.png')})
    await button('停止朗读').click()
    await expect(page.locator('body')).not.toHaveAttribute('data-spoken',answer)
    await call({type:'host.learning.card',action:'create',task_id,front:'通知测试',back:'答案',workspace_generation,expected_epoch:runtime_epoch,operation_key:crypto.randomUUID()})
    await page.keyboard.press('Control+,');await page.locator('.settings-navigation').getByText('学习',{exact:true}).click()
    await page.getByLabel('复习提醒',{exact:true}).check()
    await expect(page.getByLabel('复习提醒时间')).toHaveValue('21:00')
    await page.getByLabel('复习提醒时间').fill('00:00')
    await button('保存学习偏好').click()
    await expect(page.getByText(/请在系统或浏览器设置中允许通知/)).toBeVisible()
    expect(await call({type:'host.learning.preferences',action:'get'})).toMatchObject({reminder_time:null})
    await page.evaluate(()=>{Object.defineProperty(Notification,'permission',{value:'granted'})})
    await button('保存学习偏好').click()
    await expect(page.locator('body')).toHaveAttribute('data-notice',/新卡 1 张/)
    await button('保存学习偏好').click()
    await expect(page.getByText('学习偏好已保存')).toBeVisible()
    await expect(page.getByLabel('自动生成卡片').locator('..')).toHaveCSS('display','flex')
    await page.screenshot({path:info.outputPath('reminder.png')})
    await page.setViewportSize({width:320,height:780})
    await page.getByLabel('复习提醒时间').scrollIntoViewIfNeeded()
    expect(await page.locator('.settings-content').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true)
    await page.screenshot({path:info.outputPath('study-compact.png')})
    await page.setViewportSize({width:1320,height:820})
    await page.keyboard.press('Escape')
    await page.evaluate(()=>window.dispatchEvent(new Event('click-notice')))
    await expect(page.getByRole('region',{name:'闪卡'}).locator('.flash-face')).toBeEnabled()
    await page.getByRole('navigation', { name: '主导航' }).getByText('学习',{exact:true}).click()
    await open();await button('预览清理').click();await button('确认清空对话').click()
    if (transport === 'web') {
      await expect(button('已核对原结果，解除暂停')).toBeVisible()
      await expect(button('预览清理')).toBeDisabled()
      await button('前往存储与恢复').click()
      await expect(page.getByRole('heading', { name: '应用缓存' })).toBeVisible()
      await button('数据与隐私').click()
      await expect(page.locator('.data-result[role=alert]')).toContainText('UNKNOWN_RESULT')
      await expect(button('预览清理')).toBeDisabled()
      await page.keyboard.press('Escape')
      await expect(page.locator('.application-settings')).toHaveCount(0)
      await open()
      await expect(page.locator('.data-result[role=alert]')).toContainText('UNKNOWN_RESULT')
      await expect(button('预览清理')).toBeDisabled()
      await button('已核对原结果，解除暂停').click()
      await button('预览清理').click()
      await button('确认清空对话').click()
      await expect(page.locator('.data-result')).toContainText('已清理独立对话')
      await expect(page.locator('.data-result')).toContainText('刷新失败')
      await expect(button('已核对原结果，解除暂停')).toHaveCount(0)
      await expect(page.locator('.pl-toast [role=status]')).toHaveText('数据操作已完成')
      failRefresh = false
      await button('重试刷新').click()
      await expect(page.locator('.data-result[role=status]')).toContainText('已清理独立对话')
      await expect(button('重试刷新')).toHaveCount(0)
      expect(confirmations).toBe(2)
    }
    await expect(page.getByText(/已清理独立对话/)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('.agent')).not.toContainText(answer)
    await expect(page.locator('body')).toHaveAttribute('data-count','1')
    expect(await call({type:'host.tasks'})).toHaveLength(1)
    expect(errors).toEqual([])
  } finally { await app.close();await server.close();await rm(directory,{recursive:true,force:true}) }
})

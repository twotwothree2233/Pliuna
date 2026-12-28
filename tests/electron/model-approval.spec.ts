import { openTaskRecords } from '../helpers/workspace-ui'
import { chooseModel, closeSettings, addChannel, addModel } from '../helpers/settings-ui'
import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { frame, modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { demoProposal, enableDesktopDemoPlugin } from '../helpers/desktop-plugin'
const electronPath: string = createRequire(import.meta.url)('electron')

test('desktop uses an untested model with manual approval and memory-only credentials', async () => {
  let correctedInvalidValue = false, capability = ''
  const terminal = '本机合成模型完成，无真实服务调用。'
  const server = await modelServer(({ body, url }, res) => {
    if (url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"wire-model"}]}'); return }
    if (synthetic(body, res)) return
    const last = body.messages.at(-1)
    if (last.content === 'Reply with exactly PLIUNA_OK.') return textStream(res, 'PLIUNA_OK')
    if (body.tools?.[0]?.function.description === 'Synthetic capability check') return toolStream(res, 'list', { kind: 'capability' }, '', 'check-list')
    if (last.tool_call_id === 'check-list') return textStream(res, JSON.parse(last.content).code)
    if (body.response_format) return textStream(res, JSON.stringify({ result: body.response_format.json_schema.schema.properties.result.enum[0] }))
    if (last.role !== 'tool') return toolStream(res, 'list_plugins', {}, '', 'approval-list')
    const result = JSON.parse(last.content)
    if (last.tool_call_id === 'approval-list') {
      capability = result.data.find((item: { description: string }) => item.description.startsWith('Propose')).id
      return toolStream(res, 'invoke_plugin', { capability, arguments: { operation: 'create_data', text: 123 } }, '', 'invalid-value')
    }
    if (last.tool_call_id === 'invalid-value') {
      expect(result.status).toBe('failed')
      expect(result.fields.some((field: { path: string }) => field.path.endsWith('/text'))).toBe(true)
      correctedInvalidValue = true
      return toolStream(res, 'invoke_plugin', { capability, arguments: { operation: 'create_data', text: 'initial' } }, '', 'demo-invoke')
    }
    return demoProposal(body, res, {}, terminal)
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-model-desktop-'))
  const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: directory } })
  let app = await launch()
  try {
    let page = await app.firstWindow()
    const errors: string[] = []; page.on('pageerror', e => errors.push(e.message))
    await addChannel(page,{name:'Desktop',url:server.url,key:'desktop-secret-sentinel'})
    expect(server.exchanges).toHaveLength(0)
    await page.getByRole('button',{name:'发现模型',exact:true}).click()
    await expect(page.getByRole('dialog',{name:'服务可用模型',exact:true})).toContainText('wire-model')
    expect(server.exchanges).toHaveLength(1)
    expect(server.exchanges[0]!.body).toBeNull()
    await page.getByRole('button',{name:'关闭',exact:true}).click()
    await addModel(page,{name:'Main',model:'wire-model',context:1000000,output:1024})
    const mainId=await page.evaluate(async()=>{const r:any=await window.pliuna.request({type:'model.list'});return r.data.models[0].id as string})
    expect(server.exchanges).toHaveLength(1)
    await expect(page.locator('.model-connection-state')).toHaveCount(0)
    await expect(page.getByLabel('本次模型')).toHaveValue(mainId)
    await closeSettings(page)
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('模型审批任务')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await chooseModel(page, mainId)
    await enableDesktopDemoPlugin(app, page)
    await page.getByLabel('想从哪里开始？').fill('创建学习进度')
    await page.getByRole('button', { name: /发送消息/ }).click()
    const conversation = () => page.getByRole('region', { name: '任务对话', exact: true })
    const pendingApproval = () => conversation().getByRole('article', { name: '学习请求', exact: true }).filter({ hasText: '创建学习进度' }).locator('.approval-card')
    const approval = pendingApproval()
    await expect(approval).toBeVisible()
    const work = conversation().locator('.agent-work:not(.agent-history)')
    await expect(work).toContainText('list_plugins')
    await expect(work).toContainText('invoke_plugin')
    await expect(work).not.toContainText('create_data')
    await work.getByRole('button').click()
    await expect(work.getByRole('list')).toHaveCount(0)
    await work.getByRole('button').click()
    await expect(work.getByRole('list')).toBeVisible()
    expect(correctedInvalidValue).toBe(true)
    await expect(approval.locator('pre,details')).toHaveCount(0)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.setViewportSize({ width: 790, height: 700 })
    const agentTab = page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '学习 Agent' })
    await expect(agentTab).toContainText('1')
    await agentTab.click()
    await expect(approval.getByRole('button', { name: '批准', exact: true })).toBeVisible()
    expect(await approval.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    await test.info().attach('Agent 审批', { body: await page.locator('#pane-right').screenshot(), contentType: 'image/png' })
    await approval.getByRole('button', { name: '批准', exact: true }).click()
    await page.setViewportSize({ width: 1200, height: 865 })
    await expect(conversation().getByText(terminal, { exact: true })).toHaveCount(1)
    await expect(work).toHaveCount(0)
    const history = conversation().getByRole('button', {name:'工作过程'})
    await expect(history).toHaveAttribute('aria-expanded', 'false')
    await history.click()
    const steps = conversation().getByRole('list', {name:'工作过程'})
    await expect(steps).toContainText('list_plugins')
    await expect(steps).toContainText('continue_plugin')
    await expect(steps).toContainText('本次执行已完成')
    await expect(steps).not.toContainText('create_data')
    expect(await steps.locator('li').count()).toBeGreaterThan(6)
    await history.click()
    await expect(steps).toHaveCount(0)
    await expect(approval).toHaveCount(0)
    await openTaskRecords(page, '任务数据')
    const records = page.getByRole('region', { name: '全部任务数据分页浏览', exact: true })
    await expect(async () => {
      await records.getByRole('button', { name: '刷新全部任务数据', exact: true }).click()
      await expect(records.locator('.record-row')).toHaveCount(1, { timeout: 500 })
    }).toPass({ timeout: 5000 })
    await records.locator('.record-row').click()
    await expect(records.locator('.record-values')).toContainText('initial')
    expect(errors).toEqual([])
    await app.close()
    const dbBytes = await readFile(join(directory, 'pliuna.sqlite'))
    expect(dbBytes.includes(Buffer.from('desktop-secret-sentinel'))).toBe(false)
    app = await launch(); page = await app.firstWindow()
    await page.getByRole('button', { name: /模型审批任务/ }).click()
    await conversation().getByRole('button', {name:'工作过程'}).click()
    await expect(conversation().getByRole('list', {name:'工作过程'})).toContainText('continue_plugin')
    await expect(page.locator('.agent-model-name:visible')).toHaveText('添加模型')
    await expect(page.locator('.agent-launch:visible')).toBeDisabled()
    await expect(pendingApproval()).toHaveCount(0)
    expect(server.exchanges.every(e => e.authorization === 'Bearer desktop-secret-sentinel')).toBe(true)
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

test('agent activity disappears as soon as the answer starts streaming', async () => {
  let reply: import('node:http').ServerResponse | undefined
  const server = await modelServer((_exchange, response) => { reply = response })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-agent-work-'))
  const app = await electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_WEB:'1', PLIUNA_WEB_PORT:'0', PLIUNA_TEST_DATA: directory } })
  try {
    const page = await app.firstWindow()
    await addChannel(page, {name:'Test', url:server.url, key:'synthetic'})
    await addModel(page, {name:'Agent', model:'fixture', context:100000})
    await closeSettings(page)
    await page.getByRole('button', {name:'创建第一个任务'}).click()
    await page.getByLabel('任务名称').fill('过程显示测试')
    await page.getByRole('button', {name:'创建任务', exact:true}).click()
    let release!: () => void
    const starting = new Promise<void>(resolve => { release = resolve })
    await page.route('**/_pliuna/request', async route => {
      if (route.request().postDataJSON().type === 'request.submit') await starting
      await route.continue()
    })
    await page.getByLabel('想从哪里开始？').fill('解释加法')
    await page.getByRole('button', {name:/发送消息/}).click()
    try {
      await expect(page.locator('.composer-transition')).toHaveText('正在启动 Agent…')
      await expect(page.getByRole('button', { name: '停止 Agent' })).toBeEnabled()
    } finally { release() }
    await expect(page.locator('.agent-work')).toContainText('思考中')
    await expect(page.locator('.agent-work')).toContainText('等待回复')
    await expect.poll(() => Boolean(reply)).toBe(true)
    reply!.writeHead(200, {'content-type':'text/event-stream'})
    reply!.write(frame({role:'assistant', content:'加法表示'}))
    await expect(page.locator('.reply-stream')).toContainText('加法表示')
    await expect(page.locator('.reply-stream')).toHaveAttribute('aria-busy', 'true')
    await expect(page.locator('.agent-heading')).toHaveAttribute('data-generating', 'true')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    expect(await page.locator('.reply-stream').evaluate(node => getComputedStyle(node, '::after').animationName)).toBe('none')
    await expect(page.locator('.agent-work')).toHaveCount(0)
    const viewport = page.locator('.agent-state-scroll')
    reply!.write(frame({content:'合并。\n' + '1 + 1 = 2\n'.repeat(60)}))
    await expect.poll(() => viewport.evaluate(node => node.scrollTop > 0 && node.scrollHeight - node.clientHeight - node.scrollTop < 2)).toBe(true)
    await viewport.evaluate(node => { node.scrollTop = 0 })
    reply!.write(frame({content:'继续举例。'}))
    await expect(page.locator('.reply-stream')).toContainText('继续举例。')
    await expect(viewport).toHaveJSProperty('scrollTop', 0)
    reply!.end(frame({}, 'stop') + 'data: [DONE]\n\n')
    await expect(page.getByRole('article', { name:'Agent 消息' })).toContainText('加法表示合并。')
    await expect(page.locator('.reply-stream[aria-busy=true]')).toHaveCount(0)
    await expect(page.locator('.agent-history button')).toHaveAttribute('aria-expanded', 'false')
    await page.locator('.agent-history button').click()
    await expect(page.locator('.agent-history')).toContainText('请求模型生成')
    await expect(page.locator('.agent-history')).toContainText('已交付结果')
  } finally { reply?.end(); await app.close(); await server.close(); await rm(directory, {recursive:true, force:true}) }
})

test('channel discovery is explicit, handles authentication and never auto-retries', async () => {
  let mode: 'ok'|'auth'|'empty'='ok'
  const server=await modelServer(({url},res)=>{expect(url).toBe('/v1/models');res.writeHead(mode==='auth'?401:200,{'content-type':'application/json'});res.end(mode==='auth'?'private-provider-error':mode==='empty'?'{"data":[]}':'{"data":[{"id":"model-a"},{"id":"model-b"}]}')})
  const directory=await mkdtemp(join(tmpdir(),'pliuna-catalogue-'))
  const app=await electron.launch({executablePath:electronPath,args:['.'],env:{...process.env,ELECTRON_RUN_AS_NODE:'',ELECTRON_RENDERER_URL:'',PLIUNA_TEST_DATA:directory}})
  try {
    const page=await app.firstWindow()
    await addChannel(page,{name:'Catalogue',url:server.url,key:'catalogue-test-key'})
    expect(server.exchanges).toHaveLength(0)
    const discover=async()=>{await page.getByRole('button',{name:'发现模型',exact:true}).click()}
    await discover()
    const choices=page.getByRole('dialog',{name:'服务可用模型',exact:true})
    await expect(choices).toContainText('model-b')
    expect(server.exchanges[0]).toMatchObject({authorization:'Bearer catalogue-test-key',body:null})
    await choices.getByRole('button',{name:'添加此模型',exact:true}).nth(1).click()
    await expect(page.getByLabel('模型 ID')).toHaveValue('model-b')
    await expect(page.getByLabel('上下文长度')).toHaveValue('')
    for(const width of [390,720,1440]){await page.setViewportSize({width,height:900});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)}
    await page.getByRole('button',{name:'关闭',exact:true}).click()
    expect(server.exchanges).toHaveLength(1)
    mode='auth';await discover()
    await expect(page.locator('.model-operation').getByRole('status')).toContainText('MODEL_AUTHENTICATION')
    await expect(choices).toHaveCount(0)
    expect(await page.locator('body').innerText()).not.toContain('private-provider-error')
    await page.waitForTimeout(650);expect(server.exchanges).toHaveLength(2)
    await page.getByRole('button',{name:'渠道设置',exact:true}).click()
    await page.getByLabel('API Key',{exact:true}).fill('new-catalogue-key')
    await page.getByRole('button',{name:'保存渠道',exact:true}).click()
    await expect(page.getByRole('dialog',{name:'渠道设置',exact:true})).toHaveCount(0)
    mode='empty';await discover();await expect(choices).toContainText('服务未返回可用模型')
    expect(server.exchanges).toHaveLength(3)
    expect(server.exchanges.at(-1)!.authorization).toBe('Bearer new-catalogue-key')
  }finally{await app.close();await server.close();await rm(directory,{recursive:true,force:true})}
})

test('desktop real-API onboarding handles authentication, explicit cancellation and retesting', async () => {
  let mode: 'auth' | 'hang' | 'ok' = 'auth'
  let tests = 0
  const server = await modelServer(({ body, url }, res) => {
    if (url === '/v1/models') { res.writeHead(404); res.end('unavailable catalogue'); return }
    tests++
    if (mode === 'auth') { res.writeHead(401); res.end('never-display-provider-secret'); return }
    if (mode === 'hang') { res.writeHead(200, { 'content-type': 'application/json' }); res.flushHeaders(); return }
    expect(body).toMatchObject({ model: 'wire-model', stream: false, max_tokens: 1024 })
    expect(body).not.toHaveProperty('tools')
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"choices":[]}')
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-onboarding-'))
  const app = await electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: directory } })
  try {
    const page = await app.firstWindow()
    await addChannel(page,{name:'Real ready',url:server.url,key:'onboarding-secret'})
    await page.getByRole('button',{name:'发现模型',exact:true}).click()
    const status = page.locator('.model-operation').getByRole('status')
    await expect(status).toContainText('MODEL_UNAVAILABLE')
    await addModel(page,{name:'Main',model:'wire-model',context:1000000,output:1024})
    const testMain = page.getByRole('button', { name: '测试连接', exact: true })
    await testMain.click();
    await expect(status).toContainText('MODEL_AUTHENTICATION')
    expect(tests).toBe(1)
    await expect(page.locator('.model-connection-state')).toHaveText('连接失败')
    expect(await page.locator('body').innerText()).not.toContain('never-display-provider-secret')
    await expect(page.locator('.channel-model')).toContainText('Main')
    await expect(page.getByLabel('本次模型').locator('option:checked')).toHaveText('Real ready / Main')
    mode = 'hang'
    await testMain.click();
    await expect.poll(() => tests).toBe(2)
    await page.getByRole('button', { name: '取消当前连接或测试' }).click()
    await expect(status).toContainText('MODEL_CANCELLED')
    await expect(testMain).toBeEnabled()
    await expect(page.locator('.model-connection-state')).toHaveText('连接失败')
    mode = 'ok'
    await testMain.click();
    await expect(status).toContainText('连接成功')
    expect(tests).toBe(3)
    await expect(page.getByLabel('本次模型').locator('option:checked')).toHaveText('Real ready / Main')
    for (const width of [390, 720, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    }
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

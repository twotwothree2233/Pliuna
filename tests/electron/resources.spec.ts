import { openWorkspaceTab, openTaskRecords } from '../helpers/workspace-ui'
import { closeSettings, configureModel, openSettings, testRole } from '../helpers/settings-ui'
import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { enableDesktopDemoPlugin, serveMutation, submitDesktopMutation, type FixtureMutation } from '../helpers/desktop-plugin'
import { desktopPagePublication, staticPageBundle } from '../helpers/desktop-page-publication'
const electronPath: string = createRequire(import.meta.url)('electron')

test('material list opens current page resources and hides retired page resources after restart', async () => {
  const workspace = await desktopPagePublication('页面资源来源', {
    current: [{ slot: 'lesson', bundle: staticPageBundle('<h1 id="lesson">Current page resource</h1>') }],
    retired: [{ slot: 'lesson', bundle: staticPageBundle('<h1 id="lesson">Retired page resource</h1>') }],
  })
  const { root, task_id, call } = workspace
  const materials = () => workspace.page.getByRole('region', { name: '全局资料库' })
  const openMaterials = async () => {
    await openWorkspaceTab(workspace.page, '材料')
    await materials().getByRole('button', { name: '当前任务', exact: true }).click()
  }
  try {
    await workspace.submit('current')
    const current = (await workspace.snapshot()).views[0]!.id
    await workspace.submit('retired')
    const retired = (await workspace.snapshot()).views.find(view => view.id !== current)!.id
    await openMaterials()
    await expect(materials().getByRole('group', { name: 'managed-v1 bundle', exact: true })).toHaveCount(2)
    const retiredResource = await workspace.app.evaluate((_electron, { root, task_id, retired }) => {
      const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3')
      const db = new Database(root + '/pliuna.sqlite')
      try {
        const row = db.prepare(`SELECT h.bundle_resource_id, r.run_id FROM view_history h
          JOIN harness_delivery_receipts r ON r.business_ref=h.id WHERE h.task_id=? AND h.view_id=?`).get(task_id, retired)
        db.prepare('UPDATE harness_runs SET variant_version=1 WHERE id=?').run(row.run_id)
        return row.bundle_resource_id as string
      } finally { db.close() }
    }, { root, task_id, retired })
    await workspace.restart()

    expect((await workspace.snapshot()).views.map(view => view.id)).toEqual([current])
    await openMaterials()
    const rows = materials().getByRole('group', { name: 'managed-v1 bundle', exact: true })
    await expect(rows).toHaveCount(1)
    await rows.getByRole('button', { name: /managed-v1 bundle/ }).click()
    await expect(workspace.page.getByRole('dialog', { name: '资料详情' })).toContainText('Current page resource')
    await workspace.page.keyboard.press('Escape')
    await expect(rows).toContainText('仅当前任务')
    await materials().getByRole('button', { name: '全部资料', exact: true }).click()
    await expect(rows).toHaveCount(0)
    await expect(call({ type: 'task.query', task_id, query: { type: 'read', input: {
      target: { kind: 'resource', id: retiredResource },
    } } })).rejects.toThrow('NOT_FOUND')
  } finally { await workspace.clean() }
})

test('immutable resources: HTTP Agent, desktop continuation/reference/approval, restart and corruption', async () => {
  test.setTimeout(60000)
  const text = '<script>globalThis.RESOURCE_EXECUTED=true</script>\n' + '资料中文😀\\"\n'.repeat(1500) + '资源全文末尾'
  let textId = '', jsonId = '', dataId = '', materialId = ''
  const schema: Extract<FixtureMutation, { type: 'task_data.create' }>['data']['schema'] = { type: 'object', properties: { stage: { type: 'string' } }, required: ['stage'], additionalProperties: false }
  const reference = (id: string) => [{ name: '材料', target: { kind: 'resource' as const, id } }]
  const mutations = new Map<string, FixtureMutation>()
  const server = await modelServer(({ body }, res) => {
    if (synthetic(body, res)) return
    const request = body.messages.findLast((m: { role: string }) => m.role === 'user').content
    if (request !== '读取资源目录') return serveMutation(body, res, mutations.get(request)!)
    const last = body.messages.at(-1)
    if (last.role !== 'tool') return toolStream(res, 'list_request_materials', {}, '', 'resource-directory')
    if (last.tool_call_id === 'resource-directory') {
      const items = JSON.parse(last.content).data.items
      expect(items.map((item: { id: string }) => item.id)).toEqual([materialId])
      return toolStream(res, 'read_request_material', { material_key: items[0].material_key }, '', 'read-imported-resource')
    }
    expect(last.tool_call_id).toBe('read-imported-resource')
    expect(JSON.parse(last.content).data.text).toBe('经用户导入的正文')
    return textStream(res, '资源与引用已保存并读回。')
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-resource-desktop-'))
  const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: directory } })
  let app = await launch()
  const errors: string[] = []
  async function send(page: Page, request: string) {
    await page.getByLabel('想从哪里开始？').fill(request)
    await page.getByRole('button', { name: /发送消息/ }).click()
  }
  async function fullText(page: Page) {
    const library = page.getByRole('region', { name: '全局资料库' })
    await library.getByRole('button', { name: '当前任务', exact: true }).click()
    await library.getByRole('button', { name: /长文本材料/ }).click()
    const region = page.getByRole('dialog', { name: '资料详情' })
    await region.getByRole('button', { name: '来源与记录', exact: true }).click()
    await region.getByText('只读原记录', { exact: true }).click()
    const original = region.locator('.record-raw pre')
    const next = region.getByRole('button', { name: '继续读取原记录', exact: true })
    await expect(next).toBeVisible()
    for (let i = 0; i < 30 && await next.count(); i++) {
      const length = (await original.textContent())!.length
      await next.click()
      await expect.poll(async () => (await original.textContent())!.length).toBeGreaterThan(length)
    }
    await expect(next).toHaveCount(0)
    expect(JSON.parse((await original.textContent())!).content.text).toBe(text)
    expect(await page.evaluate(() => (globalThis as any).RESOURCE_EXECUTED)).toBeUndefined()
    await page.keyboard.press('Escape')
  }
  try {
    let page = await app.firstWindow(); page.on('pageerror', e => errors.push(e.message))
    await configureModel(page, { id: 'resource-main', url: server.url, key: 'isolated-resource-key', model: 'resource-model', context: 1000000, output: 4096 })
    await openSettings(page)
    await testRole(page, '主模型')
    await closeSettings(page)
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('资源闭环验收')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await enableDesktopDemoPlugin(app, page)
    const tasks = await page.evaluate(() => window.pliuna.request({ type: 'host.tasks' }))
    if (!tasks.ok) throw Error(tasks.error.code)
    const task_id = (tasks.data as { id: string }[])[0]!.id
    const mutate = async (text: string, mutation: FixtureMutation, decision?: '批准' | '拒绝') => {
      mutations.set(text, mutation)
      return submitDesktopMutation(page, task_id, text, decision)
    }
    const textAction = await mutate('保存长文本材料', { type: 'resource.create', display_name: '长文本材料', content: { type: 'text', text } })
    expect(textAction.result).toBe('success'); textId = textAction.result_data.data!.id!
    const jsonAction = await mutate('保存 JSON 材料', { type: 'resource.create', display_name: 'JSON材料', content: { type: 'json', value: { title: '来源JSON', values: [1, true, null] } } })
    expect(jsonAction.result).toBe('success'); jsonId = jsonAction.result_data.data!.id!
    const dataAction = await mutate('保存资源引用', { type: 'task_data.create', data: { schema, value: { stage: 'initial' }, references: reference(textId) } })
    expect(dataAction.result).toBe('success'); dataId = dataAction.result_data.data!.id!
    const importedFile = join(directory, 'agent-source.txt')
    await writeFile(importedFile, '经用户导入的正文')
    await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, importedFile)
    await openWorkspaceTab(page, '材料')
    await page.getByRole('button', { name: '选择文件导入', exact: true }).click()
    await expect(page.getByRole('group', { name: 'agent-source.txt', exact: true })).toBeVisible()
    await expect.poll(async () => {
      const result = await page.evaluate(task_id => window.pliuna.request({ type: 'material.list', task_id }), task_id)
      if (!result.ok) throw Error(result.error.code)
      materialId = (result.data as { items: { resource?: { id: string } }[] }).items[0]?.resource?.id ?? ''
      return materialId
    }).not.toBe('')
    await send(page, '读取资源目录')
    await expect(page.getByText('资源与引用已保存并读回。', { exact: true })).toBeVisible()
    await openWorkspaceTab(page, '材料')
    await fullText(page)
    await page.getByRole('region', { name: '全局资料库' }).getByRole('button', { name: /JSON材料/ }).click()
    const resources = page.getByRole('dialog', { name: '资料详情' })
    await resources.getByRole('button', { name: '来源与记录', exact: true }).click()
    await resources.getByText('只读原记录', { exact: true }).click()
    await expect(resources.locator('.record-raw pre')).toContainText('来源JSON')
    expect(JSON.parse((await resources.locator('.record-raw pre').textContent())!).content.value).toEqual({ title: '来源JSON', values: [1, true, null] })
    await page.keyboard.press('Escape')
    await openTaskRecords(page, '任务数据')
    const data = page.getByRole('region', { name: '全部任务数据分页浏览' })
    await data.getByRole('button', { name: '刷新全部任务数据', exact: true }).click()
    await data.getByRole('button', { name: new RegExp(dataId) }).click()
    await data.getByRole('button', { name: '查看引用资源：材料', exact: true }).click()
    await expect(data.getByRole('region', { name: '引用资源分页浏览' }).locator('pre')).toContainText('RESOURCE_EXECUTED')
    await data.getByRole('button', { name: '刷新全部任务数据', exact: true }).click()
    await expect(data.getByRole('region', { name: '引用资源分页浏览' })).toHaveCount(0)
    for (const decision of ['拒绝', '批准'] as const) {
      const action = await mutate('替换引用' + decision, { type: 'task_data.replace', id: dataId, expected_revision: 1, value: { stage: 'updated' }, references: reference(jsonId) }, decision)
      expect(action.result).toBe(decision === '批准' ? 'success' : 'not_executed')
      await openTaskRecords(page, '任务数据')
      await data.getByRole('button', { name: '刷新全部任务数据', exact: true }).click()
      await data.getByRole('button', { name: new RegExp(dataId) }).click()
      await expect(data.locator('pre')).toContainText('"references"')
      expect(JSON.parse((await data.locator('pre').textContent())!).references[0].target.id).toBe(decision === '批准' ? jsonId : textId)
    }
    const requests = server.exchanges.length
    await app.close(); app = await launch(); page = await app.firstWindow(); page.on('pageerror', e => errors.push(e.message))
    await page.getByRole('button', { name: /资源闭环验收/ }).click()
    await openWorkspaceTab(page, '材料'); await fullText(page)
    await openTaskRecords(page, '任务数据')
    const restored = page.getByRole('region', { name: '全部任务数据分页浏览' })
    await restored.getByRole('button', { name: '刷新全部任务数据', exact: true }).click()
    await restored.getByRole('button', { name: new RegExp(dataId) }).click()
    await restored.getByRole('button', { name: '查看引用资源：材料', exact: true }).click()
    await expect(restored.getByRole('region', { name: '引用资源分页浏览' }).locator('pre')).toContainText('来源JSON')
    await writeFile(join(directory, 'resources', jsonId), 'corrupt')
    await restored.getByRole('region', { name: '引用资源分页浏览' }).getByRole('button', { name: '重新查询原记录', exact: true }).click()
    await expect(restored.getByRole('alert')).toContainText('RESOURCE_CORRUPT')
    await expect(restored.getByRole('region', { name: '引用资源分页浏览' }).locator('pre')).toHaveText('')
    expect(server.exchanges.length).toBe(requests)
    expect(errors).toEqual([])
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

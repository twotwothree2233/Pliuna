import { openTaskRecords } from '../helpers/workspace-ui'
import { closeSettings, configureModel, openSettings, testRole } from '../helpers/settings-ui'
import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { modelServer, synthetic } from '../helpers/model-server'
import { enableDesktopDemoPlugin, serveMutation, submitDesktopMutation, type FixtureMutation } from '../helpers/desktop-plugin'
import type { Bundle } from '../../src/shared/contracts.generated'
const electronPath: string = createRequire(import.meta.url)('electron')
const schema: Extract<FixtureMutation, { type: 'task_data.create' }>['data']['schema'] = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }
const bundle: Bundle = { profile: 'managed-v1', html: '<label for="a">证据作答</label><textarea id="a"></textarea><button id="s">提交依据答案</button>', css: '', state: { schema, initial: { text: '' }, compatibility_version: 'e1' }, forms: [{ id: 'f', fields: ['/text'] }], behaviors: [{ type: 'input', element_id: 'a', field: '/text', control: 'textarea' }, { type: 'submit', element_id: 's', form_id: 'f' }], references: [], export: [] }
test('immutable evidence: real desktop publication, answer, source removal, continuation and restart', async () => {
  test.setTimeout(90000)
  const original = '<script>globalThis.EVIDENCE_EXECUTED=true</script>' + '原始中文😀\\\"\n'.repeat(2000) + '冻结全文末尾'
  let dataId = '', resourceId = '', taskId = '', surfaceId = ''
  const mutations = new Map<string, FixtureMutation>()
  const server = await modelServer(({ body }, res) => {
    if (synthetic(body, res)) return
    const request = body.messages.findLast((m: { role: string }) => m.role === 'user').content
    return serveMutation(body, res, mutations.get(request)!)
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-evidence-desktop-'))
  const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: directory } })
  let app = await launch()
  const errors: string[] = []
  async function full(region: ReturnType<Page['getByRole']>) {
    await expect(region.locator('pre').first()).not.toHaveText('')
    const next = region.getByRole('button', { name: '继续读取全文', exact: true })
    for (let n = 0; n < 40 && await next.count(); n++) {
      const length = (await region.locator('pre').first().textContent())!.length
      await next.click(); await expect.poll(async () => (await region.locator('pre').first().textContent())!.length).toBeGreaterThan(length)
    }
    await expect(region.getByText('全文读取完成', { exact: true }).first()).toBeVisible()
    return JSON.parse((await region.locator('pre').first().textContent())!)
  }
  try {
    let page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message))
    await configureModel(page, { id: 'evidence-main', url: server.url, key: 'isolated-key', model: 'evidence-model', context: 1000000, output: 4096 })
    await openSettings(page)
    await testRole(page, '主模型')
    await closeSettings(page)
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('不可变证据验收'); await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const snapshot: any = await page.evaluate(async () => {
      const tasks: any = await window.pliuna.request({ type: 'host.tasks' })
      const snapshot: any = await window.pliuna.request({ type: 'task.snapshot', task_id: tasks.data[0].id }); return snapshot.data
    })
    taskId = snapshot.task.id; surfaceId = snapshot.surface.id
    await enableDesktopDemoPlugin(app, page)
    const send = async (text: string, mutation: FixtureMutation, decision?: '批准') => {
      mutations.set(text, mutation)
      const result = await submitDesktopMutation(page, taskId, text, decision)
      expect(result.result, JSON.stringify(result)).toBe('success')
      return result.result_data.data
    }
    resourceId = (await send('保存参考材料', { type: 'resource.create', display_name: '原始参考材料', content: { type: 'text', text: '原材料正文' } }))!.id!
    dataId = (await send('保存证据来源', { type: 'task_data.create', data: { schema, value: { text: original }, references: [{ name: '资料', target: { kind: 'resource', id: resourceId } }] } }))!.id!
    await send('发布冻结依据', { type: 'surface.update', surface_id: surfaceId, expected_revision: 1,
      snapshot_sources: [{ kind: 'task_data', id: dataId, expected_revision: 1 }], operations: [{ type: 'view.create', client_ref: 'evidence', slot_id: 'main', bundle: { type: 'inline', bundle } }] })
    await page.getByRole('tab', { name: '内容', exact: true }).click()
    await page.getByLabel('证据作答').fill('原版作答'); await expect(page.locator('.managed').getByRole('status')).toHaveText('已保存')
    await page.getByRole('button', { name: '提交依据答案', exact: true }).click(); await expect(page.locator('.managed').getByRole('status')).toContainText('提交成功')
    await send('更新源', { type: 'task_data.replace', id: dataId, expected_revision: 1, value: { text: '当前新版，不得替代旧依据' }, references: [] }, '批准')
    await send('移除源', { type: 'task_data.remove', id: dataId, expected_revision: 2 }, '批准')
    await openTaskRecords(page, '执行记录')
    await page.locator('.execution-category > summary').filter({ hasText: /^界面历史依据$/ }).click()
    const history = page.getByRole('region', { name: '界面历史依据分页浏览' })
    await history.getByRole('button', { name: '刷新界面历史依据', exact: true }).click(); await history.locator('.object-list button').first().click()
    const saved = await full(history); expect(saved.evidence.sources[0].value.text).toBe(original)
    await history.getByRole('button', { name: /查看引用资源/ }).click()
    await expect(history.getByRole('region', { name: '引用资源分页浏览' }).locator('pre')).toContainText('原材料正文')
    expect(await page.evaluate(() => (globalThis as any).EVIDENCE_EXECUTED)).toBeUndefined()
    const requests = server.exchanges.length
    await app.close(); app = await launch(); page = await app.firstWindow(); page.on('pageerror', error => errors.push(error.message))
    await page.getByRole('button', { name: /不可变证据验收/ }).click(); await openTaskRecords(page, '作答记录')
    const answers = page.getByRole('region', { name: '全部作答分页浏览' })
    await answers.getByRole('button', { name: '刷新全部作答', exact: true }).click(); await answers.locator('.object-list button').first().click()
    const answer = await full(answers); expect(answer.value).toEqual({ text: '原版作答' }); expect(answer.view_history.id).toBe(saved.id)
    expect(answer.view_history.evidence.sources[0].value.text).toBe(original)
    const data: any = await page.evaluate(async task_id => window.pliuna.request({ type: 'task.query', task_id, query: { type: 'list', input: { kind: 'task_data' } } }), taskId)
    expect(data.data.items).toEqual([])
    await writeFile(join(directory, 'resources', resourceId), 'damaged')
    await answers.getByRole('button', { name: '重新查询原记录', exact: true }).click(); await expect(answers.locator('pre').first()).not.toHaveText('')
    const damaged = await full(answers)
    expect(damaged.view_history.evidence.sources[0].value.text).toBe(original)
    expect(damaged.view_history.resource_status).toContainEqual({ id: resourceId, integrity: 'unavailable', reason: 'RESOURCE_CORRUPT' })
    expect(server.exchanges.length).toBe(requests); expect(errors).toEqual([])
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

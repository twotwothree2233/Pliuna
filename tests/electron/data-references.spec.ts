import { openTaskRecords } from '../helpers/workspace-ui'
import { closeSettings, configureModel, openSettings, testRole } from '../helpers/settings-ui'
import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { modelServer, synthetic } from '../helpers/model-server'
import { enableDesktopDemoPlugin, serveMutation, submitDesktopMutation, type FixtureMutation } from '../helpers/desktop-plugin'
import type { Snapshot } from '../../src/shared/types'
const electronPath: string = createRequire(import.meta.url)('electron')

test('versioned data references: stale navigation, blocked removal, unlink/deny/approve and restart', async () => {
  test.setTimeout(60000)
  let target = '', source = '', removalAction = ''
  const schema = { type: 'string' } as const
  const mutations = new Map<string, FixtureMutation>()
  const server = await modelServer(({ body }, res) => {
    if (synthetic(body, res)) return
    const request = body.messages.findLast((m: { role: string }) => m.role === 'user').content
    return serveMutation(body, res, mutations.get(request)!)
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-reference-desktop-'))
  const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: directory } })
  let app = await launch()
  try {
    let page = await app.firstWindow(); const errors: string[] = []; page.on('pageerror', e => errors.push(e.message))
    await configureModel(page, { id: 'references-main', url: server.url, key: 'isolated-reference-sentinel', model: 'references-model', context: 1000000, output: 1024 })
    await openSettings(page)
    await testRole(page, '主模型')
    await closeSettings(page)
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('版本引用与安全移除')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await enableDesktopDemoPlugin(app, page)
    const task_id = await page.evaluate(async () => {
      const result = await window.pliuna.request({ type: 'host.tasks' })
      if (!result.ok) throw Error(result.error.code)
      return (result.data as Pick<Snapshot['task'], 'id'>[])[0]!.id
    })
    async function send(text: string, mutation: FixtureMutation, decision?: '批准' | '拒绝') {
      mutations.set(text, mutation)
      return submitDesktopMutation(page, task_id, text, decision)
    }
    const created = await send('创建目标', { type: 'task_data.create', data: { schema, value: '目标初始值', references: [] } })
    expect(created.result).toBe('success'); target = created.result_data.data!.id!
    const linkedAction = await send('创建版本引用', { type: 'task_data.create', data: { schema, value: '引用方', references: [{ name: '依据', target: { kind: 'task_data', id: target, expected_revision: 1 } }] } })
    expect(linkedAction.result).toBe('success'); source = linkedAction.result_data.data!.id!
    const removal = { type: 'task_data.remove', id: target, expected_revision: 2 } as const
    await openTaskRecords(page, '任务数据')
    const data = page.getByRole('region', { name: '全部任务数据分页浏览' })
    const openSource = async () => { await data.getByRole('button', { name: '刷新全部任务数据', exact: true }).click(); await data.getByRole('button', { name: new RegExp(source) }).click(); await data.getByRole('button', { name: '查看引用数据：依据 · 绑定 r1', exact: true }).click() }
    await openSource()
    let linked = data.getByRole('region', { name: '引用数据分页浏览' })
    await expect(linked.locator('pre')).toContainText('目标初始值')
    await expect(linked).toContainText('引用绑定版本 r1')
    expect((await send('更新目标', { type: 'task_data.replace', id: target, expected_revision: 1, value: '目标新值', references: [] }, '批准')).result).toBe('success')
    await openTaskRecords(page, '任务数据')
    await openSource()
    await expect(linked.getByRole('alert')).toContainText('READ_VERSION_CHANGED')
    await expect(linked.getByRole('alert')).toContainText('current revision 2')
    await expect(linked.locator('pre')).toHaveText('')
    await linked.getByRole('button', { name: '查看当前版本（不更新引用）', exact: true }).click()
    await expect(linked.locator('pre')).toContainText('目标新值')
    expect(JSON.parse((await data.locator(':scope > .record-rows > article > .record-raw > pre').textContent())!).references[0].target.expected_revision).toBe(1)
    expect((await send('尝试受保护移除', removal)).result_data.code).toBe('OBJECT_REFERENCED')
    await expect(page.getByRole('button', { name: '批准', exact: true })).toHaveCount(0)
    expect((await send('解除引用', { type: 'task_data.replace', id: source, expected_revision: 1, value: '已解除', references: [] }, '批准')).result).toBe('success')
    expect((await send('拒绝移除', removal, '拒绝')).result).toBe('not_executed')
    await openTaskRecords(page, '任务数据')
    await data.getByRole('button', { name: '刷新全部任务数据', exact: true }).click()
    await data.getByRole('button', { name: new RegExp(target) }).click()
    await expect(data.locator('pre')).toContainText('目标新值')
    const removed = await send('批准移除', removal, '批准')
    expect(removed.result).toBe('success'); removalAction = removed.id
    await openTaskRecords(page, '任务数据')
    await data.getByRole('button', { name: '刷新全部任务数据', exact: true }).click()
    await expect(data.getByRole('button', { name: new RegExp(target) })).toHaveCount(0)
    await expect(data.getByRole('status')).toContainText('已加载到底 · 已遍历 1 条，当前显示 1 条')
    const requests = server.exchanges.length
    await app.close(); app = await launch(); page = await app.firstWindow(); page.on('pageerror', e => errors.push(e.message))
    await page.getByRole('button', { name: /版本引用与安全移除/ }).click()
    await openTaskRecords(page, '执行记录')
    await page.locator('.execution-category > summary').filter({ hasText: /^原动作$/ }).click()
    const actions = page.getByRole('region', { name: '原动作分页浏览' })
    await actions.getByRole('button', { name: '刷新原动作', exact: true }).click()
    await actions.getByRole('button', { name: new RegExp(removalAction) }).click()
    await expect(actions.locator('pre')).toContainText('"removed": true')
    await actions.getByRole('button', { name: '重新查询原记录', exact: true }).click()
    await expect(actions.locator('pre')).toContainText('"removed_revision": 2')
    await openTaskRecords(page, '任务数据')
    const restored = page.getByRole('region', { name: '全部任务数据分页浏览' })
    await restored.getByRole('button', { name: '刷新全部任务数据', exact: true }).click()
    await expect(restored.getByRole('button', { name: new RegExp(target) })).toHaveCount(0)
    expect(server.exchanges.length).toBe(requests); expect(errors).toEqual([])
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

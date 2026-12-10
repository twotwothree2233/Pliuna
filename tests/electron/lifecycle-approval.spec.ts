import { expectLatestLearningRun, openPublishedContent, test } from '../helpers/desktop-learning-model'
import { openTaskRecords } from '../helpers/workspace-ui'
import { chooseModel, openSettings, configureModel, testRole, closeSettings } from '../helpers/settings-ui'
import { _electron as electron, expect, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { modelServer, synthetic, textStream } from '../helpers/model-server'
import { readFileSync } from 'node:fs'
import { demoProposal, enableDesktopDemoPlugin } from '../helpers/desktop-plugin'
const approvalPrompt = readFileSync('src/runtime/model/prompts/approval-v0.1.txt', 'utf8')
const electronPath: string = createRequire(import.meta.url)('electron')

test('approval settings switch modes and let users choose the approval model', async () => {
  const server = await modelServer(({ body }, res) => { if (!synthetic(body, res)) textStream(res, 'Unexpected model input') })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-approval-settings-'))
  const app = await electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory } })
  try {
    const page = await app.firstWindow()
    const current = () => page.evaluate(async () => {
      const response = await window.pliuna.request({ type: 'model.list' })
      if (!response.ok) throw Error(response.error.code)
      return (response.data as { approval: { mode: string; model_id: string } }).approval
    })
    const manual = page.getByRole('radio', { name: '手动', exact: true })
    const automatic = page.getByRole('radio', { name: '自动', exact: true })
    const model = page.getByLabel('审批模型', { exact: true })
    const consent = page.getByRole('button', { name: '同意并保存', exact: true })
    await openSettings(page, '权限与审批')
    await expect(manual).toBeChecked()
    await expect(model).toBeHidden()
    await manual.press('ArrowRight')
    await expect(automatic).toBeChecked()
    await expect(model).toBeDisabled()
    await expect(consent).toBeDisabled()
    await closeSettings(page)

    for (const id of ['review-a', 'review-b']) {
      await configureModel(page, { id, model: id, url: server.url, key: 'test-key', context: 64000 })
    }
    await openSettings(page, '权限与审批')
    await automatic.check()
    await model.selectOption('review-b')
    expect(await current()).toEqual({ mode: 'manual', model_id: '' })
    await consent.click()
    await expect(consent).toBeHidden()
    expect(await current()).toEqual({ mode: 'assisted', model_id: 'review-b' })
    await page.setViewportSize({ width: 390, height: 650 })
    await model.selectOption('review-a')
    await expect(consent).toBeEnabled()
    expect(await page.locator('.settings-content').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await consent.click()
    await expect(consent).toBeHidden()
    expect(await current()).toEqual({ mode: 'assisted', model_id: 'review-a' })

    await openSettings(page, '模型服务')
    await page.getByRole('button', { name: '渠道设置', exact: true }).click()
    const channel = page.getByRole('dialog', { name: '渠道设置', exact: true })
    await channel.getByLabel('API Key', { exact: true }).fill('rotated-test-key')
    await channel.getByRole('button', { name: '保存渠道', exact: true }).click()
    await expect(channel).toHaveCount(0)
    await openSettings(page, '权限与审批')
    await expect(automatic).toBeChecked()
    await expect(model).toHaveValue('review-a')
    await expect(page.getByText('当前模型需要重新验证')).toBeVisible()
    const retest = page.getByRole('button', { name: '同意并重新验证', exact: true })
    await retest.click()
    await expect(retest).toBeHidden()
    expect(await current()).toEqual({ mode: 'assisted', model_id: 'review-a' })
    expect(server.exchanges.at(-1)!.authorization).toBe('Bearer rotated-test-key')

    await manual.check()
    await expect(model).toBeHidden()
    expect(await current()).toEqual({ mode: 'assisted', model_id: 'review-a' })
    const save = page.getByRole('button', { name: '保存', exact: true })
    await save.click()
    await expect(save).toBeHidden()
    expect(await current()).toEqual({ mode: 'manual', model_id: '' })
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

test('cancelling a pending approval model test keeps the saved mode and unlocks settings', async () => {
  const server = await modelServer(({ body }, res) => {
    if (!body.messages?.[0]?.content?.startsWith('Synthetic approval') && !synthetic(body, res)) textStream(res, 'Unexpected model input')
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-cancel-approval-test-'))
  const app = await electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory } })
  try {
    const page = await app.firstWindow()
    await configureModel(page, { id: 'waiting-review', model: 'waiting-review', url: server.url, key: 'test-key', context: 64000 })
    await openSettings(page, '权限与审批')
    const automatic = page.getByRole('radio', { name: '自动', exact: true })
    const model = page.getByLabel('审批模型', { exact: true })
    await automatic.check()
    await model.selectOption('waiting-review')
    await page.getByRole('button', { name: '同意并保存', exact: true }).click()
    await expect.poll(() => server.exchanges.some(({ body }) => body.messages?.[0]?.content?.startsWith('Synthetic approval'))).toBe(true)
    await expect(model).toBeDisabled()
    const cancel = page.getByRole('button', { name: '取消审批模型测试', exact: true })
    await cancel.click()
    await expect(cancel).toBeHidden()
    await expect(model).toBeEnabled()
    expect(await page.evaluate(() => window.pliuna.request({ type: 'model.list' }))).toMatchObject({ ok: true, data: { approval: { mode: 'manual', model_id: '' } } })
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

async function configure(page: Page, url: string, approval = false) {
  await configureModel(page, { id:'lifecycle-main',url,key:'lifecycle-test-sentinel',model:'wire-model',context:1000000,output:2048 })
  await openSettings(page)
  await testRole(page,'主模型')
  if (approval) {
    await testRole(page,'审批模型')
    await openSettings(page,'权限与审批')
    await page.getByRole('radio', { name: '自动', exact: true }).check()
    await page.getByLabel('审批模型', { exact: true }).selectOption('lifecycle-main')
    await page.getByRole('button', { name: '同意并保存', exact: true }).click()
    await expect(page.getByRole('status', { name: '' }).filter({ hasText: /^已保存$/ })).toBeVisible()
  }
  await closeSettings(page)
}
async function createTask(page: Page, title: string, first = true) {
  await page.getByRole('button', { name: first ? '创建第一个任务' : '＋ 新建任务', exact: true }).click()
  await page.getByLabel('任务名称').fill(title)
  await page.getByRole('button', { name: '创建任务', exact: true }).click()
}
async function send(page: Page, text: string, model = 'lifecycle-main') {
  await chooseModel(page, model)
  await page.getByLabel('想从哪里开始？').fill(text)
  await page.getByRole('button', { name: /发送消息/ }).click()
}

for (const decision of ['approve', 'deny', 'escalate', 'invalid'] as const) test('desktop independent assisted approval: ' + decision, async () => {
  let assessments = 0
  const privateHistory = 'PRIVATE_MAIN_HISTORY_SENTINEL', terminal = '插件审批已结算。'
  const server = await modelServer(({ body }, res) => {
    if (synthetic(body, res)) return
    if (!body.tools) {
      assessments++
      expect(body.messages).toHaveLength(decision === 'invalid' && assessments === 2 ? 3 : 2)
      expect(body.messages[0].content).toBe(approvalPrompt)
      const context = JSON.parse(body.messages[1].content)
      expect(context.action).toMatchObject({ arguments: { operation: 'create_data', text: 'updated' } })
      expect(JSON.stringify(body.messages)).not.toContain(privateHistory)
      textStream(res, decision === 'invalid' ? 'not valid approval JSON' : JSON.stringify({ decision, reason: 'local synthetic assessment only' })); return
    }
    const request = body.messages.findLast((message: { role: string }) => message.role === 'user').content
    if (request === privateHistory) return textStream(res, '先前对话已记录。')
    demoProposal(body, res, { operation: 'create_data', text: 'updated' }, terminal)
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-assisted-desktop-'))
  const app = await electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: directory } })
  try {
    const page = await app.firstWindow(), errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await configure(page, server.url, true)
    await createTask(page, '辅助审批测试')
    await enableDesktopDemoPlugin(app, page)
    await send(page, privateHistory)
    await expect(page.getByText('先前对话已记录。', { exact: true })).toBeVisible()
    await send(page, '执行插件以提出更新')
    if (decision === 'escalate') {
      const approval = page.locator('#pane-right .approval-card')
      await expect(approval.getByRole('button', { name: '批准', exact: true })).toBeVisible()
      await expect(approval).not.toContainText(privateHistory)
      await approval.getByRole('button', { name: '批准', exact: true }).click()
    }
    await expect(page.getByText(terminal, { exact: true })).toBeVisible()
    await expectLatestLearningRun(page, 'completed')
    const wroteData = decision === 'approve' || decision === 'escalate'
    await openTaskRecords(page, '任务数据')
    const data = page.getByRole('region', { name: '全部任务数据分页浏览', exact: true })
    await expect(async () => {
      await data.getByRole('button', { name: '刷新全部任务数据' }).click()
      await expect(data.locator('.record-row')).toHaveCount(wroteData ? 1 : 0, { timeout: 500 })
    }).toPass({ timeout: 5_000 })
    if (wroteData) {
      await data.locator('.record-row').click()
      await expect(data.locator('.record-values')).toContainText('updated')
    }
    await openTaskRecords(page, '执行记录')
    await page.locator('.execution-category > summary').filter({ hasText: /^原审批$/ }).click()
    const approvals = page.getByRole('region', { name: '原审批分页浏览' })
    if (decision === 'invalid') {
      await expect(page.locator('#pane-right .approval-card')).toHaveCount(0)
      await approvals.locator('.record-row').last().click()
      await expect(approvals.locator('pre')).toContainText('APPROVAL_EVALUATION_FORMAT_FAILED')
      await expect(approvals.locator('pre')).not.toContainText('correction_error')
    } else await expect(approvals).toContainText(decision === 'deny' ? '已拒绝' : '已批准')
    expect(assessments).toBe(decision === 'invalid' ? 2 : 1)
    expect(errors).toEqual([])
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

test('task switching, occupied configuration, stop/save/submit, restart and explicit data-only resume', async ({ reflectionModel }) => {
  test.setTimeout(60_000)
  let held = false
  const server = await modelServer(({ body }, res) => {
    if (synthetic(body, res)) return
    held = true // Leave the live model call open until the user stops the task.
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-stop-desktop-'))
  const launch = () => electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: directory } })
  let app = await launch()
  try {
    let page = await app.firstWindow()
    await configure(page, server.url)
    await createTask(page, '停止恢复测试')
    await reflectionModel(page)
    await page.getByLabel('想从哪里开始？').fill('发布托管练习')
    await page.getByRole('button', { name: /发送消息/ }).click()
    await openPublishedContent(page)
    await expect(page.getByLabel('你的想法')).toBeVisible()
    await expectLatestLearningRun(page, 'completed')
    await createTask(page, '独立任务', false)
    await page.getByRole('button', { name: /停止恢复测试/ }).click()
    await send(page, '暂时留在运行中')
    await expect.poll(() => held).toBe(true)
    await expectLatestLearningRun(page, 'running')
    await page.getByRole('button', { name: /独立任务/ }).click()
    await expect(page.locator('.agent-ready')).toContainText('还没有学习请求')
    await page.getByRole('button', { name: /停止恢复测试/ }).click()
    await expectLatestLearningRun(page, 'running')
    const occupied = await page.evaluate(async () => window.pliuna.request({ type: 'model.list' }))
    expect(occupied).toMatchObject({ ok: true, data: { models: expect.arrayContaining([expect.objectContaining({ id: 'lifecycle-main', occupied: true })]) } })
    await openSettings(page, '模型服务')
    const channel = page.locator('.model-channel').filter({ has: page.locator('.channel-model').filter({ hasText: '使用中' }) })
    await expect(channel.getByRole('button', { name: '渠道设置', exact: true })).toBeDisabled()
    const locked = await page.evaluate(async () => window.pliuna.request({ type: 'model.credential.delete', model_id: 'lifecycle-main', confirm: true }))
    expect(locked).toMatchObject({ ok: false, error: { code: 'CONFIGURATION_BUSY' } })
    await closeSettings(page)
    await page.getByLabel('任务管理', { exact: true }).click()
    await page.getByRole('button', { name: '停止任务', exact: true }).click()
    await expect(page.getByRole('button', { name: '恢复任务', exact: true })).toBeVisible()
    await expect(page.getByLabel('想从哪里开始？')).toBeDisabled()
    const stoppedRequests = server.exchanges.length
    await page.getByRole('tab', { name: '内容', exact: true }).click()
    await page.getByLabel('你的想法').fill('停止后仍可保存的答案')
    await expect(page.getByRole('status').filter({ hasText: /^已保存$/ })).toBeVisible()
    await page.getByRole('button', { name: '提交答案', exact: true }).click()
    await expect(page.locator('.managed').getByRole('alert')).toContainText('REQUEST_TASK_INACTIVE')
    await openTaskRecords(page, '作答记录')
    await expect(page.getByText('第 1 次提交', { exact: false })).toHaveCount(0)
    expect(server.exchanges).toHaveLength(stoppedRequests)
    await app.close(); app = await launch(); page = await app.firstWindow()
    await page.getByRole('button', { name: /停止恢复测试/ }).click()
    await page.getByRole('tab', { name: '内容', exact: true }).click()
    await expect(page.getByLabel('你的想法')).toHaveValue('停止后仍可保存的答案')
    await page.getByLabel('任务管理', { exact: true }).click()
    await page.getByRole('button', { name: '恢复任务', exact: true }).click()
    await expect(page.getByRole('button', { name: '停止任务', exact: true })).toBeVisible()
    await expect(page.getByLabel('想从哪里开始？')).toBeEnabled()
    await expect(page.getByRole('button', { name: /发送消息/ })).toBeDisabled()
    expect(server.exchanges).toHaveLength(stoppedRequests)
    await page.getByRole('button', { name: '提交答案', exact: true }).click()
    await expect(page.locator('.managed').getByRole('status')).toContainText('提交成功')
    await openTaskRecords(page, '作答记录')
    await expect(page.getByText('第 1 次提交', { exact: false })).toBeVisible()
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

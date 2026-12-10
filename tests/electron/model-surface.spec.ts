import { openTaskRecords } from '../helpers/workspace-ui'
import { chooseModel, configureModel } from '../helpers/settings-ui'
import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { openPublishedContent } from '../helpers/desktop-learning-model'
const electronPath: string = createRequire(import.meta.url)('electron')

test('HTTP model publishes an interactive page and receives the exact submitted answer', async ({}, info) => {
  const server = await modelServer(({ body, url }, res) => {
    if (url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[{"id":"wire-model"}]}'); return }
    if (synthetic(body, res)) return
    const last = body.messages.at(-1)
    if (last.role === 'tool') {
      expect(JSON.parse(last.content).status).toBe('ok')
      return textStream(res, last.tool_call_id === 'official-feedback' ? '' : '本机合成服务已发布练习表单。')
    }
    if (body.messages.some((message: { content?: string }) => message.content?.includes('"submitted_answer"'))) {
      expect(JSON.stringify(body.messages)).toContain('事务全部成功或全部回滚。')
      return toolStream(res, 'deliver_learning_reply', { delivery: 'practice_feedback', text: '正式作答已读取，原子性解释正确。' }, '', 'official-feedback')
    }
    return toolStream(res, 'publish_learning_pages', { pages: [{ slot: 'exercise', bundle: {
      profile: 'managed-v1', html: '<section><h2>事务练习</h2><p>提交答案前可以修改草稿。</p><label for="response">什么是原子性？</label><textarea id="response" rows="4"></textarea><button id="submit" type="button">提交练习</button></section>',
      css: 'section { display: grid; gap: 12px; } textarea { width: 100%; }',
      state: { schema: { type: 'object', properties: { response: { type: 'string', minLength: 1, maxLength: 2000 } }, required: ['response'], additionalProperties: false }, initial: { response: '' }, compatibility_version: 'http-exercise-v1' },
      forms: [{ id: 'exercise', fields: ['/response'] }], behaviors: [{ type: 'input', element_id: 'response', field: '/response', control: 'textarea' }, { type: 'submit', element_id: 'submit', form_id: 'exercise' }], references: [], export: []
    } }] }, '', 'exercise-page')
  })
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-model-surface-'))
  const app = await electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: directory } })
  try {
    const page = await app.firstWindow(), errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    await configureModel(page, { id: 'surface-main', url: server.url, key: 'local-surface-sentinel', model: 'wire-model', context: 1000000, output: 4096 })
    await chooseModel(page, 'surface-main')
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('HTTP 表单闭环')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await page.getByLabel('想从哪里开始？').fill('创建一道事务练习')
    await page.getByRole('button', { name: /发送消息/ }).click()
    await openPublishedContent(page)
    await expect(page.getByRole('heading', { name: '事务练习', exact: true })).toBeVisible()
    await expect(page.getByText('本机合成服务已发布练习表单。', { exact: true })).toBeVisible()
    await page.getByLabel('什么是原子性？', { exact: true }).fill('事务全部成功或全部回滚。')
    await expect(page.getByRole('status').filter({ hasText: /^已保存$/ })).toBeVisible()
    await page.getByRole('button', { name: '提交练习', exact: true }).click()
    await openTaskRecords(page, '作答记录')
    await page.getByText('第 1 次提交').click()
    await expect(page.locator('.history .record-values')).toContainText('事务全部成功或全部回滚。')
    page.once('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: '基于已保存作答继续', exact: true }).click()
    await page.getByRole('tab', { name: '执行流程', exact: true }).click()
    const feedback = page.getByRole('region', { name: '执行流程', exact: true }).locator('[data-flow-request]').filter({ hasText: '请根据原题和正式作答提供反馈' })
    await expect(feedback).toContainText('已交付 1 项')
    await feedback.locator('[data-flow-control="expand"]').click()
    await feedback.getByRole('button', { name: '查看作答反馈', exact: true }).click()
    const records = page.getByRole('region', { name: '作答记录查看器' })
    await expect(records.locator('.record-values')).toContainText('事务全部成功或全部回滚。')
    await expect(records.getByRole('region', { name: '作答反馈' })).toContainText('正式作答已读取，原子性解释正确。')
    expect(errors).toEqual([])
    expect(server.exchanges.filter(e => !e.body?.messages?.[0]?.content.startsWith('Synthetic') && e.body)).toHaveLength(4)
  } catch (error) {
    const page = await app.firstWindow()
    await info.attach('fixture-model-trace', { contentType: 'application/json',
      body: JSON.stringify({ requests: server.exchanges.map(({ url, body }) => ({ url, last: body?.messages?.at(-1) })),
        page: await page.locator('body').innerText().catch(() => '') }, null, 2) })
    throw error
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

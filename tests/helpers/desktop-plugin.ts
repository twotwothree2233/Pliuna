import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import type { ServerResponse } from 'node:http'
import { closeSettings, openSettings } from './settings-ui'
import { textStream, toolStream, type Exchange } from './model-server'
import type { HostRequest, Snapshot } from '../../src/shared/types'
import type { ModelRequest } from '../../src/shared/contracts.generated'

export async function enableDesktopDemoPlugin(app: ElectronApplication, page: Page) {
  await openSettings(page, '插件与主流程')
  const settings = page.getByRole('dialog', { name: '应用设置', exact: true })
  await app.evaluate(({ dialog }, fixture) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture] })
  }, resolve('tests/fixtures/plugin-demo'))
  await settings.getByRole('button', { name: '从文件夹导入固定包' }).click()
  await settings.getByRole('button', { name: '核对代码信任' }).click()
  await settings.getByRole('checkbox', { name: /我已核对固定包代码/ }).check()
  await settings.getByRole('button', { name: '确认代码信任', exact: true }).click()
  await settings.getByRole('button', { name: '核对启用依赖' }).click()
  await settings.getByRole('button', { name: '确认共同启用' }).click()
  await expect(settings).toContainText('当前可用')
  await closeSettings(page)
}

export function demoProposal(body: Exchange['body'], response: ServerResponse, args: object, complete: string) {
  const last = body.messages.at(-1)
  if (last.role !== 'tool') return toolStream(response, 'list_plugins', {}, '', 'demo-list')
  const result = JSON.parse(last.content)
  if (last.tool_call_id === 'demo-list') {
    const capability = result.data.find((item: { description: string }) => item.description.startsWith('Propose'))?.id
    expect(capability).toBeDefined()
    return toolStream(response, 'invoke_plugin', { capability, arguments: args }, '', 'demo-invoke')
  }
  if (last.tool_call_id === 'demo-invoke') {
    expect(result.data).toMatchObject({ state: 'awaiting_approval', operation_id: expect.any(String) })
    return toolStream(response, 'await_plugin_approval', { operation_id: result.data.operation_id }, '', 'demo-wait')
  }
  if (last.tool_call_id === 'demo-wait') return toolStream(response, 'continue_plugin', { operation_id: result.data.operation_id }, '', 'demo-continue')
  expect(last.tool_call_id).toBe('demo-continue')
  return textStream(response, result.status === 'ok' ? complete : `${complete} (${result.code}: ${result.message})`)
}

export type FixtureMutation = Extract<ModelRequest, { type: 'write' }>['input']
export const mutationCompleted = '测试插件已提交独立动作。'
export function serveMutation(body: Exchange['body'], response: ServerResponse, mutation: FixtureMutation) {
  return demoProposal(body, response, { operation: 'apply', text: mutation.type, mutation }, mutationCompleted)
}

export async function submitDesktopMutation(page: Page, task_id: string, text: string, decision?: '批准' | '拒绝') {
  const call = async <T>(input: HostRequest) => {
    const result = await page.evaluate(input => window.pliuna.request(input), input)
    if (!result.ok) throw Error(`${input.type}: ${result.error.code}`)
    return result.data as T
  }
  const snapshot = () => call<Snapshot>({ type: 'task.snapshot', task_id })
  const approvals = new Set((await snapshot()).approvals.map(item => item.id))
  const actions = async () => (await call<{ items: { id: string; kind: string; state: string }[] }>({ type: 'task.query', task_id, query: { type: 'list', input: { kind: 'action', limit: 50 } } })).items
  const before = new Set((await actions()).map(item => item.id))
  const thread = page.getByRole('region', { name: '任务对话', exact: true })
  const replies = thread.getByText(mutationCompleted, { exact: true })
  const count = await replies.count()
  await page.getByLabel('想从哪里开始？').fill(text)
  await page.getByRole('button', { name: '发送消息', exact: true }).click()
  const message = thread.getByRole('article', { name: '学习请求' }).filter({ hasText: text }).last()
  await message.getByRole('button', { name: '批准', exact: true }).click()
  await expect(replies).toHaveCount(count + 1)

  const pending = async () => (await snapshot()).approvals.find(item => !approvals.has(item.id) && item.decision === 'pending' && !item.run_id)
  if (decision) {
    await expect.poll(async () => (await pending())?.id).toBeDefined()
    await page.getByRole('region', { name: '待审批操作' }).getByRole('button', { name: decision, exact: true }).click()
  }
  type Action = { id: string; kind: string; state: string; result: string; result_data: { code?: string; data?: { id?: string } }; source: { type: string } }
  let action: Action | undefined
  await expect.poll(async () => {
    for (const item of (await actions()).filter(item => !before.has(item.id) && item.kind === 'mutation' && item.state === 'ended')) {
      const read = (cursor?: string) => call<{ data: Action | { text: string }; next_cursor: string | null }>({ type: 'task.query', task_id, query: { type: 'read', input: { target: { kind: 'action', id: item.id }, ...(cursor ? { cursor } : {}) } } })
      let result = await read()
      let value: Action
      if ('text' in result.data) {
        let text = result.data.text
        while (result.next_cursor) {
          result = await read(result.next_cursor)
          if (!('text' in result.data)) throw Error('Expected an action continuation')
          text += result.data.text
        }
        value = JSON.parse(text) as Action
      } else value = result.data
      if (value.source.type === 'plugin') { action = value; return action.state }
    }
  }).toBe('ended')
  return action!
}

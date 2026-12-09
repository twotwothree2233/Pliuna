import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import type { ServerResponse } from 'node:http'
import { closeSettings, openSettings } from './settings-ui'
import { textStream, toolStream, type Exchange } from './model-server'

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
  return textStream(response, complete)
}

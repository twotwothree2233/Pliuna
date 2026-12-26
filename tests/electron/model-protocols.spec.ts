import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addModel, openSettings } from '../helpers/settings-ui'
import { modelServer, textStream, toolStream } from '../helpers/model-server'

for (const transport of ['desktop', 'web']) test(`primary models do not require capability checks on ${transport}`, async ({}, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-protocol-'))
  let tools = false
  const server = await modelServer(({ body }, response) => {
    if (body.tools && tools) return toolStream(response, 'list', { kind: 'capability' })
    const last = body.messages.at(-1)
    if (last.role === 'tool') return textStream(response, JSON.parse(last.content).code)
    if (body.response_format) return textStream(response, JSON.stringify({ result: body.response_format.json_schema.schema.properties.result.enum[0] }))
    textStream(response, 'PLIUNA_OK')
  })
  const app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: {
    ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory,
    PLIUNA_WEB: transport === 'web' ? '1' : '', PLIUNA_WEB_PORT: '0'
  } })
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(5000)
    await openSettings(page)
    await expect(page.locator('.model-presets button')).toHaveCount(2)
    for (const [name, url] of [['Anthropic', 'https://api.anthropic.com/v1'], ['OpenAI', 'https://api.openai.com/v1']] as const) {
      await page.locator('.model-presets button').filter({ hasText: name }).click()
      await expect(page.getByLabel('服务 Base URL')).toHaveValue(url)
      await expect(page.getByRole('group', {name:'服务协议'}).getByRole('button')).toHaveText(['OpenAI 兼容','Anthropic'])
      if (name === 'Anthropic') {
        await page.getByRole('dialog', { name: '添加渠道' }).getByText('取消').click()
        await expect(page.locator('.model-modal')).toHaveCount(0)
      }
    }
    await page.getByLabel('服务 Base URL').fill(server.url)
    await page.getByText('保存渠道', { exact: true }).click()
    await addModel(page, { name: '测试模型', model: 'local-fixture', context: 64000 })
    const option = page.getByLabel('本次模型', { exact: true }).locator('option:not([disabled])')
    await expect(option).toHaveCount(1)
    await expect(page.locator('.model-settings-content')).not.toContainText(/待验证|未测试|验证能力|暂不可用作主模型/)
    expect(server.exchanges).toHaveLength(0)
    const modelId = await page.getByLabel('本次模型', { exact: true }).inputValue()
    expect(modelId).not.toBe('')
    for (tools of [false, true]) {
      const report = await page.evaluate(id => window.pliuna.request({ type:'model.test', model_id:id, capabilities:true, confirm_cost:true, operation_id:crypto.randomUUID() }), modelId)
      expect(report).toMatchObject({ ok:true, data:{ tools, structured_output:true } })
      await page.reload()
      await openSettings(page)
      await expect(page.getByLabel('本次模型', { exact:true })).toHaveValue(modelId)
    }
    await page.locator('.model-settings-content').screenshot({ path: info.outputPath('models.png') })
    await page.getByText('渠道设置', { exact: true }).click()
    await page.getByRole('button', {name:'Anthropic', exact:true}).click()
    await expect(page.getByLabel('服务 Base URL')).toHaveValue(server.url)
    await page.getByLabel('服务 Base URL').fill(server.url)
    await page.getByText('保存渠道', { exact: true }).click()
    await expect(page.getByRole('dialog',{name:'渠道设置',exact:true})).toHaveCount(0)
    await expect(page.getByLabel('本次模型', { exact:true })).toHaveValue(modelId)
  } finally { await app.close(); await server.close(); await rm(directory, { recursive: true, force: true }) }
})

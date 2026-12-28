import { expect, type Page } from '@playwright/test'
import { accents, papers, themes, readShellPreferences, shellStorageKey } from '../../src/renderer/src/shell-preferences'
export const settingsButton = /^(?:应用设置|设置(?: (?:⌘ ,|Ctrl\+,))?)$/
export async function openSettings(page: Page, section: '外观'|'模型服务'|'权限与审批'|'插件与主流程'|'存储与恢复'='模型服务') {
  const dialog = page.getByRole('dialog',{name:'应用设置',exact:true})
  await expect(page.locator('.shell-grid')).toBeAttached()
  await expect(page.locator('.dialog-exiting')).toHaveCount(0)
  if (!await dialog.isVisible()) {
    const account = page.getByRole('button', { name: '用户菜单', exact: true })
    if (await account.isVisible()) {
      await account.click()
      await page.getByRole('menuitem', { name: settingsButton }).click({ force: true })
    } else await page.keyboard.press('ControlOrMeta+,')
  }
  await expect(dialog).toBeVisible()
  if (section === '存储与恢复') {
    const search = dialog.getByRole('searchbox', { name: '搜索设置' })
    await search.fill(section)
    await search.press('Enter')
    await expect(dialog.getByRole('heading', { name: '存储检查', exact: true })).toBeVisible()
    return
  }
  const category = section === '插件与主流程' ? '插件' : section === '外观' ? section : 'AI 模型'
  await dialog.getByRole('button',{name:category,exact:true}).click()
}
export async function closeSettings(page: Page) {
  await page.getByRole('button',{name:/^返回工作台/}).click()
  await expect(page.getByRole('dialog',{name:'应用设置',exact:true})).toHaveCount(0)
  await expect(page.locator('.settings-scrim')).toHaveCount(0)
}
export async function chooseModel(page: Page, id: string) { await openSettings(page); await page.getByLabel('本次模型',{exact:true}).selectOption(id);await closeSettings(page) }
export async function chooseTheme(page: Page, theme: string) {
  await openSettings(page,'外观')
  const migrated: Record<string, string> = { midnight: 'night', dusk: 'sunset', moss: 'forest', blueprint: 'sky' }
  const preference = readShellPreferences({ getItem: key => key === shellStorageKey ? JSON.stringify({ palette: migrated[theme] ?? theme }) : null })
  const dialog = page.getByRole('dialog', { name: '应用设置' })
  for (const name of [themes[preference.theme], accents[preference.accent], papers[preference.paper]]) {
    const choice = dialog.getByRole('button', { name, exact: true })
    if (await choice.getAttribute('aria-pressed') !== 'true') await choice.click()
    await expect(choice).toHaveAttribute('aria-pressed', 'true')
  }
  await closeSettings(page)
  await expect(page.locator('body')).toHaveAttribute('data-theme', preference.theme)
  await expect(page.locator('body')).toHaveAttribute('data-accent', preference.accent)
  await expect(page.locator('body')).toHaveAttribute('data-paper', preference.paper)
}
export async function configureModel(page: Page, input: { id: string; url: string; key: string; model: string; context: number; output?: number; remember?: boolean }) {
  const response=await page.evaluate(async input=>window.pliuna.request({type:'model.configure',configuration:{id:input.id,base_url:input.url,wire_model_id:input.model,context_tokens:input.context,...(input.output===undefined?{}:{max_output_tokens:input.output}),compatibility_profile:'chat-max-tokens'},api_key:input.key,confirm_memory_only:true,remember_connection:!!input.remember,...(input.remember?{confirm_plaintext_storage:true as const}:{})}),input)
  if (!response.ok) throw Error(`model.configure: ${response.error.code}: ${response.error.message}`)
}
export async function addChannel(page: Page, input: { name: string; url: string; key: string; remember?: boolean }) {
  await openSettings(page)
  await page.getByRole('button',{name:'＋ 添加渠道',exact:true}).click()
  await page.getByLabel('渠道名称').fill(input.name)
  await page.getByLabel('服务 Base URL').fill(input.url)
  await page.getByLabel('API Key',{exact:true}).fill(input.key)
  await page.getByRole('checkbox',{name:/^记住渠道连接/}).setChecked(input.remember??false)
  await page.getByRole('button',{name:'保存渠道',exact:true}).click()
  await expect(page.locator('.model-modal[aria-label="添加渠道"]')).toHaveCount(0)
}
export async function addModel(page: Page, input: { name: string; model: string; context: number; output?: number }) {
  await page.getByRole('button',{name:'＋ 添加模型',exact:true}).click()
  await page.getByLabel('模型名称').fill(input.name)
  await page.getByLabel('模型 ID').fill(input.model)
  await page.getByLabel('上下文长度').fill(String(input.context))
  if(input.output!==undefined) await page.getByLabel('最大输出长度').fill(String(input.output))
  await page.getByRole('button',{name:'保存模型',exact:true}).click()
  await expect(page.locator('.model-modal[aria-label="添加模型"]')).toHaveCount(0)
}
export async function testRole(page: Page, role: '主模型'|'审批模型'|'压缩模型', name?: string) {
  const result = await page.evaluate(async ({ role, name }) => {
    const state = await window.pliuna.request({ type: 'model.list' })
    if (!state.ok) return state
    const models = (state.data as { models: { id: string; display_name?: string; wire_model_id: string }[] }).models
    const model = name ? models.find(m => (m.display_name ?? m.wire_model_id) === name) : models[0]
    if (!model) throw Error('Missing model fixture')
    return window.pliuna.request({ type: 'model.test', model_id: model.id, role, confirm_cost: true })
  }, { role: ({ 主模型: 'main', 审批模型: 'approval', 压缩模型: 'compaction' } as const)[role], name })
  expect(result.ok).toBe(true)
}

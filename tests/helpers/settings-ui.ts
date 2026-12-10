import { expect, type Page } from '@playwright/test'
export async function openSettings(page: Page, section: '外观'|'模型服务'|'权限与审批'|'插件与主流程'|'存储与恢复'='模型服务') {
  if (!await page.getByRole('dialog',{name:'应用设置',exact:true}).count()) await page.getByRole('button',{name:/^设置(?: (?:⌘ ,|Ctrl\+,))?$/}).click()
  await expect(page.getByRole('dialog',{name:'应用设置',exact:true})).toBeVisible()
  await page.getByRole('button',{name:section,exact:true}).click()
}
export async function closeSettings(page: Page) {
  await page.getByRole('button',{name:/^返回工作台/}).click()
  await expect(page.getByRole('dialog',{name:'应用设置',exact:true})).toHaveCount(0)
}
export async function chooseModel(page: Page, id: string) { await openSettings(page); await page.getByLabel('本次模型',{exact:true}).selectOption(id);await closeSettings(page) }
export async function chooseTheme(page: Page, theme: string) {
  await openSettings(page,'外观')
  if(theme==='system') await page.getByRole('checkbox',{name:'跟随系统',exact:true}).check()
  else await page.locator(`.theme-option[data-theme=${theme}]`).click()
  await closeSettings(page)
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
  await expect(page.getByRole('dialog',{name:'添加渠道',exact:true})).toHaveCount(0)
}
export async function addModel(page: Page, input: { name: string; model: string; context: number; output?: number }) {
  await page.getByRole('button',{name:'＋ 添加模型',exact:true}).click()
  await page.getByLabel('模型名称').fill(input.name)
  await page.getByLabel('精确模型标识').fill(input.model)
  await page.getByLabel('已知上下文容量').fill(String(input.context))
  if(input.output!==undefined) await page.getByLabel('输出上限（留空由服务决定）').fill(String(input.output))
  await page.getByRole('button',{name:'保存模型',exact:true}).click()
  await expect(page.getByRole('dialog',{name:'添加模型',exact:true})).toHaveCount(0)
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

import { expect, test as base, type Page } from '@playwright/test'
import type { Bundle } from '../../src/shared/contracts.generated'
import type { HarnessRunProjection } from '../../src/shared/types'
import { modelServer, synthetic, textStream, toolStream } from './model-server'
import { chooseModel, configureModel } from './settings-ui'
import { openWorkspaceTab } from './workspace-ui'

export const reflectionModelId = 'desktop-test-model'
export async function openPublishedContent(page: Page) {
  await expect(page.getByLabel('想从哪里开始？')).toHaveValue('')
  await openWorkspaceTab(page, '内容')
}

export async function expectLatestLearningRun(page: Page, state: HarnessRunProjection['state']) {
  const title = await page.locator('.task-row[aria-current="page"] .task-name').textContent()
  await expect.poll(() => page.evaluate(async title => {
    const tasks = await window.pliuna.request({ type: 'host.tasks' })
    const task = tasks.ok && (tasks.data as { id: string; title: string }[]).find(item => item.title === title)
    if (!task) return null
    const requests = await window.pliuna.request({ type: 'request.list', task_id: task.id })
    return requests.ok ? (requests.data as { items: { run_state: string | null }[] }).items[0]?.run_state ?? null : null
  }, title)).toBe(state)
}

export const reflectionBundle: Bundle = {
  profile: 'managed-v1', html: '<section id="reflection"><h2>思考与记录</h2><p id="prompt"></p><label for="response">你的想法</label><textarea id="response" rows="5"></textarea><button id="submit" type="button">提交答案</button></section>',
  css: 'section { display: grid; gap: 1rem; } h2 { font-size: 22px; } textarea { width: 100%; box-sizing: border-box; }',
  state: { schema: { type: 'object', properties: { response: { type: 'string', minLength: 1, maxLength: 10000 }, prompt: { type: 'string' } }, required: ['response'], additionalProperties: false },
    initial: { response: '', prompt: '' }, compatibility_version: 'test-reflection-v1' },
  forms: [{ id: 'reflection', fields: ['/response'] }],
  behaviors: [{ type: 'text', element_id: 'prompt', field: '/prompt' }, { type: 'input', element_id: 'response', field: '/response', control: 'textarea' }, { type: 'submit', element_id: 'submit', form_id: 'reflection' }],
  references: [], export: [{ id: 'reflection', category: 'unclassified', source: { type: 'element', element_id: 'reflection' } }],
}

export const test = base.extend<{ reflectionModel: (page: Page, mode?: 'reply' | 'form') => Promise<void> }>({
  reflectionModel: async ({}, use) => {
    let mode: 'reply' | 'form' = 'form'
    const configured = new WeakSet<Page>()
    const server = await modelServer(({ body }, res) => {
      if (synthetic(body, res)) return
      const prompt = body.messages.findLast((message: { role: string }) => message.role === 'user')?.content ?? ''
      if (prompt === 'held fixture' || /^held request \d+$/.test(prompt)) return // Held until the test cancels the request.
      const last = body.messages.at(-1)
      if (mode === 'reply') {
        const messages = body.messages as { role: string; content?: string; tool_call_id?: string }[]
        if (messages.some(message => message.tool_call_id === 'await-test-import')) return textStream(res, '已读取导入结果。')
        if (messages.some(message => message.role === 'user' && message.content === '等待所选材料')) {
          const context = messages.find(message => message.content?.startsWith('{"delivery_context":'))?.content
          const operation_id = context && JSON.parse(context).delivery_context.imports[0]?.operation_id
          if (operation_id) return toolStream(res, 'await_material_import', { operation_id }, '', 'await-test-import')
        }
        return textStream(res, '测试回复已交付。')
      }
      if (last?.role === 'tool') {
        if (prompt === '失败发布') { res.writeHead(500); res.end(); return }
        return textStream(res, '')
      }
      const bundle = structuredClone(reflectionBundle)
      bundle.state.initial = { response: '', prompt }
      return toolStream(res, 'publish_learning_pages', { pages: [{ slot: 'reflection', bundle, source_keys: [] }] }, '', 'publish-test-form')
    })
    try {
      await use(async (page, nextMode = 'form') => {
        mode = nextMode
        if (!configured.has(page)) {
          await configureModel(page, { id: reflectionModelId, url: server.url, key: 'isolated-test', model: reflectionModelId, context: 32_768, remember: mode === 'reply' })
          configured.add(page)
        }
        await chooseModel(page, reflectionModelId)
      })
    } finally { await server.close() }
  },
})

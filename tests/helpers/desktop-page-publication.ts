import { sendTestRequest, type TestHostRequest as HostRequest } from './submission-wire'
import { _electron as electron, expect, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Bundle } from '../../src/shared/contracts.generated'
import type { Snapshot } from '../../src/shared/types'
import { currentInput, modelServer, synthetic, textStream, toolStream } from './model-server'

export type PageFixture = { slot: string; bundle: Bundle }
export async function desktopPagePublication(title: string, attempts: Record<string, PageFixture[]>) {
  const diagnostics: unknown[] = []
  const server = await modelServer(({ body }, output) => {
    if (synthetic(body, output)) return
    const last = body.messages.at(-1)
    if (last.role === 'tool') { diagnostics.push(JSON.parse(last.content)); return textStream(output, 'Pages checked.') }
    return toolStream(output, 'publish_learning_pages', { pages: attempts[currentInput(body.messages)] }, '', 'fixture-publish')
  })
  const root = await mkdtemp(join(tmpdir(), 'pliuna-current-page-desktop-'))
  const launch = () => electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: {
    ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root,
  } })
  let app = await launch(), page: Page = await app.firstWindow()
  const call = async <T,>(input: HostRequest) => {
    const reply = await page.evaluate(sendTestRequest, input)
    if (!reply.ok) throw Error(`${input.type}: ${reply.error.code} ${reply.error.message}`)
    return reply.data as T
  }
  const clean = async () => {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(window => window.destroy())).catch(() => {})
    await app.close().catch(() => {}); await server.close(); await rm(root, { recursive: true, force: true })
  }
  try {
    const model_config_id = 'page-fixture'
    await call({ type: 'model.configure', configuration: { id: model_config_id, base_url: server.url, wire_model_id: 'wire', context_tokens: 240_000, compatibility_profile: 'chat-max-tokens' }, api_key: 'synthetic', confirm_memory_only: true })
    await call({ type: 'model.test', model_id: model_config_id, role: 'main', confirm_cost: true })
    const task_id = (await call<{ task: { id: string } }>({ type: 'task.create', title })).task.id
    const open = () => page.locator('.task-row').filter({ hasText: title }).click()
    await page.reload(); await open()
    const submit = async (text: string) => {
      const { request_id } = await call<{ request_id: string }>({ type: 'request.submit', task_id, model_config_id, request_key: randomUUID(), text, resource_ids: [], import_ids: [] })
      await expect.poll(async () => (await call<{ run_state: string }>({ type: 'request.status', task_id, request_id })).run_state).toBe('completed')
    }
    return { root, task_id, call, submit, diagnostics, snapshot: () => call<Snapshot>({ type: 'task.snapshot', task_id }), exchanges: () => server.exchanges.length,
      get app() { return app }, get page() { return page }, clean,
      async restart() { await app.close(); app = await launch(); page = await app.firstWindow(); await open() } }
  } catch (error) { await clean(); throw error }
}

export const staticPageBundle = (html: string, category: 'learning' | 'unclassified' = 'learning'): Bundle => ({
  profile: 'managed-v1', html, css: '', state: { schema: { type: 'object', additionalProperties: false, properties: {} }, initial: {}, compatibility_version: 'static' },
  forms: [], behaviors: [], references: [], export: [{ id: 'lesson', category, source: { type: 'element', element_id: 'lesson' } }],
})

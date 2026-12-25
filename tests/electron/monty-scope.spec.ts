import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { modelServer, synthetic, textStream, toolStream } from '../helpers/model-server'
import { sendTestRequest, type TestHostRequest } from '../helpers/submission-wire'

test('Web calculation is idempotent, scoped to one request and absent when disabled', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-calculation-web-'))
  let operation = '', phase = 'calculate', enabled = true
  const denials: string[] = [], catalogs: boolean[] = []
  const server = await modelServer(({ body }, response) => {
    if (synthetic(body, response)) return
    const last = body.messages.at(-1)
    if (last.role !== 'tool') {
      catalogs.push(body.tools.some((tool: { function: { name: string } }) => tool.function.name === 'calculate_monty'))
      if (!enabled) return textStream(response, '计算已关闭。')
      if (phase === 'calculate') return toolStream(response, 'calculate_monty', { code: 'result = {"total": 12.5}', inputs: {} }, '', 'calculate')
      return toolStream(response, 'save_monty_field', { operation_id: operation, field: 'total' }, '', 'save')
    }
    const receipt = JSON.parse(last.content)
    if (last.tool_call_id === 'calculate') {
      operation = receipt.data?.operation_id
      return textStream(response, '计算完成。')
    }
    denials.push(receipt.code)
    if (last.tool_call_id === 'save') return toolStream(response, 'read_monty_result', { operation_id: operation }, '', 'read')
    return textStream(response, '不可跨请求使用结果。')
  })
  const launch = () => electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: {
    ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory,
    PLIUNA_WEB: '1', PLIUNA_WEB_PORT: '0', PLIUNA_ENABLE_MONTY: enabled ? '1' : '0'
  } })
  let app = await launch()
  try {
    let page = await app.firstWindow()
    const call = async (input: TestHostRequest) => {
      const response = await page.evaluate(sendTestRequest, input)
      if (!response.ok) throw Error(response.error.code)
      return response.data as any
    }
    const configure = async () => {
      await expect(page.locator('.shell-connection')).toHaveAttribute('title', /v\d+\./)
      expect(await page.evaluate(() => window.pliuna.transport)).toBe('web')
      expect((await call({ type: 'model.list' })).features.monty).toBe(enabled)
      await call({ type: 'model.configure', configuration: { id: 'scope', base_url: server.url, wire_model_id: 'test', compatibility_profile: 'chat-max-tokens', context_tokens: 1000000 }, api_key: 'synthetic', confirm_memory_only: true })
    }
    await configure()
    const task_id = (await call({ type: 'task.create', title: 'Web 权限隔离' })).task.id
    const submit = async (text: string) => {
      const input = { type: 'request.submit' as const, task_id, request_key: crypto.randomUUID(), model_config_id: 'scope', text, resource_ids: [], import_ids: [] }
      const { request_id } = await call(input)
      await expect.poll(async () => (await call({ type: 'request.status', task_id, request_id })).run_state).toBe('completed')
      expect((await call(input)).request_id).toBe(request_id)
    }
    await submit('计算数值')
    expect(operation).toBeTruthy()
    phase = 'check'
    await submit('检查权限')
    expect(denials).toEqual(['HARNESS_SCOPE_DENIED', 'HARNESS_SCOPE_DENIED'])
    await app.close()
    enabled = false
    app = await launch(); page = await app.firstWindow()
    await configure()
    await submit('检查当前能力')
    expect(catalogs).toEqual([true, true, false])
    const list = async (kind: 'task_data' | 'call') => (await call({ type: 'task.query', task_id, query: { type: 'list', input: { kind } } })).items
    expect(await list('task_data')).toEqual([])
    expect(await list('call')).toMatchObject([{ id: operation, state: 'ended' }])
  } finally {
    await app.close(); await server.close(); await rm(directory, { recursive: true, force: true })
  }
})

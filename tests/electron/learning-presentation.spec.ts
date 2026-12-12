import { sendTestRequest, type TestHostRequest as HostRequest, type TestHostRequest } from '../helpers/submission-wire'
import { _electron as electron, expect, test } from '@playwright/test'
import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { modelServer, toolStream } from '../helpers/model-server'

const lesson = '用分组图解释条件概率，再展示秋千和先预测。'
const content = [
  { kind: 'markdown', text: '## 执行与失败\n\n1. **确认条件**：先看 $P(A\\mid B)$。\n2. 比较条件之外的人。\n\n## 继续阅读\n\n这两节属于同一个块。' },
  { kind: 'groups', label: '条件内外的样本', fallback: '分母使用条件组内的全部人数。', conditioning: '符合条件', favorable: 8,
    inside: [{ label: '符合目标', count: 8 }, { label: '其余学生', count: 12 }], outside: [{ label: '其他学生', count: 15 }] },
  { kind: 'markdown', text: '## 比较秋千速度\n\n块级公式：\n\n$$\n\\frac{8}{20}\n$$' },
  { kind: 'frames', diagram: 'pendulum', label: '秋千的三个关键状态', fallback: '比较两端与最低点。', frames: [
    { label: '左侧高点', position: -0.8, description: '速度接近零' }, { label: '最低点', position: 0, description: '速度最大' }, { label: '右侧高点', position: 0.8, description: '速度再次接近零' },
  ] },
  { kind: 'audio', label: '辨别重音', fallback: '重音落在第一节。', caption: '比较第一节和第二节。' },
  { kind: 'prediction', label: '预测下一次变化', fallback: '可以先自己想一遍。', choices: [{ label: '增加', feedback: '检查分子。' }, { label: '不变', feedback: '检查条件不变。' }] },
]

for (const web of [false, true]) test(`structured learning keeps its location and degrades locally (${web ? 'Web' : 'desktop'})`, async ({}, info) => {
  test.setTimeout(60_000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-presentation-'))
  const clip = Buffer.alloc(8044, 128), clipPath = join(root, 'sample.wav')
  clip.write('RIFF', 0); clip.writeUInt32LE(clip.length - 8, 4); clip.write('WAVEfmt ', 8); clip.writeUInt32LE(16, 16)
  clip.writeUInt16LE(1, 20); clip.writeUInt16LE(1, 22); clip.writeUInt32LE(8000, 24); clip.writeUInt32LE(8000, 28)
  clip.writeUInt16LE(1, 32); clip.writeUInt16LE(8, 34); clip.write('data', 36); clip.writeUInt32LE(8000, 40)
  await writeFile(clipPath, clip)
  let mediaId = ''
  const upstream = await modelServer(({ body }, response) => {
    if (body.messages.some((message: { content?: string }) => message.content === '故意运行失败。')) { response.writeHead(401).end(); return }
    if (body.messages.at(-1)?.tool_call_id === 'publish-notes') return toolStream(response, 'finish_work', {})
    return toolStream(response, 'publish_learning_material', { title: 'Study notes', blocks: content.map(block => block.kind === 'audio' && mediaId ? { ...block, material_key: 'M1' } : block) }, '', 'publish-notes')
  })
  const app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: {
    ...process.env, PLIUNA_ENABLE_LEARNING_HARNESS: '1', PLIUNA_ENABLE_LEARNING_MATERIAL_WORKSPACE: '1', PLIUNA_TEST_DATA: root, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '',
    PLIUNA_WEB: web ? '1' : '', PLIUNA_WEB_PORT: '0',
  } })
  try {
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1024, height: 850 })
    const call = <T>(request: HostRequest) => (async (input: TestHostRequest) => {
      const response = await page.evaluate(sendTestRequest, input)
      if (!response.ok) throw Error(response.error.code)
      return response.data as T
    })(request)
    const model = 'learning-presentation-fixture'
    await call({ type: 'model.configure', configuration: { id: model, base_url: upstream.url, wire_model_id: model, compatibility_profile: 'chat-max-tokens', context_tokens: 24000, max_output_tokens: 2400 }, api_key: 'isolated', confirm_memory_only: true })
    await page.getByRole('button', { name: '创建第一个任务', exact: true }).click()
    await page.getByLabel('任务名称').fill('学习展示验收')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const task_id = (await call<{ id: string }[]>({ type: 'host.tasks' }))[0]!.id
    if (!web) {
      await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [path] })) as typeof dialog.showOpenDialog }, clipPath)
      const { items: [{ operation_id }] } = await call<{ items: [{ operation_id: string }] }>({ type: 'material.pick', task_id })
      const material = () => call<{ state: string; resource: { id: string } }>({ type: 'material.status', task_id, operation_id })
      await expect.poll(async () => (await material()).state).toBe('success')
      mediaId = (await material()).resource.id
    }
    const send = (text: string) => call<{ request_id: string }>({ type: 'request.submit', task_id, model_config_id: model, request_key: randomUUID(), text, resource_ids: mediaId && text === lesson ? [mediaId] : [], import_ids: [], learning_workspace: { delivery: 'material' } })
    const status = (request_id: string) => call<{ run_state: string }>({ type: 'request.status', task_id, request_id })
    const sent = await send(lesson)
    await expect.poll(async () => (await status(sent.request_id)).run_state).toBe('completed')
    const main = page.getByRole('main'), side = page.locator('#pane-right')
    const fragment = main.locator('.learning-presentation')
    await expect(side.locator('.learning-presentation')).toHaveCount(0)
    await expect(fragment.getByRole('heading')).toHaveText(['执行与失败', '继续阅读', '比较秋千速度'])
    await expect(fragment.locator('[data-learning-block="block-1"] h2')).toHaveText(['执行与失败', '继续阅读'])
    await expect(fragment.locator('[data-learning-block="block-1"] math')).toBeVisible()
    await expect(fragment.locator('ol strong')).toHaveText('确认条件')
    await expect(fragment.getByText('符合条件（20）')).toBeVisible()
    await expect(fragment.locator('math[display="block"] mfrac')).toBeVisible()
    await fragment.getByRole('button', { name: '使用文字', exact: true }).click()
    await expect(fragment.getByText('分母使用条件组内的全部人数。', { exact: true })).toBeVisible()
    await fragment.getByRole('button', { name: '使用分组图' }).click()
    await expect(fragment.getByText('符合条件（20）')).toBeVisible()
    await fragment.getByRole('button', { name: '查看演示' }).press('Enter')
    await expect(fragment.getByText('左侧高点：速度接近零')).toBeVisible()
    await fragment.getByRole('button', { name: '播放一次' }).press('Enter')
    await expect(fragment.getByRole('button', { name: '暂停' })).toBeVisible()
    await fragment.getByRole('button', { name: '暂停' }).press('Enter')
    await fragment.getByRole('button', { name: '最低点', exact: true }).press('Enter')
    await expect(fragment.getByText('最低点：速度最大')).toBeVisible()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect(fragment.getByRole('button', { name: /播放/ })).toHaveCount(0)
    await fragment.getByRole('button', { name: '查看音频' }).click()
    if (mediaId) {
      await fragment.getByRole('button', { name: '加载音频' }).press('Enter')
      const player = fragment.locator('audio')
      await expect(player).toBeVisible()
      expect(await player.evaluate((node: HTMLAudioElement) => node.paused && !node.autoplay)).toBe(true)
      await player.evaluate(async (node: HTMLAudioElement) => { await node.play(); node.pause(); node.currentTime = 0; await node.play(); node.pause() })
      await call({ type: 'material.delete', task_id, resource_id: mediaId, confirm: true })
    }
    await expect(fragment.getByRole('status').filter({ hasText: '听辨尚未完成' })).toBeVisible()
    await fragment.getByRole('button', { name: '查看预测题' }).press('Enter')
    await expect(fragment.getByText('检查条件不变。')).toHaveCount(0)
    const [material] = (await call<import('../../src/shared/learning-presentation').LearningMaterialPage>({ type: 'host.learning.materials', task_id })).materials
    const exportText = () => call<{ text: string }>({ type: 'host.learning.fragment.export', task_id, material_id: material!.document_id, document_id: material!.document_id, version: material!.version })
    expect((await exportText()).text).not.toContain('检查条件不变。')
    await fragment.getByRole('button', { name: '不变' }).press('Enter')
    await expect(fragment.getByRole('status').filter({ hasText: '检查条件不变。' })).toBeVisible()
    const fail = await send('故意运行失败。')
    await expect.poll(async () => (await status(fail.request_id)).run_state).toBe('failed')
    await expect(fragment.getByRole('heading', { name: '执行与失败' })).toBeVisible()
    const failedRequest = side.getByRole('article', { name: '学习请求' }).filter({ hasText: '故意运行失败。' })
    await expect(failedRequest.locator('.conversation-actions small')).toBeVisible()
    await expect(main.locator('.conversation-actions')).toHaveCount(0)
    await page.setViewportSize({ width: 390, height: 800 })
    const mobile = page.getByRole('navigation', { name: '工作区视图' })
    await expect(mobile).toBeVisible()
    await expect(side).toBeHidden()
    await expect(fragment.getByRole('button', { name: '最低点', exact: true })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath('learning-presentation.png') })
    await page.reload()
    await mobile.getByRole('button', { name: '任务', exact: true }).click()
    await page.getByRole('button', { name: /学习展示验收/ }).click()
    await expect(main).toBeVisible()
    await expect(fragment.getByText('最低点：速度最大')).toBeVisible()
    await expect(fragment.getByRole('button', { name: '暂停' })).toHaveCount(0)
    await expect(fragment.getByText('检查条件不变。')).toHaveCount(0)
  } finally { await app.close().catch(() => {}); await upstream.close(); await rm(root, { recursive: true, force: true }) }
})

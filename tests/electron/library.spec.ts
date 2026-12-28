import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { pdfFixture } from '../helpers/pdf-fixture'
import { chooseTheme } from '../helpers/settings-ui'
import { frame, modelServer, textStream } from '../helpers/model-server'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { launchShell } from '../helpers/shell-launch'
import type { LibraryItem } from '../../src/shared/library'

test('library keeps unknown progress, cancellation and retry on the matching row', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-library-jobs-'))
  const app = await launchShell(directory, 'web')
  try {
    const page = await app.firstWindow()
    let state = 'running'
    const actions: Record<string, string>[] = []
    let jobId = '', resourceId = ''
    await page.route('**/_pliuna/request', async route => {
      const input = route.request().postDataJSON()
      if (input.type === 'host.library.process') {
        actions.push(input)
        state = input.action === 'cancel' ? 'cancelled' : input.action === 'start' ? 'failed' : 'done'
        await new Promise(resolve => setTimeout(resolve, 400))
        return route.fulfill({ json: { ok: true, data: {} } })
      }
      if (input.type !== 'host.library' || input.action !== 'list') return route.continue()
      const response = await route.fetch()
      const json = await response.json()
      const row = json.data.items.find((item: LibraryItem) => item.title === '需处理')
      if (row?.job && row.job.state === 'done') {
        jobId = row.job.job_id
        resourceId = row.resource_ref.id
        row.processing = state
        Object.assign(row.job, { state, completed: state === 'done' ? 4 : 1, can_ocr: state === 'failed', error: state === 'failed' ? 'PDF_NO_TEXT' : null })
      }
      await route.fulfill({ response, json })
    })
    await page.getByRole('button', { name: '先导入资料' }).click()
    for (const title of ['已就绪', '需处理']) {
      await page.getByRole('button', { name: '粘贴文本' }).click()
      await page.getByLabel('独立资料文本').fill(title)
      await page.getByRole('button', { name: '保存到资料库' }).click()
      await expect(page.getByRole('group', { name: title })).toBeVisible()
    }
    const ready = page.getByRole('group', { name: '已就绪' })
    const target = page.getByRole('group', { name: '需处理' })
    await expect(ready).toContainText('已解析')
    await expect(target).toContainText('处理中 · 提取文字')
    await expect(target.getByRole('progressbar')).toBeVisible()
    await expect(target.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow')
    await target.getByRole('button', { name: '取消处理' }).click()
    await expect(target).toContainText('已取消')
    await target.getByRole('button', { name: '重新处理' }).click()
    await expect(target).toContainText('没有文字层')
    const retry = target.getByRole('button', { name: '用 OCR 重试' })
    await retry.click()
    await expect(retry).toBeDisabled()
    await expect(target).toContainText('已解析')
    await expect(ready).toContainText('已解析')
    expect(actions).toMatchObject([{ action: 'cancel', job_id: jobId }, { action: 'start', id: resourceId }, { action: 'retry_ocr', id: resourceId }])
    state = 'running'
    const navigation = page.getByRole('navigation', { name: '主导航' })
    await navigation.getByRole('button', { name: '概览' }).click()
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('批量绑定')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await expect(page.getByRole('heading', { name: '还没有讲义' })).toBeVisible()
    await navigation.getByRole('button', { name: '资料' }).click()
    await expect(target).toContainText('处理中 · 提取文字')
    await page.getByRole('button', { name: '批量管理' }).click()
    await page.getByRole('button', { name: '本页全选' }).click()
    await expect(page.getByRole('button', { name: '绑定 (1)', exact: true })).toBeEnabled()
    state = 'done'
    await expect(target).toContainText('已解析')
    await page.getByRole('button', { name: '绑定 (2)', exact: true }).click()
    for (const row of [ready, target]) await expect(row.getByRole('switch')).toBeChecked()
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

test('standalone import keeps a draft and blocks resubmission until checked after a lost receipt', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-import-feedback-'))
  const app = await launchShell(directory, 'desktop')
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '先导入资料' }).click()
    await page.getByRole('button', { name: '粘贴文本' }).click()
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as any)._invokeHandlers
      const request = handlers.get('pliuna:request')
      const rejections = ['IMPORT_TOO_LARGE', 'IMPORT_SOURCE_CHANGED']
      handlers.set('pliuna:request', async (event: unknown, input: { type: string }) => {
        if (input.type === 'host.library.import' && rejections.length) {
          return { ok: false, error: { code: rejections.shift(), message: 'file rejected' } }
        }
        const result = await request(event, input)
        if (input.type !== 'host.library.import' || !result.ok) return result
        await new Promise(resolve => setTimeout(resolve, 1600))
        return { ok: false, error: { code: 'UNKNOWN_RESULT', message: 'lost reply' } }
      })
    })
    const text = page.getByLabel('独立资料文本')
    await text.fill('保留草稿并核对原件')
    const save = page.getByRole('button', { name: '保存到资料库' })
    for (const code of ['IMPORT_TOO_LARGE', 'IMPORT_SOURCE_CHANGED']) {
      await page.getByRole('button', { name: '选择文件导入' }).click()
      await expect(page.locator('.library-intake [role=alert]')).toContainText(code)
      await expect(page.getByRole('button', { name: '已核对原结果，解除暂停' })).toHaveCount(0)
      await expect(text).toHaveValue('保留草稿并核对原件')
      await expect(save).toBeEnabled()
      await page.getByRole('button', { name: '关闭通知' }).click()
    }
    await save.click()
    await expect(save).toBeDisabled()
    await expect(save).toHaveAttribute('aria-busy', 'true')
    const paste = page.getByRole('button', { name: '粘贴文本' })
    await paste.focus()
    await expect(page.locator('.library-intake [role=status]')).toHaveText('正在等待导入结果…')
    await expect(page.locator('.library-intake [role=alert]')).toContainText('请先核对上次导入结果')
    await expect(page.locator('.pl-toast [role=alert]')).toHaveText('请查看资料导入结果')
    await expect(paste).toBeFocused()
    await page.getByRole('button', { name: '关闭通知' }).click()
    await expect(page.locator('.pl-toast')).toHaveCount(0)
    await expect(text).toHaveValue('保留草稿并核对原件')
    await expect(save).toBeDisabled()
    await expect(page.getByRole('button', { name: /保留草稿并核对原件/ })).toHaveCount(1)
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '概览' }).click()
    await page.getByRole('button', { name: '先导入资料' }).click()
    await expect(text).toHaveValue('保留草稿并核对原件')
    await expect(save).toBeDisabled()
    await expect(page.getByRole('button', { name: '选择文件导入' })).toBeDisabled()
    await page.getByRole('button', { name: '已核对原结果，解除暂停' }).click()
    await expect(save).toBeEnabled()
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

function officeFixture(files: Record<string, string>) {
  const content: Buffer[] = [], directory: Buffer[] = []
  let offset = 0
  for (const [path, text] of Object.entries(files)) {
    const name = Buffer.from(path), bytes = Buffer.from(text), compressed = deflateRawSync(bytes)
    const header = Buffer.alloc(30), entry = Buffer.alloc(46)
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(8, 8)
    header.writeUInt32LE(crc32(bytes), 14); header.writeUInt32LE(compressed.length, 18)
    header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(name.length, 26)
    entry.writeUInt32LE(0x02014b50); header.copy(entry, 6, 4); entry.writeUInt32LE(offset, 42)
    content.push(header, name, compressed); directory.push(entry, name)
    offset += header.length + name.length + compressed.length
  }
  const end = Buffer.alloc(22), index = Buffer.concat(directory)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(directory.length / 2, 8); end.writeUInt16LE(directory.length / 2, 10)
  end.writeUInt32LE(index.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...content, index, end])
}

test('library opens originals without a task or binding', async ({}, info) => {
  test.setTimeout(60000)
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-reader-'))
  const answers = ['动态规划的核心是明确依赖和边界。\n\n### 状态转移\n\n| 状态 | 含义 |\n|---|---|\n| $f(n)$ | 当前子问题的解 |', '从状态定义到空间优化，需始终遵循依赖顺序。']
  const upstream = await modelServer(({ body }, response) => {
    const text = body.messages.at(-1).content
    if (!answers.length && text.startsWith('动态规划')) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(frame({ reasoning_content: '尚未完成' }) + frame({}, 'length') + 'data: [DONE]\n\n')
      return
    }
    textStream(response, text.startsWith('数') ? text.includes('最后一段') ? '末段要点' : '前文要点'
      : text.includes('末段要点') ? '完整长文摘要' : answers.shift() ?? '')
  })
  const app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: {
    ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: join(directory, 'data'), PLIUNA_WEB: '1', PLIUNA_WEB_PORT: '0'
  } })
  try {
    const page = await app.firstWindow()
    const configured = await page.evaluate(base_url => window.pliuna.request({ type: 'model.configure', configuration: {
      id: 'reader-model', base_url, wire_model_id: 'summary-wire', compatibility_profile: 'chat-max-tokens', context_tokens: 48000
    }, api_key: 'isolated', confirm_memory_only: true }), upstream.url)
    expect(configured.ok).toBe(true)
    await page.reload()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '资料' }).click()
    const wave = Buffer.concat([Buffer.from('524946466406000057415645666d74201000000001000100401f0000803e0000020010006461746140060000','hex'), Buffer.alloc(1600)])
    const files: Record<string, string | Buffer> = {
      '动态规划.md': '# 动态规划\n\n## 状态转移\n\n用 **子问题** 的解构造最优解 $f(n)$。\n\n$$f(n)=f(n-1)+f(n-2)$$\n\n> 先定义边界，再写递推。\n\n```python\ndef solve(n):\n    return dp[n]\n```\n\n![外部图片](https://invalid.example/image.png)',
      '数据.csv': '课程,备注\n数学,"第一行\n第二行"\n' + Array.from({ length: 64 }, (_, index) => `课程${index},备注${index}`).join('\n'),
      '讲义.pdf': pdfFixture(),
      '听力.wav': wave,
      '笔记.docx': officeFixture({ 'word/document.xml': '<w:document xmlns:w="urn:word"><w:p><w:r><w:t>学习</w:t></w:r><w:r><w:t>笔记</w:t></w:r></w:p></w:document>' }),
      '演示.pptx': officeFixture({
        'ppt/presentation.xml': '<slides xmlns:r="urn:rel"><sldId r:id="second"/><sldId r:id="first"/></slides>',
        'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="first" Target="slides/slide1.xml"/><Relationship Id="second" Target="slides/slide2.xml"/></Relationships>',
        'ppt/slides/slide1.xml': '<slide><p><t>结论</t></p></slide>', 'ppt/slides/slide2.xml': '<slide><p><t>引言</t></p></slide>'
      }),
      '成绩.xlsx': officeFixture({
        'xl/workbook.xml': '<sheets xmlns:r="urn:rel"><sheet name="分数" r:id="one"/></sheets>',
        'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="one" Target="worksheets/sheet1.xml"/></Relationships>',
        'xl/sharedStrings.xml': '<sst><si><t>代数</t></si></sst>',
        'xl/worksheets/sheet1.xml': '<sheet><row><c r="A1" t="s"><v>0</v></c><c r="C1"><v>92</v></c></row></sheet>'
      }),
      '长文本.txt': '数'.repeat(31999) + '🌿最后一段',
      '摘要测试.txt': '动态规划先定义状态。状态转移描述相邻步骤的关系。初始条件决定计算起点。遍历顺序必须满足依赖关系。滚动数组可以降低空间开销。最后检查边界输入。',
      '其他.bin': Buffer.from([0, 1, 2, 3])
    }
    const paths = await Promise.all(Object.entries(files).map(async ([name, data]) => {
      const path = join(directory, name); await writeFile(path, data); return path
    }))
    await app.evaluate(({ dialog }, filePaths) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths }) }, paths)
    await button('选择文件导入').click()
    const reader = page.getByRole('dialog', { name: '资料详情' })
    const open = async (name: string) => {
      if (await reader.isVisible()) await reader.getByRole('button', { name: '关闭' }).click()
      await page.getByRole('group', { name, exact: true }).locator('strong').click()
      await expect(reader).toBeVisible()
    }
    await open('动态规划.md')
    await expect(reader.getByRole('heading', { name: '动态规划' })).toBeVisible()
    await expect(reader.locator('math')).toHaveCount(2)
    await expect(reader.locator('math').first()).toHaveCSS('overflow', 'visible')
    const centerOffset = () => reader.evaluate(element => {
      const bounds = element.getBoundingClientRect()
      return Math.abs(bounds.left + bounds.width / 2 - window.innerWidth / 2)
    })
    expect(await centerOffset()).toBeLessThan(1)
    await expect(reader.locator('img')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('markdown.png') })
    await button('展开阅读区').click()
    expect(await centerOffset()).toBeLessThan(1)
    await button('查看原文').click()
    await expect(reader.getByLabel('材料正文')).toContainText('# 动态规划')
    await button('返回预览').click()
    await open('数据.csv')
    await expect(reader.getByRole('cell').nth(3)).toHaveText('第一行\n第二行')
    await reader.getByRole('button', { name: '加载更多' }).click()
    await expect(reader.getByRole('cell').last()).toHaveText('备注63')
    await open('讲义.pdf')
    await expect(reader.locator('canvas')).toBeVisible()
    await expect(reader.locator('.pdf-note-layer span').first()).toHaveText('Pliuna PDF text one')
    await reader.getByRole('button', { name: '下一页' }).click()
    await expect(reader.getByRole('img', { name: /第 2 页/ })).toBeVisible()
    await expect(reader.locator('.pdf-note-layer[data-note-page="2"] span').first()).toHaveText('Pliuna PDF text two')
    await open('听力.wav')
    await expect.poll(() => reader.locator('audio').evaluate(audio => (audio as HTMLAudioElement).duration)).toBeCloseTo(.1)
    await open('笔记.docx')
    await expect(reader.getByLabel('材料正文')).toContainText('学习笔记')
    await open('演示.pptx')
    await expect(reader.locator('.office-page').first()).toContainText('引言')
    await expect(reader.locator('.office-page').last()).toContainText('结论')
    await open('成绩.xlsx')
    await expect(reader.getByRole('cell')).toHaveText(['代数', '', '92'])
    await open('长文本.txt')
    await button('继续阅读').click()
    await expect(reader.getByLabel('材料正文')).toContainText('🌿最后一段')
    await expect(reader.locator('details, summary, select')).toHaveCount(0)
    const preview = reader.locator('.library-reader-scroll:visible')
    await preview.evaluate(node => { node.scrollTop = 600 })
    await reader.getByRole('button', { name: '摘要', exact: true }).click()
    await expect(reader.getByText('AI 摘要')).toBeVisible()
    await reader.getByRole('button', { name: '预览', exact: true }).click()
    expect(await preview.evaluate(node => node.scrollTop)).toBe(600)
    await open('摘要测试.txt')
    await reader.getByRole('button', { name: '摘要', exact: true }).click()
    const summary = reader.locator('.reader-summary p')
    expect(upstream.exchanges).toHaveLength(0)
    await button('生成摘要').click()
    await expect(summary).toHaveText('动态规划的核心是明确依赖和边界。')
    await expect(reader.getByRole('heading', { name: '状态转移' })).toBeVisible()
    await expect(reader.locator('.reader-summary table math')).toBeVisible()
    expect(upstream.exchanges[0]?.body.messages[0].content).toContain('不把单次实验结果写成普遍规律')
    expect(upstream.exchanges[0]?.body.model).toBe('summary-wire')
    expect(upstream.exchanges[0]?.body.max_tokens).toBeUndefined()
    expect(upstream.exchanges[0]?.body.max_completion_tokens).toBeUndefined()
    expect(upstream.exchanges[0]?.body.messages.at(-1).content).toBe(files['摘要测试.txt'])
    expect(upstream.exchanges[0]?.body.tools).toBeUndefined()
    await button('重新生成摘要').click()
    await expect(summary).toHaveText('从状态定义到空间优化，需始终遵循依赖顺序。')
    await expect(reader.getByRole('status')).toHaveText('摘要已更新')
    const updated = await summary.innerText()
    await button('重新生成摘要').click()
    await expect(reader.getByRole('alert')).toContainText('MODEL_OUTPUT_TOKEN_LIMIT')
    await expect(summary).toHaveText(updated)
    await open('摘要测试.txt')
    await reader.getByRole('button', { name: '摘要', exact: true }).click()
    await expect(summary).toHaveText(updated)
    await open('长文本.txt')
    await reader.getByRole('button', { name: '摘要', exact: true }).click()
    const before = upstream.exchanges.length
    await button('生成摘要').click()
    await expect(summary).toHaveText('完整长文摘要')
    const inputs = upstream.exchanges.slice(before).map(exchange => exchange.body.messages.at(-1).content)
    expect(inputs.slice(0, -1).join('')).toBe(files['长文本.txt'])
    expect(inputs.at(-1)).toContain('前文要点')
    expect(inputs.at(-1)).toContain('末段要点')
    await open('其他.bin')
    await expect(reader).toContainText('暂不支持此格式的预览。')
    await reader.getByRole('button', { name: '关闭' }).click()
    const navigation = page.getByRole('navigation', { name: '主导航' })
    await navigation.getByRole('button', { name: '概览' }).click()
    await button('创建第一个任务').click()
    await page.getByLabel('任务名称').fill('摘要失败后使用原件')
    await button('创建任务').click()
    await expect(page.getByRole('heading', { name: '还没有讲义' })).toBeVisible()
    let audioState: 'cancelled' | 'failed' | undefined = 'cancelled'
    await page.route('**/_pliuna/request', async route => {
      const input = route.request().postDataJSON()
      if (!audioState || input.type !== 'host.library' || input.action !== 'list') return route.continue()
      const response = await route.fetch()
      const json = await response.json()
      const row = json.data.items.find((item: LibraryItem) => item.title === '听力.wav')
      row.processing = audioState
      Object.assign(row.job, { state: audioState, completed: 0, error: audioState === 'cancelled' ? null : '原件不可读或校验失败，请重新导入' })
      await route.fulfill({ response, json })
    })
    await navigation.getByRole('button', { name: '资料' }).click()
    const audio = page.getByRole('group', { name: '听力.wav', exact: true })
    await expect(audio).toContainText('已取消')
    await expect(audio.getByRole('switch')).toBeDisabled()
    audioState = 'failed'
    await audio.getByRole('button', { name: '重新处理' }).click()
    await expect(audio).toContainText('原件不可读或校验失败')
    await expect(audio.getByRole('switch')).toBeDisabled()
    await expect(audio.getByRole('button', { name: '绑定并引用' })).toBeDisabled()
    audioState = undefined
    await audio.getByRole('button', { name: '重新处理' }).click()
    await expect(audio.getByRole('button', { name: '绑定并引用' })).toBeEnabled()
    const parsed = page.getByRole('group', { name: '摘要测试.txt', exact: true })
    await expect(parsed).toContainText('已解析')
    await expect(parsed.getByRole('button', { name: '绑定并引用' })).toBeEnabled()
    await parsed.getByRole('switch').click()
    await expect(parsed.getByRole('switch')).toBeChecked()
    await audio.getByRole('switch').click()
    await expect(audio.getByRole('switch')).toBeChecked()
  } finally { await upstream.close(); await app.close(); await rm(directory, { recursive: true, force: true }) }
})

test('library keeps selections across pages but not across filters', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-selection-'))
  const app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: {
    ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory, PLIUNA_WEB: ''
  } })
  try {
    const page = await app.firstWindow()
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const files = Array.from({ length: 26 }, (_, index) => join(directory, `${index ? '讲义' : '其他'}-${index}.txt`))
    await Promise.all(files.map((file, index) => writeFile(file, `content ${index}`)))
    await app.evaluate(({ dialog }, paths) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths }) }, files)
    await button('先导入资料').click()
    await button('选择文件导入').click()
    await expect(page.locator('.material-list-row')).toHaveCount(24)
    const search = page.getByRole('searchbox', { name: '搜索资料' })
    await search.fill('讲义')
    await expect(page.getByText('1–24 / 25')).toBeVisible()
    await button('批量管理').click()
    await button('本页全选').click()
    await button('下一页').click()
    const batch = page.getByRole('group', { name: '批量管理' })
    await expect(batch).toContainText('已选 24 份材料')
    await expect(page.locator('.material-list-row')).toHaveCount(1)
    await page.locator('.library-card-footer').click()
    await expect(batch).toContainText('已选 25 份材料')
    await button('清空选择').click()
    await button('全选筛选结果').click()
    await expect(batch).toContainText('已选 25 份材料')
    await search.fill('其他')
    await expect(batch).toContainText('已选 0 份材料')
    await expect(button('批量删除')).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(batch).toHaveCount(0)
    const navigation = page.getByRole('navigation', { name: '主导航' })
    await navigation.getByRole('button', { name: '概览' }).click()
    await button('创建第一个任务').click()
    await page.getByLabel('任务名称').fill('跨页绑定')
    await button('创建任务').click()
    await expect(page.getByRole('heading', { name: '还没有讲义' })).toBeVisible()
    const polls = await app.evaluateHandle(({ ipcMain }) => {
      const handlers = (ipcMain as any)._invokeHandlers
      const request = handlers.get('pliuna:request')
      const stats = { missing: 0, retries: [] as number[] }
      let missingId = ''
      handlers.set('pliuna:request', async (event: unknown, input: { type: string; action: string; id: string }) => {
        const result = await request(event, input)
        if (input.type !== 'host.library' || !result.ok) return result
        if (input.action === 'list' && result.data.offset === 0) {
          missingId = result.data.items[1].id
          for (const item of result.data.items.slice(0, 2)) {
            item.processing = 'running'
            item.job = { ...item.job, state: 'running', completed: 1 }
          }
        }
        if (input.action === 'get') {
          if (input.id === missingId) {
            stats.missing++
            return { ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }
          }
          stats.retries.push(Date.now())
          if (stats.retries.length === 1) return { ok: false, error: { code: 'BUSY', message: 'busy' } }
          await new Promise(resolve => setTimeout(resolve, 650))
        }
        return result
      })
      return stats
    })
    await navigation.getByRole('button', { name: '资料' }).click()
    await expect(page.locator('.material-list-row')).toHaveCount(24)
    await button('批量管理').click()
    await page.locator('.material-list-row').first().getByRole('checkbox').click()
    await page.locator('.material-list-row').nth(1).getByRole('checkbox').click()
    await expect(batch).toContainText('已选 2 份材料')
    await expect(button('绑定 (0)')).toBeDisabled()
    await button('下一页').click()
    await expect(page.locator('.material-list-row')).toHaveCount(2)
    const alerts = page.locator('.global-library [role=alert]')
    await expect(alerts.filter({ hasText: 'BUSY' })).toBeVisible()
    await expect(batch).toContainText('已选 1 份材料')
    await expect(button('绑定 (1)')).toBeEnabled()
    await expect(alerts.filter({ hasText: 'BUSY' })).toHaveCount(0)
    await expect(alerts.filter({ hasText: 'NOT_FOUND' })).toBeVisible()
    const stats = await polls.jsonValue()
    expect(stats.missing).toBe(1)
    expect(stats.retries).toHaveLength(2)
    expect(stats.retries[1]! - stats.retries[0]!).toBeGreaterThanOrEqual(850)
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

for (const transport of ['desktop', 'web']) test(`shared library on ${transport}`, async ({}, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-library-'))
  const app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: {
    ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory,
    PLIUNA_WEB: transport === 'web' ? '1' : '', PLIUNA_WEB_PORT: '0'
  } })
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(4500)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const open = () => page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '资料' }).click()
    const create = async (name: string, first = false) => {
      await button(first ? '创建第一个任务' : '新建学习任务').click()
      await page.getByLabel('任务名称').fill(name)
      await button('创建任务').click()
      await expect(page.getByRole('heading', { name: '还没有讲义' })).toBeVisible()
      await open()
    }
    await button('先导入资料').click()
    await button('粘贴文本').click()
    await page.getByLabel('独立资料文本').fill('独立的复习资料')
    await button('保存到资料库').click()
    await expect(page.getByText(/已接收 1 份资料/)).toBeVisible()
    await expect(page.locator('.pl-toast [role=status]')).toHaveText('导入请求已接收')
    await open()
    const standalone = page.getByRole('group', { name: '独立的复习资料' })
    await expect(standalone).toContainText('已解析')
    await expect(standalone.locator('.library-usage')).toHaveText('未使用')
    await button('已使用').click()
    await expect(page.getByText('没有匹配的资料', { exact: true })).toBeVisible()
    await button('未使用').click()
    await expect(standalone).toBeVisible()
    const invalidScope = await page.evaluate(() => window.pliuna.request({ type: 'host.library', action: 'list', scope: 'task' } as never))
    expect(invalidScope).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    await expect(standalone.getByRole('button', { name: '绑定' })).toHaveCount(0)
    const link = standalone.getByRole('switch', { name: '绑定到当前任务：独立的复习资料' })
    await expect(link).toBeDisabled()
    await expect(link).toHaveAccessibleDescription('未选择任务')
    await standalone.getByRole('button', { name: '删除资料' }).click()
    await page.getByRole('dialog', { name: '删除资料' }).getByText('取消').click()
    await standalone.getByText('独立的复习资料').click()
    await expect(page.getByLabel('材料正文')).toContainText('独立的复习资料')
    await page.getByRole('dialog', { name: '资料详情' }).getByRole('button', { name: '删除资料' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(1)
    await button('确认删除').click()
    await expect(standalone).toHaveCount(0)
    await expect(page.locator('.pl-toast [role=status]').last()).toHaveText('已删除 1 份资料')
    await page.reload()
    await open()
    await expect(page.getByText('暂无资料，选择文件或粘贴文本开始。')).toBeVisible()
    await page.screenshot({ path: info.outputPath('library-empty.png') })
    await button('已删除').click()
    const deletedPreview = await page.evaluate(async () => {
      const result = await window.pliuna.request({ type: 'host.library', action: 'list', scope: 'removed' })
      if (!result.ok) throw Error(result.error.code)
      const [item] = (result.data as { items: { resource_ref: { id: string; version: string } }[] }).items
      return window.pliuna.request({ type: 'host.library', action: 'preview', ...item!.resource_ref, offset: 0 })
    })
    expect(deletedPreview).toMatchObject({ ok: false, error: { code: 'IMPORT_NOT_FOUND' } })
    await standalone.getByRole('button', { name: '恢复资料' }).click()
    await expect(standalone).toHaveCount(0)
    await expect(page.locator('.pl-toast [role=status]').last()).toHaveText('已恢复 1 份资料，需重新绑定任务')
    await expect(page.locator('.pl-toast').getByRole('button', { name: '撤销' })).toHaveCount(0)
    await button('全部资料').click()
    await expect(standalone).toBeVisible()
    await page.getByLabel('搜索资料', { exact: true }).fill('不匹配的搜索')
    await button('粘贴文本').click()
    await page.getByLabel('独立资料文本').fill('资料页直接添加')
    await button('保存到资料库').click()
    await expect(page.getByRole('group', { name: '资料页直接添加' })).toContainText('已解析')
    const filename = '03-马尔可夫决策过程与动态规划算法.txt'
    const file = join(directory, filename)
    await writeFile(file, '来自本地文件的资料')
    const renamed = join(directory, '改名笔记.txt')
    await writeFile(renamed, '来自本地文件的资料')
    await app.evaluate(({ dialog }, paths) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: paths }) }, [file, renamed])
    await button('选择文件导入').click()
    const imported = page.getByRole('group', { name: filename })
    await expect(page.getByText('新增 1 份资料，复用 1 份已有资料。')).toBeVisible()
    await expect(imported).toContainText('已解析')
    await button('选择文件导入').click()
    await expect(page.getByText('新增 0 份资料，复用 2 份已有资料。')).toBeVisible()
    await expect(page.locator('.material-list-row')).toHaveCount(3)
    if (transport === 'web') {
      await chooseTheme(page, 'snow')
    }
    await expect(imported.locator('.library-card-actions')).toHaveCount(0)
    await expect(imported.locator('strong')).toHaveAttribute('title', filename)
    const layouts = await page.locator('.material-list-row').evaluateAll(cards => cards.map(card => {
      const bounds = card.getBoundingClientRect()
      const offsets = ['.study-resource-type', 'strong', '.record-row-main small', '.library-delete'].map(selector =>
        Math.round(card.querySelector(selector)!.getBoundingClientRect().top - bounds.top))
      return [bounds.height, ...offsets]
    }))
    expect(layouts).toEqual([layouts[0], layouts[0], layouts[0]])
    const columns = () => page.locator('.global-library > .record-rows').evaluate(grid => getComputedStyle(grid).gridTemplateColumns.split(' ').length)
    expect(await columns()).toBeGreaterThanOrEqual(2)
    await page.screenshot({ path: info.outputPath('library-grid.png') })
    await expect(page.getByRole('group', { name: '改名笔记.txt' })).toHaveCount(0)
    const manage = button('批量管理')
    const batch = page.getByRole('group', { name: '批量管理' })
    await manage.click()
    await standalone.getByRole('checkbox').click()
    await imported.getByRole('checkbox').click()
    await expect(batch).toContainText('已选 2 份材料')
    await button('批量删除').click()
    const confirmBatch = page.getByRole('dialog', { name: '批量删除' })
    await expect(confirmBatch).toContainText('删除选中的 2 份资料？')
    await confirmBatch.getByRole('button', { name: '取消' }).click()
    await expect(standalone.getByRole('checkbox')).toBeChecked()
    await button('批量删除').click()
    await button('确认删除').click()
    await expect(page.locator('.material-list-row')).toHaveCount(1)
    await button('已删除').click()
    await manage.click()
    await button('本页全选').click()
    await expect(batch).toContainText('已选 2 份材料')
    await button('批量恢复').click()
    await expect(batch).toHaveCount(0)
    await button('全部资料').click()
    await expect(page.locator('.material-list-row')).toHaveCount(3)
    await page.reload()
    await open()
    await expect(imported).toBeVisible()
    await expect(standalone).toBeVisible()
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '概览' }).click()
    await create('线性代数', true)
    const scopes = page.getByRole('navigation', { name: '材料浏览方式' })
    await expect(scopes.locator('button[aria-pressed]')).toHaveText(['全部资料', '当前任务', '已使用', '未使用', '已删除', /^导入记录/])
    await expect(button('任务资源')).toHaveCount(0)
    await expect(page.locator('.materials-page details, .materials-page summary')).toHaveCount(0)
    await expect(page.getByRole('group',{name:'独立的复习资料'})).toContainText('绑定')
    await manage.click()
    await button('本页全选').click()
    await button('绑定 (3)').click()
    await expect(standalone).toContainText('取消绑定')
    await manage.click()
    await button('本页全选').click()
    await button('批量删除').click()
    await expect(confirmBatch).toContainText('将解除 3 条任务绑定。')
    await page.keyboard.press('Escape')
    await button('解绑 (3)').click()
    await expect(link).toBeEnabled()
    await expect(link).not.toBeChecked()
    if (transport === 'web') {
      let rejected = false, blocked = false
      await page.route('**/_pliuna/request', async route => {
        const input = route.request().postDataJSON()
        if (input.type === 'host.library' && input.action === 'bind' && !rejected) {
          rejected = true
          return route.fulfill({ json: { ok: false, error: { code: 'READ_ONLY', message: '任务只读' } } })
        }
        if (input.type === 'host.library' && input.action === 'remove_preview' && !blocked) {
          blocked = true
          const response = await route.fetch()
          const json = await response.json()
          json.data.can_remove = false
          return route.fulfill({ response, json })
        }
        return route.continue()
      })
      await link.click()
      await expect(page.locator('.global-library [role=alert]')).toContainText('任务只读')
      await expect(link).toBeEnabled()
      await expect(link).not.toBeChecked()
      await standalone.getByRole('button', { name: '删除资料' }).click()
      await expect(button('确认删除')).toBeDisabled()
      await page.getByRole('dialog', { name: '删除资料' }).getByText('取消').click()
      await expect(link).not.toBeChecked()
    }
    await link.press('Space')
    await expect(link).toBeChecked()
    await link.click()
    await expect(link).not.toBeChecked()
    await button('选择文件导入').click()
    await expect(page.getByText('已复用 2 份已有资料。')).toBeVisible()
    await expect(imported).toContainText('取消绑定')
    await expect(page.locator('.material-list-row')).toHaveCount(3)
    await writeFile(file, '修改后的内容')
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, file)
    await button('选择文件导入').click()
    await expect(imported).toHaveCount(2)
    await expect(page.getByText('已复用 2 份已有资料。')).toHaveCount(0)
    await button('粘贴文本').click()
    const title = '矩阵与特征值笔记'
    const card = page.getByRole('group', { name: title })
    await page.getByLabel('材料名称').fill(title)
    const longQuery = '非零特征向量经过变换后仍在原来的直线上。' + '矩阵变换'.repeat(350) + '结尾'
    await page.getByLabel('添加为材料的文本').fill(longQuery)
    await button('将文本保存为材料').click()
    await expect(card).toContainText('取消绑定')
    await expect(card).toContainText('已解析')
    await scopes.getByRole('button', { name: /^导入记录/ }).click()
    await expect(page.getByRole('region', { name: '导入操作' })).toContainText(title)
    await page.locator('.material-operation-toggle').filter({ hasText: title }).click()
    await button('查看关联材料').click()
    await expect(page.getByRole('dialog', { name: '资料详情' })).toContainText('特征向量')
    await page.keyboard.press('Escape')
    await button('未使用').click()
    await expect(standalone).toBeVisible()
    await expect(card).toHaveCount(0)
    await button('当前任务').click()
    await expect(card).toHaveCount(1)
    const librarySearch = page.getByLabel('搜索资料', { exact: true })
    await librarySearch.fill(longQuery + '不匹配')
    await expect(page.getByText('没有匹配的资料', { exact: true })).toBeVisible()
    await librarySearch.fill(longQuery)
    await expect(librarySearch).toHaveValue(longQuery)
    await card.getByText(title).click()
    await button('来源与记录').click()
    await button('正文分段读取').click()
    await button('读取选定正文').click()
    await expect(page.getByRole('region', { name: '正文分段读取' })).toContainText('特征向量')
    await button('提取正文').click()
    await expect(page.getByLabel('提取正文')).toContainText('特征向量')
    await button('摘要').click()
    await expect(page.getByLabel('资料详情').getByRole('status')).toHaveText('请先在设置中配置 AI 主模型。')
    await expect(button('生成摘要')).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('library-process.png') })
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog', { name: '资料详情' })).toHaveCount(0)
    await create('考前复习')
    await button('当前任务').click()
    await expect(page.getByText(/尚未绑定资料/)).toBeVisible()
    await button('已使用').click()
    await expect(card.locator('.library-usage')).toHaveText('已使用')
    await expect(standalone).toHaveCount(0)
    await button('未使用').click()
    await expect(standalone).toBeVisible()
    await expect(card).toHaveCount(0)
    await button('全部资料').click()
    await expect(card).toBeVisible()
    await expect(card.getByText(title)).toBeVisible()
    await page.screenshot({ path: info.outputPath('library-usage.png') })
    await button('粘贴文本').click()
    await page.getByLabel('材料名称').fill('复习资料副本')
    await page.getByLabel('添加为材料的文本').fill('独立的复习资料')
    await button('将文本保存为材料').click()
    await expect(page.getByText('已复用 1 份已有资料。')).toBeVisible()
    await expect(standalone).toContainText('取消绑定')
    await expect(standalone.locator('.library-usage')).toHaveText('当前任务')
    const badgeColumn = (row: typeof card) => row.locator('.library-usage').evaluate(badge => Math.round(badge.getBoundingClientRect().left - badge.closest('.material-list-row')!.getBoundingClientRect().left))
    expect(await badgeColumn(card)).toBe(await badgeColumn(standalone))
    if (transport === 'web') {
      const originalSize = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
      await page.setViewportSize({ width: 390, height: 844 })
      await expect(page.locator('.shell-bottom')).toBeVisible()
      await expect.poll(columns).toBe(1)
      await expect(card.getByText(title)).toBeVisible()
      await expect(card.getByRole('button', { name: '绑定并引用' })).toBeVisible()
      expect(await card.evaluate(row => row.scrollWidth <= row.clientWidth + 1)).toBe(true)
      await page.screenshot({ path: info.outputPath('library-narrow.png') })
      await page.setViewportSize(originalSize)
      await expect(page.locator('.shell-bottom')).toBeHidden()
    }
    await expect(page.getByRole('group', { name: '复习资料副本' })).toHaveCount(0)
    await page.getByLabel('搜索资料', { exact: true }).fill('特征值')
    await page.locator('#message').fill('对比两份资料')
    await card.getByRole('button', { name: '绑定并引用' }).click()
    await expect(card).toContainText('取消绑定')
    await expect(card.locator('.library-usage')).toHaveText('当前任务×2')
    await expect(card.getByRole('button', { name: '已引用' })).toBeDisabled()
    await librarySearch.fill('')
    await standalone.getByRole('button', { name: '引用到 Agent' }).click()
    await expect(page.locator('#message')).toHaveValue('对比两份资料')
    await expect(page.locator('.composer .passage-reference')).toHaveCount(2)
    await button(`取消绑定 ${title}`).click()
    await expect(page.locator('.composer .passage-reference')).toHaveCount(1)
    await page.reload()
    await open()
    await button('当前任务').click()
    await card.getByText(title).click()
    await expect(page.getByLabel('材料正文')).toContainText('非零特征向量')
    await expect(page.getByLabel('资料详情')).toContainText('已绑定 2 个任务')
    await page.screenshot({ path: info.outputPath('library-bound.png') })
    await page.locator('#message').fill('未发送的草稿')
    await button('针对资料提问').click()
    await expect(page.locator('#message')).toHaveValue(`未发送的草稿\n请根据《${title}》回答：`)
    await expect(page.locator('.composer-materials')).toContainText(title)
    await page.locator('#message').fill('')
    await button(`取消绑定 ${title}`).click()
    await card.getByText(title).click()
    await button('用这份资料出题').click()
    await expect(page.locator('#message')).toHaveValue(`请根据《${title}》出两道练习题。`)
    const archived = await page.evaluate(async () => {
      const tasks = await window.pliuna.request({ type: 'host.tasks' })
      if (!tasks.ok) throw Error(tasks.error.code)
      const original = (tasks.data as { id: string; title: string }[]).find(task => task.title === '线性代数')!
      return window.pliuna.request({ type: 'host.task.organize', task_id: original.id, field: 'archived', value: true })
    })
    expect(archived).toMatchObject({ ok: true, data: { archived: true } })
    await card.getByRole('button', { name: '删除资料' }).click()
    await expect(page.getByRole('dialog', { name: '删除资料' })).toContainText('解除 2 个任务的绑定')
    await expect(button('确认删除')).toBeEnabled()
    await page.screenshot({ path: info.outputPath('library-delete.png') })
    await button('确认删除').click()
    await expect(card).toHaveCount(0)
    await expect(page.locator('.composer-materials')).toHaveCount(0)
    await button('已删除').click()
    await button('恢复资料').click()
    await expect(card).toHaveCount(0)
    await button('全部资料').click()
    await expect(card.getByText('绑定', { exact: true })).toBeVisible()
    await expect(card.getByRole('switch')).not.toBeChecked()
    if (transport === 'web') {
      await app.evaluate((_electron, directory) => {
        const Database = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json')('better-sqlite3')
        const database = new Database(directory + '/pliuna.sqlite', { fileMustExist: true })
        try { database.prepare("DELETE FROM library_jobs WHERE state='done'").run() }
        finally { database.close() }
      }, directory)
      await page.setViewportSize({ width: 1840, height: 880 })
      await button('刷新列表').click()
      const start = standalone.getByRole('button', { name: '开始处理' })
      await expect(start).toBeVisible()
      await expect(standalone).toContainText('未处理')
      await expect(standalone.locator('.library-usage')).toHaveText('当前任务')
      const rowHeight = () => standalone.evaluate(row => row.clientHeight)
      const height = await rowHeight()
      expect(height).toBeLessThan(120)
      expect(await columns()).toBe(4)
      const positions = await page.locator('.material-list-row').evaluateAll(cards => cards.map(card => {
        const bounds = card.getBoundingClientRect()
        return { top: Math.round(bounds.top), height: card.clientHeight, overflow: card.scrollWidth > card.clientWidth + 1 }
      }))
      expect(positions.filter(position => position.top === positions[0]!.top)).toHaveLength(4)
      await page.locator('.global-library').screenshot({ path: info.outputPath('library-unprocessed.png') })
      for (const position of positions) expect(position).toMatchObject({ height, overflow: false })
      await start.click()
      await expect(standalone).toContainText('已解析')
      expect(await rowHeight()).toBe(height)
      await expect(card.getByRole('button', { name: '开始处理' })).toBeVisible()
      await expect(card.getByRole('switch')).toBeDisabled()
      await expect(card.getByRole('button', { name: '绑定并引用' })).toBeDisabled()
    }
    if (transport === 'desktop' && process.platform === 'darwin') {
      const image = await page.evaluate(() => {
        const canvas = document.createElement('canvas')
        canvas.width = 900; canvas.height = 240
        const context = canvas.getContext('2d')!
        context.fillStyle = 'white'; context.fillRect(0,0,900,240)
        context.fillStyle = 'black'; context.font = 'bold 70px Helvetica'; context.fillText('LINEAR ALGEBRA',40,140)
        return canvas.toDataURL().split(',')[1]!
      })
      const files = [join(directory,'课堂.png'),join(directory,'空白.pdf'),join(directory,'损坏.pdf')]
      await writeFile(files[0]!,Buffer.from(image,'base64')); await writeFile(files[1]!,pdfFixture([''])); await writeFile(files[2]!,'not pdf')
      await page.evaluate(() => {
        const input = document.createElement('input'); input.type = 'file'; input.multiple = true; input.id = 'drop-test'
        document.body.append(input)
      })
      await page.locator('#drop-test').setInputFiles(files)
      await page.evaluate(() => {
        const dataTransfer = new DataTransfer()
        for (const file of Array.from(document.querySelector<HTMLInputElement>('#drop-test')!.files!)) dataTransfer.items.add(file)
        window.dispatchEvent(new DragEvent('dragover',{ dataTransfer, cancelable:true }))
      })
      await expect(page.locator('.library-drop')).toContainText('松开即可导入并绑定到当前任务')
      await page.evaluate(() => {
        const dataTransfer = new DataTransfer()
        for (const file of Array.from(document.querySelector<HTMLInputElement>('#drop-test')!.files!)) dataTransfer.items.add(file)
        window.dispatchEvent(new DragEvent('drop',{ dataTransfer, cancelable:true }))
      })
      await expect(button('用 OCR 重试')).toBeVisible({ timeout: 12000 })
      await expect(page.getByRole('group',{name:'损坏.pdf'})).toContainText('文件损坏')
      await expect(page.getByRole('group',{name:'课堂.png'})).toContainText('OCR 识别',{ timeout:15000 })
      await page.screenshot({ path: info.outputPath('library-failure.png') })
      await page.getByText('课堂.png',{exact:true}).click()
      await expect(page.getByRole('img', { name: '课堂.png' })).toBeVisible()
      await page.getByText('提取正文', { exact:true }).click()
      await expect(page.getByLabel('提取正文')).toContainText('ALGEBRA')
    }
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

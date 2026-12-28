import { openPublishedContent, test } from '../helpers/desktop-learning-model'
import { _electron as electron, expect, type Page } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { chooseTheme, closeSettings, openSettings } from '../helpers/settings-ui'

const executablePath: string = createRequire(import.meta.url)('electron')
async function metrics(page: Page) {
  return page.evaluate(() => ({
    left: document.querySelector('#pane-left')!.getBoundingClientRect().width,
    right: document.querySelector('#pane-right')!.getBoundingClientRect().width,
    task: parseFloat(getComputedStyle(document.querySelector('.task-row')!).fontSize),
    heading: parseFloat(getComputedStyle(document.querySelector('.view-boundary>div')!.shadowRoot!.querySelector('h2')!).fontSize),
    input: parseFloat(getComputedStyle(document.querySelector('.view-boundary>div')!.shadowRoot!.querySelector('textarea')!).fontSize)
  }))
}

test('text size scales UI and managed text without remounting drafts, then persists across restart', async ({ reflectionModel }) => {
  test.setTimeout(60000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-text-size-'))
  const launch = () => electron.launch({ executablePath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root } })
  let app = await launch()
  try {
    let page = await app.firstWindow()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await expect(page.locator('.shell-grid')).toBeVisible()
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('文字大小验证')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await chooseTheme(page, 'graphite')
    await reflectionModel(page)
    await page.getByLabel('想从哪里开始？').fill('生成可编辑内容')
    await page.getByRole('button', { name: /发送消息/ }).click()
    await openPublishedContent(page); await expect(page.getByRole('heading', { name: '思考与记录' })).toBeVisible()
    await page.getByLabel('你的想法').fill('调整字号后保留的正文草稿')
    await page.getByLabel('你的想法').evaluate(el => el.setAttribute('data-retained-editor', 'yes'))
    await page.getByLabel('想从哪里开始？').fill('调整字号后保留的请求草稿')
    await page.getByLabel('想从哪里开始？').evaluate(el => el.setAttribute('data-retained-editor', 'yes'))
    const initial = await metrics(page)
    expect(initial).toMatchObject({ left: 232, right: 380, task: 14, heading: 22 })
    await openSettings(page, '外观')
    await expect(page.getByRole('radio', { name: '100%（默认）', exact: true })).toBeChecked()
    for (const size of [90, 100, 110, 125, 140]) {
      await page.getByRole('radio', { name: size === 100 ? '100%（默认）' : `${size}%`, exact: true }).check()
      await expect.poll(async () => (await metrics(page)).heading).toBeCloseTo(initial.heading * size / 100, 1)
      const scaled = await metrics(page)
      expect(scaled.left).toBe(initial.left); expect(scaled.right).toBe(initial.right)
      for (const field of ['task', 'input'] as const) expect(scaled[field]).toBeCloseTo(initial[field] * size / 100, 1)
    }
    // Native radio buttons keep arrow-key navigation and selection together.
    await page.getByRole('radio', { name: '140%', exact: true }).focus()
    await page.keyboard.press('ArrowLeft')
    await expect(page.getByRole('radio', { name: '125%', exact: true })).toBeChecked()
    await page.getByRole('radio', { name: '140%', exact: true }).check()
    await page.screenshot({ path: test.info().outputPath('pliuna-text-size-desktop.png') })
    await closeSettings(page)
    for (const name of ['你的想法', '想从哪里开始？']) {
      await expect(page.getByLabel(name)).toHaveAttribute('data-retained-editor', 'yes')
      await expect(page.getByLabel(name)).toHaveValue(name === '你的想法' ? '调整字号后保留的正文草稿' : '调整字号后保留的请求草稿')
    }
    await chooseTheme(page, 'paper')
    expect((await metrics(page)).heading).toBeCloseTo(22 * 1.4, 1)
    await openSettings(page, '外观')
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(390, 850))
    await expect(page.getByRole('radio', { name: '140%', exact: true })).toBeChecked()
    const categories = page.getByRole('navigation', { name: '设置分类' })
    await expect(categories.getByRole('button')).toHaveText(['通用', '外观', 'AI 模型', '技能', '插件', '学习', '数据与隐私', '关于'])
    await expect(categories).toHaveCSS('overflow-x', 'auto')
    const lastCategory = categories.getByRole('button').last()
    await lastCategory.scrollIntoViewIfNeeded()
    await expect(lastCategory).toBeInViewport({ ratio: 0.99 })
    await categories.getByRole('button', { name: '外观' }).scrollIntoViewIfNeeded()
    expect(await page.locator('.settings-content').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.getByRole('radio', { name: '140%', exact: true }).scrollIntoViewIfNeeded()
    await page.screenshot({ path: test.info().outputPath('pliuna-text-size-mobile.png') })
    await closeSettings(page)
    await expect(page.getByRole('status').filter({ hasText: /^已保存$/ })).toBeVisible()
    expect(errors).toEqual([])
    await app.close(); app = await launch(); page = await app.firstWindow()
    await openSettings(page, '外观')
    await expect(page.getByRole('radio', { name: '140%', exact: true })).toBeChecked()
    expect(await page.locator('.settings-page h1').evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeCloseTo(20 * 1.4, 1)
    // Invalid persisted values must fall back to the original baseline.
    await page.evaluate(() => localStorage.setItem('pliuna-text-size', '999'))
    await page.reload()
    await openSettings(page, '外观')
    await expect(page.getByRole('radio', { name: '100%（默认）', exact: true })).toBeChecked()
  } finally {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(window => window.destroy())).catch(() => {})
    await app.close(); await rm(root, { recursive: true, force: true })
  }
})

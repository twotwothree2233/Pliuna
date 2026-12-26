import { chooseTheme } from '../helpers/settings-ui'
import { openAttachments } from '../helpers/agent-ui'
import { _electron as electron, expect, test, type Page } from '@playwright/test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const executablePath: string = createRequire(import.meta.url)('electron')
async function widths(page: Page) {
  return page.evaluate(() => {
    const width = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().width
    return { left: width('#pane-left'), center: width('.shell-main'), right: width('#pane-right'), total: width('.shell-grid') }
  })
}
async function dragSeparator(page: Page, side: 'left' | 'right', offset: number) {
  const box = (await page.locator(`.shell-split.${side}`).boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down(); await page.mouse.move(box.x + box.width / 2 + offset, box.y + box.height / 2, { steps: 8 })
  await page.mouse.up()
}

test('resizes real workspace, collapses panes and retains task input across full-width narrow views', async () => {
  test.setTimeout(60000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-layout-'))
  const app = await electron.launch({ executablePath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: root } })
  const page = await app.firstWindow(), errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1440, 900))
    await expect(page.locator('.shell-grid')).toBeVisible()
    await expect.poll(async () => (await widths(page)).left).toBe(232)
    await page.getByRole('button', { name: '新建学习任务', exact: true }).click()
    await page.getByLabel('任务名称').fill('布局交互验证')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const input = page.getByRole('textbox', { name: '想从哪里开始？' })
    await input.fill('关闭面板后保留的草稿')
    const material = join(root, 'layout-material.txt')
    await writeFile(material, '仅用于验证关闭侧栏后保留材料绑定')
    await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, material)
    await openAttachments(page)
    await page.getByRole('button', { name: '选择新文件并绑定请求' }).click()
    const selected = page.getByRole('dialog', { name: '本次请求材料', exact: true }).locator('li').filter({ hasText: 'layout-material.txt' })
    await expect(selected).toBeVisible()
    await page.getByRole('button', { name: '完成选择', exact: true }).click()
    // Identity detects accidental unmount/recreation even when React restores text.
    await input.evaluate(element => element.setAttribute('data-retained-editor', 'yes'))
    await dragSeparator(page, 'left', 70)
    await expect.poll(async () => (await widths(page)).left).toBeCloseTo(302, 0)
    await dragSeparator(page, 'right', -80)
    await expect.poll(async () => (await widths(page)).right).toBeCloseTo(460, 0)
    await page.locator('#toggle-left').click(); await page.locator('#toggle-right').click()
    await expect(page.locator('#pane-left')).toHaveCSS('width', '56px'); await expect(page.locator('#pane-right')).toBeHidden()
    await expect(page.locator('.shell-split')).toHaveCount(0)
    const closed = await widths(page); expect(closed.center).toBeGreaterThanOrEqual(closed.total - 100)
    await page.locator('#toggle-right').click(); await page.getByRole('button', { name: '展开左栏' }).click()
    await expect(input).toHaveValue('关闭面板后保留的草稿')
    await expect(input).toHaveAttribute('data-retained-editor', 'yes')
    await page.locator('.composer-materials .passage-chip').click()
    await expect(selected).toBeVisible()
    await page.getByRole('button', { name: '完成选择', exact: true }).click()
    expect((await widths(page)).left).toBeCloseTo(302, 0); expect((await widths(page)).right).toBeCloseTo(460, 0)
    const leftSeparator = page.locator('.shell-split.left')
    await leftSeparator.press('ArrowRight')
    await expect(leftSeparator).toHaveAttribute('aria-valuenow', '312')
    await leftSeparator.press('Home')
    await expect(leftSeparator).toHaveAttribute('aria-valuenow', '232')
    await dragSeparator(page, 'left', 230)
    await expect(leftSeparator).toHaveAttribute('aria-valuenow', '420')
    await leftSeparator.dblclick()
    const rightSeparator = page.locator('.shell-split.right')
    await dragSeparator(page, 'right', 200)
    await expect(rightSeparator).toHaveAttribute('aria-valuenow', '300')
    await page.evaluate(() => document.documentElement.style.setProperty('--text-scale', '1.4'))
    const send = page.getByRole('button', { name: '发送消息', exact: true })
    const actionRow = page.locator('.composer-input-actions')
    const metrics = () => input.evaluate((element: HTMLTextAreaElement) => {
      const { clientHeight, scrollHeight, clientWidth, scrollWidth, scrollTop } = element
      return { clientHeight, scrollHeight, clientWidth, scrollWidth, scrollTop, start: element.selectionStart, end: element.selectionEnd }
    })
    const compact = (await metrics()).clientHeight
    const longDraft = ['开头', ...Array.from({ length: 24 }, (_, i) => `段落 ${i + 1}`), 'W'.repeat(1500), '结尾'].join('\n')
    await input.fill('')
    await input.focus()
    await app.evaluate(({ BrowserWindow, clipboard }, value) => {
      clipboard.writeText(value); BrowserWindow.getAllWindows()[0]!.webContents.paste()
    }, longDraft)
    await expect(input).toHaveValue(longDraft)
    const checkLongDraft = async () => {
      const grown = await metrics()
      expect(grown.clientHeight).toBeGreaterThan(compact)
      expect(grown.clientHeight).toBeLessThanOrEqual(280)
      expect(grown.scrollHeight).toBeGreaterThan(grown.clientHeight)
      expect(grown.scrollWidth).toBeLessThanOrEqual(grown.clientWidth + 1)
      const [pane, actions, button] = await Promise.all([page.locator('#pane-right').boundingBox(), actionRow.boundingBox(), send.boundingBox()])
      expect(actions!.y + actions!.height).toBeLessThanOrEqual(pane!.y + pane!.height)
      expect(button!.x + button!.width).toBeLessThanOrEqual(actions!.x + actions!.width + 1)
      await expect(actionRow.locator('.composer-usage')).toHaveCount(0)
    }
    await checkLongDraft()
    const docStart = process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home'
    const docEnd = process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End'
    await input.press(docStart)
    expect(await metrics()).toMatchObject({ start: 0, scrollTop: 0 })
    await input.press(docEnd)
    const end = await metrics()
    expect(end.start).toBe(longDraft.length)
    expect(end.scrollHeight - end.clientHeight - end.scrollTop).toBeLessThanOrEqual(2)
    await input.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(3, 17))
    await dragSeparator(page, 'right', -35)
    await expect(input).toBeFocused()
    expect(await metrics()).toMatchObject({ start: 3, end: 17 })
    const mobile = page.getByRole('navigation', { name: '主导航' })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(700, 800))
    await expect(page.locator('#pane-right')).toBeHidden()
    await mobile.getByRole('button', { name: '学习 Agent', exact: true }).click()
    await expect(page.locator('#pane-right')).toBeVisible()
    await expect(page.locator('main')).toHaveAttribute('inert', '')
    await page.getByRole('button', { name: '更多 Agent 操作', exact: true }).click()
    await expect(page.getByRole('menuitem', { name: '任务模型用量', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menu')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '更多 Agent 操作', exact: true })).toBeFocused()
    await expect(input).toBeVisible()
    await expect(input).toHaveValue(longDraft)
    await expect(input).toHaveAttribute('data-retained-editor', 'yes')
    expect(await metrics()).toMatchObject({ start: 3, end: 17 })
    await checkLongDraft()
    await input.fill('关闭面板后保留的草稿')
    await expect(page.locator('.composer-materials')).toContainText('layout-material.txt')
    await page.evaluate(() => document.documentElement.style.setProperty('--text-scale', '1'))
    await page.getByLabel('收起Agent 栏').click()
    await expect(page.locator('#pane-right')).toBeHidden()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(390, 700))
    await page.getByLabel('切换任务栏').click()
    await expect(page.locator('#pane-left')).toBeVisible()
    await page.getByLabel('收起任务栏').click()
    await mobile.getByRole('button', { name: '学习 Agent', exact: true }).click()
    await expect(page.locator('#pane-right')).toBeVisible()
    await expect(page.locator('#pane-left')).toBeHidden()
    expect((await page.locator('#pane-right').boundingBox())!.width).toBe(390)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.screenshot({ path: test.info().outputPath('pliuna-workspace-narrow.png') })
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1320, 860))
    await expect(page.locator('#pane-left')).toBeVisible()
    await expect(page.locator('#pane-right')).toBeVisible()
    await expect(input).toHaveValue('关闭面板后保留的草稿')
    await expect(input).toHaveAttribute('data-retained-editor', 'yes')
    await rightSeparator.dblclick()
    await page.screenshot({ path: test.info().outputPath('pliuna-workspace-desktop.png') })
    for (const theme of ['night', 'paper', 'forest', 'sky', 'sunset', 'graphite']) {
      await chooseTheme(page, theme)
      expect(await widths(page)).toMatchObject({ left: 232, right: 380 })
    }
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.getByLabel('收起Agent 栏').click()
    await expect(page.locator('#pane-right')).toBeHidden()
    await page.getByLabel('打开Agent 栏').click()
    await expect(input).toHaveValue('关闭面板后保留的草稿')
    await expect(input).toHaveAttribute('data-retained-editor', 'yes')
    await expect(page.locator('.composer-materials')).toContainText('layout-material.txt')
    expect(errors).toEqual([])
  } finally {
    // The selected request material deliberately leaves beforeunload protection active.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(window => window.destroy())).catch(() => {})
    await app.close()
  }
})

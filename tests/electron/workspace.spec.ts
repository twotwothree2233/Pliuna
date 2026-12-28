import { openPublishedContent, test } from '../helpers/desktop-learning-model'
import { expectedTitlebarHeight, showTaskTools } from '../helpers/workspace-ui'
import { chooseTheme, openSettings } from '../helpers/settings-ui'
import { _electron as electron, expect } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
const electronPath: string = createRequire(import.meta.url)('electron')

test('shared UI keeps task creation errors inside the dialog and preserves the name', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-create-error-'))
  const app = await electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: directory } })
  try {
    const page = await app.firstWindow()
    await expect(page.getByRole('heading', { name: '尚无任务', exact: true })).toBeVisible()
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('pliuna:request')
      ipcMain.handle('pliuna:request', () => ({ ok: false, error: { code: 'OFFLINE', message: 'Test runtime unavailable' } }))
    })
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('保留未提交任务名')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建任务' })
    await expect(dialog.getByRole('alert')).toContainText('OFFLINE')
    await expect(page.getByLabel('任务名称')).toHaveValue('保留未提交任务名')
    await expect(dialog.getByRole('button', { name: '创建任务', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    await expect(page.getByLabel('任务名称')).toHaveValue('保留未提交任务名')
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

test('desktop workspace: exact theme geometry, real navigation, per-task composer and keyboard', async ({ reflectionModel }) => {
  test.setTimeout(90000)
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-workspace-'))
  const app = await electron.launch({ executablePath: electronPath, args: ['.'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '', PLIUNA_TEST_DATA: directory } })
  try {
    const page = await app.firstWindow(), errors: string[] = []
    page.setDefaultTimeout(5000)
    page.on('pageerror', e => errors.push(e.message))
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect(page.getByRole('heading', { name: '尚无任务', exact: true })).toBeVisible()
    await expect(page.getByText('让学习，')).toHaveCount(0)
    await expect(page.locator('body')).toHaveAttribute('data-theme', await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'))
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await expect(page.getByLabel('任务名称')).toBeFocused()
    await page.getByLabel('任务名称').fill('事务与持久化')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await showTaskTools(page)
    await expect(page.getByRole('heading', { name: '事务与持久化', exact: true })).toBeVisible()
    const titleHeight = await expectedTitlebarHeight(page)
    for (const [theme, scheme, accent] of [
      ['night', 'dark', '#9ca4ff'], ['forest', 'dark', '#50cbb6'], ['sunset', 'dark', '#fa8da0'], ['candle', 'dark', '#f0b44c'],
      ['paper', 'light', '#985e06'], ['sakura', 'light', '#be344e'], ['mint', 'light', '#0e7867'], ['snow', 'light', '#525ad6']
    ] as const) {
      await chooseTheme(page, theme)
      const actual = await page.evaluate(() => {
        const size = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
        const style = getComputedStyle(document.body)
        return { left: size('.sidebar').width, right: size('.agent').width, title: size('.shell-tabs').height,
          center: size('.shell-main').width, scheme: style.colorScheme, accent: style.getPropertyValue('--accent').trim().toLowerCase() }
      })
      expect(actual).toEqual({ left: 232, right: 380, title: titleHeight, center: 828, scheme, accent })
    }
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect(page.locator('body')).toHaveAttribute('data-theme', 'light')
    await chooseTheme(page, 'graphite')
    await page.getByLabel('想从哪里开始？').fill('第一任务尚未发送的目标')
    await page.keyboard.press('ControlOrMeta+n')
    await expect(page.getByRole('dialog', { name: '新建任务' })).toBeVisible()
    await page.getByLabel('任务名称').fill('版本与权限')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await expect(page.locator('.task-row[aria-current=page]')).toContainText('版本与权限')
    await showTaskTools(page)
    await expect(page.getByRole('heading', { name: '版本与权限', exact: true })).toBeVisible()
    await expect(page.getByLabel('想从哪里开始？')).toHaveValue('')
    await page.getByRole('button', { name: /事务与持久化/ }).click()
    await expect(page.getByLabel('想从哪里开始？')).toHaveValue('第一任务尚未发送的目标')
    await page.locator('.sidebar-all').click()
    await page.getByLabel('筛选任务').fill('权限')
    await expect(page.locator('#pane-left').getByRole('button', { name: '版本与权限' })).toBeVisible()
    await expect(page.locator('#pane-left').getByRole('button', { name: '事务与持久化' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(page.locator('.task-row')).toHaveCount(2)
    await openSettings(page, '权限与审批')
    await page.getByRole('dialog').getByRole('searchbox', { name: '搜索设置' }).focus()
    await page.keyboard.press('Shift+Tab')
    await expect(page.getByRole('button', { name: /^返回工作台/ })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await openSettings(page, '模型服务')
    await page.getByRole('button', { name: /^返回工作台/ }).click()
    await reflectionModel(page)
    await page.getByLabel('想从哪里开始？').fill('请解释事务中的持久性')
    await page.getByRole('button', { name: /发送消息/ }).click()
    await openPublishedContent(page); await expect(page.getByRole('heading', { name: '思考与记录' })).toBeVisible()
    await page.screenshot({ path: join(tmpdir(), 'pliuna-workspace-graphite.png') })
    await chooseTheme(page, 'paper')
    await page.screenshot({ path: join(tmpdir(), 'pliuna-workspace-paper.png') })
    await chooseTheme(page, 'dusk')
    await page.screenshot({ path: join(tmpdir(), 'pliuna-workspace-dusk.png') })
    await page.setViewportSize({ width: 720, height: 900 })
    const narrow = page.getByRole('navigation', { name: '主导航' })
    await expect(narrow).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.setViewportSize({ width: 390, height: 900 })
    await page.getByLabel('切换任务栏').click()
    await expect(page.locator('.sidebar-all')).toBeVisible()
    await page.getByRole('button', { name: /版本与权限/ }).click()
    await expect(page.locator('.task-row[aria-current=page]')).toContainText('版本与权限')
    await showTaskTools(page)
    await expect(page.getByRole('heading', { name: '版本与权限' })).toBeVisible()
    await narrow.getByRole('button', { name: '学习 Agent', exact: true }).click()
    await expect(page.getByLabel('想从哪里开始？')).toBeVisible()
    await page.keyboard.press('ControlOrMeta+j')
    await expect(page.getByLabel('想从哪里开始？')).not.toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(errors).toEqual([])
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostCapabilities, HostRequest, Snapshot } from '../../src/shared/types'

for (const transport of ['desktop', 'web']) test(`task edit: ${transport} preserves drafts and receipts`, async ({}, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-edit-'))
  const launch = () => electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: {
    ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory,
    PLIUNA_WEB: transport === 'web' ? '1' : '', PLIUNA_WEB_PORT: '0'
  } })
  let app = await launch()
  try {
    let page = await app.firstWindow()
    page.setDefaultTimeout(4000)
    const request = (input: HostRequest) => page.evaluate(value => window.pliuna.request(value), input)
    await expect(page.locator('.shell-connection')).toHaveAttribute('title', /v\d+\./)
    expect(await page.evaluate(() => window.pliuna.transport ?? 'desktop')).toBe(transport)
    const capabilities = await request({ type: 'host.capabilities' })
    const created = await request({ type: 'task.create', title: '原始任务' })
    if (!created.ok || !capabilities.ok) throw Error('setup failed')
    const host = capabilities.data as HostCapabilities
    const { task } = created.data as Snapshot
    const rename = { type: 'host.task.edit', action: 'rename', task_id: task.id, expected_revision: task.revision,
      expected_epoch: host.runtime_epoch, workspace_generation: host.workspace_generation, operation_key: 'other-window', title: '另一窗口' } as const
    const status = { type: 'host.operation.status', workspace_generation: host.workspace_generation, operation_key: rename.operation_key } as const
    expect(await request(status)).toMatchObject({ ok: true, data: { state: 'unknown' } })
    expect(await request({ ...rename, title: '  ' })).toMatchObject({ ok: false })
    expect(await request({ ...rename, expected_epoch: 'expired' })).toMatchObject({ ok: false, error: { code: 'STALE_WORKSPACE' } })
    await page.reload()
    await page.locator('.task-row').click()
    await expect(page.locator('.task-row')).toHaveAttribute('aria-current', 'page')
    await page.locator('.shell-tabs').click({ button: 'right', position: { x: 5, y: 5 } })
    const menu = page.getByRole('menu', { name: '快捷菜单' })
    await expect(menu).toBeVisible()
    await expect(menu.getByRole('menuitem', { name: /^(风格|颜色)$/ })).toHaveCount(0)
    await expect(menu.getByText('重点色', { exact: true })).toHaveCount(0)
    await menu.getByRole('menuitem', { name: '切换视图' }).hover()
    await expect(menu.getByRole('menuitem', { name: '资料' })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await page.locator('.task-row').focus()
    await page.keyboard.press('Shift+F10')
    await page.keyboard.insertText('重命名')
    await expect(page.getByRole('menuitem')).toHaveCount(1)
    await page.keyboard.press('Enter')
    const input = page.getByLabel('重命名任务')
    await expect(input).toBeVisible()
    await input.click({ button: 'right' })
    await expect(page.getByRole('menu')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.keyboard.press('F2')
    await input.fill('不保存')
    await input.press('Escape')
    await expect(page.locator('.task-name')).toHaveText(task.title)
    await page.locator('.task-row').click({ button: 'right' })
    await page.screenshot({ path: info.outputPath('menu.png'), animations: 'disabled' })
    await page.getByRole('menuitem', { name: '重命名' }).click()
    await input.fill('  我的草稿  ')
    const result = await request(rename)
    expect(result).toMatchObject({ ok: true, data: { title: rename.title, revision: 2 } })
    expect(await request(rename)).toEqual(result)
    expect(await request({ ...rename, title: '覆盖' })).toMatchObject({ ok: false, error: { code: 'KEY_REUSED' } })
    expect(await request({ ...rename, operation_key: 'stale' })).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    await input.press('Enter')
    await page.getByText('保留草稿，重新核对').click()
    await expect(input).toHaveValue('  我的草稿  ')
    await input.press('Enter')
    await expect(page.locator('.task-name')).toHaveText('我的草稿')
    await page.getByText('撤销重命名').click()
    await expect(page.locator('.task-name')).toHaveText(rename.title)
    await page.getByRole('button', { name: '更多任务操作' }).click()
    await page.getByRole('menuitem', { name: '复制任务', exact: true }).click()
    await expect(page.locator('.task-name')).toHaveText([rename.title, '另一窗口（副本）'])
    await page.locator('.task-row').nth(1).click({ button: 'right' })
    await page.getByRole('menuitem', { name: '练习' }).click()
    await expect(page.locator('.task-row').nth(1)).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('navigation', { name: '练习方式' }).getByRole('button', { name: '小测验' })).toHaveAttribute('aria-pressed', 'true')
    const copy = { ...rename, expected_revision: 4, operation_key: 'copy', action: 'duplicate', include_materials: false, title: '同键重试' } as const
    const copied = await request(copy)
    expect(copied).toMatchObject({ ok: true, data: { new_task_id: expect.any(String), revision: 1 } })
    expect(await request({ ...copy, include_materials: true })).toMatchObject({ ok: false, error: { code: 'KEY_REUSED' } })
    expect(await request(copy)).toEqual(copied)
    const rows = page.locator('.task-list-item')
    await expect(rows.locator('.task-name')).toHaveText([rename.title, '另一窗口（副本）', copy.title])
    expect(await request({ type: 'host.task.organize', task_id: task.id, field: 'archived', value: true })).toMatchObject({ ok: true })
    await expect(rows.locator('.task-name')).toHaveText(['另一窗口（副本）', copy.title])
    expect(await request({ ...copy, operation_key: 'archived' })).toMatchObject({ ok: false, error: { code: 'READ_ONLY' } })
    expect(await request({ type: 'host.task.organize', task_id: task.id, field: 'archived', value: false })).toMatchObject({ ok: true })
    await expect(rows).toHaveCount(3)
    await expect(rows.last()).toHaveAttribute('draggable', 'true')
    const first = await request({ type: 'host.tasks.page', input: { kind: 'task', limit: 1 } })
    if (!first.ok) throw Error('page failed')
    const directoryPage = first.data as { order_revision: number; next_cursor: string }
    await rows.last().dragTo(rows.first(), { sourcePosition: { x: 30, y: 14 }, targetPosition: { x: 30, y: 5 } })
    await expect(page.locator('.task-name')).toHaveText([copy.title, rename.title, '另一窗口（副本）'])
    const move = { type: 'host.task.edit', action: 'move', task_id: task.id, expected_revision: 4, expected_epoch: host.runtime_epoch,
      workspace_generation: host.workspace_generation, operation_key: 'move', order_revision: directoryPage.order_revision, before_task_id: null } as const
    expect(await request(move)).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    expect(await request({ type: 'host.tasks.page', input: { kind: 'task', limit: 1, cursor: directoryPage.next_cursor } })).toMatchObject({ ok: false, error: { code: 'INVALID_CURSOR' } })
    await page.locator('.sidebar-all').click()
    await page.getByLabel('筛选任务').fill('同键')
    await expect(rows).toHaveCount(1)
    await expect(rows.first()).not.toHaveAttribute('draggable', 'true')
    await page.keyboard.press('Escape')
    await expect(rows).toHaveCount(3)
    await expect(rows.first()).toHaveAttribute('draggable', 'true')
    await rows.nth(1).locator('.task-row').press('Alt+ArrowDown')
    await expect(page.locator('.task-name')).toHaveText([copy.title, '另一窗口（副本）', rename.title])
    await app.close(); app = await launch(); page = await app.firstWindow()
    await expect(page.locator('.task-name')).toHaveText([copy.title, '另一窗口（副本）', rename.title])
    expect(await request(status)).toMatchObject({ ok: true, data: { state: 'confirmed', receipt: { title: rename.title } } })
    expect(await request(copy)).toEqual(copied)
    if (!copied.ok) throw Error('copy failed')
    const pinnedId = (copied.data as { new_task_id: string }).new_task_id
    const pageOne = async () => {
      const result = await request({ type: 'host.tasks.page', input: { kind: 'task', limit: 1 } })
      if (!result.ok) throw Error('page failed')
      return result.data as { order_revision: number; items: { id: string }[] }
    }
    const restarted = await request({ type: 'host.capabilities' })
    if (!restarted.ok) throw Error('restart failed')
    const across = { ...move, expected_epoch: (restarted.data as HostCapabilities).runtime_epoch, order_revision: (await pageOne()).order_revision,
      before_task_id: pinnedId, operation_key: 'across' }
    const moved = await request(across)
    expect(moved).toMatchObject({ ok: true, data: { order_revision: across.order_revision + 1 } })
    expect(await request(across)).toEqual(moved)
    expect((await pageOne()).items[0]?.id).toBe(task.id)
    expect(await request({ type: 'host.task.organize', task_id: pinnedId, field: 'pinned', value: true })).toMatchObject({ ok: true })
    const pinned = await pageOne()
    expect(pinned.items[0]?.id).toBe(pinnedId)
    expect(await request({ ...across, order_revision: pinned.order_revision, operation_key: 'wrong-group' })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await pageOne()).toEqual(pinned)
    expect(await request({ type: 'task.delete', task_id: (copied.data as { new_task_id: string }).new_task_id })).toMatchObject({ ok: true })
    expect(await request({ ...status, operation_key: copy.operation_key })).toMatchObject({ ok: true, data: { state: 'unknown' } })
    expect(await request(copy)).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

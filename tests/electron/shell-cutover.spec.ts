import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostCapabilities, HostRequest } from '../../src/shared/types'
import { chooseTheme, openSettings } from '../helpers/settings-ui'

test('retired switch cannot bypass preference migration or change task, queue and cards', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-cutover-'))
  const launch = (legacy = false) => {
    const packaged = legacy ? process.env.PLIUNA_COMPATIBLE_M5_EXECUTABLE : process.env.PLIUNA_CANDIDATE_EXECUTABLE
    return electron.launch({ executablePath: packaged || createRequire(import.meta.url)('electron'), args: packaged ? [] : ['.'], env: {
      ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_WEB: '', PLIUNA_TEST_DATA: directory,
      PLIUNA_SHELL: legacy ? 'legacy' : ''
    } })
  }
  let app = await launch(true)
  try {
    let page = await app.firstWindow()
    const call = <Result,>(request: HostRequest) => page.evaluate(async input => {
      const response = await window.pliuna.request(input)
      if (!response.ok) throw Error(response.error.code)
      return response.data
    }, request) as Promise<Result>
    const restart = async (legacy: boolean) => {
      await app.close()
      app = await launch(legacy)
      page = await app.firstWindow()
      await expect(page.locator('.task-row')).toHaveCount(1)
      await expect(page.locator('.app')).toHaveCount(1)
      await expect(page.locator('.app.shell')).toHaveCount(1)
    }
    await expect(page.locator('.app.shell')).toBeVisible()
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('界面切换检查')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await expect(page.locator('.task-row')).toHaveCount(1)
    const [{ id: task_id }] = await call<[{ id: string }]>({ type: 'host.tasks' })
    await openSettings(page, '外观')
    await page.getByRole('radio', { name: '110%' }).check()
    await page.keyboard.press('Escape')
    await page.evaluate(() => {
      localStorage.removeItem('pliuna-shell-v1')
      localStorage.setItem('pliuna-theme', 'paper')
    })
    await restart(false)
    await expect(page.locator('body')).toHaveAttribute('data-paper', 'sepia')
    await expect(page.locator('html')).toHaveCSS('--text-scale', '1.1')
    await page.locator('.task-row').click()
    await chooseTheme(page, 'forest')
    const { workspace_generation, runtime_epoch } = await call<HostCapabilities>({ type: 'host.capabilities' })
    const card = { type: 'host.learning.card', task_id } as const
    await call({ ...card, action: 'create', workspace_generation, expected_epoch: runtime_epoch, operation_key: crypto.randomUUID(), front: '特征值', back: '伸缩比例' })
    const records = async () => ({
      tasks: (await call<{ id: string; title: string }[]>({ type: 'host.tasks' })).map(({ id, title }) => ({ id, title })),
      requests: await call({ type: 'request.list', task_id }),
      cards: await call<{ items: unknown[] }>({ ...card, action: 'list' })
    })
    const baseline = await records()
    expect(baseline.cards.items).toHaveLength(1)
    for (const legacy of [true, false]) {
      await restart(legacy)
      expect(await records()).toEqual(baseline)
      expect((await call<HostCapabilities>({ type: 'host.capabilities' })).workspace_generation).toBe(workspace_generation)
      expect(await page.evaluate(() => localStorage.getItem('pliuna-theme'))).toBe('paper')
    }
    await expect(page.locator('body.dk[data-accent=teal][data-paper=plain]')).toHaveCount(1)
    await expect(page.locator('.task-row')).toHaveAttribute('aria-current', 'page')
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }) }
})

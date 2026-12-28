import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostCapabilities, HostRequest, Snapshot } from '../../src/shared/types'
import { localDate, type Plan, type StudyPreferences } from '../../src/shared/study-home'
import type { FlowSnapshot, FlowRateResult } from '../../src/shared/card-flow'
import type { Flashcard } from '../../src/shared/cards'
import { launchShell } from '../helpers/shell-launch'

test('overview has one next action and separates the daily goal from review', async ({}, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-overview-goal-'))
  const app = await launchShell(directory, 'web')
  try {
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1440, height: 900 })
    const home = page.locator('.study-dashboard')
    const primary = home.locator('button.primary')
    await expect(primary).toHaveCount(1)
    await expect(primary).toHaveText('创建第一个任务')
    await expect(home.locator('.home-review h2')).toHaveText('暂无待复习卡片')
    await expect(home.getByRole('button', { name: /本周掌握/ }).locator('strong')).toHaveText('0')
    const columns = () => home.locator('.home-next').evaluate(cards => getComputedStyle(cards).gridTemplateColumns.split(' ').length)
    expect(await columns()).toBe(2)
    await page.screenshot({ path: info.outputPath('empty.png'), animations: 'disabled' })
    await primary.click()
    await page.getByLabel('任务名称').fill('尚未阅读的任务')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await expect(page.locator('#message')).toBeVisible()
    await page.route('**/_pliuna/request', async route => {
      if (route.request().postDataJSON().type !== 'host.learning.dashboard') return route.continue()
      const response = await route.fetch()
      const json = await response.json()
      json.data.minutes = json.data.goal + 1
      json.data.due.cards = null
      json.data.weekly_mastered = null
      json.data.previous_week_mastered = 5
      await route.fulfill({ response, json })
    })
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '概览' }).click()
    await expect(home.locator('h1')).toContainText('已达成今日目标')
    await expect(home.locator('h1')).not.toContainText('再坚持')
    await expect(home.locator('.goal-ring')).toHaveText('100%')
    await expect(home.locator('.home-review h2')).toHaveText('暂无数据')
    const mastery = home.getByRole('button', { name: /本周掌握/ })
    await expect(mastery).toContainText('暂无数据')
    await expect(mastery).not.toContainText('-100%')
    await mastery.click()
    await expect(home.getByLabel('本周掌握明细')).toContainText('暂无数据')
    await mastery.click()
    await expect(primary).toHaveCount(1)
    await expect(primary).toHaveText('新建任务')
    await expect(home.getByRole('button', { name: '继续学习' })).toHaveCount(0)
    await expect(home.locator('.home-recent')).toContainText('尚未阅读的任务')
    await page.setViewportSize({ width: 390, height: 844 })
    await expect.poll(columns).toBe(1)
    await expect(primary).toBeInViewport()
    await page.screenshot({ path: info.outputPath('achieved-narrow.png'), animations: 'disabled' })
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('plan notifications target individual revisions and never undo into another task', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-plan-feedback-'))
  const app = await launchShell(directory, 'desktop')
  try {
    const page = await app.firstWindow()
    const plans = page.locator('.study-plans')
    const title = plans.getByLabel('计划内容')
    const checkbox = (name: string) => plans.getByRole('checkbox', { name, exact: true })
    const notices = page.locator('.pl-toast')
    const undo = (name: string) => notices.filter({ hasText: name }).getByRole('button', { name: '撤销', exact: true })
    for (const name of ['甲', '乙', '丙', '丁']) {
      await title.fill(name)
      await title.press('Enter')
      await expect(checkbox(name)).not.toBeChecked()
    }
    for (const name of ['甲', '乙', '丙', '丁']) {
      await checkbox(name).click()
      await expect(checkbox(name)).toBeChecked()
    }
    await expect(notices).toHaveCount(3)
    await expect(plans.locator('header small')).toHaveText('4 / 4')
    await expect(plans.getByText('丁', { exact: true })).toHaveCSS('text-decoration-line', 'line-through')
    await expect(undo('甲')).toHaveCount(0)
    await undo('丁').click()
    await expect(checkbox('丁')).not.toBeChecked()
    await expect(plans.locator('header small')).toHaveText('3 / 4')
    await expect(plans.getByRole('progressbar')).toHaveAttribute('value', '3')
    await expect(checkbox('丙')).toBeChecked()
    await page.reload()
    await expect(checkbox('丁')).not.toBeChecked()
    await expect(checkbox('甲')).toBeChecked()
    await checkbox('甲').click()
    await expect(checkbox('甲')).not.toBeChecked()
    await checkbox('乙').click()
    await expect(checkbox('乙')).not.toBeChecked()
    const undos = await app.evaluateHandle(({ ipcMain, app }) => {
      const handlers = (ipcMain as any)._invokeHandlers
      const request = handlers.get('pliuna:request')
      const writes: string[] = []
      handlers.set('pliuna:request', async (event: unknown, input: { type: string; action?: string; id: string }) => {
        if (input.type === 'host.learning.plan' && input.action === 'set_done') {
          writes.push(input.id)
          if (writes.length === 1) await new Promise<void>(resolve => (app as NodeJS.EventEmitter).once('release-undo', resolve))
          else handlers.set('pliuna:request', request)
        }
        return request(event, input)
      })
      return writes
    })
    await undo('甲').click()
    try {
      await expect.poll(async () => (await undos.jsonValue()).length).toBe(1)
      await undo('乙').click()
      await expect(notices.getByRole('button', { name: '正在处理…' })).toHaveCount(2)
      expect(await undos.jsonValue()).toHaveLength(1)
    } finally {
      await app.evaluate(({ app }) => app.emit('release-undo'))
    }
    await expect(checkbox('甲')).toBeChecked()
    await expect(checkbox('乙')).toBeChecked()
    expect(new Set(await undos.jsonValue()).size).toBe(2)
    await expect(notices.locator('[role=alert]')).toHaveCount(0)
    await checkbox('丁').click()
    await expect(undo('丁')).toBeVisible()
    const updated = await page.evaluate(async () => {
      const read = async <Result,>(request: HostRequest) => {
        const response = await window.pliuna.request(request)
        if (!response.ok) throw Error(response.error.code)
        return response.data as Result
      }
      const host = await read<HostCapabilities>({ type: 'host.capabilities' })
      const { timezone } = await read<StudyPreferences>({ type: 'host.learning.preferences', action: 'get' })
      return { host, timezone }
    })
    const { host, timezone } = updated
    const date = localDate(timezone)(Date.now())
    const changed = await page.evaluate(async ({ host, date, timezone }) => {
      const result = await window.pliuna.request({ type: 'host.learning.plan', action: 'list', scope: 'global', date, timezone })
      if (!result.ok) return false
      const plan = (result.data as { items: Plan[] }).items.find(item => item.title === '丁')!
      return (await window.pliuna.request({ type: 'host.learning.plan', action: 'update', id: plan.id, expected_revision: plan.revision,
        workspace_generation: host.workspace_generation, expected_epoch: host.runtime_epoch, operation_key: crypto.randomUUID(), patch: { title: '丁改' } })).ok
    }, { host, date, timezone })
    expect(changed).toBe(true)
    await undo('丁').click()
    await expect(notices.locator('[role=alert]')).toHaveText('未能撤销，请刷新核对。')
    await page.screenshot({ path: test.info().outputPath('overview-conflict.png'), animations: 'disabled' })
    await expect(notices.filter({ hasText: '已撤销' })).toHaveCount(0)
    await expect(checkbox('丁改')).toBeChecked()
    await plans.getByRole('button', { name: '刷新计划' }).click()
    await checkbox('丁改').click()
    await expect(undo('丁改')).toBeVisible()
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('隔离任务')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await expect(page.locator('#message')).toBeVisible()
    await expect(notices).toHaveCount(0)
    await page.locator('.sidebar').getByRole('button', { name: '概览', exact: true }).click()
    await expect(checkbox('丁改')).not.toBeChecked()
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

for (const transport of ['desktop', 'web']) test(`study home: ${transport} reconciles concurrent sessions and revisions`, async ({}, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-home-'))
  const app = await electron.launch({ executablePath: createRequire(import.meta.url)('electron'), args: ['.'], env: {
    ...process.env, ELECTRON_RUN_AS_NODE: '', ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory,
    PLIUNA_WEB: transport === 'web' ? '1' : '', PLIUNA_WEB_PORT: '0'
  } })
  try {
    const page = await app.firstWindow()
    await expect(page.locator('.shell-connection')).toHaveAttribute('title', /v\d+\./)
    await page.getByRole('button', { name: /查看日历/ }).click()
    const calendar = page.getByRole('dialog', { name: '学习日历' })
    await expect(calendar).toBeVisible()
    const today = await calendar.locator('[aria-current=date]').getAttribute('aria-label')
    await calendar.getByRole('button', { name: '上个月' }).click()
    await calendar.locator('.study-month-grid button').first().click()
    await expect(calendar.locator('footer')).toContainText(/-01/)
    await calendar.getByRole('button', { name: '回到今天' }).click()
    await expect(calendar.locator('footer')).toContainText(today!)
    await expect(calendar.getByRole('button', { name: '下个月' })).toBeDisabled()
    await expect(calendar.locator('footer dd')).toHaveCount(3)
    if (transport === 'web') await page.setViewportSize({ width: 360, height: 640 })
    expect(await calendar.locator('.study-month').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await calendar.screenshot({ path: info.outputPath('calendar.png'), animations: 'disabled' })
    await page.keyboard.press('Escape')
    await expect(calendar).toBeHidden()
    const heat = page.locator('.study-heat button')
    await expect(heat).toHaveCount(126)
    const [yesterday, todayCell] = await heat.evaluateAll(cells => cells.slice(-2).map(cell => {
      const { left, top } = cell.getBoundingClientRect()
      return { left, top }
    }))
    expect(todayCell!.top).toBe(yesterday!.top)
    expect(todayCell!.left).toBeGreaterThan(yesterday!.left)
    const request = (input: HostRequest) => page.evaluate(value => window.pliuna.request(value), input)
    async function read<Result>(input: HostRequest) {
      const response = await request(input)
      if (!response.ok) throw Error(JSON.stringify(response.error))
      return response.data as Result
    }
    const host = await read<HostCapabilities>({ type: 'host.capabilities' })
    const { task } = await read<Snapshot>({ type: 'task.create', title: '学习统计' })
    const key = () => ({ expected_epoch: host.runtime_epoch, workspace_generation: host.workspace_generation, operation_key: crypto.randomUUID() })
    const save = { type: 'host.learning.preferences', action: 'save', expected_revision: 0, patch: { daily_minutes: 45, verbosity: 'brief', new_cards_limit: 0, new_cards_policy: 'limit', timezone: 'UTC' }, ...key() } as const
    expect(await request({ ...save, patch: { daily_minutes: 0 } })).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } })
    expect(await read(save)).toMatchObject({ revision: 1, ...save.patch })
    expect(await request({ ...save, ...key() })).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    const startSession = () => read<{ session_id: string }>({ type: 'host.learning.session', action: 'start', task_id: task.id, activity: 'reading', ...key() })
    const [first, second] = await Promise.all([startSession(), startSession()])
    const start = Date.now()
    await new Promise(resolve => setTimeout(resolve, 80))
    const end = Date.now(), date = new Date(start).toISOString().slice(0, 10)
    const heartbeat = { type: 'host.learning.session', action: 'heartbeat', session_id: first.session_id, sequence: 1, active_interval: { start, end }, ...key() } as const
    expect(await read(heartbeat)).toMatchObject({ accepted_ms: end - start })
    expect(await read(heartbeat)).toMatchObject({ accepted_ms: end - start })
    expect(await request({ ...heartbeat, ...key() })).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    expect(await read({ ...heartbeat, ...key(), session_id: second.session_id, action: 'end' })).toMatchObject({ accepted_ms: 0 })
    const scope = { scope: 'global', timezone: 'UTC' }
    expect(await read({ type: 'host.learning.activity', ...scope, from_date: date, to_date: date })).toMatchObject({ days: [{ active_ms: end - start, attempts: 0 }] })
    expect(await read({ type: 'host.learning.dashboard', ...scope, date })).toMatchObject({ goal: 45, streak: 1, accuracy: null, weekly_mastered: 0 })
    const create = { type: 'host.learning.plan', action: 'create', title: '今日计划', date, timezone: 'UTC', ...key() } as const
    const { plan } = await read<{ plan: Plan }>(create)
    await read({ ...create, task_id: task.id, ...key() })
    const list = { type: 'host.learning.plan', action: 'list', ...scope, date, limit: 1 } as const
    const pageOne = await read<{ next_cursor: string; items: Plan[] }>(list)
    expect(pageOne.items).toEqual([plan])
    expect(await read({ ...list, cursor: pageOne.next_cursor })).toMatchObject({ items: [{ task_id: task.id }], next_cursor: null })
    const done = { type: 'host.learning.plan', action: 'set_done', id: plan.id, expected_revision: 1, done: true, ...key() } as const
    expect(await read(done)).toMatchObject({ plan: { revision: 2, done: true } })
    expect(await request({ ...done, ...key() })).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    expect(await read({ ...done, ...key(), expected_revision: 2, done: false })).toMatchObject({ plan: { revision: 3, done: false } })
    const card = { type: 'host.learning.card', task_id: task.id } as const
    const queue = { type: 'host.learning.review', action: 'queue', mode: 'due', scope: 'global' } as const
    const createCard = () => read<{ card: Flashcard }>({ ...card, action: 'create', front: '正面', back: '背面', ...key() })
    const firstCard = (await createCard()).card
    await createCard()
    expect(await read(queue)).toMatchObject({ items: [], counts: { new: 0 } })
    await read({ ...save, ...key(), expected_revision: 1, patch: { new_cards_limit: 1 } })
    const type = 'host.learning.card_flow'
    const open = () => read<FlowSnapshot>({ type, action: 'open', ...key() })
    const session = await open()
    expect(session.current?.card_id).toBe(firstCard.id)
    expect((await open()).current?.item_id).toBe(session.current?.item_id)
    expect(await read(queue)).toMatchObject({ counts: { new: 1 }, today: 0 })
    const rate = { type, action: 'rate', task_id: task.id, card_id: firstCard.id, item_id: session.current!.item_id,
      active_ranges: [], expected_flow_revision: session.flow_revision, expected_revision: 1, elapsed_ms: 0, rating: 2, ...key() } satisfies HostRequest
    const receipt = await read(rate)
    expect(receipt).toMatchObject({ formal: { weak: true }, snapshot: { stats: { answers: 1 }, state: 'waiting' } })
    expect(await read(rate)).toEqual(receipt)
    expect(await request({ ...rate, ...key() })).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    expect(await read(queue)).toMatchObject({ counts: { new: 0, weak: 1 }, today: 1 })
    expect(await read({ ...queue, as_of: Date.now() + 86400000 })).toMatchObject({ counts: { due: 1, new: 1 }, items: [{ id: firstCard.id }, { state: 'new' }] })
    expect(await request({ type: 'host.learning.round', action: 'start', mode: 'weak', scope: 'global', limit: 10, ...key() })).toMatchObject({ ok: false, error: { code: 'READ_ONLY' } })
    await read({ ...card, action: 'remove', id: firstCard.id, expected_revision: 2, ...key() })
    expect(await read(queue)).toMatchObject({ counts: { weak: 0 } })
    expect(await read({ type: 'host.learning.review', action: 'history', task_id: task.id, card_id: firstCard.id })).toMatchObject({ items: [{ rating: 2, algorithm: expect.stringContaining('ts-fsrs@5.4.2') }] })
    await read({ ...card, action: 'restore', id: firstCard.id, expected_revision: 3, ...key() })
    expect(await read(queue)).toMatchObject({ counts: { weak: 1 } })
    const forget = async (snapshot: FlowSnapshot) => {
      const current = snapshot.current!
      const input = { ...rate, ...key(), rating: 1, expected_flow_revision: snapshot.flow_revision, card_id: current.card_id,
        item_id: current.item_id, expected_revision: current.revision } as const
      const result = await read<FlowRateResult>(input)
      expect(await read(input)).toEqual(result)
      return result.snapshot
    }
    await read({ ...save, ...key(), expected_revision: 2, patch: { new_cards_limit: 2 } })
    const next = await forget(await open())
    const book = { type: 'host.learning.mistake', action: 'list', scope: task.id } as const
    const { items } = await read<{ items: { id: string }[] }>(book)
    const entry = { type: book.type, task_id: task.id, id: items[0]!.id }
    await read({ ...entry, action: 'master', expected_revision: 1, ...key() })
    expect(await read(book)).toMatchObject({ items: [] })
    const target = await read<{ card_id: string }>({ ...entry, action: 'retry', expected_revision: 2, ...key() })
    const retry = { type, action: 'open', intent: 'retry', task_id: task.id, card_id: target.card_id, expected_flow_revision: next.flow_revision } as const
    expect(await request({ ...retry, expected_flow_revision: 0, ...key() })).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    await forget(await read<FlowSnapshot>({ ...retry, ...key() }))
    expect(await read(book)).toMatchObject({ items: [{ id: entry.id, count: 2, revision: 3, state: 'open' }] })
    expect(await request({ ...entry, action: 'dismiss', expected_revision: 2, ...key() })).toMatchObject({ ok: false, error: { code: 'REVISION_CONFLICT' } })
    expect((await read<{ items: unknown[] }>({ ...entry, action: 'history' })).items).toHaveLength(2)
    expect(await read({ type: 'host.learning.activity', ...scope, from_date: date, to_date: date })).toMatchObject({ days: [{ ratings: 3, attempts: 0 }] })
    const other = await read<Snapshot>({ type: 'task.create', title: '另一任务' })
    expect(await read({ ...book, scope: other.task.id })).toMatchObject({ items: [] })
    expect(await read({ ...book, scope: 'global' })).toMatchObject({ items: [{ task_id: task.id, task_title: task.title, count: 2 }] })
    expect(await request({ ...entry, task_id: other.task.id, action: 'master', expected_revision: 3, ...key() })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } })
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

import { expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HostCapabilities, HostRequest, Snapshot } from '../../src/shared/types'
import type { FlowSnapshot, FlowRateResult } from '../../src/shared/card-flow'
import { launchShell } from '../helpers/shell-launch'
import { reportFlow, seedFlow } from '../helpers/card-flow-load'

if (process.env.PLIUNA_FLOW_LOAD === '1') for (const transport of ['desktop', 'web'] as const) test(`M5 load: ${transport}`, async () => {
  test.setTimeout(360000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-flow-load-'))
  const app = await launchShell(root, transport)
  try {
    const page = await app.firstWindow()
    await expect(page.locator('.shell-connection')).toHaveAttribute('title', /v\d+\./)
    await page.evaluate(async () => {
      const host = await window.pliuna.request({ type: 'host.capabilities' })
      const task = await window.pliuna.request({ type: 'task.create', title: '压测' })
      if (!host.ok || !task.ok) throw Error('fixture')
      const capabilities = host.data as HostCapabilities
      const created = await window.pliuna.request({ type: 'host.learning.card', action: 'create', task_id: (task.data as Snapshot).task.id,
        front: '首张', back: '答案', expected_epoch: capabilities.runtime_epoch, workspace_generation: capabilities.workspace_generation, operation_key: crypto.randomUUID() })
      if (!created.ok) throw Error('seed')
    })
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(join(root, 'pliuna.sqlite'))
    try { seedFlow(db) } finally { db.close() }
    await page.locator('#pane-left button[title="闪卡"]').click()
    await page.locator('.flash-face').waitFor()
    const times = await page.evaluate(async () => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
      const timings: number[] = []
      for (let index = 0; index < 550; index++) {
        const face = document.querySelector<HTMLButtonElement>('.flash-face')!
        face.click()
        await frame()
        const button = document.querySelectorAll<HTMLButtonElement>('.flash-rates button')[index % 4]!
        if (button.disabled) throw Error('rating disabled')
        const start = performance.now()
        button.click()
        while (face.isConnected || !document.querySelector('.flash-face:enabled[data-back=false]')) {
          if (performance.now() - start > 5000) throw Error(`transition failed at ${index}`)
          await frame()
        }
        const next = document.querySelector('.flash-face > strong')!
        const motion = next.getAnimations().find(animation => animation instanceof CSSAnimation && animation.animationName === 'card-arrive')
        if (!motion) throw Error('missing arrival animation')
        await motion.finished
        await frame()
        if (!next.closest('button:enabled')) throw Error('not interactive')
        timings.push(performance.now() - start)
      }
      return timings
    })
    expect(reportFlow(transport, times)).toBeLessThanOrEqual(350)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

for (const transport of ['desktop', 'web'] as const) test(`card flow: read-only recovery over ${transport}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pliuna-flow-maintenance-'))
  let app = await launchShell(root, transport)
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('恢复检查')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await page.locator('#pane-left button[title="闪卡"]').click()
    await page.getByRole('button', { name: '卡片库', exact: true }).click()
    await page.locator('.flash-library').getByLabel('正面').fill('保留原题')
    await page.locator('.flash-library').getByLabel('背面').fill('保留答案')
    await page.getByText('新建闪卡').click()
    await expect(page.locator('.flash-library article')).toHaveCount(1)
    await page.getByText('返回闪卡').click()
    await page.getByText('查看答案').click()
    await page.locator('.flash-rates button').last().click()
    await expect(page.getByText('撤销评分')).toBeVisible()
    await app.close()
    app = await launchShell(root, transport, { cardFlowReadOnly: true })
    const viewer = await app.firstWindow()
    await expect(viewer.locator('#pane-left .task-row')).toHaveAccessibleName('恢复检查')
    await viewer.locator('#pane-left button[title="闪卡"]').click()
    await expect(viewer.getByText('闪卡维护中 · 只读')).toBeVisible()
    await expect(viewer.locator('.flash-workspace').getByRole('button', { name: '恢复检查' })).toHaveAttribute('aria-pressed', 'true')
    await expect(viewer.getByRole('button', { name: 'Agent 制卡' })).toHaveCount(0)
    const library = viewer.locator('.flash-library')
    await expect(library.locator('article')).toContainText('保留原题')
    await expect(library.locator('textarea,article button')).toHaveCount(0)
    await library.getByText('评分历史').click()
    await expect(library.getByText(/简单 · 间隔/)).toBeVisible()
    await expect(viewer.locator('.flash-face,.flash-rates')).toHaveCount(0)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

for (const transport of ['desktop', 'web'] as const) test(`card flow: checkpoint, recovery, undo and synchronization over ${transport}`, async () => {
  test.setTimeout(55000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-flow-recovery-'))
  const app = await launchShell(root, transport)
  try {
    const page = await app.firstWindow()
    page.setDefaultTimeout(7000)
    await expect(page.locator('.shell-connection')).toHaveAttribute('title', /v\d+\./)
    async function read<Result>(input: HostRequest) {
      const response = await page.evaluate(value => window.pliuna.request(value), input)
      if (!response.ok) throw Error(JSON.stringify(response.error))
      return response.data as Result
    }
    const host = await read<HostCapabilities>({ type: 'host.capabilities' })
    const key = () => ({ expected_epoch: host.runtime_epoch, workspace_generation: host.workspace_generation, operation_key: crypto.randomUUID() })
    const { task } = await read<Snapshot>({ type: 'task.create', title: '计时' })
    for (const front of ['First', 'Second']) await read({ type: 'host.learning.card', action: 'create', task_id: task.id, front, back: 'Answer', ...key() })
    const open = () => page.locator('#pane-left button[title="闪卡"]').click()
    const cards = page.locator('.card-flow'), face = cards.locator('.flash-face')
    const get = () => read<FlowSnapshot>({ type: 'host.learning.card_flow', action: 'get' })
    await open()
    await expect(face).toContainText('First')
    await expect(cards.locator('time')).not.toHaveText('00:00')
    await page.locator('#pane-left button[title="错题本"]').click()
    await expect.poll(async () => (await get()).current?.checkpoint?.elapsed_ms ?? 0).toBeGreaterThanOrEqual(1000)
    await open()
    await expect(face).toContainText('First')
    await expect(cards.locator('time')).not.toHaveText('00:00')
    const other = transport === 'web' ? await (async () => {
      const next = app.waitForEvent('window')
      await app.evaluate(({ BrowserWindow }, url) => {
        const window = new BrowserWindow({ show: true, width: 1200, height: 850, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } })
        void window.loadURL(url)
      }, page.url())
      const viewer = await next
      await viewer.locator('#pane-left button[title="闪卡"]').click()
      await expect(viewer.locator('.flash-face')).toContainText('First')
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().sort((left, right) => left.id - right.id)[0]!.focus())
      return viewer
    })() : undefined
    await cards.getByText('查看答案').click()
    await cards.locator('.flash-rates button').first().click()
    await expect(face).toContainText('Second')
    if (other) await expect(other.locator('.flash-face')).toContainText('Second')
    await page.keyboard.press('ControlOrMeta+z')
    await expect(face).toContainText('First')
    await expect(face).toHaveAttribute('data-back', 'true')
    if (other) await expect(other.locator('.flash-face')).toHaveAttribute('data-back', 'true')
    await expect(cards.getByText('撤销评分')).toHaveCount(0)
    const before = await get(), ticket = before.current!
    const request = { ...key(), action: 'rate', expected_flow_revision: before.flow_revision, expected_revision: ticket.revision,
      task_id: task.id, card_id: ticket.card_id, item_id: ticket.item_id, rating: 4, elapsed_ms: 0, active_ranges: [] } as const
    const slot = `pliuna:flow:pending:${host.workspace_generation}:${request.operation_key}`
    const recover = async () => {
      await page.evaluate(({ slot, request }) => localStorage.setItem(slot, JSON.stringify(request)), { slot, request })
      await page.reload()
      await open()
      await expect(face).toContainText('Second')
      await expect.poll(() => page.evaluate(key => localStorage.getItem(key), slot)).toBeNull()
      expect((await get()).stats.answers).toBe(1)
    }
    await recover()
    await recover()
    await cards.getByText('撤销评分').click()
    await expect(face).toContainText('First')
    await expect(face).toHaveAttribute('data-back', 'true')
    expect((await get()).stats.answers).toBe(0)
    if (transport === 'web') {
      const attempts: string[] = []
      await page.route('**/_pliuna/request', route => {
        const body = route.request().postDataJSON()
        if (body.type === 'host.learning.card_flow' && body.action === 'rate') {
          attempts.push(route.request().postData()!)
          if (attempts.length === 1) return route.abort('connectionreset')
        }
        return route.continue()
      })
      await cards.locator('.flash-rates button').last().click()
      await expect(cards.getByRole('alert')).toBeVisible()
      await page.screenshot({ path: test.info().outputPath('practice-failure.png') })
      await expect(face).toHaveAttribute('data-back', 'true')
      expect((await get()).stats.answers).toBe(0)
      await cards.getByText('重试', { exact: true }).click()
      await expect(face).toContainText('Second')
      expect(attempts).toHaveLength(2)
      expect(attempts[1]).toBe(attempts[0])
      expect((await get()).stats.answers).toBe(1)
    }
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

for (const transport of ['desktop', 'web'] as const) test(`card flow: continuous practice UI over ${transport}`, async () => {
  test.setTimeout(60000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-flow-ui-'))
  const app = await launchShell(root, transport)
  try {
    const page = await app.firstWindow()
    await page.getByText('创建第一个任务', { exact: true }).click()
    await page.getByLabel('任务名称').fill('连续学习')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await page.getByRole('navigation', { name: '主导航' }).getByText('练习', { exact: true }).click()
    await page.getByLabel('练习方式').getByText('闪卡', { exact: true }).click()
    const cards = page.getByRole('region', { name: '闪卡', exact: true })
    const face = cards.locator('.flash-face'), rates = cards.locator('.flash-rates button')
    await expect(cards.getByText('暂无卡片', { exact: true }).last()).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('practice-empty.png') })
    const library = cards.getByRole('button', { name: '卡片库' })
    await library.click()
    for (const front of ['第一题 $x$', '第二题']) {
      await cards.getByLabel('正面').fill(front)
      await cards.getByLabel('背面').fill('答案 **详解**\n\n$$\\frac{a+b+c+d+e+f+g+h+i+j+k+l+m+n+o+p+q+r}{2}$$\n\n' + '完整段落。'.repeat(200))
      await cards.getByText('新建闪卡').click()
      await expect(cards.getByLabel('正面')).toHaveValue('')
    }
    await cards.getByText('返回闪卡').click()
    await expect(face).toContainText('第一题')
    await expect(cards.locator('.flow-stats')).toContainText('第 1 次作答')
    await page.screenshot({ path: test.info().outputPath('practice-front.png') })
    await expect(cards).toBeFocused()
    await expect(rates.locator('b')).toHaveText(['重来', '困难', '良好', '简单'])
    await expect(cards.locator('.flash-rates button:disabled')).toHaveCount(4)
    await expect(face).not.toContainText('详解')
    await expect(rates.locator('small')).toHaveCount(0)
    for (const key of ['1','2','3','4']) await page.keyboard.press(key)
    const front = (await face.boundingBox())!
    await page.mouse.move(front.x + 48, front.y + 32)
    await page.mouse.down()
    await page.mouse.move(front.x + 195, front.y + 32, { steps: 5 })
    await page.mouse.up()
    await expect(face).toHaveAttribute('data-back', 'false')
    const disabled = (await rates.last().boundingBox())!
    await page.mouse.click(disabled.x + 10, disabled.y + 10)
    await expect(face).toContainText('第一题')
    await expect(cards.getByText('撤销评分')).toHaveCount(0)
    await cards.focus()
    await page.keyboard.press('Space')
    await expect(rates).toHaveCount(4)
    await expect(cards.locator('.flash-rates button:enabled')).toHaveCount(4)
    await expect(rates.locator('small')).toHaveCount(4)
    await expect(rates.first()).toContainText('很快再练')
    await library.click()
    await cards.getByLabel('正面').pressSequentially('1 2')
    await expect(cards.getByLabel('正面')).toHaveValue('1 2')
    await cards.getByText('返回闪卡').click()
    await expect(face.locator('math')).toHaveCount(2)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 320, height: 720 })
    await expect.poll(() => face.evaluate(node => node.scrollWidth <= node.clientWidth + 1 && [...node.querySelectorAll('.formatted-content-equation')].every(eq => eq.scrollHeight <= eq.clientHeight + 1))).toBe(true)
    await expect(face.locator('strong').first()).toHaveCSS('animation-name', 'none')
    await page.screenshot({ path: test.info().outputPath('practice-narrow.png') })
    await page.setViewportSize({ width: 1280, height: 800 })
    await cards.evaluate(node => { node.scrollTop = node.scrollHeight })
    let release!: () => void
    let submissions = 0
    if (transport === 'web') {
      const blocked = new Promise<void>(resolve => { release = resolve })
      await page.route('**/_pliuna/request', async route => {
        const request = route.request().postDataJSON()
        if (request.type === 'host.learning.card_flow' && request.action === 'rate') {
          submissions++
          await blocked
        }
        await route.continue()
      })
    }
    await page.keyboard.press('4')
    if (transport === 'web') {
      try {
        await expect.poll(() => submissions).toBe(1)
        await expect(cards.locator('.flash-rates button:disabled')).toHaveCount(4)
        await page.keyboard.press('1')
        expect(submissions).toBe(1)
      } finally { release() }
    }
    await expect(face).toContainText('第二题')
    await expect(cards).toBeFocused()
    await expect.poll(() => cards.evaluate(node => node.scrollTop)).toBe(0)
    await cards.getByText('查看答案').click()
    const box = (await face.boundingBox())!
    const start = box.x + box.width / 2, top = box.y + 20
    await page.mouse.move(start, top)
    await page.mouse.down()
    await page.mouse.move(start + 130, top, { steps: 4 })
    await expect(face).toHaveAttribute('data-swipe', '3')
    await page.mouse.move(start, top)
    await page.mouse.up()
    await expect(rates).toHaveCount(4)
    await page.mouse.down()
    await page.mouse.move(start + 130, top, { steps: 4 })
    await page.mouse.up()
    await expect(cards.getByText('今日已学 2 张')).toBeVisible()
    await expect(cards.locator('.flow-summary dd')).toHaveText(['2', '0', '0'])
    await expect(cards.getByRole('button', { name: '返回概览' })).toBeVisible()
    await cards.getByText('继续练习').click()
    await expect(face).toHaveAttribute('data-back', 'false')
    await page.keyboard.press('Space')
    await expect(rates.last()).toContainText('完成练习')
    await cards.getByText('问 Agent').click()
    await expect(page.getByRole('group', { name: '练习引用' })).toContainText(/第一题|第二题/)
    await page.locator('#message').pressSequentially('2 4')
    await expect(page.locator('#message')).toHaveValue('2 4')
    await expect(face).toHaveAttribute('data-back', 'true')
    await rates.last().click()
    await expect(face).toHaveAttribute('data-back', 'false')
    await expect(cards.locator('.flash-report,.flash-dots,.flash-controls')).toHaveCount(0)
    await expect(cards.getByText('连续记得 3 张')).toBeVisible()
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

for (const transport of ['desktop', 'web'] as const) test(`card flow: preferences, invalidation, touch and retry over ${transport}`, async () => {
  test.setTimeout(60000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-flow-settings-'))
  const app = await launchShell(root, transport)
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: '创建第一个任务' }).click()
    await page.getByLabel('任务名称').fill('Flow')
    await page.getByRole('button', { name: '创建任务', exact: true }).click()
    await page.locator('#pane-left').getByRole('button', { name: '闪卡', exact: true }).click()
    const cards = page.locator('.card-flow'), face = cards.locator('.flash-face')
    const settings = async () => {
      await page.keyboard.press('ControlOrMeta+,')
      await page.locator('.settings-navigation').getByText('学习', { exact: true }).click()
    }
    const save = async () => {
      await page.getByText('保存学习偏好').click()
      await expect(page.getByText('学习偏好已保存')).toBeVisible()
      await page.keyboard.press('Escape')
    }
    await settings()
    await expect(page.getByRole('button', { name: '无限制', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.getByText('硬上限').click()
    await page.getByLabel('每日新卡片上限').fill('0')
    await save()
    await cards.getByText('卡片库', { exact: true }).click()
    await cards.getByLabel('正面').fill('Initial')
    await cards.getByLabel('背面').fill('Answer')
    await cards.getByText('新建闪卡').click()
    await expect(cards.locator('article')).toHaveCount(1)
    await cards.getByText('返回闪卡').click()
    await expect(cards.locator('h3')).toHaveText('今日新卡已达上限')
    await expect(face).toHaveCount(0)
    await settings()
    await expect(page.getByLabel('每日新卡片上限')).toHaveValue('0')
    await page.getByText('软目标').click()
    await save()
    await expect(face).toContainText('Initial')
    await cards.getByText('查看答案').click()
    await cards.getByText('卡片库', { exact: true }).click()
    await cards.getByText('编辑', { exact: true }).click()
    await cards.getByLabel('正面').fill('Edited')
    await cards.getByText('保存修改').click()
    await expect(cards.locator('article')).toContainText('Edited')
    await cards.getByText('返回闪卡').click()
    await expect(face).toContainText('Edited')
    await expect(face).toHaveAttribute('data-back', 'false')
    await cards.getByText('卡片库', { exact: true }).click()
    await cards.getByText('删除', { exact: true }).click()
    await expect(cards.locator('article')).toHaveCount(0)
    await cards.getByText('返回闪卡').click()
    await expect(cards.locator('h3')).toHaveText('暂无卡片')
    await cards.getByText('卡片库', { exact: true }).click()
    await cards.getByText('已删除', { exact: true }).click()
    await cards.getByText('恢复', { exact: true }).click()
    await expect(cards.locator('article')).toHaveCount(0)
    await cards.getByText('返回闪卡').click()
    await expect(face).toContainText('Edited')
    await face.click()
    await expect(cards.locator('.flash-rates')).toBeVisible()
    const cdp = await page.context().newCDPSession(page)
    const box = (await face.boundingBox())!
    const touch = async (horizontal: number, vertical: number) => {
      const start = { x: box.x + box.width * .75, y: box.y + box.height * .5 }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: start.x + horizontal, y: start.y + vertical }] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    await touch(-15, 90)
    await expect(face).toHaveAttribute('data-back', 'true')
    await touch(-150, 0)
    await expect(cards.locator('h3')).toHaveText('等待强化')
    await page.getByLabel('练习方式').getByText('错题本').click()
    await page.locator('.mistake-item > summary').click()
    await page.getByText('重新练习', { exact: true }).click()
    await expect(face).toContainText('Edited')
    await cards.getByText('查看答案').click()
    await page.keyboard.press('3')
    await expect(cards.getByText('再试一次', { exact: true })).toBeVisible()
    await page.keyboard.press('ControlOrMeta+,')
    await page.locator('.settings-navigation').getByText('通用').click()
    await page.getByRole('button', { name: 'English' }).click()
    await page.keyboard.press('Escape')
    await cards.getByText('Try again', { exact: true }).click()
    await expect(face).toContainText('Edited')
    await expect(cards).toHaveAccessibleName('Flashcards')
    expect(await cards.innerText()).not.toMatch(/[一-龥]/)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

for (const transport of ['desktop', 'web'] as const) test(`card flow: overview and external card updates over ${transport}`, async () => {
  test.setTimeout(50000)
  const root = await mkdtemp(join(tmpdir(), 'pliuna-flow-external-'))
  const app = await launchShell(root, transport)
  try {
    const page = await app.firstWindow()
    await page.getByRole('button', { name: /待复习/ }).first().click()
    await page.locator('.home-card').getByRole('button', { name: '闪卡', exact: true }).click()
    const cards = page.locator('.card-flow'), face = cards.locator('.flash-face')
    await expect(cards.locator('h3')).toHaveText('暂无卡片')
    await cards.getByRole('button', { name: '返回概览' }).click()
    await expect(page.locator('.study-dashboard')).toBeVisible()
    await page.locator('#pane-left button[title="闪卡"]').click()
    await expect(cards.locator('h3')).toHaveText('暂无卡片')
    async function read<Result>(input: HostRequest) {
      const response = await page.evaluate(value => window.pliuna.request(value), input)
      if (!response.ok) throw Error(JSON.stringify(response.error))
      return response.data as Result
    }
    const host = await read<HostCapabilities>({ type: 'host.capabilities' })
    const { task } = await read<Snapshot>({ type: 'task.create', title: '来源任务' })
    const create = (front: string) => read({ type: 'host.learning.card', action: 'create', task_id: task.id, front, back: '解析',
      expected_epoch: host.runtime_epoch, workspace_generation: host.workspace_generation, operation_key: crypto.randomUUID() })
    await create('外部新增')
    await expect(face).toContainText('外部新增', { timeout: 21000 })
    await expect(cards.locator('header')).toContainText('来源任务')
    await cards.getByText('查看答案').click()
    await create('后来新增')
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.locator('#pane-left button[title="闪卡"] small')).toHaveText('2', { timeout: 21000 })
    await expect(face).toHaveAttribute('data-back', 'true')
    await expect(face).toContainText('外部新增')
    await cards.locator('.flash-rates button').last().click()
    await expect(face).toContainText('后来新增')
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

for (const transport of ['desktop', 'web'] as const) test(`card flow: concurrent scoring and reinforcement over ${transport}`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pliuna-flow-'))
  const app = await launchShell(root, transport)
  try {
    const page = await app.firstWindow()
    await expect(page.locator('.shell-connection')).toHaveAttribute('title', /v\d+\./)
    const request = (input: HostRequest) => page.evaluate(value => window.pliuna.request(value), input)
    async function read<Result>(input: HostRequest) {
      const response = await request(input)
      if (!response.ok) throw Error(JSON.stringify(response.error))
      return response.data as Result
    }
    const type = 'host.learning.card_flow'
    const host = await read<HostCapabilities>({ type: 'host.capabilities' })
    expect(host.features).toContainEqual({ id: type, available: true })
    const key = () => ({ expected_epoch: host.runtime_epoch, workspace_generation: host.workspace_generation, operation_key: crypto.randomUUID() })
    const { task } = await read<Snapshot>({ type: 'task.create', title: '连续学习' })
    for (const front of ['A','B','C','D','E']) await read({ type: 'host.learning.card', action: 'create', task_id: task.id, front, back: '答案', ...key() })
    const open = await read<FlowSnapshot>({ type, action: 'open', ...key() })
    const grade = (snapshot: FlowSnapshot, rating: 1 | 4): HostRequest => ({ type, action: 'rate', ...key(),
      expected_flow_revision: snapshot.flow_revision, item_id: snapshot.current!.item_id, task_id: task.id,
      card_id: snapshot.current!.card_id, expected_revision: snapshot.current!.revision, rating, elapsed_ms: 0, active_ranges: [] })
    const attempts = [grade(open, 1), grade(open, 1)]
    const results = await Promise.all(attempts.map(request))
    expect(results.filter(result => result.ok)).toHaveLength(1)
    expect(results.find(result => !result.ok)).toMatchObject({ error: { code: 'REVISION_CONFLICT' } })
    const winner = results.findIndex(result => result.ok)
    const receipt = await read<FlowRateResult>(attempts[winner]!)
    expect(results[winner]).toMatchObject({ data: receipt })
    let snapshot = receipt.snapshot
    for (const front of ['B','C','D']) {
      expect(snapshot.current?.card.front).toBe(front)
      snapshot = (await read<FlowRateResult>(grade(snapshot, 4))).snapshot
    }
    expect(snapshot.current).toMatchObject({ kind: 'reinforcement', card: { front: 'A' } })
    const extra = await read<FlowRateResult>(grade(snapshot, 4))
    expect(extra).toMatchObject({ formal: null, snapshot: { current: { card: { front: 'E' } }, stats: { answers: 5, first_seen: 4 } } })
    expect(await read({ type: 'host.learning.mistake', action: 'list', scope: 'global' })).toMatchObject({ items: [{ count: 1 }] })
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

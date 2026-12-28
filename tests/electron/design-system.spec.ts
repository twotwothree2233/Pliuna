import { expect, test } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchShell } from '../helpers/shell-launch'
import { shellStorageKey } from '../../src/renderer/src/shell-preferences'

for (const transport of ['desktop', 'web'] as const) test(`native titlebar leaves room for window controls: ${transport}`, async ({}, info) => {
  test.skip(process.platform !== 'darwin')
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-titlebar-'))
  const app = await launchShell(directory, transport)
  try {
    const page = await app.firstWindow()
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
    const header = page.locator('.shell-tabs')
    await expect(header).toBeVisible()
    if (transport === 'web') {
      await expect(page.locator('[data-mac-titlebar]')).toHaveCount(0)
      await expect(header).not.toHaveCSS('-webkit-app-region', 'drag')
      await expect(page.locator('.sidebar-brand')).toBeVisible()
      expect((await page.locator('.sidebar-brand').boundingBox())!.x).toBeLessThan(40)
      return
    }
    const inset = await page.evaluate(() => {
      const probe = document.createElement('div')
      probe.style.width = 'env(titlebar-area-x, 0px)'
      document.body.append(probe)
      const width = probe.offsetWidth
      probe.remove()
      return width
    })
    expect(inset).toBeGreaterThan(60)
    await expect(header).toHaveCSS('-webkit-app-region', 'drag')
    const brand = page.locator('.sidebar-brand')
    await expect(brand).toHaveCSS('-webkit-app-region', 'no-drag')
    const checkBrandRow = async () => {
      const topRow = (await header.boundingBox())!
      const collapse = (await page.locator('#toggle-left').boundingBox())!
      const sidebarHeader = (await page.locator('#pane-left > header').boundingBox())!
      expect(collapse.x).toBeGreaterThanOrEqual(inset)
      expect(Math.abs(sidebarHeader.x + sidebarHeader.width - collapse.x - collapse.width)).toBeLessThanOrEqual(2)
      expect(collapse.y + collapse.height).toBeLessThanOrEqual(topRow.height)
      for (const part of [brand.locator('b'), brand.getByText('Pliuna', { exact: true })]) {
        await expect(part).toBeVisible()
        expect((await part.boundingBox())!.y).toBeGreaterThanOrEqual(topRow.height)
      }
      expect((await brand.boundingBox())!.x).toBeLessThan(40)
    }
    await checkBrandRow()
    await page.screenshot({ path: info.outputPath('expanded.png') })
    await page.setViewportSize({ width: 1320, height: 600 })
    await page.locator('#pane-left').evaluate(panel => { panel.scrollTop = panel.scrollHeight })
    await expect.poll(async () => (await page.locator('#pane-left > header').boundingBox())!.y).toBe(0)
    await checkBrandRow()
    await page.setViewportSize({ width: 1320, height: 860 })
    await page.locator('#toggle-left').click()
    await expect(page.locator('#pane-left')).toHaveCSS('width', '56px')
    expect((await brand.boundingBox())!.y).toBeGreaterThanOrEqual((await header.boundingBox())!.height)
    expect((await header.locator('.overview-title').boundingBox())!.x).toBeGreaterThanOrEqual(inset)
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect(page.locator('body')).toHaveAttribute('data-theme', 'dark')
    await page.screenshot({ path: info.outputPath('compact.png') })
    await brand.click()
    await page.setViewportSize({ width: 390, height: 844 })
    const toggle = header.getByRole('button', { name: '切换任务栏' })
    await expect(toggle).toHaveCSS('-webkit-app-region', 'no-drag')
    expect((await toggle.boundingBox())!.x).toBeGreaterThanOrEqual(inset)
    await toggle.click()
    await expect(brand).toBeVisible()
    await checkBrandRow()
    await page.keyboard.press('Escape')
    await page.keyboard.press('ControlOrMeta+,')
    const categories = page.getByRole('navigation', { name: '设置分类' })
    await expect(categories).toBeVisible()
    expect((await categories.boundingBox())!.x).toBeGreaterThanOrEqual(inset)
    await categories.getByRole('button', { name: '关于' }).click()
    await expect(page.locator('.settings-page h1')).toHaveText('关于')
    expect((await categories.boundingBox())!.x).toBeGreaterThanOrEqual(inset)
    await page.screenshot({ path: info.outputPath('narrow-settings.png') })
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

for (const transport of ['desktop', 'web'] as const) test(`shell keeps titles, drawers and appearance controls clear: ${transport}`, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-shell-layout-'))
  const app = await launchShell(directory, transport)
  try {
    const page = await app.firstWindow()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 1320, height: 860 })
    await page.locator('#pane-left nav').getByRole('button', { name: '资料库' }).click()
    const title = page.locator('.shell-crumb strong')
    await expect(title).toHaveText('资料库')
    expect(await title.evaluate(label => label.scrollWidth <= label.clientWidth)).toBe(true)

    await page.keyboard.press('ControlOrMeta+,')
    const settings = page.getByRole('dialog', { name: '应用设置' })
    await settings.getByRole('button', { name: '外观', exact: true }).click()
    await expect(settings.locator('.text-size-options')).toBeInViewport({ ratio: 1 })
    await page.setViewportSize({ width: 918, height: 598 })
    expect(await settings.locator('.settings-content').evaluate(content => content.scrollHeight <= content.clientHeight)).toBe(true)
    await page.setViewportSize({ width: 1120, height: 520 })
    await settings.locator('.settings-content').evaluate(content => { content.scrollTop = 60 })
    const close = (await settings.locator('.settings-close').boundingBox())!
    const heading = (await settings.locator('h1').boundingBox())!
    expect(heading.y + heading.height).toBeGreaterThan(close.y + close.height)
    await settings.locator('.settings-close').click()

    for (const width of [835, 390]) {
      await page.setViewportSize({ width, height: 550 })
      await page.getByRole('button', { name: '切换任务栏' }).click()
      await expect(page.locator('#toggle-left')).toBeFocused()
      const bottom = page.locator('.shell-bottom')
      await expect(bottom).toHaveAttribute('inert', '')
      expect(await bottom.evaluate(nav => {
        const button = nav.querySelector('button')!.getBoundingClientRect()
        nav.removeAttribute('inert')
        try {
          return !!document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2)?.closest('#pane-left')
        } finally {
          nav.setAttribute('inert', '')
        }
      })).toBe(true)
      await page.keyboard.press('Escape')
      await expect(bottom).not.toHaveAttribute('inert', '')
    }
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('shell theme resolves managed aliases and scales each font once', async ({}, info) => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-design-'))
  const app = await launchShell(directory, 'desktop')
  try {
    const page = await app.firstWindow()
    await expect(page.locator('.shell-grid')).toBeVisible()
    for (const sample of [
      { palette: 'night', accent: 'auto', theme: 'dark', color: 'indigo', background: 'rgb(20, 20, 18)', primary: 'rgb(156, 164, 255)' },
      { palette: 'snow', accent: 'green', theme: 'light', color: 'teal', background: 'rgb(246, 245, 242)', primary: 'rgb(14, 120, 103)' }
    ]) {
      const original = await page.evaluate(({ key, sample }) => {
        const stored = { palette: sample.palette, accent: sample.accent, guided: true }
        localStorage.setItem(key, JSON.stringify(stored))
        localStorage.setItem('pliuna-text-size', '125')
        return stored
      }, { key: shellStorageKey, sample })
      await page.reload()
      const body = page.locator('body.next-shell')
      await expect(body).toHaveAttribute('data-theme', sample.theme)
      await expect(body).toHaveAttribute('data-accent', sample.color)
      await expect(body).toHaveAttribute('data-paper', 'plain')
      await expect(body).toHaveCSS('background-color', sample.background)
      await expect(page.getByRole('button', { name: '创建第一个任务', exact: true })).toBeVisible()
      const result = await body.evaluate((element, key) => {
        const probe = document.createElement('span')
        element.append(probe)
        probe.style.color = 'var(--accent)'
        const css = getComputedStyle(probe)
        const sizes = ['xs', 'sm', 'md', 'lg', 'xl', '2xl'].map(size => {
          probe.style.fontSize = `var(--fs-${size})`
          return parseFloat(css.fontSize)
        })
        const aliases = ['fg', 'bg', 'block', 'line', 'accent', 'accent-ink', 'sel', 'sel-fg', 'elevation']
        const missing = aliases.filter(name => !css.getPropertyValue(`--${name}`).trim())
        const primary = css.color
        probe.remove()
        return { sizes, missing, primary, stored: JSON.parse(localStorage.getItem(key)!) }
      }, shellStorageKey)
      expect(result).toMatchObject({ sizes: [15, 16.25, 17.5, 20, 25, 35], missing: [], primary: sample.primary,
        stored: { ...original, theme: sample.theme, accent: sample.color, paper: 'plain' } })
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        await app.evaluate(({ BrowserWindow }, size) => {
          const window = BrowserWindow.getAllWindows()[0]!
          window.setContentSize(size.width, size.height)
        }, { width, height })
        await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
        await expect(page.locator('.shell-bottom')).toHaveCount(width < 900 ? 1 : 0)
        await page.keyboard.press('Tab')
        await expect(page.locator(':focus-visible')).toBeVisible()
        await page.screenshot({ path: info.outputPath(`${sample.theme}-${width}.png`), animations: 'disabled' })
      }
    }
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

for (const transport of ['desktop', 'web'] as const) test(`theme reveal starts at activation and respects reduced motion: ${transport}`, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-theme-motion-'))
  const app = await launchShell(directory, transport)
  try {
    const page = await app.firstWindow()
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
    await expect(page.locator('body')).toHaveAttribute('data-theme', 'light')
    await page.keyboard.press('ControlOrMeta+,')
    const settings = page.getByRole('dialog', { name: '应用设置' })
    await settings.getByRole('button', { name: '外观', exact: true }).click()
    const dark = settings.getByRole('button', { name: '深色', exact: true })
    const light = settings.getByRole('button', { name: '浅色', exact: true })
    await dark.hover()
    await page.evaluate(() => {
      document.addEventListener('animationstart', event => {
        if (event.animationName !== 'theme-reveal') return
        const { style } = document.documentElement
        const origin = style.getPropertyValue('--theme-origin').split(' ').map(parseFloat)
        const radius = parseFloat(style.getPropertyValue('--theme-radius'))
        const record = { origin, radius, width: innerWidth, height: innerHeight, target: event.pseudoElement }
        document.body.dataset.reveals = JSON.stringify([...JSON.parse(document.body.dataset.reveals ?? '[]'), record])
      })
    })
    const reveals = () => page.evaluate(() => JSON.parse(document.body.dataset.reveals ?? '[]'))
    const bounds = (await dark.boundingBox())!
    const left = Math.floor(bounds.x + 9), top = Math.floor(bounds.y + 12)
    await page.mouse.click(left, top)
    await expect.poll(reveals).toHaveLength(1)
    const [first] = await reveals()
    expect(first.origin).toEqual([left, top])
    expect(first.target).toBe('::view-transition-new(root)')
    expect(first.radius).toBe(Math.ceil(Math.hypot(Math.max(left, first.width - left), Math.max(top, first.height - top))))
    await expect(page.locator('[data-theme-reveal]')).toHaveCount(0)
    await light.press('Enter')
    await expect.poll(reveals).toHaveLength(2)
    const button = (await light.boundingBox())!
    expect((await reveals())[1].origin).toEqual([button.x + button.width / 2, button.y + button.height / 2])
    await expect(page.locator('[data-theme-reveal]')).toHaveCount(0)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await dark.click()
    await expect(page.locator('body')).toHaveAttribute('data-theme', 'dark')
    await expect(page.locator('[data-theme-reveal]')).toHaveCount(0)
    expect(await reveals()).toHaveLength(2)
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

for (const transport of ['desktop', 'web'] as const) test(`accent previews stay continuous across swatch gaps: ${transport}`, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-accent-'))
  const app = await launchShell(directory, transport)
  try {
    const page = await app.firstWindow()
    const body = page.locator('body')
    await expect(body).toHaveAttribute('data-accent', 'indigo')
    await page.keyboard.press('ControlOrMeta+,')
    const settings = page.getByRole('dialog', { name: '应用设置' })
    await settings.getByRole('button', { name: '外观', exact: true }).click()
    const colors = settings.getByRole('group', { name: '强调色' })
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await expect(body).toHaveAttribute('data-theme', colorScheme)
      for (const accent of ['indigo', 'teal', 'amber', 'rose']) {
        const swatch = colors.locator(`[data-swatch=${accent}]`)
        const color = await swatch.evaluate(button => getComputedStyle(button).backgroundColor)
        await swatch.hover()
        await expect(body).toHaveAttribute('data-accent', accent)
        const applied = await body.evaluate(element => {
          const probe = document.createElement('span')
          probe.style.backgroundColor = 'var(--accent)'
          element.append(probe)
          const value = getComputedStyle(probe).backgroundColor
          probe.remove()
          return value
        })
        expect(color).toBe(applied)
        await expect(swatch).toHaveCSS('background-color', applied)
      }
    }
    const teal = colors.locator('[data-swatch=teal]')
    const amber = colors.locator('[data-swatch=amber]')
    await teal.hover()
    await expect(body).toHaveAttribute('data-accent', 'teal')
    const start = (await teal.boundingBox())!
    const end = (await amber.boundingBox())!
    await page.mouse.move((start.x + start.width + end.x) / 2, start.y + start.height / 2)
    await expect(body).toHaveAttribute('data-accent', 'teal')
    await amber.hover()
    await expect(body).toHaveAttribute('data-accent', 'amber')
    await expect(colors.locator('[aria-pressed=true]')).toHaveAttribute('data-swatch', 'indigo')
    await settings.getByRole('heading', { name: '外观' }).hover()
    await expect(body).toHaveAttribute('data-accent', 'indigo')
    await teal.click()
    await amber.hover()
    await expect(body).toHaveAttribute('data-accent', 'amber')
    await amber.click()
    await settings.getByRole('heading', { name: '外观' }).hover()
    await expect(body).toHaveAttribute('data-accent', 'amber')
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).accent, shellStorageKey)).toBe('amber')
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('mode changes only on activation, follows the OS in system mode and persists on restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pliuna-system-'))
  let app = await launchShell(directory, 'desktop')
  try {
    let page = await app.firstWindow()
    const body = page.locator('body')
    await page.emulateMedia({ colorScheme: 'light' })
    await expect(body).toHaveAttribute('data-theme', 'light')
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect(body).toHaveAttribute('data-theme', 'dark')
    const primary = page.getByRole('button', { name: '创建第一个任务', exact: true })
    await expect(primary).toBeVisible()
    expect((await primary.boundingBox())!.height).toBeGreaterThanOrEqual(32)
    await page.keyboard.press('ControlOrMeta+,')
    const settings = page.getByRole('dialog', { name: '应用设置' })
    await settings.getByRole('button', { name: '外观', exact: true }).click()
    const light = settings.getByRole('button', { name: '浅色', exact: true })
    expect((await light.boundingBox())!.height).toBeGreaterThanOrEqual(28)
    await light.hover()
    await expect(body).toHaveAttribute('data-theme', 'dark')
    await expect(light).toHaveAttribute('aria-pressed', 'false')
    await settings.getByRole('heading', { name: '外观' }).hover()
    await settings.getByRole('button', { name: '跟随系统', exact: true }).focus()
    await page.keyboard.press('Tab')
    await expect(light).toBeFocused()
    await expect(body).toHaveAttribute('data-theme', 'dark')
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).theme, shellStorageKey)).toBe('system')
    await page.keyboard.press('Enter')
    await expect(body).toHaveAttribute('data-theme', 'light')
    await expect(light).toBeFocused()
    await expect(light).toHaveCSS('outline-style', 'solid')
    await expect(light).toHaveAttribute('aria-pressed', 'true')
    const dark = settings.getByRole('button', { name: '深色', exact: true })
    await dark.hover()
    await expect(body).toHaveAttribute('data-theme', 'light')
    await dark.click()
    await expect(body).toHaveAttribute('data-theme', 'dark')
    await light.click()
    await expect(body).toHaveAttribute('data-theme', 'light')
    await settings.getByRole('button', { name: '护眼米色' }).press('Enter')
    await settings.getByRole('button', { name: '玫红' }).press('Enter')
    await page.emulateMedia({ colorScheme: 'light' })
    await page.emulateMedia({ colorScheme: 'dark' })
    await expect(body).toHaveAttribute('data-theme', 'light')
    await settings.getByRole('button', { name: '青绿' }).hover()
    await expect(body).toHaveAttribute('data-accent', 'teal')
    await app.close()
    app = await launchShell(directory, 'desktop')
    page = await app.firstWindow()
    await expect(page.locator('body.lt[data-theme=light][data-accent=rose][data-paper=sepia]')).toHaveCount(1)
    expect(await page.evaluate(() => {
      const workspace = document.createElement('section')
      workspace.className = 'material-workspace'
      workspace.innerHTML = '<div class="learning-scroll"><article class="material-document"></article></div><div class="task-reading"></div>'
      document.body.append(workspace)
      const reader = workspace.firstElementChild!
      const inspector = workspace.lastElementChild!
      const reading = getComputedStyle(reader).backgroundColor
      workspace.dataset.quiz = 'true'
      const defaults = [document.body, inspector, reader].map(element => getComputedStyle(element).getPropertyValue('--read-bg').trim())
      workspace.remove()
      return { reading, defaults }
    })).toEqual({ reading: 'rgb(247, 241, 227)', defaults: ['#fff', '#fff', '#fff'] })
  } finally {
    await app.close()
    await rm(directory, { recursive: true, force: true })
  }
})

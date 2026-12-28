import { readFileSync } from 'node:fs'
import { generate, parse } from 'css-tree'

const source = process.argv[2] ?? 'src/renderer/src/tokens.css'
const css = readFileSync(source === '-' ? 0 : source, 'utf8')
const sheet = parse(css, { onParseError(error) { throw error } })

function palette(theme, accent, paper) {
  const values = new Map()
  const attributes = { theme, accent, paper }
  for (const rule of sheet.children) {
    if (rule.type !== 'Rule') continue
    const selector = generate(rule.prelude)
    const filters = selector.matchAll(/\[data-(\w+)=["']?([\w-]+)["']?\]/g)
    if ([...filters].some(([, key, value]) => attributes[key] !== value)) continue
    for (const declaration of rule.block.children) {
      if (declaration.type === 'Declaration' && declaration.property.startsWith('--')) {
        values.set(declaration.property, generate(declaration.value).trim())
      }
    }
  }
  return function resolve(name, seen = new Set()) {
    if (seen.has(name)) throw Error(`Circular token ${name}`)
    const value = values.get(name)
    const reference = value?.match(/^var\((--[\w-]+)\)$/)
    if (reference) return resolve(reference[1], seen.add(name))
    if (/^#(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(value)) {
      const hex = value.length === 4 ? value.slice(1).replace(/./g, '$&$&') : value.slice(1)
      return hex.match(/../g).map(pair => parseInt(pair, 16))
    }
    const rgb = value?.match(/^rgb\((\d+) (\d+) (\d+)\s*\/\s*([\d.]+)%\)$/)
    if (rgb) return [...rgb.slice(1, 4).map(Number), Number(rgb[4]) / 100]
    throw Error(`Unresolved token ${name}: ${value}`)
  }
}

function composite(color, background) {
  const alpha = color[3] ?? 1
  return color.slice(0, 3).map((channel, index) => channel * alpha + background[index] * (1 - alpha))
}

function luminance(channels) {
  const [red, green, blue] = channels.map(channel => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return red * 0.2126 + green * 0.7152 + blue * 0.0722
}

for (const theme of ['light', 'dark']) {
  for (const accent of ['indigo', 'teal', 'amber', 'rose']) {
    const color = palette(theme, accent, 'plain')
    let minimum = Infinity
    function check(foreground, background, resolve = color, base = '--bg-surface') {
      const surface = composite(resolve(background), resolve(base))
      const ink = composite(resolve(foreground), surface)
      const text = luminance(ink), fill = luminance(surface)
      const ratio = (Math.max(text, fill) + 0.05) / (Math.min(text, fill) + 0.05)
      minimum = Math.min(minimum, ratio)
      if (!(ratio >= 4.5)) {
        console.error(`${theme}/${accent}: ${foreground} on ${background} over ${base}: ${ratio.toFixed(3)}:1`)
        process.exitCode = 1
      }
    }
    for (const background of ['--bg-surface', '--bg-app', '--bg-subtle', '--bg-muted', '--bg-hover', '--bg-active']) {
      for (const foreground of ['--fg-strong', '--fg-default', '--fg-muted', '--fg-subtle']) check(foreground, background)
    }
    check('--fg-on-accent', '--accent')
    check('--fg-on-accent', '--accent-hover')
    for (const base of ['--bg-app', '--bg-surface']) {
      check('--accent-fg', '--accent-soft', color, base)
      check('--fg-strong', '--accent-soft', color, base)
      for (const tone of ['success', 'warning', 'danger']) check(`--${tone}`, `--${tone}-bg`, color, base)
    }
    for (const resolve of [color, palette(theme, accent, 'sepia')]) {
      check('--read-fg', '--read-bg', resolve)
      check('--read-fg', '--mark', resolve, '--read-bg')
    }
    console.log(`${theme}/${accent}: minimum ${minimum.toFixed(3)}:1`)
  }
}

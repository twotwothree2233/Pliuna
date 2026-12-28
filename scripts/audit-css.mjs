import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { generate, parse, walk } from 'css-tree'

const root = process.argv.slice(2).find(arg => !arg.startsWith('--')) ?? 'src/renderer/src'
const files = readdirSync(root, { recursive: true }).filter(file => file.endsWith('.css')).sort()
const sheets = files.filter(file => !['tokens.css', 'legacy-aliases.css'].includes(file))
const read = file => readFileSync(join(root, file), 'utf8')
const baseline = sheets.filter(file => !file.includes('/') && !file.includes('\\')).map(read).join('\n')
const count = pattern => new Set(Array.from(baseline.matchAll(pattern), match => match[1])).size
const direct = {
  fontSizePx: count(/font-size:\s*([\d.]+)px/g),
  radiusPx: count(/border-radius:\s*([\d.]+)px/g),
  hexColors: count(/(#[a-f\d]{3,8})\b/gi),
  zIndexNumbers: count(/z-index:\s*(\d+)/g)
}

const findings = { fontSizePx: new Set(), radiusPx: new Set(), hexColors: new Set(), zIndexNumbers: new Set(), styleVariants: new Set() }
const tokens = { sizes: [], radii: [] }
for (const file of files) {
  const sheet = parse(read(file), { positions: true, filename: file })
  walk(sheet, node => {
    if (node.type === 'ClassSelector' && /^s-(glass|paper|vivid|minimal|mono|soft)$/.test(node.name)) findings.styleVariants.add(node.name)
    if (node.type !== 'Declaration') return
    const property = node.property
    const value = generate(node.value)
    if (file === 'tokens.css') {
      if (property.startsWith('--fs-')) tokens.sizes.push(property)
      if (property.startsWith('--r-')) tokens.radii.push(property)
      return
    }
    const report = (category, entry) => {
      findings[category].add(entry)
      if (process.argv.includes('--details')) console.error(`${file}:${node.loc.start.line} ${property}: ${entry}`)
    }
    for (const color of value.match(/#[a-f\d]{3,8}\b/gi) ?? []) report('hexColors', color)
    if (property === 'z-index' && /^-?\d+$/.test(value)) report('zIndexNumbers', Number(value))
    if (property === 'font' || property === 'font-size' || /^border(?:-[a-z]+)*-radius$/.test(property)) {
      for (const part of node.value.children) {
        if (property === 'font' && part.type === 'Operator' && part.value === '/') break
        walk(part, item => {
          if (item.type === 'Dimension' && item.unit.toLowerCase() === 'px') {
            report(property.startsWith('border') ? 'radiusPx' : 'fontSizePx', generate(item))
          }
        })
      }
    }
  })
}
const recursive = Object.fromEntries(Object.entries(findings).map(([name, values]) =>
  [name, name === 'hexColors' ? values.size : [...values].sort((left, right) => String(left).localeCompare(String(right), 'en', { numeric: true }))]))
console.log(JSON.stringify({ files: files.length, direct, recursive, tokens }, null, 2))

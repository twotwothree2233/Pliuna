import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { expect, test } from 'vitest'
import english from '../../src/renderer/src/en.json'
import { setLanguage, translate } from '../../src/renderer/src/i18n'
import { libraryKinds, librarySorts, stages } from '../../src/shared/library'
import { annotationColors } from '../../src/shared/annotations'

test('English messages preserve placeholders and cover Chinese renderer literals', () => {
  const slots = (text: string) => text.match(/\{\d+\}/g)?.sort() ?? []
  for (const [source, message] of Object.entries(english)) {
    expect(message.trim(), source).not.toBe('')
    expect(message, source).not.toMatch(/[一-龥▁]|%[sd]/)
    expect(slots(message), source).toEqual(slots(source))
  }
  const directory = join(process.cwd(), 'src/renderer/src')
  const missing = new Set<string>()
  function check(node: ts.Node) {
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) {
      const text = ts.isJsxText(node) ? node.text.trim() : node.text
      if (/[一-龥]/.test(text) && text !== '简体中文' && !Object.hasOwn(english, text)) missing.add(text)
    }
    if (ts.isTemplateExpression(node)) {
      const text = node.head.text + node.templateSpans.map(span => span.literal.text).join('')
      if (/[一-龥]/.test(text)) missing.add(text)
    }
    ts.forEachChild(node, check)
  }
  for (const name of readdirSync(directory).filter(name => /\.tsx?$/.test(name))) {
    check(ts.createSourceFile(name, readFileSync(join(directory, name), 'utf8'), ts.ScriptTarget.Latest))
  }
  expect([...missing]).toEqual([])
  for (const label of [...libraryKinds, ...librarySorts, ...stages, ...Object.values(annotationColors)]) {
    if (/[一-龥]/.test(label)) expect(english).toHaveProperty(label)
  }
})

test('language switches preserve user strings and do not recursively interpolate', () => {
  const title = '外观 {0} $&'
  try {
    setLanguage('en')
    expect(translate('恢复任务：{0}', title)).toBe(`Restore task: ${title}`)
    expect(translate('toString')).toBe('toString')
  } finally { setLanguage('zh-CN') }
  expect(translate('恢复任务：{0}', title)).toBe(`恢复任务：${title}`)
})

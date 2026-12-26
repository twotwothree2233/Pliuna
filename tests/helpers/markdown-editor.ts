import type { Locator } from '@playwright/test'

export async function pasteMarkdown(editor: Locator, text: string) {
  await editor.press('ControlOrMeta+a')
  await editor.evaluate((node, source) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', source)
    node.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
  }, text)
}

export async function copyMarkdown(editor: Locator) {
  await editor.press('ControlOrMeta+a')
  return editor.evaluate(node => {
    const clipboardData = new DataTransfer()
    node.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }))
    return clipboardData.getData('text/plain')
  })
}

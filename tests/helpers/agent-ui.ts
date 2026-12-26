import { expect, type Page } from '@playwright/test'

export async function openAttachments(page: Page) {
  const input = page.getByLabel('想从哪里开始？')
  const draft = await input.inputValue()
  await input.press('ControlOrMeta+End')
  await input.pressSequentially('/attach')
  await page.getByRole('option', { name: /引用资料/ }).click()
  await expect(input).toHaveValue(draft)
}

export async function pendingApprovals(page: Page) {
  const region = page.getByRole('region', { name: '待审批操作', exact: true })
  await expect(region).toBeVisible()
  return region
}

export async function inspectRequest(page: Page, match: string) {
  const messages = page.locator('.agent-message[data-author="user"]')
  const message = messages.filter({ hasText: match }).or(page.locator('.agent-message[data-author="user"][data-request-id="' + match + '"]')).last()
  await expect(message).toBeAttached()
  const runId = await message.getAttribute('data-run-id')
  const history = page.locator('.agent-history[data-run-id="' + runId + '"]')
  const toggle = history.getByRole('button', { name: '工作过程' })
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
  return history
}

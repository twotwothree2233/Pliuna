import type { Dialog, Locator, Page } from '@playwright/test'

// Keep interception enabled until the dialog is answered. Removing the last
// listener when the event fires can let Playwright dismiss it before accept().
export async function answerDesktopConfirmation(page: Page, trigger: Locator, accept = true): Promise<string> {
  const handleDialog = async (dialog: Dialog) => {
      const message = dialog.message()
      if (accept) await dialog.accept()
      else await dialog.dismiss()
      return message
  }
  // The additional listener keeps CDP's subscription active when waitForEvent
  // removes its listener as soon as the dialog arrives.
  const keepOpen = () => {}
  page.on('dialog', keepOpen)
  try {
    const [message] = await Promise.all([page.waitForEvent('dialog', { timeout: 10_000 }).then(handleDialog), trigger.click()])
    return message
  } finally {
    page.off('dialog', keepOpen)
  }
}

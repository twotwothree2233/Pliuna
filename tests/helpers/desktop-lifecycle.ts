import { expect, type ElectronApplication } from '@playwright/test'

export async function closeIsolatedDesktop(app: ElectronApplication): Promise<void> {
  const child = app.process()
  if (child.exitCode === null && child.signalCode === null) {
    // Destroying the last window starts the host's quit path. Calling Playwright
    // close as well can issue a second quit while that shutdown is still draining.
    await app.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) window.destroy()
    }).catch(() => { /* The process can exit before the debugger replies. */ })
  }
  await expect.poll(() => child.exitCode, { timeout: 10_000 }).toBe(0)
}

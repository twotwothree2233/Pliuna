import { _electron as electron } from '@playwright/test'
import { createRequire } from 'node:module'
import { verifyDesktop } from '../../scripts/verify-desktop.mjs'

const packaged = process.env.PLIUNA_PACKAGED_OUTPUT ? verifyDesktop(process.env.PLIUNA_PACKAGED_OUTPUT) : undefined
const executablePath: string = packaged?.executable ?? createRequire(import.meta.url)('electron')

export async function launchShell(directory: string, transport: 'desktop' | 'web', options: { cardFlowReadOnly?: boolean; webPort?: number } = {}) {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'ELECTRON_RUN_AS_NODE'))
  const app = await electron.launch({
    executablePath, args: packaged ? [] : ['.'], cwd: packaged ? directory : process.cwd(),
    env: {
      ...environment, ELECTRON_RENDERER_URL: '', PLIUNA_TEST_DATA: directory,
      PLIUNA_CARD_FLOW: options.cardFlowReadOnly ? 'readonly' : '',
      PLIUNA_WEB: transport === 'web' ? '1' : options.webPort !== undefined ? 'desktop' : '',
      PLIUNA_WEB_PORT: String(options.webPort ?? 0),
      ...(process.platform === 'win32' ? { PLIUNA_TEST_FILE_IDENTITIES: 'decimal-v2' } : {})
    }
  })
  if (transport === 'web') {
    await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.show())
  }
  return app
}

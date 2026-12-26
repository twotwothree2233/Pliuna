import { translate } from './i18n'
import type { HostRequest } from '../../shared/types'

export async function hostRequest<T>(input: HostRequest, receiptCaller?: string): Promise<T> {
  if (!window.pliuna) throw new Error(translate("桌面桥接不可用：请通过 pnpm dev 启动 Electron 使用本地数据。"))
  const response = receiptCaller === undefined ? await window.pliuna.request(input) : await window.pliuna.request(input, receiptCaller)
  if (!response.ok) throw Object.assign(new Error(`${response.error.code}: ${translate(response.error.message)}`), { code: response.error.code, requestDispatch: response.error.requestDispatch })
  return response.data as T
}

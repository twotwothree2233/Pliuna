import { contextBridge, ipcRenderer } from 'electron'
import type { HostRequest } from '../shared/types'
contextBridge.exposeInMainWorld('pliuna', Object.freeze({ platform: process.platform,
  request: (request: HostRequest, receiptCaller?: string) => receiptCaller === undefined ? ipcRenderer.invoke('pliuna:request', request) : ipcRenderer.invoke('pliuna:request', request, receiptCaller),
  cancelReceipt: (caller: string) => ipcRenderer.send('pliuna:cancel-receipt', caller),
}))

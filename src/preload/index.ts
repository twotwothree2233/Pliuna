import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { HostRequest } from '../shared/types'
contextBridge.exposeInMainWorld('pliuna', Object.freeze({ platform: process.platform,
  setLanguage: (language: 'zh-CN' | 'en') => ipcRenderer.send('pliuna:language', language),
  dropHandles: (files: File[]) => ipcRenderer.invoke('pliuna:drop', files.map(file => webUtils.getPathForFile(file))),
  request: (request: HostRequest, receiptCaller?: string) => receiptCaller === undefined ? ipcRenderer.invoke('pliuna:request', request) : ipcRenderer.invoke('pliuna:request', request, receiptCaller),
  cancelReceipt: (caller: string) => ipcRenderer.send('pliuna:cancel-receipt', caller),
}))

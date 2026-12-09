import { contextBridge, ipcRenderer } from 'electron'

export type Unsub = () => void

const api = {
  invoke<T = any>(method: string, ...args: unknown[]): Promise<T> {
    return ipcRenderer.invoke('api', method, ...args) as Promise<T>
  },
  onChanged(cb: (kind: string) => void): Unsub {
    const h = (_e: unknown, payload: { kind: string }) => cb(payload?.kind ?? 'all')
    ipcRenderer.on('db:changed', h)
    return () => ipcRenderer.removeListener('db:changed', h)
  },
  onCommand(cb: (cmd: { type: string; [k: string]: unknown }) => void): Unsub {
    const h = (_e: unknown, payload: any) => cb(payload)
    ipcRenderer.on('ui:command', h)
    return () => ipcRenderer.removeListener('ui:command', h)
  },
  /** 窗口被移动 / 缩放后的真实位置（主进程推过来，渲染层拿它当拖拽起点） */
  onWindowBounds(cb: (b: { x: number; y: number; width: number; height: number }) => void): Unsub {
    const h = (_e: unknown, payload: any) => cb(payload)
    ipcRenderer.on('window:bounds', h)
    return () => ipcRenderer.removeListener('window:bounds', h)
  }
}

contextBridge.exposeInMainWorld('ystrip', api)

export type YStripApi = typeof api

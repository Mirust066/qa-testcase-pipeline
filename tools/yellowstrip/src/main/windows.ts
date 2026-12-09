import { BrowserWindow, screen, app, shell } from 'electron'
import { join } from 'node:path'
import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import type { Bounds, WidgetConfig } from '../shared/types'

/* ---------------------------------- Win32 ---------------------------------- */

const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOACTIVATE = 0x0010
const SWP_NOOWNERZORDER = 0x0200
const HWND_BOTTOM = 1

type Win32Api = {
  SetWindowPos: (h: unknown, after: unknown, x: number, y: number, cx: number, cy: number, flags: number) => number
  SetParent: (child: unknown, parent: unknown) => unknown
  FindWindowW: (cls: string | null, name: string | null) => unknown
  FindWindowExW: (parent: unknown, after: unknown, cls: string | null, name: string | null) => unknown
  SendMessageTimeoutW: (h: unknown, msg: number, w: number, l: number, flags: number, timeout: number, out: unknown) => unknown
}

let apiCache: Win32Api | null | undefined

function win32(): Win32Api | null {
  if (apiCache !== undefined) return apiCache
  if (process.platform !== 'win32') { apiCache = null; return null }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const koffi = require('koffi')
    const user32 = koffi.load('user32.dll')
    apiCache = {
      SetWindowPos: user32.func('int __stdcall SetWindowPos(void* hWnd, void* hWndInsertAfter, int X, int Y, int cx, int cy, uint32_t uFlags)'),
      SetParent: user32.func('void* __stdcall SetParent(void* hWndChild, void* hWndNewParent)'),
      FindWindowW: user32.func('void* __stdcall FindWindowW(const char16_t* cls, const char16_t* name)'),
      FindWindowExW: user32.func('void* __stdcall FindWindowExW(void* parent, void* after, const char16_t* cls, const char16_t* name)'),
      SendMessageTimeoutW: user32.func('void* __stdcall SendMessageTimeoutW(void* hWnd, uint32_t msg, uintptr_t wParam, intptr_t lParam, uint32_t fuFlags, uint32_t uTimeout, void* lpdwResult)')
    }
    // 试调用一次，确认可用
    apiCache.SetWindowPos(0, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
  } catch (e) {
    console.warn('[win32] koffi 不可用，桌面层功能降级：', (e as Error).message)
    apiCache = null
  }
  return apiCache
}

export const desktopLayerSupported = () => win32() !== null

function hwndOf(win: BrowserWindow): number | null {
  try {
    const buf = win.getNativeWindowHandle()
    return Number(buf.readBigUInt64LE(0))
  } catch {
    return null
  }
}

/** 把窗口压到 z 序最底层（在壁纸之上、所有普通窗口之下） */
export function sendToBottom(win: BrowserWindow) {
  const w = win32()
  if (!w || win.isDestroyed()) return
  const hwnd = hwndOf(win)
  if (!hwnd) return
  w.SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER)
}

/** 找到桌面壁纸所在的 WorkerW 窗口 */
function findWorkerW(): unknown {
  const w = win32()
  if (!w) return null
  const progman = w.FindWindowW('Progman', null)
  if (!progman) return null
  // 0x052C 让 Progman 派生出 WorkerW，承载壁纸与图标层
  w.SendMessageTimeoutW(progman, 0x052C, 0, 0, 0x0000, 800, null)
  let last = null as unknown
  // 遍历 WorkerW 兄弟窗口，找到挂着 SHELLDLL_DefView 的那个
  for (;;) {
    const worker = w.FindWindowExW(null, last, 'WorkerW', null)
    if (!worker) break
    const view = w.FindWindowExW(worker, null, 'SHELLDLL_DefView', null)
    if (view) {
      const sibling = w.FindWindowExW(null, worker, 'WorkerW', null)
      if (sibling) return sibling
      return progman
    }
    last = worker
  }
  return progman
}

/** 实验特性：把窗口真正挂到桌面层 */
export function embedToDesktop(win: BrowserWindow): boolean {
  const w = win32()
  if (!w) return false
  const hwnd = hwndOf(win)
  const target = findWorkerW()
  if (!hwnd || !target) return false
  try {
    w.SetParent(hwnd, target)
    return true
  } catch {
    return false
  }
}

export function detachFromDesktop(win: BrowserWindow) {
  const w = win32()
  if (!w || win.isDestroyed()) return
  const hwnd = hwndOf(win)
  if (!hwnd) return
  try { w.SetParent(hwnd, null) } catch { /* ignore */ }
}

/* -------------------------------- 窗口管理 -------------------------------- */

const DEV_URL = process.env.VITE_DEV_SERVER_URL

/** 标题栏热区高度（DIP）：穿透插件把鼠标停在这一条上会临时恢复可点 */
const HEADER_HOT = 34

/**
 * 把窗口边界收进某块显示器的工作区。
 * 优先用记住的 displayId（跨屏拖动后重启能回到原屏）；那块屏没了就按位置就近。
 */
export function fitToDisplay(b: Bounds, displayId?: number | null): Bounds {
  const all = screen.getAllDisplays()
  const saved = displayId != null ? all.find((d) => d.id === displayId) : undefined
  const d = saved ?? screen.getDisplayMatching(b)
  const wa = d.workArea
  const width = Math.max(160, Math.min(b.width, wa.width))
  const height = Math.max(100, Math.min(b.height, wa.height))
  const x = Math.min(Math.max(b.x, wa.x), wa.x + wa.width - width)
  const y = Math.min(Math.max(b.y, wa.y), wa.y + wa.height - height)
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }
}

/** 窗口落在哪块屏上 */
export function displayIdOf(b: Bounds): number {
  return screen.getDisplayMatching(b).id
}

export class WindowManager {
  wins = new Map<string, BrowserWindow>()
  control: BrowserWindow | null = null
  /** 穿透插件：鼠标是否正停在标题栏热区（此时临时恢复可点） */
  private hot = new Map<string, boolean>()
  private timer: NodeJS.Timeout | null = null
  private bottomTimer: NodeJS.Timeout | null = null

  constructor(public getConfig: (id: string) => WidgetConfig | undefined) {}

  start() {
    if (this.timer) return
    this.timer = setInterval(() => {
      this.tickClickThrough()
    }, 160)
    this.bottomTimer = setInterval(() => {
      for (const [id, win] of this.wins) {
        const cfg = this.getConfig(id)
        if (cfg?.desktop && !cfg.embed) sendToBottom(win)
      }
      if (this.control && this.control.isVisible()) {
        // 主控制台保持正常层级
      }
    }, 1200)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    if (this.bottomTimer) clearInterval(this.bottomTimer)
    this.timer = null
    this.bottomTimer = null
  }

  createWidget(cfg: WidgetConfig, onBounds: (id: string, b: Bounds) => void) {
    if (this.wins.has(cfg.id)) {
      const exist = this.wins.get(cfg.id)!
      if (!exist.isDestroyed()) return exist
      this.wins.delete(cfg.id)
    }
    const win = new BrowserWindow({
      x: cfg.bounds.x,
      y: cfg.bounds.y,
      width: cfg.bounds.width,
      height: cfg.bounds.height,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      minWidth: 180,
      minHeight: 120,
      title: cfg.title,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false
      }
    })

    win.setMenuBarVisibility(false)
    win.setAlwaysOnTop(cfg.alwaysOnTop, 'normal')
    win.setOpacity(1) // 透明度交给渲染层用 CSS 背景 alpha 控制

    const route = `#/widget/${cfg.id}`
    if (DEV_URL) win.loadURL(`${DEV_URL}/${route}`)
    else win.loadFile(join(__dirname, '../renderer/index.html'), { hash: `/widget/${cfg.id}` })

    win.once('ready-to-show', () => {
      if (cfg.visible) win.showInactive()
      if (cfg.clickThrough) win.setIgnoreMouseEvents(true, { forward: true })
      if (cfg.desktop) {
        if (cfg.embed) embedToDesktop(win)
        else sendToBottom(win)
      }
      if (process.env.YSTRIP_CAPTURE) {
        setTimeout(() => this.captureWidget(cfg.id, process.env.YSTRIP_CAPTURE!), 1800)
      }
    })

    const persist = () => {
      const b = win.getBounds()
      onBounds(cfg.id, b)
      // 把窗口真实位置推给渲染层：它拿这份当拖拽 / 缩放的起点。
      // onBounds 走的是 commitSilent（不广播 db:changed），不同步的话，
      // 拖到别处之后再拉大小会从「拖动前的位置」开始算，窗口就闪回去。
      if (!win.isDestroyed()) win.webContents.send('window:bounds', b)
    }
    win.on('moved', persist)
    win.on('resized', persist)
    win.on('closed', () => this.wins.delete(cfg.id))

    this.wins.set(cfg.id, win)
    return win
  }

  /** 外部修改配置后同步到窗口 */
  applyConfig(cfg: WidgetConfig) {
    const win = this.wins.get(cfg.id)
    if (!win || win.isDestroyed()) return
    win.setAlwaysOnTop(cfg.alwaysOnTop, 'normal')
    win.setOpacity(1) // 透明度交给渲染层用 CSS 背景 alpha 控制
    // 关闭穿透时必须真正恢复鼠标事件，否则窗口会对鼠标彻底失效
    if (!cfg.clickThrough) this.hot.set(cfg.id, false)
    win.setIgnoreMouseEvents(cfg.clickThrough, { forward: true })
    if (process.env.YSTRIP_DEBUG) console.log('[applyConfig]', cfg.id, 'clickThrough=', cfg.clickThrough)
    if (cfg.desktop && cfg.embed) embedToDesktop(win)
    else if (cfg.desktop) sendToBottom(win)
    else detachFromDesktop(win)
    win.setBounds(cfg.bounds)
    if (cfg.visible) {
      if (!win.isVisible()) win.showInactive()
    } else {
      win.hide()
    }
  }

  setBounds(id: string, b: Bounds) {
    const win = this.wins.get(id)
    if (!win || win.isDestroyed()) return
    win.setBounds({
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.max(160, Math.round(b.width)),
      height: Math.max(100, Math.round(b.height))
    })
  }

  /** 窗口当前的物理位置（DIP）：渲染层缩放开始前拿它当基准，别用可能过期的配置 */
  getBounds(id: string): Bounds | null {
    const win = this.wins.get(id)
    if (!win || win.isDestroyed()) return null
    return win.getBounds()
  }

  show(id: string) {
    const win = this.wins.get(id)
    if (!win || win.isDestroyed()) return
    win.showInactive()
    const cfg = this.getConfig(id)
    if (cfg?.desktop && !cfg.embed) sendToBottom(win)
  }

  hide(id: string) {
    const win = this.wins.get(id)
    if (!win || win.isDestroyed()) return
    win.hide()
  }

  destroyWidget(id: string) {
    const win = this.wins.get(id)
    if (win && !win.isDestroyed()) win.destroy()
    this.wins.delete(id)
  }

  toggleAllHidden(show: boolean) {
    for (const [id, win] of this.wins) {
      if (win.isDestroyed()) continue
      const cfg = this.getConfig(id)
      if (!cfg) continue
      if (show) {
        if (cfg.visible) { win.showInactive(); if (cfg.desktop && !cfg.embed) sendToBottom(win) }
      } else {
        win.hide()
      }
    }
  }

  async captureWidget(id: string, dir: string) {
    const win = this.wins.get(id)
    if (!win || win.isDestroyed()) return null
    try {
      const img = await win.webContents.capturePage()
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      const file = join(dir, `${id}.png`)
      writeFileSync(file, img.toPNG())
      return file
    } catch (e) {
      console.error('[capture] 失败', e)
      return null
    }
  }

  /* ------------------------------- 贴边自动隐藏 ------------------------------- */

  /**
   * 光标位置统一换算到 DIP。
   *
   * 坑：在这台机器上 screen.getCursorScreenPoint() 返回的是物理像素（缩放 1.25 时
   * (1826,59)），而 BrowserWindow.getBounds() 是 DIP（1192,32）。两者直接比较
   * 永远不命中，穿透热区和贴边隐藏都会失效。
   */
  private cursorDip(): { x: number; y: number } {
    const p = screen.getCursorScreenPoint()
    const disp = screen.getDisplayNearestPoint(p)
    const b = disp?.bounds ?? { x: 0, y: 0, width: 0, height: 0 }
    const inside = (q: { x: number; y: number }) =>
      q.x >= b.x && q.x <= b.x + b.width && q.y >= b.y && q.y <= b.y + b.height
    if (inside(p)) return p
    try {
      const dip = screen.screenToDipPoint(p)
      if (inside(dip)) return dip
    } catch { /* 老版本没有这个 API */ }
    const sf = disp?.scaleFactor ?? 1
    return { x: p.x / sf, y: p.y / sf }
  }

  /**
   * 点击穿透的逃生通道。
   * 不能用渲染层的 mousemove：透明窗口 + setIgnoreMouseEvents(forward) 在部分
   * Windows/Chromium 组合下不会把事件转给页面（实测就是这种情况），解锁永远不触发。
   * 这里直接在主进程轮询光标位置，命中标题栏就临时放开鼠标，移开再收回。
   */
  private tickClickThrough() {
    const pt = this.cursorDip()
    for (const [id, win] of this.wins) {
      if (win.isDestroyed() || !win.isVisible()) continue
      const cfg = this.getConfig(id)
      if (!cfg) continue

      if (!cfg.clickThrough) {
        if (this.hot.get(id)) {
          this.hot.set(id, false)
          win.setIgnoreMouseEvents(false)
        }
        continue
      }

      const b = win.getBounds()
      const inHeader =
        pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + HEADER_HOT
      const was = this.hot.get(id) ?? false
      if (inHeader === was) continue
      this.hot.set(id, inHeader)
      win.setIgnoreMouseEvents(!inHeader, { forward: true })
      if (process.env.YSTRIP_DEBUG) console.log('[hot]', id, inHeader ? 'unlock' : 'relock')
    }
  }
  private pointIn(r: Bounds, p: { x: number; y: number }) {
    return p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height
  }

  /* ------------------------------ 快速录入 / 搜索 ------------------------------ */

  quick: BrowserWindow | null = null

  /** 在鼠标所在屏幕居中打开快速面板 */
  openQuick(mode: 'add' | 'search') {
    const width = 560
    const height = mode === 'add' ? 250 : 400
    const pt = this.cursorDip()
    const wa = screen.getDisplayNearestPoint(pt).workArea
    const bounds = {
      x: Math.round(wa.x + (wa.width - width) / 2),
      y: Math.round(wa.y + Math.min(260, wa.height * 0.26)),
      width,
      height
    }

    const load = (win: BrowserWindow) => {
      const route = `#/quick/${mode}`
      if (DEV_URL) win.loadURL(`${DEV_URL}/${route}`)
      else win.loadFile(join(__dirname, '../renderer/index.html'), { hash: `/quick/${mode}` })
    }

    if (this.quick && !this.quick.isDestroyed()) {
      this.quick.setBounds(bounds)
      load(this.quick)
      this.quick.show()
      this.quick.focus()
      return this.quick
    }

    const win = new BrowserWindow({
      ...bounds,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      show: false,
      alwaysOnTop: true,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false
      }
    })
    win.setMenuBarVisibility(false)
    load(win)
    win.once('ready-to-show', () => {
      win.show()
      win.focus()
    })
    win.on('blur', () => win.hide())
    win.on('closed', () => { this.quick = null })
    this.quick = win
    return win
  }

  hideQuick() {
    if (this.quick && !this.quick.isDestroyed()) this.quick.hide()
  }

  /* -------------------------------- 控制台窗口 -------------------------------- */
  openControl(tab = 'widgets') {
    if (this.control && !this.control.isDestroyed()) {
      this.control.show()
      this.control.focus()
      this.control.webContents.send('ui:command', { type: 'control:tab', tab })
      return this.control
    }
    const win = new BrowserWindow({
      width: 980,
      height: 720,
      minWidth: 820,
      minHeight: 600,
      show: false,
      frame: false,
      backgroundColor: '#111114',
      title: '黄条 · 控制台',
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false
      }
    })
    win.setMenuBarVisibility(false)
    const route = `#/control/${tab}`
    if (DEV_URL) win.loadURL(`${DEV_URL}/${route}`)
    else win.loadFile(join(__dirname, '../renderer/index.html'), { hash: `/control/${tab}` })
    win.once('ready-to-show', () => win.show())
    win.on('closed', () => { this.control = null })
    this.control = win
    return win
  }

  openExternal(url: string) {
    shell.openExternal(url)
  }
}

export const isDev = !!DEV_URL
export { app }


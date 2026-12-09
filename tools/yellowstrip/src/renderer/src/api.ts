import { useEffect, useReducer, useRef, useState } from 'react'
import type { Bootstrap, Bounds, DB, WindowInfo } from '@shared/types'
import { startOfDay } from '@shared/util'
import { toast } from './components/Toast'

export const ipc = window.ystrip

export function call<T = any>(method: string, ...args: unknown[]): Promise<T> {
  return ipc.invoke<T>(method, ...args)
}

export interface AppState { boot: Bootstrap; db: DB }

let state: AppState | null = null
const subs = new Set<() => void>()
let inited = false

const notify = () => subs.forEach((f) => f())

export function getState() { return state }

export async function refresh() {
  const db = await call<DB>('db:get')
  if (state) {
    state = { ...state, db }
    notify()
  }
}

/**
 * 全局撤销 / 恢复的订阅点。
 * 主进程把「撤销」广播成一次 db:changed（kind === 'undo'），这里等库刷完之后再回调：
 * 便签正文那种本地草稿 + 节流落库的编辑器，必须把草稿回退到库里的值，
 * 否则撤销之后下一次输入会把老内容又写回去。
 */
const undoSubs = new Set<() => void>()

export function onUndoApplied(cb: () => void) {
  undoSubs.add(cb)
  return () => { undoSubs.delete(cb) }
}

export async function initApp(widgetId: string | null) {
  const boot = await call<Bootstrap>('app:bootstrap', widgetId)
  state = { boot, db: boot.db }
  notify()
  if (!inited) {
    inited = true
    ipc.onChanged((kind) => {
      void refresh().then(() => {
        if (kind !== 'undo') return
        for (const fn of undoSubs) {
          try { fn() } catch (e) { console.error('[undo]', e) }
        }
      })
    })
    // 主进程在窗口被拖动 / 缩放后会把真实位置推过来。这里只静默更新、不 notify：
    // 位置不参与渲染，而拖动过程中这个事件每帧都会来，重渲染整个挂件没必要。
    ipc.onWindowBounds((b) => {
      if (!state) return
      state.boot.window.bounds = b
      const cfgNow = state.db.widgets.find((w) => w.id === state!.boot.window.id)
      if (cfgNow) cfgNow.bounds = b
    })
  }
  return boot
}

export function useApp(): AppState | null {
  const [, force] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    subs.add(force)
    return () => { subs.delete(force) }
  }, [])
  return state
}

export function useAppReady(widgetId: string | null) {
  const [err, setErr] = useState<string | null>(null)
  const s = useApp()
  useEffect(() => {
    initApp(widgetId).catch((e) => setErr(String(e)))
  }, [widgetId])
  return { state: s, error: err }
}

export const winInfo = (): WindowInfo | null => state?.boot.window ?? null
export const widgetCfg = () => state?.boot.window.config ?? null
export const settings = () => state?.db.settings ?? null

/* ------------------------------- 小工具 hooks ------------------------------- */

export function useTick(intervalMs: number) {
  const [n, setN] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setN((x) => x + 1), intervalMs)
    return () => clearInterval(t)
  }, [intervalMs])
  return n
}

/**
 * 「今天」的 0 点，跨过零点自己往前走。
 *
 * 挂件窗口是常驻的，日历这类组件把日期存进了 state：只靠 `new Date()` 现取
 * 永远拿到新值，但 state 里的 cursor / selected 会一直停在启动那一天。
 * 所以凡是「按天」的东西都从这里取，顺便覆盖系统休眠一夜、窗口被降频的情况。
 */
export function useToday(): Date {
  const [today, setToday] = useState(() => startOfDay(new Date()))
  useEffect(() => {
    const sync = () => {
      const next = startOfDay(new Date())
      setToday((prev) => (prev.getTime() === next.getTime() ? prev : next))
    }
    // 定时兜底（窗口常挂桌面但可能被 Chromium 降频），回焦 / 解锁立刻补一次
    const timer = setInterval(sync, 15_000)
    window.addEventListener('focus', sync)
    document.addEventListener('visibilitychange', sync)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', sync)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [])
  return today
}

export function useClickOutside<T extends HTMLElement>(onOutside: () => void) {
  const ref = useRef<T | null>(null)
  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onOutside()
    }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [onOutside])
  return ref
}

/* ------------------------------ 子项展开态 ------------------------------ */

type SubSurface = 'todo' | 'done' | 'gantt'

/**
 * 子项展开态。最终还是以 db.ui.subsOpen 为准（三个面分开记、跨窗口同步、重启保留），
 * 但**写库是异步的**：IPC 落库 → 广播 db:changed → refresh() 才回来。
 * 直接读库的话，连点两下时第二次读到的还是旧值，两次都写同一个方向，表现为「点了没反应」。
 * 所以这里先记一份本地覆盖立刻响应，等 db 追上来（值已经一致）再丢掉覆盖。
 */
export function useSubsOpen(ui: DB['ui'] | undefined) {
  const [override, setOverride] = useState<Record<string, boolean>>({})
  // 用 \u0001 分隔，避免 id / 面名里出现分隔符时解析错位
  const keyOf = (surface: SubSurface, id: string) => `${surface}\u0001${id}`

  const isOpen = (id: string, surface: SubSurface, def: boolean) => {
    const k = keyOf(surface, id)
    if (k in override) return override[k]
    return ui?.subsOpen?.[id]?.[surface] ?? def
  }

  const setOpen = (id: string, surface: SubSurface, open: boolean) => {
    setOverride((prev) => ({ ...prev, [keyOf(surface, id)]: open }))
    void call('ui:subs-open', id, surface, open)
  }

  const toggle = (id: string, surface: SubSurface, def: boolean) => {
    setOpen(id, surface, !isOpen(id, surface, def))
  }

  // 库里的值和本地意图一致了 → 丢掉覆盖项，避免长期跟库分叉（另一个窗口改了也能接上）
  useEffect(() => {
    const keys = Object.keys(override)
    if (!keys.length) return
    const settled = keys.filter((k) => {
      const at = k.indexOf('\u0001')
      const surface = k.slice(0, at) as SubSurface
      const id = k.slice(at + 1)
      return ui?.subsOpen?.[id]?.[surface] === override[k]
    })
    if (!settled.length) return
    setOverride((prev) => {
      const next = { ...prev }
      for (const k of settled) delete next[k]
      return next
    })
  }, [ui, override])

  return { isOpen, setOpen, toggle }
}

/* ---------------------------- 窗口缩放（自绘边框） ---------------------------- */

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

export function useWindowResize() {
  return (dir: ResizeDir) => (e: React.PointerEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const cfg = widgetCfg()
    if (!cfg) return
    const id = state?.boot.window.id
    if (!id) return
    const startX = e.screenX
    const startY = e.screenY
    /**
     * 起点必须是窗口**此刻**的位置。
     *
     * 拖动窗口落库走的是 commitSilent（不广播 db:changed），配置里的 x/y 会落后于真实窗口；
     * 拿那份旧值当起点，一拖大小就会把窗口拽回拖动前的位置（跨屏拖完再拉大小最明显）。
     * 所以先问主进程要一次准确值，拿到了再动手——IPC 一般 1~3ms 就回，
     * 比「先用旧值动一下再纠正」稳，不会闪。
     */
    const cached = { ...(state?.boot.window.bounds ?? cfg.bounds) }
    let start: Bounds | null = null
    call<Bounds | null>('window:getBounds', id)
      .then((b) => { start = b ?? { ...cached } })
      .catch(() => { start = { ...cached } })
    const minW = 180
    const minH = 120
    let raf = 0
    let pending: { x: number; y: number; width: number; height: number } | null = null

    const move = (ev: PointerEvent) => {
      if (!start) return // 还没拿到真实起点，先别动窗口，否则会从旧坐标闪一下
      const dx = ev.screenX - startX
      const dy = ev.screenY - startY
      let { x, y, width, height } = start
      if (dir.includes('e')) width = Math.max(minW, start.width + dx)
      if (dir.includes('s')) height = Math.max(minH, start.height + dy)
      if (dir.includes('w')) {
        width = Math.max(minW, start.width - dx)
        x = start.x + (start.width - width)
      }
      if (dir.includes('n')) {
        height = Math.max(minH, start.height - dy)
        y = start.y + (start.height - height)
      }
      pending = { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0
          if (pending && state) {
            const bounds = { ...pending }
            state.boot.window.bounds = bounds
            const cfgNow = state.db.widgets.find((w) => w.id === state!.boot.window.id)
            if (cfgNow) cfgNow.bounds = bounds
            void call('window:setBounds', state.boot.window.id, bounds)
          }
        })
      }
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
}

/* ------------------------------- 撤销 / 恢复 ------------------------------- */

export interface HistoryResult { ok: boolean; label?: string; action?: 'undo' | 'redo' }

async function applyHistory(action: 'undo' | 'redo') {
  try {
    const r = await call<HistoryResult>('undo:apply', action)
    if (!r?.ok) {
      toast(action === 'undo' ? '没有可撤销的操作' : '没有可恢复的操作', 1200)
      return
    }
    toast(`${action === 'undo' ? '已撤销' : '已恢复'}：${r.label ?? ''}`)
  } catch (e) {
    console.error('[undo]', e)
  }
}

/** 光标在可编辑控件里就让原生撤销先走（输入框、便签正文、日期框都是） */
function inEditableField(t: EventTarget | null) {
  const el = t as HTMLElement | null
  if (!el || !el.tagName) return false
  const tag = el.tagName.toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return el.isContentEditable === true
}

/**
 * Ctrl+Z 撤销 / Ctrl+Y（或 Ctrl+Shift+Z）恢复，每个窗口一套，历史在主进程里共用。
 *
 * 不用 globalShortcut：那是系统级注册，会把别的软件的 Ctrl+Z 抢走。
 * 只在黄条窗口拿到焦点时生效，效果上就是「全局」——四个挂件 + 控制台 + 快速面板同一条历史。
 */
export function useHistoryHotkeys() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return
      const k = e.key.toLowerCase()
      const undo = k === 'z' && !e.shiftKey
      const redo = (k === 'z' && e.shiftKey) || (k === 'y' && !e.shiftKey)
      if (!undo && !redo) return
      if (inEditableField(e.target)) return
      e.preventDefault()
      void applyHistory(undo ? 'undo' : 'redo')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

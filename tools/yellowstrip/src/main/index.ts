import {
  app, BrowserWindow, ipcMain, Menu, Tray, nativeImage, globalShortcut,
  Notification, dialog, screen, shell, powerMonitor
} from 'electron'
import { writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Store, uid, ACCENTS, NOTE_COLORS, EVENT_COLORS } from './store'
import { WindowManager, desktopLayerSupported, sendToBottom, fitToDisplay, displayIdOf } from './windows'
import { fetchWeather, searchCity } from './weather'
import * as lark from './lark'
import * as updater from './updater'
import * as gitlab from './gitlab'
import { setAutoStart, syncAutoStart } from './autostart'
import { HOLIDAY_OVERRIDES } from '../shared/holidays'
import type {
  DB, WidgetConfig, WidgetKind, Bounds, TodoItem, Note, CalEvent, Settings, WeatherCity, SubTask
} from '../shared/types'
import { ymd, nextOccurrence, parseYmd, addDays } from '../shared/util'

app.setAppUserModelId('com.ystrip.desktop')

/**
 * 自检必须跑在独立的数据目录里。
 * 自检会真的建清单 / 建待办 / 删插件，跑完 flush() 落盘——早先直接跑在真实
 * `%APPDATA%\黄条` 上，把用户真实存在的插件删掉过（每种插件只允许一个，
 * 「新建插件」拿到的其实是既有那个，「删除插件」删的就是它）。
 */
if (process.env.YSTRIP_SELFTEST) {
  const tmpDir = join(app.getPath('temp'), 'ystrip-selftest')
  rmSync(tmpDir, { recursive: true, force: true })
  app.setPath('userData', tmpDir)
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) app.quit()

const manager = new WindowManager((id) => store.data().widgets.find((w) => w.id === id))
let tray: Tray | null = null
let allHidden = false
const APP_ICON = join(__dirname, '../../assets/icon.png')

/** Store 必须在 app ready 之后创建：默认数据布局要用 screen 模块 */
let store!: Store

function broadcast(kind: string) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('db:changed', { kind })
  }
}

/* --------------------------------- 工具函数 --------------------------------- */

const nextOrder = (arr: { order: number }[]) => (arr.length ? Math.max(...arr.map((a) => a.order)) + 1 : 0)

function listDefaults(listId: string): { tag: string; color: string } {
  const list = store.data().lists.find((l) => l.id === listId)
  return { tag: list?.defaultTag ?? '', color: list?.color ?? ACCENTS[0] }
}

function defaultBounds(kind: WidgetKind): Bounds {
  const area = screen.getPrimaryDisplay().workArea
  const size: Record<WidgetKind, { width: number; height: number }> = {
    todo: { width: 312, height: 470 },
    calendar: { width: 380, height: 460 },
    notes: { width: 300, height: 320 },
    clock: { width: 300, height: 250 }
  }
  const s = size[kind]
  const offset = (store.data().widgets.length % 6) * 28
  return {
    x: Math.round(area.x + area.width / 2 - s.width / 2 + offset),
    y: Math.round(area.y + area.height / 2 - s.height / 2 + offset),
    ...s
  }
}

/** 显示器分辨率/缩放变化后，保证插件至少完整落在某块屏幕里（多屏见 fitToDisplay） */
function clampIntoWorkArea(b: Bounds): Bounds {
  return fitToDisplay(b, null)
}
/** 多屏 / 分辨率 / 缩放变化时，把所有插件收回可用区域 */
function clampAllWidgets(reason: string) {
  let moved = 0
  for (const w of store.data().widgets) {
    const win = manager.wins.get(w.id)
    const cur = win && !win.isDestroyed() ? win.getBounds() : w.bounds
    const fitted = fitToDisplay(cur, w.displayId)
    const changed =
      fitted.x !== cur.x || fitted.y !== cur.y ||
      fitted.width !== cur.width || fitted.height !== cur.height
    if (changed) {
      manager.setBounds(w.id, fitted)
      moved++
    }
    const did = displayIdOf(fitted)
    store.commitSilent('bounds', (db) => {
      const cfg = db.widgets.find((x) => x.id === w.id)
      if (cfg) { cfg.bounds = fitted; cfg.displayId = did }
    })
  }
  if (process.env.YSTRIP_DEBUG) console.log(`[display] ${reason}：调整了 ${moved} 个插件`)
}

/** 监听显示器增删与缩放变化 */
function watchDisplays() {
  const on = (e: string) => screen.on(e as any, () => clampAllWidgets(e))
  on('display-added')
  on('display-removed')
  on('display-metrics-changed')
}

function createWidgetConfig(kind: WidgetKind): WidgetConfig {
  const titles: Record<WidgetKind, string> = { todo: '待办清单', calendar: '日历', notes: '便签', clock: '时间天气' }
  const list = store.data().lists[0]
  return {
    id: uid(),
    kind,
    title: titles[kind],
    bounds: defaultBounds(kind),
    displayId: null,
    visible: true,
    opacity: 0.75,
    theme: 'auto',
    accent: ACCENTS[store.data().widgets.length % ACCENTS.length],
    fontSize: 13,
    alwaysOnTop: kind === 'clock' ? false : true,
    clickThrough: false,
    desktop: false,
    embed: false,
    listId: kind === 'todo' ? null : null,
    noteId: kind === 'notes' && store.data().notes[0] ? store.data().notes[0].id : null,
    calendarView: 'month',
    showLunar: true,
    showWeather: true
  }
}

function spawnWidget(cfg: WidgetConfig) {
  // 记住的屏幕优先：跨屏拖动后重启，插件回到它所在的显示器
  const fixed = fitToDisplay(cfg.bounds, cfg.displayId)
  const did = displayIdOf(fixed)
  if (
    fixed.x !== cfg.bounds.x || fixed.y !== cfg.bounds.y ||
    fixed.width !== cfg.bounds.width || fixed.height !== cfg.bounds.height ||
    cfg.displayId !== did
  ) {
    cfg.bounds = fixed
    cfg.displayId = did
    store.commitSilent('bounds', (db) => {
      const w = db.widgets.find((x) => x.id === cfg.id)
      if (w) { w.bounds = fixed; w.displayId = did }
    })
  }
  manager.createWidget(cfg, (id, b) => {
    // 位置和屏幕 id 一起落库。但要排掉"吸附收起"造成的离屏位置：
    // 那个是被程序挪出去的，不是用户的真实位置，写回去就再也收不回来了。
    const onScreen = screen.getAllDisplays().some((d) => {
      const wa = d.workArea
      return (
        b.x + b.width > wa.x + 24 &&
        b.x < wa.x + wa.width - 24 &&
        b.y + b.height > wa.y + 24 &&
        b.y < wa.y + wa.height - 24
      )
    })
    if (!onScreen) {
      if (process.env.YSTRIP_DEBUG) console.log('[bounds] 忽略离屏位置', JSON.stringify(b))
      return
    }
    const screenId = displayIdOf(b)
    store.commitSilent('bounds', (db) => {
      const w = db.widgets.find((x) => x.id === id)
      if (w) { w.bounds = b; w.displayId = screenId }
    })
  })
}

/**
 * 撤销 / 恢复之后把窗口跟数据对齐：
 * 撤销「删除插件」要把它重新开出来，撤销「新建插件」要把窗口收掉，改回去的外观要重新 apply。
 * 位置上不做补偿——快照里记的坐标是那一刻的，恢复时 store 保留的是当前坐标。
 */
function syncWidgetWindows() {
  const cfgs = store.data().widgets
  const alive = new Set(cfgs.map((w) => w.id))
  for (const id of [...manager.wins.keys()]) {
    if (!alive.has(id)) manager.destroyWidget(id)
  }
  for (const cfg of cfgs) {
    if (manager.wins.has(cfg.id)) manager.applyConfig(cfg)
    else spawnWidget(cfg)
  }
  refreshTrayMenu()
}

/* --------------------------------- 提醒调度 --------------------------------- */

const notifiedEvents = new Set<string>()

function tickReminders() {
  const now = Date.now()
  const db = store.data()

  for (const t of db.todos) {
    if (t.done || t.notified || !t.remindAt) continue
    if (t.remindAt <= now && t.remindAt > now - 5 * 60 * 1000) {
      notify('待办提醒', t.text)
      store.commitSilent('todo', (d) => {
        const item = d.todos.find((x) => x.id === t.id)
        if (item) item.notified = true
      })
    }
  }

  const today = ymd(new Date())
  for (const e of db.events) {
    if (e.done || !e.time || e.date !== today) continue
    const key = `${e.id}@${e.date}T${e.time}`
    if (notifiedEvents.has(key)) continue
    const at = parseYmd(e.date).getTime() + Number(e.time.slice(0, 2)) * 3600000 + Number(e.time.slice(3, 5)) * 60000
    if (now >= at && now - at < 60 * 1000) {
      notifiedEvents.add(key)
      notify('日程开始', `${e.time} ${e.title}`)
    }
  }
}

function notify(title: string, body: string, tab?: string) {
  if (!Notification.isSupported()) return
  const n = new Notification({ title, body, silent: false })
  n.on('click', () => {
    manager.openControl(tab ?? 'widgets')
  })
  n.show()
}

/* ----------------------------------- 托盘 ----------------------------------- */

function buildTray() {
  if (tray) return
  let img = nativeImage.createEmpty()
  if (existsSync(APP_ICON)) {
    img = nativeImage.createFromPath(APP_ICON).resize({ width: 16, height: 16 })
  } else {
    // 打包时忘了把 assets/ 带进 asar 就会走到这里：托盘只会有个看不见的空图标
    console.warn('[tray] 找不到图标文件', APP_ICON, '→ 托盘图标会是透明的')
  }
  tray = new Tray(img)
  tray.setToolTip('黄条 · 透明桌面插件')
  refreshTrayMenu()
  tray.on('double-click', () => manager.openControl('widgets'))
}

function refreshTrayMenu() {
  if (!tray) return
  const db = store.data()
  const up = updater.status()
  const menu = Menu.buildFromTemplate([
    ...(up.available && up.manifest
      ? [{
          label: `有新版本 v${up.manifest.version} · 去更新`,
          click: () => manager.openControl('update')
        } as Electron.MenuItemConstructorOptions]
      : []),
    { label: allHidden ? '显示所有插件' : '隐藏所有插件', click: () => setAllHidden(!allHidden) },
    { type: 'separator' },
    {
      label: '新建插件',
      submenu: ([
        ['待办清单', 'todo'],
        ['日历', 'calendar'],
        ['便签', 'notes'],
        ['时间天气', 'clock']
      ] as [string, WidgetKind][]).map(([label, kind]) => ({
        label,
        click: () => {
          const cfg = createWidgetConfig(kind)
          store.commit('widgets', (d) => d.widgets.push(cfg), { label: '新建插件' })
          spawnWidget(cfg)
        }
      }))
    },
    {
      label: '插件列表',
      submenu: db.widgets.map((w) => ({
        label: `${w.visible ? '✓ ' : '　'}${w.title}${w.clickThrough ? '（穿透）' : ''}`,
        click: () => toggleWidgetVisible(w.id)
      }))
    },
    {
      label: '取消所有点击穿透',
      enabled: db.widgets.some((w) => w.clickThrough),
      click: () => handlers['widget:clearClickThrough']({ widgetId: null })
    },
    { type: 'separator' },
    { label: '快速录入…', accelerator: store.data().settings.quickAddHotkey, click: () => manager.openQuick('add') },
    { label: '搜索…', accelerator: store.data().settings.searchHotkey, click: () => manager.openQuick('search') },
    { label: '控制台…', click: () => manager.openControl('widgets') },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: db.settings.autoStart,
      click: (item) => applyAutoStart(item.checked)
    },
    { label: '数据文件位置', click: () => shell.showItemInFolder(store.path) },
    { label: '检查更新…', click: () => { manager.openControl('update'); void updater.check().then(() => refreshTrayMenu()) } },
    { type: 'separator' },
    { label: '退出', click: () => { store.flush(); app.quit() } }
  ])
  tray.setContextMenu(menu)
}

/* --------------------------------- 开机自启 --------------------------------- */

/** 具体的注册表读写都在 autostart.ts：要自己控引号，Electron 的 API 做不到 */
function applyAutoStart(enabled: boolean) {
  store.updateSettings({ autoStart: enabled })
  setAutoStart(enabled)
  refreshTrayMenu()
}

function toggleWidgetVisible(id: string) {
  const cfg = store.data().widgets.find((w) => w.id === id)
  if (!cfg) return
  const visible = !cfg.visible
  store.commit('widgets', (db) => {
    const w = db.widgets.find((x) => x.id === id)
    if (w) w.visible = visible
  })
  if (visible) manager.show(id)
  else manager.hide(id)
  refreshTrayMenu()
}

function setAllHidden(hide: boolean) {
  allHidden = hide
  manager.toggleAllHidden(!hide)
  refreshTrayMenu()
}

/* --------------------------------- 快捷键 --------------------------------- */

function registerShortcuts() {
  globalShortcut.unregisterAll()
  const s = store.data().settings
  const safe = (accel: string, fn: () => void) => {
    if (!accel) return
    try {
      if (!globalShortcut.register(accel, fn)) console.warn('[hotkey] 注册失败', accel)
    } catch (e) {
      console.warn('[hotkey] 非法快捷键', accel)
    }
  }
  safe(s.hideAllHotkey, () => setAllHidden(!allHidden))
  safe(s.quickAddHotkey, () => manager.openQuick('add'))
  safe(s.searchHotkey, () => manager.openQuick('search'))
  safe(s.toggleDesktopHotkey, () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) win.webContents.send('ui:command', { type: 'app:toggle-desktop' })
  })
}

/* ---------------------------------- IPC ---------------------------------- */

type Ctx = { widgetId: string | null }

function widgetFromEvent(win: BrowserWindow | null): string | null {
  if (!win) return null
  for (const [id, w] of manager.wins) {
    if (w.webContents === win.webContents) return id
  }
  return null
}

/* -------------------------------- 飞书同步 -------------------------------- */

function logLarkError(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e)
  console.warn('[lark] 同步失败', msg)
  lark.logLine(`sync error: ${msg}`)
}

/** 拉取飞书日程并整段替换本地缓存（只读，不参与本地编辑） */
async function syncLark() {
  const r = await lark.sync(30, 30)
  const color = '#7CC6FF'
  store.commit('events', (d) => {
    // 飞书事件一律只读，每次整段替换，避免增量对不上的脏数据
    d.events = d.events.filter((e) => e.source !== 'lark')
    for (const f of r.events) {
      d.events.push({
        id: uid(),
        title: f.title,
        date: f.date,
        endDate: f.endDate,
        time: f.time,
        durationMin: f.durationMin,
        color,
        done: false,
        repeat: { freq: 'none', interval: 1 },
        source: 'lark',
        todoId: null,
        note: f.note,
        exceptions: [],
        createdAt: Date.now(),
        externalId: f.externalId,
        externalCalendar: f.calendarId
      })
    }
  })
  const st = lark.status()
  store.updateSettings({ larkLastSyncAt: st.lastSyncAt, larkUserName: st.userName })
  return { count: r.events.length, calendars: r.calendars }
}

/** 两次自动同步之间的间隔（YSTRIP_LARK_SYNC_MS 可覆盖，仅用于本机验证） */
const LARK_SYNC_MS = Number(process.env.YSTRIP_LARK_SYNC_MS) || 15 * 60 * 1000
/** 失败后的重试间隔 */
const LARK_RETRY_MS = 60 * 1000
/** 看门狗：超过这么久没成功同步就补一次 */
const LARK_STALE_MS = 20 * 60 * 1000

let larkTimer: NodeJS.Timeout | null = null
let larkBusy = false
/** 上次尝试同步的时间（无论成败），看门狗用它判断是不是真该补一次 */
let larkLastAttemptAt = 0
/** 已经弹过提示的版本号，一次运行里不重复打扰 */
let promptedUpdate: string | null = null

/** ok = 成功；error = 网络类失败可重试；auth = 凭据问题，重试也没用 */
type SyncOutcome = 'ok' | 'error' | 'auth' | 'skipped'

/**
 * 同步一次飞书日历。
 * trigger 只进诊断日志，出问题时能看出是「定时 / 登录后 / 醒来 / 看门狗」哪条路径触发的。
 */
async function runLarkSync(trigger: string): Promise<SyncOutcome> {
  const enabled = store.data().settings.larkEnabled
  const loggedIn = lark.status().loggedIn
  if (!enabled || !loggedIn) {
    // 没开或没登录是正常状态，不刷日志；但「开着的却丢了登录态」要留痕
    if (enabled && !loggedIn) lark.logLine(`skip(${trigger}) 登录态丢失，需要重新登录`)
    return 'skipped'
  }
  if (larkBusy) return 'skipped'
  larkBusy = true
  larkLastAttemptAt = Date.now()
  const at = Date.now()
  try {
    const r = await syncLark()
    lark.logLine(`ok(${trigger}) ${r.count} 条日程，耗时 ${Date.now() - at}ms`)
    return 'ok'
  } catch (e) {
    logLarkError(e)
    const msg = e instanceof Error ? e.message : String(e)
    // 登录态 / 权限问题重试无意义，等正常节拍再来，免得一分钟一次刷日志
    return /登录|凭据|token|权限|not available/i.test(msg) ? 'auth' : 'error'
  } finally {
    larkBusy = false
  }
}

/** 自排程：本次结束后再排下一次，避免固定节拍因为睡眠/耗时漂移 */
function scheduleLarkSync(delay = LARK_SYNC_MS) {
  if (larkTimer) clearTimeout(larkTimer)
  larkTimer = setTimeout(async () => {
    larkTimer = null
    const r = await runLarkSync('timer')
    scheduleLarkSync(r === 'error' ? LARK_RETRY_MS : LARK_SYNC_MS)
  }, Math.max(5_000, delay))
}

const handlers: Record<string, (ctx: Ctx, ...args: any[]) => any> = {
  'app:bootstrap': (ctx, widgetId: string | null) => {
    const db = store.data()
    const cfg = widgetId ? db.widgets.find((w) => w.id === widgetId) ?? null : null
    const win = ctx.widgetId ? manager.wins.get(ctx.widgetId) : null
    return {
      db,
      window: {
        id: widgetId ?? 'control',
        kind: cfg ? cfg.kind : 'control',
        config: cfg,
        bounds: win ? win.getBounds() : cfg?.bounds ?? { x: 0, y: 0, width: 300, height: 300 }
      },
      platform: process.platform,
      version: app.getVersion(),
      storePath: store.path,
      holidays: HOLIDAY_OVERRIDES,
      now: Date.now(),
      desktopSupported: desktopLayerSupported()
    }
  },

  'db:get': () => store.data(),

  'settings:update': (_ctx, patch: Partial<Settings>) => {
    const before = store.data().settings
    const after = store.updateSettings(patch)
    if (patch.autoStart !== undefined && patch.autoStart !== before.autoStart) applyAutoStart(patch.autoStart)
    if (patch.hideAllHotkey !== undefined || patch.toggleDesktopHotkey !== undefined) registerShortcuts()
    refreshTrayMenu()
    return after
  },

  /* ------------------------------- 清单 / 待办 ------------------------------- */
  'list:create': (_ctx, name: string) => {
    const db = store.data()
    const list = {
      id: uid(),
      name: name || '新清单',
      color: ACCENTS[db.lists.length % ACCENTS.length],
      // 默认标签留空：新建清单时把清单名当标签会让每条待办都挂一个「[组名]」
      defaultTag: '',
      pinned: false,
      order: nextOrder(db.lists),
      createdAt: Date.now(),
      archived: false
    }
    store.commit('lists', (d) => d.lists.push(list), { label: '新建清单' })
    return list
  },
  'list:update': (_ctx, id: string, patch: any) => {
    store.commit('lists', (d) => {
      const l = d.lists.find((x) => x.id === id)
      if (l) Object.assign(l, patch)
    }, { label: '修改清单', key: `list:${id}` })
  },
  'list:delete': (_ctx, id: string) => {
    store.commit('lists', (d) => {
      const gone = d.todos.filter((t) => t.listId === id).map((t) => t.id)
      d.lists = d.lists.filter((l) => l.id !== id)
      d.todos = d.todos.filter((t) => t.listId !== id)
      d.widgets.forEach((w) => { if (w.listId === id) w.listId = null })
      if (d.settings.lastListId === id) d.settings.lastListId = null
      if (d.ui?.subsOpen) for (const tid of gone) delete d.ui.subsOpen[tid]
    }, { label: '删除清单' })
  },

  'todo:create': (_ctx, input: Partial<TodoItem> & { listId: string }) => {
    const db = store.data()
    const def = listDefaults(input.listId)
    // 渲染层传来的空数组一律按「没给」处理，回落到清单默认标签（服务端永远拿到最新的清单）
    const tags = input.tags && input.tags.length ? input.tags : def.tag ? [def.tag] : []
    const item: TodoItem = {
      id: uid(),
      listId: input.listId,
      text: input.text ?? '',
      tags,
      done: false,
      doneAt: null,
      createdAt: Date.now(),
      order: nextOrder(db.todos),
      pinned: false,
      targetDate: input.targetDate ?? null,
      startDate: input.startDate ?? null,
      dueSlot: input.dueSlot === 'lunch' || input.dueSlot === 'end' ? input.dueSlot : null,
      remindAt: input.remindAt ?? null,
      notified: false,
      repeat: input.repeat ?? { freq: 'none', interval: 1 },
      note: input.note ?? '',
      subtasks: []
    }
    store.commit('todos', (d) => d.todos.push(item), { label: '新建待办' })
    return item
  },
  'todo:update': (_ctx, id: string, patch: Partial<TodoItem>) => {
    const next: Partial<TodoItem> = { ...patch }
    // 子项只走 todo:sub:*：渲染层整段覆盖会把 id 写乱、也绕开下面那条不变量
    delete next.subtasks
    const cur = store.data().todos.find((x) => x.id === id)
    // 子项没全完成就不许置为已完成（日历的日期 / 文字编辑走的是这个宽接口）
    if (cur && next.done === true && (cur.subtasks ?? []).some((s) => !s.done)) delete next.done
    store.commit('todos', (d) => {
      const t = d.todos.find((x) => x.id === id)
      if (!t) return
      // 跳过 undefined：否则 { tags: undefined } 会把已有字段清成 undefined，渲染层直接崩
      for (const [k, v] of Object.entries(next)) {
        if (v !== undefined) (t as any)[k] = v
      }
      if (next.tags !== undefined) t.tags = Array.isArray(next.tags) ? next.tags : []
      if (next.remindAt !== undefined) t.notified = false
    }, { label: '修改待办', key: `todo:${id}` })
  },
  'todo:delete': (_ctx, id: string) => {
    store.commit('todos', (d) => {
      d.todos = d.todos.filter((t) => t.id !== id)
      // 界面状态跟着走，别在 ui.subsOpen 里留孤儿 key
      if (d.ui?.subsOpen) delete d.ui.subsOpen[id]
    }, { label: '删除待办' })
  },
  /**
   * 勾选 / 取消勾选。带子项的父项有门槛：子项没全完成就不让勾，
   * 返回 { ok:false, pending } 让渲染层把自己展开、提示还差几项（日历那边据此置灰按钮）。
   */
  'todo:toggle': (_ctx, id: string) => {
    const t = store.data().todos.find((x) => x.id === id)
    if (!t) return { ok: false, pending: 0 }
    const willBeDone = !t.done
    const pending = (t.subtasks ?? []).filter((s) => !s.done).length
    if (willBeDone && pending > 0) return { ok: false, pending }
    store.commit('todos', (d) => {
      const item = d.todos.find((x) => x.id === id)
      if (!item) return
      item.done = willBeDone
      item.doneAt = willBeDone ? Date.now() : null
      if (item.done && item.repeat.freq !== 'none') {
        const base = item.targetDate ? parseYmd(item.targetDate) : new Date()
        const next = nextOccurrence(base, item.repeat)
        if (next) {
          /**
           * 子项整段平移：父项的下一次推到 next，子项的起止日也跟着挪同样的天数，
           * 否则下一期的子项还挂在上一期的日期上（甘特会画出跑到过去的子项条）。
           * 没填日期的子项保持 null。
           */
          const shift = item.targetDate ? Math.round((next.getTime() - parseYmd(item.targetDate).getTime()) / 86400000) : 0
          const shiftYmd = (v: string | null | undefined) =>
            v ? ymd(addDays(parseYmd(v), shift)) : null
          d.todos.push({
            ...item,
            id: uid(),
            done: false,
            doneAt: null,
            notified: false,
            targetDate: ymd(next),
            startDate: shiftYmd(item.startDate),
            remindAt: null,
            createdAt: Date.now(),
            order: nextOrder(d.todos),
            // 子项必须深拷贝 + 重置：直接展开会把同一个数组对象挂到两条待办上，
            // 之后勾一条子项两条父项一起变（重复规则里最容易踩的坑）
            subtasks: (item.subtasks ?? []).map((s) => ({
              ...s,
              id: uid(),
              done: false,
              doneAt: null,
              createdAt: Date.now(),
              startDate: shiftYmd(s.startDate),
              targetDate: shiftYmd(s.targetDate)
            }))
          })
        }
      }
    }, { label: willBeDone ? '标记完成' : '取消完成' })
    return { ok: true, pending: 0 }
  },

  /* ------------------------------ 子任务（子待办） ------------------------------ */
  /**
   * 子项只存在父项的 subtasks 数组里，不进 db.todos —— 日历 / 甘特 / 搜索 / 提醒 / 统计
   * 都是遍历 db.todos 的，所以「子记录不参与任何联动」是结构保证的。
   *
   * 一条不变量：父项已完成 ⇒ 子项全完成。下面四个 handler 一起维护它：
   *   - 新增子项 / 取消勾选子项 时，父项若已完成就退回待办（否则已完成里躺着一条没做完的子项）
   *   - 打勾父项的门槛在 todo:toggle / todo:update 里
   */
  'todo:sub:add': (_ctx, id: string, text: string) => {
    const raw = String(text ?? '').trim()
    const parent = store.data().todos.find((x) => x.id === id)
    if (!raw || !parent) return null
    // 建的时候直接继承父项的起止日，不弹窗；父项没排期就都是 null（之后在甘特 / 状态组件里排）
    const sub: SubTask = {
      id: uid(),
      text: raw,
      done: false,
      doneAt: null,
      createdAt: Date.now(),
      startDate: parent.startDate ?? null,
      targetDate: parent.targetDate ?? null
    }
    let reopened = false
    store.commit('todos', (d) => {
      const t = d.todos.find((x) => x.id === id)
      if (!t) return
      if (!Array.isArray(t.subtasks)) t.subtasks = []
      t.subtasks.push(sub)
      // 已完成父项再加子项 → 回到待办，维持「已完成 ⇒ 子项全完成」
      if (t.done) {
        t.done = false
        t.doneAt = null
        reopened = true
      }
    }, { label: '新建子项' })
    return { sub, reopened }
  },
  'todo:sub:update': (
    _ctx,
    id: string,
    subId: string,
    patch: { text?: string; doneAt?: number | null; startDate?: string | null; targetDate?: string | null }
  ) => {
    let ok = false
    store.commit('todos', (d) => {
      const t = d.todos.find((x) => x.id === id)
      const s = t?.subtasks?.find((x) => x.id === subId)
      if (!s) return
      if (patch?.text !== undefined) {
        const raw = String(patch.text).trim()
        if (raw) s.text = raw
      }
      // 完成日期可改：只动 doneAt，不动 done（勾没勾是另一回事）
      if (patch?.doneAt !== undefined && s.done) {
        s.doneAt = patch.doneAt === null ? null : Number(patch.doneAt)
      }
      // 起止日：允许越界父项区间，只保证「结束不早于开始」
      if (patch?.startDate !== undefined) s.startDate = patch.startDate || null
      if (patch?.targetDate !== undefined) s.targetDate = patch.targetDate || null
      if (s.startDate && s.targetDate && s.startDate > s.targetDate) {
        // 谁最后改的谁兜底：把开始日收回到截止日，避免画出反向条
        if (patch?.startDate !== undefined) s.startDate = s.targetDate
        else s.targetDate = s.startDate
      }
      ok = true
    }, { label: '修改子项', key: `sub:${id}:${subId}` })
    return ok
  },
  'todo:sub:toggle': (_ctx, id: string, subId: string) => {
    const pre = store.data().todos.find((x) => x.id === id)?.subtasks?.find((x) => x.id === subId)
    let done = false
    let remaining = 0
    let reopened = false
    store.commit('todos', (d) => {
      const t = d.todos.find((x) => x.id === id)
      const s = t?.subtasks?.find((x) => x.id === subId)
      if (!t || !s) return
      s.done = !s.done
      s.doneAt = s.done ? Date.now() : null
      done = s.done
      remaining = t.subtasks.filter((x) => !x.done).length
      // 父项已完成，却把子项勾回去了 → 父项退回待办，维持不变量
      if (!s.done && t.done) {
        t.done = false
        t.doneAt = null
        reopened = true
      }
    }, { label: pre?.done ? '取消勾选子项' : '勾选子项' })
    return { done, remaining, reopened }
  },
  'todo:sub:delete': (_ctx, id: string, subId: string) => {
    store.commit('todos', (d) => {
      const t = d.todos.find((x) => x.id === id)
      if (t?.subtasks) t.subtasks = t.subtasks.filter((x) => x.id !== subId)
    }, { label: '删除子项' })
  },

  /* -------------------------------- 界面状态 -------------------------------- */
  /**
   * 子项展开态。三个面分开记（待办页签 / 已完成页签 / 甘特），
   * 在哪边点开的不影响另一边；没记过就用那一面的默认值。
   */
  'ui:subs-open': (_ctx, id: string, surface: 'todo' | 'done' | 'gantt', open: boolean) => {
    if (!id || !['todo', 'done', 'gantt'].includes(surface)) return false
    store.commit('ui', (d) => {
      if (!d.ui) d.ui = { subsOpen: {} }
      if (!d.ui.subsOpen) d.ui.subsOpen = {}
      const rec = d.ui.subsOpen[id] ?? {}
      rec[surface] = !!open
      d.ui.subsOpen[id] = rec
    })
    return true
  },
  /**
   * 重排待办：listId 传 null 表示「按当前视图的可见顺序」重排。
   * 「全部清单」视图里条目来自多个清单，只按单个 listId 过滤会导致目标条目找不到、
   * 拖了没反应，所以这时给所有涉及的条目统一按 i 写 order。
   */
  'todo:reorder': (_ctx, listId: string | null, ids: string[]) => {
    store.commit('todos', (d) => {
      ids.forEach((id, i) => {
        const t = d.todos.find((x) => x.id === id && (listId === null || x.listId === listId))
        if (t) t.order = i
      })
      // 只给「当前视图可见的那几条」写 order 会留下重复值和空洞（另一个挂件里的条目没被碰到），
      // 排完后把整库 order 压实成 0..n-1：相对次序不变，但两边不会因为并列值而各排各的
      d.todos
        .map((t, i) => ({ t, i }))
        .sort((a, b) => a.t.order - b.t.order || a.i - b.i)
        .forEach(({ t }, i) => { t.order = i })
    }, { label: '调整待办顺序' })
  },

  /* --------------------------------- 便签 --------------------------------- */
  'note:create': (_ctx, input: Partial<Note>) => {
    const db = store.data()
    const note: Note = {
      id: uid(),
      title: input.title ?? '',
      content: input.content ?? '',
      color: input.color ?? NOTE_COLORS[db.notes.length % NOTE_COLORS.length],
      tags: input.tags ?? [],
      pinned: false,
      order: nextOrder(db.notes),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      archivedAt: null
    }
    store.commit('notes', (d) => d.notes.push(note), { label: '新建便签' })
    return note
  },
  'note:update': (_ctx, id: string, patch: Partial<Note>) => {
    store.commit('notes', (d) => {
      const n = d.notes.find((x) => x.id === id)
      if (!n) return
      Object.assign(n, patch)
      n.updatedAt = Date.now()
    }, { label: '修改便签', key: `note:${id}` })
  },
  'note:delete': (_ctx, id: string) => {
    store.commit('notes', (d) => {
      d.notes = d.notes.filter((n) => n.id !== id)
      d.widgets.forEach((w) => { if (w.noteId === id) w.noteId = null })
    }, { label: '删除便签' })
  },
  'note:reorder': (_ctx, ids: string[]) => {
    store.commit('notes', (d) => {
      ids.forEach((id, i) => {
        const n = d.notes.find((x) => x.id === id)
        if (n) n.order = i
      })
    }, { label: '调整便签顺序' })
  },

  /* --------------------------------- 日程 --------------------------------- */
  'event:create': (_ctx, input: Partial<CalEvent>) => {
    const db = store.data()
    const ev: CalEvent = {
      id: uid(),
      title: input.title ?? '新日程',
      date: input.date ?? ymd(new Date()),
      endDate: input.endDate ?? null,
      time: input.time ?? null,
      durationMin: input.durationMin ?? 60,
      color: input.color ?? EVENT_COLORS[db.events.length % EVENT_COLORS.length],
      done: false,
      repeat: input.repeat ?? { freq: 'none', interval: 1 },
      source: input.source ?? 'local',
      todoId: input.todoId ?? null,
      note: input.note ?? '',
      exceptions: [],
      createdAt: Date.now(),
      externalId: null,
      externalCalendar: null
    }
    store.commit('events', (d) => d.events.push(ev), { label: '新建日程' })
    return ev
  },
  'event:update': (_ctx, id: string, patch: Partial<CalEvent>) => {
    store.commit('events', (d) => {
      const e = d.events.find((x) => x.id === id)
      if (e) Object.assign(e, patch)
    }, { label: '修改日程', key: `event:${id}` })
  },
  'event:delete': (_ctx, id: string) => {
    store.commit('events', (d) => { d.events = d.events.filter((e) => e.id !== id) }, { label: '删除日程' })
  },
  'event:toggle': (_ctx, id: string, occurrenceDate?: string) => {
    const pre = store.data().events.find((x) => x.id === id)
    const wasDone = !!pre && (pre.repeat.freq !== 'none' && occurrenceDate
      ? (pre.exceptions ?? []).includes(occurrenceDate)
      : pre.done)
    store.commit('events', (d) => {
      const e = d.events.find((x) => x.id === id)
      if (!e) return
      if (e.repeat.freq !== 'none' && occurrenceDate) {
        const set = new Set(e.exceptions ?? [])
        if (set.has(occurrenceDate)) set.delete(occurrenceDate)
        else set.add(occurrenceDate)
        e.exceptions = Array.from(set)
      } else {
        e.done = !e.done
      }
    }, { label: wasDone ? '取消完成日程' : '标记日程完成' })
  },
  'event:reorder': (_ctx, id: string, date: string) => {
    store.commit('events', (d) => {
      const e = d.events.find((x) => x.id === id)
      if (e) e.date = date
    }, { label: '日程改期' })
  },

  /* -------------------------------- 插件窗口 -------------------------------- */
  'widget:create': (_ctx, kind: WidgetKind) => {
    // 每种插件只允许一个：已存在就直接显示它，不重复创建
    const exist = store.data().widgets.find((w) => w.kind === kind)
    if (exist) {
      handlers['widget:show']({ widgetId: null }, exist.id)
      return exist
    }
    const cfg = createWidgetConfig(kind)
    store.commit('widgets', (d) => d.widgets.push(cfg), { label: '新建插件' })
    spawnWidget(cfg)
    refreshTrayMenu()
    return cfg
  },
  'widget:update': (_ctx, id: string, patch: Partial<WidgetConfig>) => {
    store.commit('widgets', (d) => {
      const w = d.widgets.find((x) => x.id === id)
      if (w) Object.assign(w, patch)
    }, { label: '修改插件', key: `widget:${id}` })
    const cfg = store.data().widgets.find((w) => w.id === id)
    if (cfg) manager.applyConfig(cfg)
    refreshTrayMenu()
    return cfg
  },
  'widget:remove': (_ctx, id: string) => {
    manager.destroyWidget(id)
    store.commit('widgets', (d) => { d.widgets = d.widgets.filter((w) => w.id !== id) }, { label: '删除插件' })
    refreshTrayMenu()
  },
  'widget:show': (_ctx, id: string) => {
    store.commit('widgets', (d) => {
      const w = d.widgets.find((x) => x.id === id)
      if (w) w.visible = true
    })
    manager.show(id)
    refreshTrayMenu()
  },
  'widget:hide': (_ctx, id: string) => {
    store.commit('widgets', (d) => {
      const w = d.widgets.find((x) => x.id === id)
      if (w) w.visible = false
    })
    manager.hide(id)
    refreshTrayMenu()
  },
  'widget:toggle': (_ctx, id: string) => {
    const cfg = store.data().widgets.find((w) => w.id === id)
    if (!cfg) return
    if (cfg.visible) handlers['widget:hide']({ widgetId: id }, id)
    else handlers['widget:show']({ widgetId: id }, id)
  },

  /* --------------------------------- 窗口 --------------------------------- */
  'window:setBounds': (_ctx, id: string, b: Bounds) => {
    manager.setBounds(id, b)
    store.commitSilent('bounds', (d) => {
      const w = d.widgets.find((x) => x.id === id)
      if (w) w.bounds = { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) }
    })
    return manager.wins.get(id)?.getBounds() ?? b
  },
  /** 窗口此刻的真实位置：渲染层开始缩放前先取一次，别信可能过期的配置 */
  'window:getBounds': (_ctx, id: string) => manager.getBounds(id),
  'window:focus': (_ctx, id: string) => {
    const w = manager.wins.get(id)
    if (w) { w.showInactive(); w.focus() }
  },
  /** 点击穿透的临时开关：标题栏悬停时会被前端调回来，避免插件彻底点不到 */
  'window:ignoreMouse': (_ctx, id: string, ignore: boolean) => {
    const w = manager.wins.get(id)
    if (w && !w.isDestroyed()) w.setIgnoreMouseEvents(ignore, { forward: true })
    if (process.env.YSTRIP_DEBUG) console.log('[ignoreMouse]', id, ignore ? 'on' : 'off')
  },
  'widget:clearClickThrough': () => {
    store.commit('widgets', (d) => d.widgets.forEach((w) => { w.clickThrough = false }))
    store.data().widgets.forEach((w) => manager.applyConfig(w))
    refreshTrayMenu()
  },

  /* ------------------------------- 撤销 / 恢复 ------------------------------- */
  'undo:apply': (_ctx, action: 'undo' | 'redo') => {
    const r = action === 'redo' ? store.redo() : store.undo()
    if (!r) return { ok: false }
    syncWidgetWindows()
    return { ok: true, label: r.label, action }
  },
  'window:minimize': (ctx) => {
    const w = ctx.widgetId ? manager.wins.get(ctx.widgetId) : manager.control
    if (w && !w.isDestroyed()) w.minimize()
  },
  'window:close': (ctx) => {
    const w = ctx.widgetId ? manager.wins.get(ctx.widgetId) : manager.control
    if (w && !w.isDestroyed()) w.close()
  },
  'window:menu': (_ctx, id: string) => {
    const cfg = store.data().widgets.find((w) => w.id === id)
    const win = manager.wins.get(id)
    if (!cfg || !win) return
    const menu = Menu.buildFromTemplate([
      {
        label: '置顶显示',
        type: 'checkbox',
        checked: cfg.alwaysOnTop,
        click: () => handlers['widget:update']({ widgetId: id }, id, { alwaysOnTop: !cfg.alwaysOnTop })
      },
      {
        label: '点击穿透',
        type: 'checkbox',
        checked: cfg.clickThrough,
        click: () => handlers['widget:update']({ widgetId: id }, id, { clickThrough: !cfg.clickThrough })
      },
      { type: 'separator' },
      { label: '控制台…', click: () => manager.openControl('widgets') },
      { type: 'separator' },
      { label: '隐藏此插件', click: () => handlers['widget:hide']({ widgetId: id }, id) },
      { label: '删除此插件', click: () => handlers['widget:remove']({ widgetId: id }, id) }
    ])
    menu.popup({ window: win })
  },

  /* --------------------------------- 天气 --------------------------------- */
  'weather:get': async (_ctx, force = false) => {
    const s = store.data().settings
    if (!s.weatherCity) return null
    return fetchWeather(s.weatherCity, s.weatherUnits, force)
  },
  'weather:search': (_ctx, q: string) => searchCity(q),
  'weather:setCity': (_ctx, city: WeatherCity) => {
    store.updateSettings({ weatherCity: city })
    return fetchWeather(city, store.data().settings.weatherUnits, true)
  },

  /* -------------------------------- 飞书日历 -------------------------------- */
  'lark:status': () => lark.status(),

  'lark:setApp': (_ctx, appId: string, appSecret: string) => {
    const r = lark.setApp(appId, appSecret)
    store.updateSettings({ larkAppId: r.appId })
    return r
  },

  'lark:startLogin': () => lark.startLogin(),

  'lark:openUrl': async (_ctx, url: string) => {
    if (!/^https:\/\/(accounts|open)\.larksuite\.com\//.test(url)) return false
    await shell.openExternal(url)
    return true
  },

  'lark:pollLogin': async (_ctx, deviceCode: string) => {
    const r = await lark.pollLogin(deviceCode)
    if (r.state === 'ok') {
      store.updateSettings({ larkEnabled: true, larkUserName: r.userName })
      // 登录成功立刻拉一次，并把 15 分钟节拍从这一刻重新计时
      setTimeout(() => {
        void runLarkSync('login').finally(() => scheduleLarkSync())
      }, 0)
    }
    return r
  },

  'lark:logout': () => {
    lark.logout()
    if (larkTimer) { clearTimeout(larkTimer); larkTimer = null }
    store.updateSettings({ larkEnabled: false, larkUserName: null, larkLastSyncAt: null })
    return { ok: true }
  },

  'lark:sync': async () => {
    try {
      const r = await syncLark()
      // 手动同步后重新计时，避免刚同步完定时器又立刻跑一次
      scheduleLarkSync()
      return r
    } catch (e) {
      logLarkError(e)
      throw e
    }
  },

  /* -------------------------------- 自动更新 -------------------------------- */
  'update:status': () => updater.status(),
  'update:setConfig': (_ctx, patch: any) => updater.setConfig(patch ?? {}),
  'update:check': () => updater.check(),
  'update:download': () => updater.download(),
  'update:install': () => updater.install(),
  'update:openDownload': () => updater.openDownload(),
  'update:skip': (_ctx, version: string | null) => updater.skip(version ?? null),

  /* ------------------------------- GitLab 登录 ------------------------------- */
  'gitlab:status': () => gitlab.status(),
  'gitlab:login': async () => {
    const r = await gitlab.login()
    if (r.ok) {
      // 登录成功顺手查一次更新，不用用户再点
      setTimeout(() => { void updater.check() }, 300)
    }
    return r
  },
  'gitlab:loginWithToken': (ctx, token: string) => gitlab.loginWithToken(token),
  'gitlab:logout': () => gitlab.logout(),
  'gitlab:openProfile': async () => {
    const st = gitlab.status()
    if (st.origin) await shell.openExternal(`${st.origin}/-/profile/applications`)
    return true
  },

  /* -------------------------------- 数据管理 -------------------------------- */
  'data:export': async (_ctx) => {
    const win = BrowserWindow.getFocusedWindow() ?? manager.control ?? undefined
    const res = await dialog.showSaveDialog(win!, {
      title: '导出黄条数据',
      defaultPath: `yellowstrip-backup-${ymd(new Date())}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (res.canceled || !res.filePath) return null
    writeFileSync(res.filePath, JSON.stringify(store.data(), null, 2), 'utf8')
    store.commitSilent('meta', (d) => { d.meta.lastExportAt = Date.now() })
    return res.filePath
  },
  'data:import': async (_ctx) => {
    const win = BrowserWindow.getFocusedWindow() ?? manager.control ?? undefined
    const res = await dialog.showOpenDialog(win!, {
      title: '导入黄条数据',
      filters: [{ name: 'JSON', extensions: ['json'] }],
      properties: ['openFile']
    })
    if (res.canceled || !res.filePaths[0]) return null
    const raw = JSON.parse(readFileSync(res.filePaths[0], 'utf8')) as DB
    store.replace(raw)
    for (const w of manager.wins.values()) if (!w.isDestroyed()) w.destroy()
    manager.wins.clear()
    for (const cfg of store.data().widgets) spawnWidget(cfg)
    refreshTrayMenu()
    return true
  },
  'data:reset': async (_ctx) => {
    const win = BrowserWindow.getFocusedWindow() ?? manager.control ?? undefined
    const res = await dialog.showMessageBox(win!, {
      type: 'warning',
      buttons: ['取消', '恢复默认'],
      defaultId: 0,
      cancelId: 0,
      title: '恢复默认数据',
      message: '这会清空当前所有待办、便签与日程，确定吗？'
    })
    if (res.response !== 1) return false
    store.reset()
    for (const w of manager.wins.values()) if (!w.isDestroyed()) w.destroy()
    manager.wins.clear()
    for (const cfg of store.data().widgets) spawnWidget(cfg)
    refreshTrayMenu()
    return true
  },
  'app:quickAdd': () => manager.openQuick('add'),
  'app:quickSearch': () => manager.openQuick('search'),
  'quick:close': () => manager.hideQuick(),

  /** 搜索结果跳转：打开对应插件并定位到那一条 */
  'quick:open': (_ctx, kind: WidgetKind, id: string) => {
    manager.hideQuick()
    let cfg = store.data().widgets.find((w) => w.kind === kind)
    if (!cfg) {
      cfg = createWidgetConfig(kind)
      store.commit('widgets', (d) => d.widgets.push(cfg!), { label: '新建插件' })
      spawnWidget(cfg)
    }
    const patch: Partial<WidgetConfig> = { visible: true }
    if (kind === 'todo') {
      const t = store.data().todos.find((x) => x.id === id)
      if (t) patch.listId = t.listId
    } else if (kind === 'notes') {
      patch.noteId = id
    } else if (kind === 'calendar') {
      patch.calendarView = 'day'
    }
    handlers['widget:update']({ widgetId: null }, cfg.id, patch)
    manager.show(cfg.id)
    manager.wins.get(cfg.id)?.focus()
    return true
  },

  /* --------------------------------- 备份 --------------------------------- */
  'backup:now': () => store.backup(),
  'backup:list': () => store.listBackups(),
  'backup:restore': (_ctx, name: string) => {
    const ok = store.restoreBackup(name)
    if (ok) {
      for (const w of manager.wins.values()) if (!w.isDestroyed()) w.destroy()
      manager.wins.clear()
      for (const cfg of store.data().widgets) spawnWidget(cfg)
      refreshTrayMenu()
    }
    return ok
  },

  'app:openStoreFolder': () => shell.showItemInFolder(store.path),
  'app:openControl': (_ctx, tab?: string) => { manager.openControl(tab ?? 'widgets') },
  'app:hideAll': () => setAllHidden(true),
  'app:showAll': () => setAllHidden(false),
  'app:quit': () => { store.flush(); app.quit() },
  'debug:capture': async (_ctx, dir: string) => {
    const out: string[] = []
    for (const id of manager.wins.keys()) {
      const f = await manager.captureWidget(id, dir)
      if (f) out.push(f)
    }
    const c = manager.control
    if (c && !c.isDestroyed()) {
      try {
        const img = await c.webContents.capturePage()
        const f = join(dir, 'control.png')
        writeFileSync(f, img.toPNG())
        out.push(f)
      } catch { /* ignore */ }
    }
    return out
  }
}

ipcMain.handle('api', async (event, method: string, ...args: any[]) => {
  const fn = handlers[method]
  if (!fn) throw new Error(`未知接口: ${method}`)
  const win = BrowserWindow.fromWebContents(event.sender)
  const ctx: Ctx = { widgetId: widgetFromEvent(win) }
  return fn(ctx, ...args)
})

/* -------------------------------- 应用生命周期 -------------------------------- */

app.on('second-instance', () => {
  manager.openControl('widgets')
})

app.whenReady().then(() => {
  store = new Store()
  store.onChange((kind) => broadcast(kind))

  if (process.env.YSTRIP_SELFTEST) {
    import('./selftest').then(async ({ runSelfTest }) => {
      const results = await runSelfTest(handlers, store)
      const failed = results.filter((r) => !r.ok)
      console.log('SELFTEST ' + JSON.stringify({ total: results.length, failed: failed.length, results }, null, 2))
      app.exit(failed.length === 0 ? 0 : 1)
    })
    return
  }

  store.data().widgets.forEach((cfg) => spawnWidget(cfg))
  buildTray()
  registerShortcuts()
  // 自启项过期（指向旧 electron.exe / 旧安装目录）就在这一笔里修好
  syncAutoStart(store.data().settings.autoStart)
  manager.start()
  watchDisplays()
  setInterval(tickReminders, 20_000)

  // 飞书日历：启动 10 秒后同步一次，之后每 15 分钟一次（未登录则空转）
  setTimeout(() => {
    void runLarkSync('startup').finally(() => scheduleLarkSync())
  }, 10_000)
  // 看门狗：定时器被系统节流 / 睡眠跨过时不至于一直不刷新
  setInterval(() => {
    const s = store.data().settings
    if (larkBusy || !s.larkEnabled || !lark.status().loggedIn) return
    const last = Math.max(s.larkLastSyncAt ?? 0, larkLastAttemptAt)
    if (Date.now() - last < LARK_STALE_MS) return
    lark.logLine('watchdog: 太久没同步，补一次')
    void runLarkSync('watchdog')
  }, 60_000)
  // 睡眠 / 锁屏回来后立刻补一次
  powerMonitor.on('resume', () => { void runLarkSync('resume') })
  powerMonitor.on('unlock-screen', () => { void runLarkSync('unlock') })

  // 自动更新：启动 8 秒后查一次（有新版本直接弹窗提示），之后每 6 小时一次（只弹系统通知）
  void updater.warmup()
  const updateCheck = async (prompt: boolean) => {
    const st = updater.status()
    if (!st.autoCheck) return
    const after = await updater.check()
    refreshTrayMenu()
    // 控制台开着就让它刷新一下更新页
    const cwin = manager.control
    if (cwin && !cwin.isDestroyed()) cwin.webContents.send('ui:command', { type: 'update:changed' })
    const m = after.manifest
    if (!after.available || !m) return
    if (promptedUpdate === m.version) return
    promptedUpdate = m.version

    if (!prompt) {
      notify('黄条有新版本', `v${m.version} 可以更新了，点这里查看`, 'update')
      return
    }
    // 跨版本更新时提示一句「含 N 个版本的更新」，具体内容在更新页里逐版列
    const noteCount = updater.newerNoteCount(m, after.current)
    const opts = {
      type: 'info' as const,
      title: '黄条有新版本',
      message: `发现新版本 v${m.version}（当前 v${after.current}）${noteCount > 1 ? ` · 含 ${noteCount} 个版本的更新` : ''}`,
      // 原生消息框只认纯文本：把 md 说明塞进来就是一堆 ## / - / 反引号（1.0.4 就是那样）。
      // 这里只说一句，完整说明放到控制台的更新页渲染（那边是 HTML，走 components/Md.tsx）
      detail: [m.publishedAt ? `${m.publishedAt} 发布` : '', '更新内容在「更新」页里看。']
        .filter(Boolean)
        .join('\n'),
      buttons: ['去更新', '稍后'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    }
    const win = manager.control && !manager.control.isDestroyed() ? manager.control : null
    const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
    if (r.response === 0) manager.openControl('update')
  }
  setTimeout(() => { void updateCheck(true) }, 8_000)
  setInterval(() => { void updateCheck(false) }, 6 * 60 * 60 * 1000)
  // 自动备份：启动时一次 + 每 6 小时一次，保留最近 14 份
  store.backup()
  setInterval(() => store.backup(), 6 * 60 * 60 * 1000)

  // 首次启动打开控制台，引导用户
  if (store.data().settings.firstRun) {
    manager.openControl('welcome')
    store.updateSettings({ firstRun: false })
  }

  if (process.env.YSTRIP_CAPTURE) {
    setTimeout(async () => {
      manager.openControl(process.env.YSTRIP_CAPTURE_TAB ?? 'widgets')
      setTimeout(async () => {
        const dir = process.env.YSTRIP_CAPTURE!
        const files: string[] = []
        for (const id of manager.wins.keys()) {
          const f = await manager.captureWidget(id, dir)
          if (f) files.push(f)
        }
        const c = manager.control
        if (c && !c.isDestroyed()) {
          const img = await c.webContents.capturePage()
          const f = join(dir, 'control.png')
          writeFileSync(f, img.toPNG())
          files.push(f)
        }
        writeFileSync(join(dir, 'files.json'), JSON.stringify(files, null, 2))
        console.log('[capture] 完成', files)
      }, 3000)
    }, 2500)
  }
})

app.on('window-all-closed', () => {
  // 托盘常驻，不随窗口关闭退出
})

app.on('before-quit', () => {
  manager.stop()
  if (store) store.flush()
  globalShortcut.unregisterAll()
})



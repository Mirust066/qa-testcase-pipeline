import { app, screen } from 'electron'
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, copyFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DB, Settings, WidgetConfig, WidgetKind, Bounds, TodoItem, TodoList, Note, CalEvent } from '../shared/types'
import { ACCENTS, NOTE_COLORS, EVENT_COLORS } from '../shared/colors'

export { ACCENTS, NOTE_COLORS, EVENT_COLORS }

export const uid = () => randomUUID()

const now = () => Date.now()

/* --------------------------------- 撤销历史 --------------------------------- */

/**
 * 撤销 / 恢复（Ctrl+Z / Ctrl+Y）。
 *
 * 数据全是一份 JSON，那就按快照做：每次可撤销的写入之前抓一份「数据切片」，
 * 撤销就是把切片贴回去。不入库、不落盘——历史只在本次运行内有效。
 *
 * 只记这五坨：插件配置 / 清单 / 待办 / 便签 / 日程。
 * 设置、窗口位置、显隐、点击穿透、子项展开态这些「界面即时状态」不记，也不回滚：
 * 撤销一次误删，不该顺手把窗口挪回十分钟前的坐标，也不该把刚关掉的穿透重新打开。
 */
export interface UndoMeta {
  /** 提示条上显示的动作名，如「删除待办」 */
  label: string
  /**
   * 合并键：同一个 key 的连续写入合并成一步。
   * 便签正文是 450ms 节流落一次库，不合并的话撤销一次只退一小段字。
   */
  key?: string
}

export interface HistoryState {
  canUndo: boolean
  canRedo: boolean
  undoLabel: string | null
  redoLabel: string | null
  undoDepth: number
  redoDepth: number
}

interface HistorySlices {
  widgets: WidgetConfig[]
  lists: TodoList[]
  todos: TodoItem[]
  notes: Note[]
  events: CalEvent[]
}

interface HistoryEntry {
  label: string
  key: string | null
  at: number
  /** 快照 JSON（插件带全部字段，恢复时用） */
  before: string
  after: string
}

/** 历史上限：50 步足够，再多也没人按 */
const HISTORY_LIMIT = 50
/** 同一个 key 的连续写入在这个窗口内合并（比便签 450ms 的落库节流宽一点，连打一段字算一步） */
const COALESCE_MS = 1200

/** 属于界面即时状态的插件字段：恢复时保留当前值，不跟着快照回退 */
const LIVE_WIDGET_FIELDS = ['bounds', 'displayId', 'visible', 'clickThrough'] as const

function configOf(w: WidgetConfig): WidgetConfig {
  const c = { ...w } as Record<string, unknown>
  for (const k of LIVE_WIDGET_FIELDS) delete c[k]
  return c as unknown as WidgetConfig
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'dark',
  globalOpacity: 1,
  hideAllHotkey: 'Alt+Q',
  toggleDesktopHotkey: 'Alt+Shift+D',
  quickAddHotkey: 'Ctrl+Alt+N',
  searchHotkey: 'Ctrl+Alt+K',
  weatherCity: { name: '北京', latitude: 39.9042, longitude: 116.4074, admin: '北京' },
  autoStart: false,
  firstRun: true,
  weekStart: 1,
  hourFormat: '24',
  showHoliday: true,
  countdownWorkdays: false,
  calendarWeather: true,
  weatherUnits: 'c',
  clockSeconds: false,
  archiveAfterDays: 0,
  showTray: true,
  lastListId: null,
  larkEnabled: false,
  larkAppId: '',
  larkUserName: null,
  larkLastSyncAt: null,
  larkCalendars: [],
  workStart: '10:00',
  workEnd: '19:00',
  lunchStart: '13:00',
  lunchEnd: '14:00'
}

function widgetDefaults(kind: WidgetKind, bounds: Bounds, seq: number): WidgetConfig {
  const titles: Record<WidgetKind, string> = {
    todo: '待办清单',
    calendar: '日历',
    notes: '便签',
    clock: '时间天气'
  }
  return {
    id: uid(),
    kind,
    title: titles[kind],
    bounds,
    displayId: null,
    visible: true,
    opacity: 0.75,
    theme: 'auto',
    accent: ACCENTS[(seq + 1) % ACCENTS.length],
    fontSize: 13,
    alwaysOnTop: false,
    clickThrough: false,
    desktop: false,
    embed: false,
    listId: null,
    noteId: null,
    calendarView: 'month',
    showLunar: true,
    showWeather: true
  }
}

function createDefaultDB(): DB {
  const area = screen.getPrimaryDisplay().workArea
  const gap = 16
  const pad = 32
  const todoW = 312
  const calW = 380
  const noteW = 300
  // 右侧一列：待办；它左边：日历；左侧一列：便签 + 时钟
  const rightX = area.x + area.width - pad - todoW
  const calX = rightX - gap - calW
  const leftX = area.x + pad
  const topY = area.y + pad

  const todo = widgetDefaults('todo', { x: rightX, y: topY, width: todoW, height: 470 }, 0)
  todo.alwaysOnTop = true
  const calendar = widgetDefaults('calendar', { x: calX, y: topY, width: calW, height: 460 }, 1)
  const notes = widgetDefaults('notes', { x: leftX, y: topY, width: noteW, height: 320 }, 2)
  const clock = widgetDefaults('clock', { x: leftX, y: topY + 320 + gap, width: noteW, height: 250 }, 3)

  const defaultList = {
    id: uid(),
    name: '我的待办',
    color: '#FFD84D',
    defaultTag: '',
    pinned: false,
    order: 0,
    createdAt: now(),
    archived: false
  }

  const db: DB = {
    version: 5,
    widgets: [todo, calendar, notes, clock],
    lists: [defaultList],
    todos: [],
    notes: [],
    events: [],
    settings: { ...DEFAULT_SETTINGS },
    ui: { subsOpen: {} },
    meta: { createdAt: now(), lastExportAt: null }
  }
  return db
}

export class Store {
  private db: DB
  private file: string
  private timer: NodeJS.Timeout | null = null
  private listeners = new Set<(kind: string) => void>()
  /** 撤销 / 恢复栈（内存里，重启即清空） */
  private undos: HistoryEntry[] = []
  private redos: HistoryEntry[] = []
  /** 撤销 / 恢复之后不许再往旧条目上合并，否则新编辑会混进刚撤回过的那一步 */
  private coalescable = false

  constructor() {
    const dir = app.getPath('userData')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    this.file = join(dir, 'store.json')
    this.db = this.load()
  }

  get path() { return this.file }

  private load(): DB {
    try {
      if (existsSync(this.file)) {
        const raw = readFileSync(this.file, 'utf8')
        const data = JSON.parse(raw) as DB
        const migrated = this.migrate(data)
        // 迁移改过版本号就立刻落盘，避免每次启动都重跑一次性迁移
        if ((data.version ?? 1) !== migrated.version) this.writeNow(migrated)
        return migrated
      }
    } catch (e) {
      console.error('[store] 读取失败，使用默认数据', e)
      try {
        copyFileSync(this.file, `${this.file}.broken-${now()}`)
      } catch { /* ignore */ }
    }
    const fresh = createDefaultDB()
    this.writeNow(fresh)
    return fresh
  }

  private migrate(db: DB): DB {
    const from = db.version ?? 1
    const defaults = createDefaultDB()
    const settings: Settings = { ...DEFAULT_SETTINGS, ...(db.settings || {}) }

    const widgets: WidgetConfig[] = (Array.isArray(db.widgets) && db.widgets.length ? db.widgets : defaults.widgets)
      .map((w) => {
        const base = widgetDefaults(w.kind, w.bounds ?? defaults.widgets[0].bounds, 0)
        const src = w as Partial<WidgetConfig>
        return { ...base, ...src, bounds: { ...base.bounds, ...(src.bounds ?? {}) } }
      })

    const lists: TodoList[] = (Array.isArray(db.lists) ? db.lists : defaults.lists).map((l) => {
      const name = l.name ?? '清单'
      let defaultTag = l.defaultTag ?? ''
      // v2：以前新建清单会把清单名写成默认标签，导致每条待办都挂一个「[清单名]」，一次性清掉
      if (from < 2 && defaultTag === name) defaultTag = ''
      return {
        id: l.id,
        name,
        color: l.color ?? ACCENTS[0],
        defaultTag,
        pinned: !!l.pinned,
        order: l.order ?? 0,
        createdAt: l.createdAt ?? now(),
        archived: !!l.archived
      }
    })

    const todos: TodoItem[] = (Array.isArray(db.todos) ? db.todos : []).map((t) => ({
      id: t.id,
      listId: t.listId,
      text: t.text ?? '',
      tags: t.tags ?? [],
      done: !!t.done,
      doneAt: t.doneAt ?? null,
      createdAt: t.createdAt ?? now(),
      order: t.order ?? 0,
      pinned: !!t.pinned,
      targetDate: t.targetDate ?? null,
      // v3：甘特图用的开始日，老数据没有就留空（甘特按创建日推）
      startDate: t.startDate ?? null,
      dueSlot: t.dueSlot === 'lunch' || t.dueSlot === 'end' ? t.dueSlot : null,
      remindAt: t.remindAt ?? null,
      notified: !!t.notified,
      repeat: t.repeat ?? { freq: 'none', interval: 1 },
      note: t.note ?? '',
      // v4：子项。老数据没有就是空数组；子项字段也逐项兜底，防止手改过的库把渲染层顶崩
      // v5：子项带自己的起止日（甘特用），老数据补 null = 还没排期
      subtasks: (Array.isArray(t.subtasks) ? t.subtasks : [])
        .filter((s) => s && s.id)
        .map((s) => ({
          id: s.id,
          text: s.text ?? '',
          done: !!s.done,
          doneAt: s.doneAt ?? null,
          createdAt: s.createdAt ?? now(),
          startDate: s.startDate ?? null,
          targetDate: s.targetDate ?? null
        }))
    }))

    const events: CalEvent[] = (Array.isArray(db.events) ? db.events : [])
      // v3：待办的截止日现在由日历直接派生 DDL 线，不再落成日程事件。
      // 老版本「把待办拖到日历」留下的 source:'todo' 事件改不动也删不掉，一次性清掉。
      .filter((e) => from >= 3 || (e.source !== 'todo' && !e.todoId))
      .map((e) => ({
        id: e.id,
        title: e.title ?? '',
        date: e.date,
        endDate: e.endDate ?? null,
        time: e.time ?? null,
        durationMin: e.durationMin ?? 60,
        color: e.color ?? EVENT_COLORS[0],
        done: !!e.done,
        repeat: e.repeat ?? { freq: 'none', interval: 1 },
        source: e.source ?? 'local',
        todoId: e.todoId ?? null,
        note: e.note ?? '',
        exceptions: e.exceptions ?? [],
        createdAt: e.createdAt ?? now(),
        externalId: e.externalId ?? null,
        externalCalendar: e.externalCalendar ?? null
      }))

    const notes: Note[] = (Array.isArray(db.notes) ? db.notes : []).map((n) => ({
      id: n.id,
      title: n.title ?? '',
      content: n.content ?? '',
      color: n.color ?? NOTE_COLORS[0],
      tags: n.tags ?? [],
      pinned: !!n.pinned,
      order: n.order ?? 0,
      createdAt: n.createdAt ?? now(),
      updatedAt: n.updatedAt ?? now(),
      archivedAt: n.archivedAt ?? null
    }))

    // v5：界面状态（子项展开态）。老库没有就空表，各面按自己的默认值走
    const uiRaw = (db as Partial<DB>).ui
    const subsOpen: Record<string, { todo?: boolean; done?: boolean; gantt?: boolean }> = {}
    if (uiRaw && typeof uiRaw.subsOpen === 'object' && uiRaw.subsOpen) {
      for (const [id, v] of Object.entries(uiRaw.subsOpen)) {
        if (!id || !v || typeof v !== 'object') continue
        const rec: { todo?: boolean; done?: boolean; gantt?: boolean } = {}
        if (typeof v.todo === 'boolean') rec.todo = v.todo
        if (typeof v.done === 'boolean') rec.done = v.done
        if (typeof v.gantt === 'boolean') rec.gantt = v.gantt
        if (Object.keys(rec).length) subsOpen[id] = rec
      }
    }

    return {
      version: 5,
      widgets,
      lists,
      todos,
      events,
      notes,
      settings,
      ui: { subsOpen },
      meta: { createdAt: db.meta?.createdAt ?? now(), lastExportAt: db.meta?.lastExportAt ?? null }
    }
  }

  data(): DB { return this.db }

  onChange(fn: (kind: string) => void) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private emit(kind: string) {
    for (const fn of this.listeners) {
      try { fn(kind) } catch (e) { console.error(e) }
    }
  }

  /** 修改并落盘。带 undo 的写入进撤销历史，不带的（窗口位置 / 界面态 / 飞书同步）不进 */
  commit(kind: string, mutate: (db: DB) => void, undo?: UndoMeta) {
    const before = undo ? this.snapshot() : null
    mutate(this.db)
    if (undo && before) this.record(undo, before)
    this.emit(kind)
    this.scheduleSave()
  }

  /** 修改并落盘，但不广播（用于拖动窗口位置这类高频变更） */
  commitSilent(_kind: string, mutate: (db: DB) => void) {
    mutate(this.db)
    this.scheduleSave()
  }

  /* -------------------------------- 撤销 / 恢复 -------------------------------- */

  private snapshot(): { raw: string; cmp: string } {
    const db = this.db
    const slices: HistorySlices = {
      widgets: db.widgets, lists: db.lists, todos: db.todos, notes: db.notes, events: db.events
    }
    return {
      raw: JSON.stringify(slices),
      cmp: JSON.stringify({ ...slices, widgets: db.widgets.map(configOf) })
    }
  }

  private record(meta: UndoMeta, before: { raw: string; cmp: string }) {
    const after = this.snapshot()
    // 没真的改到东西就不占一步（重复保存同一段正文、点了个没变化的开关）
    if (after.cmp === before.cmp) return
    const key = meta.key ?? null
    const top = this.undos[this.undos.length - 1]
    if (this.coalescable && key && top && top.key === key && now() - top.at < COALESCE_MS) {
      top.after = after.raw
      top.label = meta.label
      top.at = now()
    } else {
      this.undos.push({
        label: meta.label,
        key,
        at: now(),
        before: before.raw,
        after: after.raw
      })
      if (this.undos.length > HISTORY_LIMIT) this.undos.shift()
    }
    // 新操作把恢复链剪掉（跟编辑器里的撤销一个脾气）
    this.redos = []
    this.coalescable = true
  }

  /**
   * 把一份切片贴回当前库。
   * 插件只回退「配置类」字段：位置上、显隐上、穿透上的当前状态留着——
   * 这些是界面即时状态，撤销一次删待办把窗口挪回老位置会很莫名。
   */
  private restore(s: HistorySlices) {
    const db = this.db
    const live = new Map(db.widgets.map((w) => [w.id, w]))
    db.widgets = s.widgets.map((w) => {
      const cur = live.get(w.id)
      if (!cur) return { ...w }
      const merged = { ...w } as Record<string, unknown>
      for (const k of LIVE_WIDGET_FIELDS) (merged as any)[k] = (cur as any)[k]
      return merged as unknown as WidgetConfig
    })
    db.lists = s.lists
    db.todos = s.todos
    db.notes = s.notes
    db.events = s.events
  }

  historyState(): HistoryState {
    const u = this.undos[this.undos.length - 1]
    const r = this.redos[this.redos.length - 1]
    return {
      canUndo: !!u,
      canRedo: !!r,
      undoLabel: u?.label ?? null,
      redoLabel: r?.label ?? null,
      undoDepth: this.undos.length,
      redoDepth: this.redos.length
    }
  }

  clearHistory() {
    this.undos = []
    this.redos = []
    this.coalescable = false
  }

  /** 撤销一步。返回被撤销动作的名字，没有可撤销的返回 null */
  undo(): { label: string } | null {
    const e = this.undos.pop()
    if (!e) return null
    this.redos.push(e)
    this.coalescable = false
    this.restore(JSON.parse(e.before) as HistorySlices)
    this.emit('undo')
    this.scheduleSave()
    return { label: e.label }
  }

  /** 恢复一步（撤销的反向）。返回被恢复动作的名字 */
  redo(): { label: string } | null {
    const e = this.redos.pop()
    if (!e) return null
    this.undos.push(e)
    this.coalescable = false
    this.restore(JSON.parse(e.after) as HistorySlices)
    this.emit('undo')
    this.scheduleSave()
    return { label: e.label }
  }

  updateSettings(patch: Partial<Settings>) {
    this.commit('settings', (db) => { db.settings = { ...db.settings, ...patch } })
    return this.db.settings
  }

  private scheduleSave() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => this.flush(), 250)
  }

  private writeNow(db: DB) {
    try {
      const dir = dirname(this.file)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8')
      renameSync(tmp, this.file)
    } catch (e) {
      console.error('[store] 写入失败', e)
    }
  }

  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null }
    this.writeNow(this.db)
  }

  replace(db: DB) {
    this.db = this.migrate(db)
    // 整库换掉之后旧的撤销步骤全指向不认识的数据，直接清空
    this.clearHistory()
    this.writeNow(this.db)
    this.emit('all')
  }

  reset() {
    const fresh = createDefaultDB()
    this.db = fresh
    this.clearHistory()
    this.writeNow(fresh)
    this.emit('all')
  }

  /* -------------------------------- 自动备份 -------------------------------- */

  private backupDir() {
    return join(app.getPath('userData'), 'backups')
  }

  /** 快照当前数据到 backups/，只保留最近 keep 份 */
  backup(keep = 14): string | null {
    try {
      const dir = this.backupDir()
      mkdirSync(dir, { recursive: true })
      const d = new Date()
      const p2 = (n: number) => String(n).padStart(2, '0')
      const name = `store-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.json`
      writeFileSync(join(dir, name), JSON.stringify(this.db, null, 2), 'utf8')
      const files = readdirSync(dir).filter((f) => /^store-.*\.json$/.test(f)).sort()
      for (const f of files.slice(0, Math.max(0, files.length - keep))) {
        rmSync(join(dir, f), { force: true })
      }
      return join(dir, name)
    } catch (e) {
      console.error('[backup] 失败', e)
      return null
    }
  }

  listBackups(): { name: string; at: number; size: number }[] {
    try {
      const dir = this.backupDir()
      if (!existsSync(dir)) return []
      return readdirSync(dir)
        .filter((f) => /^store-.*\.json$/.test(f))
        .map((name) => {
          const st = statSync(join(dir, name))
          return { name, at: st.mtimeMs, size: st.size }
        })
        .sort((a, b) => b.at - a.at)
    } catch {
      return []
    }
  }

  restoreBackup(name: string): boolean {
    try {
      const file = join(this.backupDir(), name)
      if (!existsSync(file)) return false
      const db = JSON.parse(readFileSync(file, 'utf8')) as DB
      this.replace(db)
      return true
    } catch (e) {
      console.error('[backup] 恢复失败', e)
      return false
    }
  }
}



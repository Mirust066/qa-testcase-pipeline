import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CalendarView, CalEvent, DueSlot, SubTask, TodoItem, WidgetConfig } from '@shared/types'
import { call, useApp, useSubsOpen, useTick, useToday } from '../api'
import {
  addDays, diffDays, fmtDateCN, monthGrid, nextOccurrence, parseYmd,
  sameDay, startOfDay, weekDays, WEEK_CN, ymd
} from '@shared/util'
import { calendarSubText } from '../lib/lunar'
import { WidgetShell } from '../components/WidgetShell'
import { Popover } from '../components/Popover'
import { useWeather } from '../lib/weather'

interface Occ { ev: CalEvent; date: string; done: boolean }

/** 待办的截止点：直接从待办派生，不落成日程事件 */
type DdlState = 'upcoming' | 'active' | 'overdue'
interface Ddl {
  todo: TodoItem
  date: string
  min: number
  color: string
  state: DdlState
}
const DDL_LABEL: Record<DdlState, string> = { upcoming: '未开始', active: '规划中', overdue: '已过期' }
/** 已过期的线统一红色，跟「现在」那条线一个色系 */
const DDL_OVERDUE = '#ff6b5a'

const VIEWS: { key: CalendarView; label: string }[] = [
  { key: 'month', label: '月' },
  { key: 'week', label: '周' },
  { key: 'day', label: '日' },
  { key: 'agenda', label: '列表' },
  { key: 'gantt', label: '甘特' }
]

/** 甘特：一次显示 6 周，每列宽 px（窗口窄就横向滚） */
const GANTT_DAYS = 42
/** Ctrl+滚轮的缩放档位，单位 px / 天 */
const GANTT_ZOOMS = [6, 10, 14, 20, 28, 40, 56]
const GANTT_GUTTER = 96
type GanttMode = 'move' | 'start' | 'end'

/**
 * 甘特表头的分段：缩放越小时粒度越粗——宽了按天，16px 以下按周，8px 以下按月。
 * 段的宽度都是「天数 × 日宽」，所以条的坐标不用跟着改。
 */
function ganttSegs(days: Date[], w: number, weekStart: number) {
  const out: { key: string; label: string; sub?: string; len: number; day: Date }[] = []
  if (w >= 16) {
    for (const d of days) {
      out.push({ key: ymd(d), label: String(d.getDate()), sub: w >= 26 ? WEEK_CN[d.getDay()] : undefined, len: 1, day: d })
    }
    return out
  }
  const byWeek = w >= 8
  for (const d of days) {
    const boundary = byWeek ? d.getDay() === weekStart : d.getDate() === 1
    if (!out.length || boundary) {
      out.push({ key: ymd(d), label: byWeek ? mdLabel(d) : `${d.getMonth() + 1} 月`, len: 0, day: d })
    }
    out[out.length - 1].len++
  }
  return out
}

/* ------------------------------ 时间轴工具 ------------------------------ */

const toMin = (hm: string | null | undefined) => {
  if (!hm) return 0
  const [h, m] = hm.split(':').map(Number)
  return (h || 0) * 60 + (m || 0)
}
const two = (n: number) => String(n).padStart(2, '0')
const hmLabel = (m: number) => `${two(Math.floor(m / 60) % 24)}:${two(m % 60)}`
/** Date → M/D，甘特条的悬浮提示用 */
const mdLabel = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`

/**
 * 像素差 → 天数，**必须对称**。
 *
 * JS 的 Math.round 对负数是往大的方向取整：Math.round(1.5)=2，Math.round(-1.5)=-1。
 * 直接用它换算拖动距离，往右拖 1.5 格算 2 天、往左拖同样 1.5 格只算 1 天，
 * 一个来回就多挪一天——表现就是「拖不回原来的位置」。所以先取绝对值再补符号。
 */
const daysFromPx = (dx: number, w: number) => {
  const n = dx / w
  return n < 0 ? -Math.round(-n) : Math.round(n)
}

/** 时间轴每小时的高度（px） */
const HOUR_PX = 42

interface Slot { o: Occ; start: number; end: number; left: number; width: number }

/** 一天的定时日程：按时间排序，重叠的横向分栏，返回百分比位置 */
function layoutDay(items: Occ[]): Slot[] {
  const sorted = items.filter((o) => o.ev.time).sort((a, b) => toMin(a.ev.time) - toMin(b.ev.time))
  const out: Slot[] = []
  let cluster: { o: Occ; start: number; end: number; lane: number }[] = []
  let laneEnds: number[] = []
  let clusterEnd = -1

  const flush = () => {
    if (!cluster.length) return
    const lanes = laneEnds.length || 1
    for (const c of cluster) {
      out.push({ o: c.o, start: c.start, end: c.end, left: (c.lane / lanes) * 100, width: 100 / lanes })
    }
    cluster = []
    laneEnds = []
    clusterEnd = -1
  }

  for (const o of sorted) {
    const start = toMin(o.ev.time)
    const end = start + Math.max(15, o.ev.durationMin || 60)
    if (cluster.length && start >= clusterEnd) flush()
    let lane = laneEnds.findIndex((e) => e <= start)
    if (lane < 0) { lane = laneEnds.length; laneEnds.push(end) } else laneEnds[lane] = end
    cluster.push({ o, start, end, lane })
    clusterEnd = Math.max(clusterEnd, end)
  }
  flush()
  return out
}

function occursOn(ev: CalEvent, date: Date): boolean {
  const key = ymd(date)
  if (ev.date === key) return true
  if (ev.endDate) {
    const s = parseYmd(ev.date)
    const e = parseYmd(ev.endDate)
    if (date >= s && date <= e) return true
  }
  if (ev.repeat.freq === 'none') return false
  let d = parseYmd(ev.date)
  let guard = 0
  while (d < date && guard < 500) {
    const n = nextOccurrence(d, ev.repeat)
    if (!n) return false
    d = n
    guard++
  }
  return ymd(d) === key
}

/* ------------------------------- 组件 ------------------------------- */

export function CalendarWidget({ cfg }: { cfg: WidgetConfig }) {
  const app = useApp()!
  const db = app.db
  const set = db.settings
  /** 真实日期（每天零点自动前进），日历的「今天」一律认它 */
  const today = useToday()

  const [view, setView] = useState<CalendarView>(cfg.calendarView ?? 'month')
  // 控制台里改「默认视图」时要跟着切，否则得移除插件再加回来才生效
  useEffect(() => {
    if (cfg.calendarView && cfg.calendarView !== view) setView(cfg.calendarView)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg.calendarView])
  const [cursor, setCursor] = useState<Date>(() => today)
  const [selected, setSelected] = useState<Date>(() => today)

  /**
   * 跨天：还停在「今天」上的 cursor / selected 一起往前走，
   * 用户自己翻到别的月份、别的日子的不动，别把正在看的东西抽走。
   */
  const prevToday = useRef(today)
  useEffect(() => {
    const prev = prevToday.current
    if (prev.getTime() === today.getTime()) return
    prevToday.current = today
    setCursor((c) => (sameDay(c, prev) ? today : c))
    setSelected((s) => (sameDay(s, prev) ? today : s))
  }, [today])
  const [menu, setMenu] = useState<{ ev: CalEvent; date: string; rect: DOMRect } | null>(null)
  const [dragEv, setDragEv] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [draftTitle, setDraftTitle] = useState('')
  const [showUnplanned, setShowUnplanned] = useState(false)

  /** 时间轴容器的滚动状态：切视图/换日期时自动滚到「现在」 */
  const scrollRef = useRef<HTMLDivElement>(null)
  /** 表头 / 全天行 / 左侧小时标签的裁剪容器：横向、纵向跟着网格走 */
  const headClipRef = useRef<HTMLDivElement>(null)
  const adClipRef = useRef<HTMLDivElement>(null)
  const hourClipRef = useRef<HTMLDivElement>(null)
  const rangeRef = useRef({ from: 0, span: 1 })
  /** 网格的可用宽度（已减去滚动条），表头和全天行按这个宽度排，列宽才能对上 */
  const [colsW, setColsW] = useState(0)

  /**
   * 网格滚动 → 日期行、全天行、左边的小时标签同步挪动。
   * 直接改 CSS 变量，不 setState，滚动过程中不重建整棵树。
   */
  const syncScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const sx = `${-el.scrollLeft}px`
    const sy = `${-el.scrollTop}px`
    headClipRef.current?.style.setProperty('--sx', sx)
    adClipRef.current?.style.setProperty('--sx', sx)
    hourClipRef.current?.style.setProperty('--sy', sy)
  }

  // 每 30 秒重渲染一次：「现在」那条线和「还有几天」跟着走
  useTick(30_000)
  const weather = useWeather(set.weatherCity != null && cfg.showWeather)

  const holidayIdx = useMemo(() => {
    const m = new Map<string, { name: string; type: 'holiday' | 'workday' }>()
    for (const h of app.boot.holidays ?? []) m.set(h.date, { name: h.name, type: h.type })
    return m
  }, [app.boot.holidays])

  const weatherIdx = useMemo(() => {
    const m = new Map<string, string>()
    for (const d of weather?.days ?? []) m.set(d.date, d.icon)
    return m
  }, [weather])

  const eventsFor = (date: Date): Occ[] => {
    const out: Occ[] = []
    for (const ev of db.events) {
      // 待办不再落成日程事件（store 迁移已清掉老数据），这里再兜一层，免得旧库冒出孤儿块
      if (ev.source === 'todo') continue
      if (!occursOn(ev, date)) continue
      const key = ymd(date)
      out.push({ ev, date: key, done: ev.done || ev.exceptions.includes(key) })
    }
    return out.sort((a, b) => {
      if (!a.ev.time && b.ev.time) return -1
      if (a.ev.time && !b.ev.time) return 1
      return toMin(a.ev.time) - toMin(b.ev.time)
    })
  }

  /** 清单颜色：DDL 线、甘特条都用它，跟待办那边的清单色一致 */
  const listColor = useMemo(() => {
    const m = new Map<string, string>()
    for (const l of db.lists) m.set(l.id, l.color)
    return m
  }, [db.lists])

  /** 截止点：午休前 → 午休开始，下班前 → 下班时间，跟待办挂件同一口径 */
  const dueMin = (t: TodoItem) => toMin(t.dueSlot === 'lunch' ? set.lunchStart : set.workEnd)

  /** 某一天的待办 DDL：未完成 + 当天到期，按钟点排 */
  const ddlsOn = (date: Date): Ddl[] => {
    const key = ymd(date)
    const out: Ddl[] = []
    for (const t of db.todos) {
      if (t.done || t.targetDate !== key) continue
      const due = parseYmd(t.targetDate)
      // 开始日没填就按创建日算（跟甘特同口径），按天比较，不跟钟点跑
      const start = t.startDate ? parseYmd(t.startDate) : startOfDay(new Date(t.createdAt))
      const state: DdlState = today < start ? 'upcoming' : today > due ? 'overdue' : 'active'
      out.push({
        todo: t,
        date: key,
        min: dueMin(t),
        color: state === 'overdue' ? DDL_OVERDUE : listColor.get(t.listId) ?? 'var(--accent)',
        state
      })
    }
    return out.sort((a, b) => a.min - b.min)
  }

  /** 甘特行 / 未排期区的顺序：跟待办挂件同一套（置顶优先，其余按 order） */
  const byTodoOrder = (a: TodoItem, b: TodoItem) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return a.order - b.order
  }

  /** 甘特的区间：有开始日用它，没填就按创建日推；反了就按截止日收口 */
  const ganttSpan = (t: { startDate: string | null; targetDate: string | null; createdAt: number }) => {
    const end = parseYmd(t.targetDate ?? ymd(today))
    const raw = t.startDate ? parseYmd(t.startDate) : startOfDay(new Date(t.createdAt))
    return { start: raw > end ? end : raw, end }
  }

  /** 子项的区间：跟父项同一套口径，只是数据来自 SubTask */
  const subSpan = (s: SubTask) => ganttSpan(s)

  /**
   * 某一天的「当天清单」：日程和待办截止合成一条时间线——
   * 全天日程排最前，其余按钟点，同一钟点日程在前。列表视图和右下角详情都用它。
   */
  type DayRow = { kind: 'ev'; at: number; o: Occ } | { kind: 'ddl'; at: number; dl: Ddl }
  const dayRows = (date: Date): DayRow[] => {
    const rows: DayRow[] = [
      ...eventsFor(date).map((o) => ({ kind: 'ev' as const, at: o.ev.time ? toMin(o.ev.time) : -1, o })),
      ...ddlsOn(date).map((dl) => ({ kind: 'ddl' as const, at: dl.min, dl }))
    ]
    return rows.sort((a, b) => a.at - b.at)
  }

  const monthCells = useMemo(
    () => monthGrid(cursor.getFullYear(), cursor.getMonth(), set.weekStart as 0 | 1),
    [cursor, set.weekStart]
  )
  const selectedRowData = dayRows(selected)
  const selectedEvents = useMemo(() => eventsFor(selected), [db.events, selected])
  const selectedDdls = ddlsOn(selected)
  const unplanned = db.todos.filter((t) => !t.done && !t.targetDate).slice(0, 8)

  // 切视图 / 换日期时把时间轴滚到「现在」附近；平时不动，不跟时间跑
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const { from, span } = rangeRef.current
    const now = new Date()
    const nowMin = now.getHours() * 60 + now.getMinutes()
    const days = view === 'day' ? [startOfDay(cursor)] : weekDays(cursor, set.weekStart as 0 | 1)
    const hasToday = days.some((d) => sameDay(d, today))
    const anchor = hasToday && nowMin > from && nowMin < from + span ? nowMin : from + 60
    const totalH = (span / 60) * HOUR_PX
    el.scrollTop = Math.max(0, ((anchor - from) / span) * totalH - el.clientHeight * 0.32)
    syncScroll()
  }, [view, cursor, set.weekStart])

  /** 网格宽度变化（窗口缩放 / 切换视图）时量一次，表头宽度跟着走 */
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const measure = () => setColsW(el.clientWidth)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [view])

  /* ------------------------------ 操作 ------------------------------ */

  const go = (delta: number) => {
    if (view === 'month') setCursor(new Date(cursor.getFullYear(), cursor.getMonth() + delta, 1))
    else if (view === 'week') setCursor(addDays(cursor, 7 * delta))
    else if (view === 'gantt') setGanttFrom(addDays(ganttFrom, 14 * delta))
    else setCursor(addDays(cursor, delta))
  }

  const titleText = () => {
    if (view === 'month') return `${cursor.getFullYear()}年${cursor.getMonth() + 1}月`
    if (view === 'week') {
      const d = weekDays(cursor, set.weekStart as 0 | 1)
      return `${d[0].getMonth() + 1}/${d[0].getDate()} – ${d[6].getMonth() + 1}/${d[6].getDate()}`
    }
    if (view === 'gantt') {
      const to = addDays(ganttFrom, GANTT_DAYS - 1)
      return `${ganttFrom.getMonth() + 1}/${ganttFrom.getDate()} – ${to.getMonth() + 1}/${to.getDate()}`
    }
    if (view === 'day') return fmtDateCN(cursor)
    return '接下来'
  }

  const dropOnDay = async (date: Date, e: React.DragEvent) => {
    const evId = e.dataTransfer.getData('application/x-ystrip-event')
    const todoId = e.dataTransfer.getData('application/x-ystrip-todo')
    const key = ymd(date)
    if (evId) {
      const ev = db.events.find((x) => x.id === evId)
      if (ev && ev.source !== 'lark' && ev.date !== key) {
        await call('event:update', evId, { date: key, endDate: null })
      }
      return
    }
    // 待办拖到日历 = 改它的截止日。DDL 线是由待办派生的，不再另建一条日程事件
    if (todoId) {
      const todo = db.todos.find((t) => t.id === todoId)
      if (!todo) return
      await call('todo:update', todoId, {
        targetDate: key,
        dueSlot: todo.dueSlot ?? 'end',
        // 开始日晚于新截止日时一起收口，别让甘特那条画反
        ...(todo.startDate && todo.startDate > key ? { startDate: key } : {})
      })
    }
  }

  const addEvent = async () => {
    const title = draftTitle.trim()
    if (!title) { setAdding(false); return }
    await call('event:create', { title, date: ymd(selected), time: null })
    setDraftTitle('')
    setAdding(false)
  }

  const openMenu = (ev: CalEvent, date: string) => (e: React.MouseEvent) =>
    setMenu({ ev, date, rect: (e.currentTarget as HTMLElement).getBoundingClientRect() })

  /** 点日历来上的待办（时间轴的尖角 / 详情行 / 列表行）：打开同一个编辑气泡 */
  const openTodoEdit = (id: string) => (e: React.MouseEvent) => {
    e.stopPropagation()
    setTodoEdit({ id, rect: (e.currentTarget as HTMLElement).getBoundingClientRect() })
  }

  /* ------------------------------ 月视图 ------------------------------ */

  const renderMonth = () => (
    <div className="cal-month">
      <div className="cal-weekdays">
        {Array.from({ length: 7 }, (_, i) => {
          const wd = (i + set.weekStart) % 7
          return (
            <div key={i} className={wd === 0 || wd === 6 ? 'weekend' : ''}>{WEEK_CN[wd]}</div>
          )
        })}
      </div>
      <div className="cal-grid">
        {monthCells.map((d) => {
          const key = ymd(d)
          const evs = eventsFor(d)
          const ddls = ddlsOn(d)
          const sub = calendarSubText(d)
          const hol = holidayIdx.get(key)
          const wx = weatherIdx.get(key)
          const isToday = sameDay(d, today)
          const off = hol?.type === 'workday' ? false : d.getDay() === 0 || d.getDay() === 6
          const label = hol ? (hol.type === 'workday' ? '班' : hol.name.slice(0, 3)) : sub.text
          return (
            <div
              key={key}
              className={[
                'cal-cell',
                d.getMonth() !== cursor.getMonth() ? 'other' : '',
                isToday ? 'today' : '',
                sameDay(d, selected) ? 'selected' : '',
                off ? 'off' : ''
              ].filter(Boolean).join(' ')}
              onClick={() => setSelected(startOfDay(d))}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); void dropOnDay(d, e) }}
            >
              <div className="num">{d.getDate()}</div>
              {label && (
                <div className={`sub ${hol ? (hol.type === 'workday' ? 'work' : 'holiday') : sub.kind}`}>
                  {label}
                </div>
              )}
              <div className="dots">
                {evs.slice(0, 3).map((o, i) => (
                  <i key={o.ev.id + i} style={{ background: o.ev.color }} />
                ))}
              </div>
              {/* 待办截止：格子底部一条细线，跟日程的小圆点区分开 */}
              {ddls.length > 0 && (
                <div className="ddlm">
                  {ddls.slice(0, 3).map((dl) => (
                    <i
                      key={dl.todo.id}
                      className={dl.state}
                      style={{ background: dl.color }}
                      title={`${DDL_LABEL[dl.state]} · ${hmLabel(dl.min)} ${dl.todo.text}`}
                    />
                  ))}
                </div>
              )}
              {wx && <span className="wx">{wx}</span>}
            </div>
          )
        })}
      </div>

      <div className="cal-detail">
        <div className="detail-head">
          <span>
            {selected.getMonth() + 1}月{selected.getDate()}日 · {selectedEvents.length} 个日程
            {selectedDdls.length > 0 ? ` · ${selectedDdls.length} 个截止` : ''}
          </span>
          <div style={{ display: 'flex', gap: 2 }}>
            <button
              className={`icon-btn sm ${showUnplanned ? 'on' : ''}`}
              title="待安排的待办"
              onClick={() => setShowUnplanned((v) => !v)}
            >☰</button>
            <button
              className={`icon-btn sm ${adding ? 'on' : ''}`}
              title="添加日程"
              onClick={() => setAdding((v) => !v)}
            >＋</button>
          </div>
        </div>

        {showUnplanned && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, paddingBottom: 3 }}>
            {unplanned.length === 0 && (
              <span style={{ fontSize: 10, color: 'var(--muted)' }}>没有待安排的待办</span>
            )}
            {unplanned.map((t) => (
              <span
                key={t.id}
                className="chip plain"
                draggable
                style={{ cursor: 'grab' }}
                title="拖到日历上安排日期"
                onDragStart={(e) => {
                  e.dataTransfer.setData('application/x-ystrip-todo', t.id)
                  e.dataTransfer.effectAllowed = 'copy'
                }}
              >{t.text}</span>
            ))}
          </div>
        )}

        {adding && (
          <div style={{ display: 'flex', gap: 4, paddingBottom: 3 }}>
            <input
              autoFocus
              className="field"
              style={{ height: 24 }}
              placeholder="日程名称"
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void addEvent()
                if (e.key === 'Escape') { setAdding(false); setDraftTitle('') }
              }}
            />
            <button className="icon-btn sm" onClick={() => void addEvent()}>↵</button>
          </div>
        )}

        <div className="cal-agenda" style={{ gap: 2 }}>
          {selectedRowData.length === 0 && (
            <div className="empty" style={{ padding: 20 }}>这一天还没有安排</div>
          )}
          {selectedRowData.map((r) =>
            r.kind === 'ev' ? (
              <div key={'ev' + r.o.ev.id + r.at} className="ev-row" onClick={openMenu(r.o.ev, r.o.date)}>
                <i className="bar" style={{ background: r.o.ev.color }} />
                <span className="t">{r.o.ev.time ?? '全天'}</span>
                <span className={`n ${r.o.done ? 'done' : ''}`}>{r.o.ev.title}</span>
                {r.o.done && <span className="chip ghost">已完成</span>}
              </div>
            ) : (
              <div
                key={'ddl' + r.dl.todo.id}
                className={`ev-row ddl ${r.dl.state}`}
                title="待办截止（点击编辑）"
                onClick={openTodoEdit(r.dl.todo.id)}
              >
                <i className="bar dashed" style={{ ['--ddl' as string]: r.dl.color } as React.CSSProperties} />
                <span className="t">{hmLabel(r.dl.min)}</span>
                <span className="n">{r.dl.todo.text}</span>
                <span className={`chip ${r.dl.state === 'overdue' ? 'warn' : 'ghost'}`}>{DDL_LABEL[r.dl.state]}</span>
              </div>
            )
          )}
        </div>
      </div>
    </div>
  )

  /* --------------------------- 周 / 日 时间轴 --------------------------- */

  const renderTimeGrid = (days: Date[], mode: 'week' | 'day') => {
    const workS = toMin(set.workStart)
    const workE = toMin(set.workEnd)
    const lunchS = toMin(set.lunchStart)
    const lunchE = toMin(set.lunchEnd)
    const perDay = days.map((d) => eventsFor(d))
    const timed = perDay.flat().filter((o) => o.ev.time)
    const mins = timed.map((o) => toMin(o.ev.time))
    const maxs = timed.map((o) => toMin(o.ev.time) + Math.max(15, o.ev.durationMin || 60))

    let from = Math.min(workS - 60, ...(mins.length ? mins : [workS - 60]))
    let to = Math.max(workE + 60, ...(maxs.length ? maxs : [workE + 60]))
    from = Math.max(0, Math.floor(from / 60) * 60)
    to = Math.min(1440, Math.ceil(to / 60) * 60)
    if (to - from < 120) to = Math.min(1440, from + 120)

    const span = to - from
    rangeRef.current = { from, span }
    const pct = (m: number) => ((m - from) / span) * 100
    const bodyH = (span / 60) * HOUR_PX
    const hours: number[] = []
    for (let h = from; h <= to; h += 60) hours.push(h)

    const now = new Date()
    const nowMin = now.getHours() * 60 + now.getMinutes()
    // 周视图的列有最小宽度（66px × 7），窄窗口下网格要横向滚动；
    // 表头 / 全天行必须跟网格**同一个宽度、同一个 scrollLeft**，否则日期和列错位
    const colsMin = mode === 'week' ? 462 : 0
    const contentW = colsW > 0 ? Math.max(colsW, colsMin) : undefined

    return (
      <div className={`tg tg-${mode}`}>
        <div className="tg-row tg-row-head">
          <div className="tg-gutter" />
          <div className="tg-xclip" ref={headClipRef}>
            <div className="tg-head" style={{ width: contentW }}>
              {days.map((d) => (
                <div key={ymd(d)} className={`tg-dh ${sameDay(d, today) ? 'today' : ''}`}>
                  <span className="w">{WEEK_CN[d.getDay()]}</span>
                  <b>{d.getDate()}</b>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="tg-row tg-row-ad">
          <div className="tg-gutter tg-gutter-ad"><span>全天</span></div>
          <div className="tg-xclip" ref={adClipRef}>
            <div className="tg-allday" style={{ width: contentW }}>
              {perDay.map((evs, i) => (
                <div className="tg-ad" key={ymd(days[i])}>
                  {evs.filter((o) => !o.ev.time).map((o) => (
                    <div
                      key={o.ev.id}
                      className="tg-ad-chip"
                      style={{ borderLeftColor: o.ev.color }}
                      title={`${o.ev.source === 'lark' ? '飞书 · ' : ''}${o.ev.title}`}
                      onClick={openMenu(o.ev, o.date)}
                    >{o.ev.title}</div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="tg-row tg-row-main">
          <div className="tg-gutter tg-gutter-h" ref={hourClipRef}>
            <div className="tg-hours" style={{ height: bodyH }}>
              {hours.map((h) => (
                <div key={h} className="tg-hour" style={{ top: `${pct(h)}%` }}>{hmLabel(h)}</div>
              ))}
            </div>
          </div>
          <div className="tg-scroll" ref={scrollRef} onScroll={syncScroll}>
            <div className="tg-cols" style={{ height: bodyH, ['--hour' as string]: `${HOUR_PX}px` } as React.CSSProperties}>
              {days.map((d, i) => {
                const isToday = sameDay(d, today)
                const ddls = ddlsOn(d)
                return (
                  <div
                    key={ymd(d)}
                    className={`tg-col ${isToday ? 'today' : ''}`}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => { e.preventDefault(); void dropOnDay(d, e) }}
                  >
                    {workE > workS && (
                      <div className="tg-band work" style={{ top: `${pct(workS)}%`, height: `${pct(workE) - pct(workS)}%` }} />
                    )}
                    {lunchE > lunchS && (
                      <div className="tg-band lunch" style={{ top: `${pct(lunchS)}%`, height: `${pct(lunchE) - pct(lunchS)}%` }} />
                    )}
                    {/* 待办截止：1px 细线 + 左边缘尖角；整列上下 14px 都是热区（悬停/点击都好按），
                        线在日程块下面不占日程位置，标签悬停时浮出来并盖住邻居（列太窄） */}
                    {ddls.map((dl) => (
                      <div
                        key={'ddl' + dl.todo.id}
                        className={[
                          'tg-ddl',
                          dl.state,
                          mode === 'day' ? 'wide' : ''
                        ].join(' ')}
                        style={{ top: `${pct(Math.min(dl.min, to))}%`, ['--ddl' as string]: dl.color } as React.CSSProperties}
                        onClick={openTodoEdit(dl.todo.id)}
                        title={`${DDL_LABEL[dl.state]} · 截止 ${hmLabel(dl.min)} · ${dl.todo.text}`}
                      >
                        <i className="ddl-line" />
                        <i className="ddl-tick" />
                        <span className="ddl-name">
                          <b>{hmLabel(dl.min)}</b> {dl.todo.text}
                        </span>
                        <i className="ddl-hit" />
                      </div>
                    ))}
                    {isToday && nowMin >= from && nowMin <= to && (
                      <div className="tg-now" style={{ top: `${pct(nowMin)}%` }} />
                    )}
                    {layoutDay(perDay[i]).map((s) => (
                      <div
                        key={s.o.ev.id + s.start}
                        className={`tg-ev ${s.end - s.start < 45 ? 'tiny' : ''}`}
                        style={{
                          top: `${pct(s.start)}%`,
                          height: `${Math.max(2.6, pct(s.end) - pct(s.start))}%`,
                          left: `${s.left}%`,
                          width: `calc(${s.width}% - 2px)`,
                          borderLeftColor: s.o.ev.color,
                          opacity: s.o.done ? 0.55 : 1
                        }}
                        title={`${s.o.ev.source === 'lark' ? '飞书 · ' : ''}${hmLabel(s.start)} ${s.o.ev.title}`}
                        draggable={s.o.ev.source !== 'lark'}
                        onDragStart={(e) => {
                          if (s.o.ev.source === 'lark') return
                          setDragEv(s.o.ev.id)
                          e.dataTransfer.setData('application/x-ystrip-event', s.o.ev.id)
                        }}
                        onDragEnd={() => setDragEv(null)}
                        onClick={openMenu(s.o.ev, s.o.date)}
                      >
                        <div className="tg-ev-t">{s.o.ev.title}</div>
                        <div className="tg-ev-h">{hmLabel(s.start)}–{hmLabel(s.end)}</div>
                      </div>
                    ))}
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      </div>
    )
  }

  /* ------------------------------ 列表视图 ------------------------------ */

  const renderAgenda = () => {
    const groups: { date: string; rows: DayRow[] }[] = []
    for (let i = 0; i < 30; i++) {
      const d = addDays(today, i)
      const rows = dayRows(d)
      if (rows.length) groups.push({ date: ymd(d), rows })
    }
    return (
      <div className="cal-agenda">
        {groups.length === 0 && <div className="empty">未来 30 天没有日程和截止</div>}
        {groups.map((g) => {
          const d = parseYmd(g.date)
          const diff = diffDays(today, d)
          return (
            <div className="agenda-group" key={g.date}>
              <div className="agenda-date">
                <b>{d.getMonth() + 1}月{d.getDate()}日</b> 周{WEEK_CN[d.getDay()]}
                {diff === 0 ? ' · 今天' : diff === 1 ? ' · 明天' : ` · ${diff} 天后`}
              </div>
              {/* 日程和待办截止按钟点交错排，全天在最前；DDL 行右边带状态 chip */}
              {g.rows.map((r) =>
                r.kind === 'ev' ? (
                  <div key={'ev' + r.o.ev.id + r.at} className="ev-row" onClick={openMenu(r.o.ev, r.o.date)}>
                    <i className="bar" style={{ background: r.o.ev.color }} />
                    <span className="t">{r.o.ev.time ?? '全天'}</span>
                    <span className={`n ${r.o.done ? 'done' : ''}`}>{r.o.ev.title}</span>
                  </div>
                ) : (
                  <div
                    key={'ddl' + r.dl.todo.id}
                    className={`ev-row ddl ${r.dl.state}`}
                    title="待办截止（点击编辑）"
                    onClick={openTodoEdit(r.dl.todo.id)}
                  >
                    <i className="bar dashed" style={{ ['--ddl' as string]: r.dl.color } as React.CSSProperties} />
                    <span className="t">{hmLabel(r.dl.min)}</span>
                    <span className="n">{r.dl.todo.text}</span>
                    <span className={`chip ${r.dl.state === 'overdue' ? 'warn' : 'ghost'}`}>{DDL_LABEL[r.dl.state]}</span>
                  </div>
                )
              )}
            </div>
          )
        })}
      </div>
    )
  }

  /* ------------------------------ 甘特视图 ------------------------------ */

  /**
   * 拖动甘特条：像素差换算成天，松手才写库，拖的过程中只改样式。
   * 父项和子项共用这一套：target 决定最后写回 todo:update 还是 todo:sub:update。
   */
  type DragTarget =
    | { kind: 'todo'; t: TodoItem }
    | { kind: 'sub'; t: TodoItem; s: SubTask }
  /** 拖动的唯一 key：父项用 id，子项加前缀，免得和父项撞车 */
  const dragKey = (tg: DragTarget) => (tg.kind === 'todo' ? tg.t.id : `sub:${tg.s.id}`)

  const ganttDragRef = useRef<{
    key: string
    target: DragTarget
    mode: GanttMode
    x0: number
    start: Date
    end: Date
  } | null>(null)
  const ganttDeltaRef = useRef(0)
  const [ganttDrag, setGanttDrag] = useState<{ key: string; mode: GanttMode; days: number } | null>(null)
  const ganttScrollRef = useRef<HTMLDivElement>(null)
  /** 点开的那一条：只存 id，内容每次渲染现查，改完立刻反映。甘特条和日历上的 DDL 共用 */
  const [todoEdit, setTodoEdit] = useState<{ id: string; rect: DOMRect } | null>(null)
  /** 点开的子项条：父项 id + 子项 id */
  const [subEdit, setSubEdit] = useState<{ todoId: string; subId: string; rect: DOMRect } | null>(null)
  const [showUnscheduled, setShowUnscheduled] = useState(false)
  /** 本周完成 / 更早完成 两块都能折叠：本周完成默认展开（原来看得见的不能变没），更早完成默认收起 */
  const [ganttDoneWeekOpen, setGanttDoneWeekOpen] = useState(true)
  const [ganttArchOpen, setGanttArchOpen] = useState(false)

  /**
   * 子项在甘特里的展开态：这一面单独记（跟待办挂件互不影响），默认收起。
   * 读写走 useSubsOpen：本地先乐观更新，避免连点两下被异步写库吃掉一次。
   */
  const subsUi = useSubsOpen(db.ui)
  const ganttSubOpen = (id: string) => subsUi.isOpen(id, 'gantt', false)
  const toggleGanttSubs = (id: string) => {
    subsUi.toggle(id, 'gantt', false)
  }


  /** 甘特窗口的左端：不跟 cursor 绑死，能拖回到今天以前 */
  const [ganttFrom, setGanttFrom] = useState<Date>(() => weekDays(today, set.weekStart as 0 | 1)[0])
  /** 缩放档位（px / 天），默认 20 */
  const [ganttZoom, setGanttZoom] = useState(3)
  const ganttW = GANTT_ZOOMS[ganttZoom]
  /** 左键选中的那一条 */
  const [ganttSel, setGanttSel] = useState<string | null>(null)
  /** 缩放 / 定位后要重新对齐滚动位置：先记下来，渲染完再算 */
  const ganttPending = useRef<
    { kind: 'zoom'; day: number; px: number } | { kind: 'locate'; start: Date } | null
  >(null)

  /** 左键单击一条：选中它，并把视图滑到它的开始日（不在窗口里就把窗口挪过去） */
  const locateTodo = (id: string, start: Date) => {
    setGanttSel(id)
    const last = addDays(ganttFrom, GANTT_DAYS - 1)
    if (start < ganttFrom || start > last) {
      setGanttFrom(addDays(start, -3))
      ganttPending.current = { kind: 'locate', start }
    } else {
      const el = ganttScrollRef.current
      if (el) el.scrollLeft = Math.max(0, GANTT_GUTTER + diffDays(ganttFrom, start) * ganttW - el.clientWidth * 0.3)
    }
  }

  useLayoutEffect(() => {
    const p = ganttPending.current
    const el = ganttScrollRef.current
    if (!p || !el || view !== 'gantt') return
    ganttPending.current = null
    if (p.kind === 'zoom') el.scrollLeft = Math.max(0, GANTT_GUTTER + p.day * ganttW - p.px)
    else el.scrollLeft = Math.max(0, GANTT_GUTTER + diffDays(ganttFrom, p.start) * ganttW - el.clientWidth * 0.3)
  }, [ganttFrom, ganttZoom, ganttW, view])

  const startGanttDrag = (target: DragTarget, mode: GanttMode) => (e: React.PointerEvent) => {
    if (e.button === 2) return
    e.preventDefault()
    e.stopPropagation()
    const span = target.kind === 'todo' ? ganttSpan(target.t) : subSpan(target.s)
    const key = dragKey(target)
    ganttDragRef.current = { key, target, mode, x0: e.clientX, start: span.start, end: span.end }
    ganttDeltaRef.current = 0
    setGanttDrag({ key, mode, days: 0 })
  }

  useEffect(() => {
    if (!ganttDrag) return
    const move = (e: PointerEvent) => {
      const ref = ganttDragRef.current
      if (!ref) return
      const days = daysFromPx(e.clientX - ref.x0, ganttW)
      if (days === ganttDeltaRef.current) return
      ganttDeltaRef.current = days
      setGanttDrag({ key: ref.key, mode: ref.mode, days })
    }
    const up = () => {
      const ref = ganttDragRef.current
      const days = ganttDeltaRef.current
      ganttDragRef.current = null
      setGanttDrag(null)
      if (!ref) return
      const target = ref.target
      /** 父项和子项的写回只差一个 IPC，其余口径一模一样 */
      const write = (patch: { startDate: string | null; targetDate: string | null }) => {
        if (target.kind === 'todo') void call('todo:update', target.t.id, patch)
        else void call('todo:sub:update', target.t.id, target.s.id, patch)
      }
      if (days === 0) {
        // 没挪动 = 一次左键单击：选中 + 滑到它的开始日。编辑改走右键
        if (ref.mode === 'move') {
          locateTodo(target.kind === 'todo' ? target.t.id : `sub:${target.s.id}`, ref.start)
        }
        return
      }
      if (ref.mode === 'move') {
        // 整条平移：开始日和截止日一起挪（没填开始日的，这一拖就把推出来的起点坐实）
        write({
          startDate: ymd(addDays(ref.start, days)),
          targetDate: ymd(addDays(ref.end, days))
        })
      } else if (ref.mode === 'end') {
        const next = addDays(ref.end, days)
        write({
          startDate: target.kind === 'todo' ? target.t.startDate : target.s.startDate,
          targetDate: ymd(next < ref.start ? ref.start : next)
        })
      } else {
        const next = addDays(ref.start, days)
        write({
          startDate: ymd(next > ref.end ? ref.end : next),
          targetDate: target.kind === 'todo' ? target.t.targetDate : target.s.targetDate
        })
      }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ganttDrag, ganttW])

  /** Ctrl + 滚轮缩放时间轴：以光标下那一天为锚点，缩放后它还在原位 */
  useEffect(() => {
    if (view !== 'gantt') return
    const el = ganttScrollRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      // Ctrl = 缩放时间轴；Shift = 横向滚（不用去够底下那条滑条）
      if (!e.ctrlKey && e.shiftKey) {
        e.preventDefault()
        el.scrollLeft += e.deltaY || e.deltaX
        return
      }
      if (!e.ctrlKey) return
      e.preventDefault()
      const next = Math.max(0, Math.min(GANTT_ZOOMS.length - 1, ganttZoom + (e.deltaY < 0 ? 1 : -1)))
      if (next === ganttZoom) return
      const rect = el.getBoundingClientRect()
      const px = e.clientX - rect.left
      ganttPending.current = { kind: 'zoom', day: (el.scrollLeft + px - GANTT_GUTTER) / ganttW, px }
      setGanttZoom(next)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [view, ganttZoom, ganttW])

  /** 拖空白处左右平移窗口（整天的吸附，往回拖能看到今天以前的） */
  const ganttPanRef = useRef<{ x0: number; from: Date; last: number } | null>(null)
  const [ganttPanning, setGanttPanning] = useState(false)

  const startGanttPan = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    ganttPanRef.current = { x0: e.clientX, from: ganttFrom, last: 0 }
    setGanttPanning(true)
  }

  useEffect(() => {
    if (!ganttPanning) return
    const move = (e: PointerEvent) => {
      const ref = ganttPanRef.current
      if (!ref) return
      const dd = daysFromPx(e.clientX - ref.x0, ganttW)
      if (dd === ref.last) return
      ref.last = dd
      setGanttFrom(addDays(ref.from, -dd))
    }
    const up = () => {
      const ref = ganttPanRef.current
      ganttPanRef.current = null
      setGanttPanning(false)
      // 没拖动 = 点了下空白：取消选中
      if (ref && ref.last === 0) setGanttSel(null)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
  }, [ganttPanning, ganttW])

  /**
   * 行排序：拖左边那条待办名上下挪，松手按「拖完后看到的顺序」写 order，
   * 跟待办挂件是同一份顺序（置顶优先 + order），所以那边立刻同序。
   */
  const rowDragRef = useRef<{
    id: string
    ids: string[]
    rects: { top: number; bottom: number }[]
    dest: number
    /** 按下时的指针位置 / 起点日期：用来区分「点一下」和「拖一段」 */
    y0: number
    y: number
    start?: Date
  } | null>(null)
  const [rowDrag, setRowDrag] = useState<{ id: string; dest: number } | null>(null)

  const startRowDrag = (id: string, ids: string[], start?: Date) => (e: React.PointerEvent) => {
    e.preventDefault()
    e.stopPropagation()
    // 只量父项行：子项行夹在中间，把它们算进下标会让落点错位
    const rects = Array.from(ganttScrollRef.current?.querySelectorAll<HTMLElement>('.gantt-row[data-gid]') ?? [])
      .map((el) => {
        const r = el.getBoundingClientRect()
        return { top: r.top, bottom: r.bottom }
      })
    const dest = Math.max(0, ids.indexOf(id))
    rowDragRef.current = { id, ids, rects, dest, y0: e.clientY, y: e.clientY, start }
    setRowDrag({ id, dest })
  }

  useEffect(() => {
    if (!rowDrag) return
    const move = (e: PointerEvent) => {
      const ref = rowDragRef.current
      if (!ref) return
      ref.y = e.clientY
      // 落点 = 松手后它在列表里的目标下标：指针越过某行中线就算「插到它后面」
      let dest = ref.rects.length
      for (let i = 0; i < ref.rects.length; i++) {
        const r = ref.rects[i]
        if (e.clientY < (r.top + r.bottom) / 2) { dest = i; break }
        if (e.clientY <= r.bottom) { dest = i + 1; break }
      }
      if (dest === ref.dest) return
      ref.dest = dest
      setRowDrag({ id: ref.id, dest })
    }
    const up = () => {
      const ref = rowDragRef.current
      rowDragRef.current = null
      setRowDrag(null)
      if (!ref) return
      // 没怎么动 = 左键单击左侧名字：定位到它（跟点条一个效果）
      if (Math.abs(ref.y - ref.y0) < 4) {
        if (ref.start) locateTodo(ref.id, ref.start)
        return
      }
      const ids = [...ref.ids]
      const from = ids.indexOf(ref.id)
      if (from < 0) return
      const [moved] = ids.splice(from, 1)
      // 摘掉自己以后，落在它后面的目标下标要左移一位
      const to = from < ref.dest ? ref.dest - 1 : ref.dest
      ids.splice(Math.max(0, Math.min(ids.length, to)), 0, moved)
      if (ids.join() === ref.ids.join()) return
      void call('todo:reorder', null, ids)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
  }, [rowDrag])

  /**
   * 把条目拖到甘特的时间轴上：落点那一天的日期就是新的截止日。
   * 子项也能拖（payload 带 parentId:subId），落下去只改子项自己的日期。
   */
  const ganttDropAt = (from: Date) => (e: React.DragEvent) => {
    e.preventDefault()
    const subKey = e.dataTransfer.getData('application/x-ystrip-sub')
    const id = e.dataTransfer.getData('application/x-ystrip-todo')
    if (!subKey && !id) return
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const idx = Math.max(0, Math.min(GANTT_DAYS - 1, Math.floor((e.clientX - rect.left) / ganttW)))
    const day = ymd(addDays(from, idx))
    if (subKey) {
      const [pid, sid] = subKey.split(':')
      const sub = db.todos.find((x) => x.id === pid)?.subtasks?.find((s) => s.id === sid)
      if (!sub) return
      // 没开始日的，落下这一天就当起点；已经有区间的只挪截止日，别把区间压成一天
      void call('todo:sub:update', pid, sid, {
        targetDate: day,
        ...(sub.startDate ? {} : { startDate: day })
      })
      return
    }
    const t = db.todos.find((x) => x.id === id)
    void call('todo:update', id, { targetDate: day, dueSlot: t?.dueSlot ?? 'end' })
  }

  // 进甘特时把窗口对回本周、今天滚进视野；之后靠拖空白处 / ‹ › 自己走
  useEffect(() => {
    if (view !== 'gantt') return
    const start = weekDays(today, set.weekStart as 0 | 1)[0]
    setGanttFrom(start)
    const el = ganttScrollRef.current
    if (el) el.scrollLeft = Math.max(0, GANTT_GUTTER + diffDays(start, today) * ganttW - el.clientWidth * 0.35)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, today, set.weekStart])

  const renderGantt = () => {
    const from = ganttFrom
    const days = Array.from({ length: GANTT_DAYS }, (_, i) => addDays(from, i))
    const last = days[GANTT_DAYS - 1]
    const inWindow = (r: { start: Date; end: Date }) => r.end >= from && r.start <= last
    const trackW = GANTT_DAYS * ganttW
    const segs = ganttSegs(days, ganttW, set.weekStart as 0 | 1)
    const weekFrom = weekDays(today, set.weekStart as 0 | 1)[0]

    // 进行中：置顶优先 + order，跟待办挂件同一套顺序（拖左侧名字改的就是它）
    const active = db.todos
      .filter((t) => !t.done && t.targetDate)
      .map((t) => ({ t, ...ganttSpan(t) }))
      .filter(inWindow)
      .sort((a, b) => byTodoOrder(a.t, b.t))
    const rowIds = active.map((r) => r.t.id)
    // 未排期：没截止日，画不出条，但也要列出来（拖到右边日期格上就能落日期）
    const unscheduled = db.todos.filter((t) => !t.done && !t.targetDate).sort(byTodoOrder)

    /**
     * 已完成：本周留在图里（淡色），更早的折在底部，跟待办挂件的归档一个口径。
     * 一个组 = 父项 + 它做完的子项；父项自己没勾完、但有做完的子项时也进来（左侧标 ◔）。
     * 「更早完成」不过滤窗口——它们本来就画在窗口左边，列出来是为了点一下能定位过去
     */
    const doneAtOf = (t: TodoItem) => t.doneAt ?? t.createdAt
    const doneGroups = db.todos
      .filter((t) => t.done || (t.subtasks ?? []).some((s) => s.done))
      .map((t) => {
        const doneSubs = (t.subtasks ?? []).filter((s) => s.done)
        const times = [
          ...(t.done ? [doneAtOf(t)] : []),
          ...doneSubs.map((s) => s.doneAt ?? t.createdAt)
        ]
        return { t, doneSubs, at: Math.max(...times), span: t.targetDate ? ganttSpan(t) : null }
      })
    const doneWeek = doneGroups
      .filter((g) => g.at >= weekFrom.getTime() && (!g.span || inWindow(g.span)))
      .sort((a, b) => b.at - a.at)
    const doneOlder = doneGroups
      .filter((g) => g.at < weekFrom.getTime())
      .sort((a, b) => b.at - a.at)

    /** 一条甘特行：父项或子项。dim = 已完成、draggable = 参与上下排序、unsched = 未排期（不画条） */
    const ganttRow = (
      row:
        | { kind: 'todo'; t: TodoItem; start?: Date; end?: Date }
        | { kind: 'sub'; t: TodoItem; s: SubTask; start?: Date; end?: Date },
      opt: {
        index?: number
        dim?: boolean
        draggable?: boolean
        unsched?: boolean
        /** 父项自己没勾完、只有子项完成时，左侧标 ◔ */
        pending?: boolean
        /** 父项有子项时给个展开把手：open = 当前是否展开 */
        subs?: { open: boolean; count: number }
      } = {}
    ) => {
      const isSub = row.kind === 'sub'
      const t = row.t
      const sub = row.kind === 'sub' ? row.s : null
      const color = listColor.get(t.listId) ?? 'var(--accent)'
      const target: DragTarget = sub ? { kind: 'sub', t, s: sub } : { kind: 'todo', t }
      const key = dragKey(target)
      const drag = ganttDrag && ganttDrag.key === key ? ganttDrag : null
      const selected = !isSub && ganttSel === t.id
      const dropping = !!opt.draggable && rowDrag?.dest === opt.index && rowDrag?.id !== t.id
      const text = sub ? sub.text : t.text
      const rowKey = sub ? `sub-${sub.id}` : t.id + (opt.unsched ? '-u' : '')
      let left = 0
      let width = 0
      if (row.start && row.end) {
        left = diffDays(from, row.start) * ganttW
        width = (diffDays(row.start, row.end) + 1) * ganttW - 2
        if (drag) {
          if (drag.mode === 'move') left += drag.days * ganttW
          else if (drag.mode === 'end') width = Math.max(ganttW - 2, width + drag.days * ganttW)
          else {
            const dl = drag.days * ganttW
            left += dl
            width = Math.max(ganttW - 2, width - dl)
          }
        }
      }
      const openEdit = sub
        ? (e: React.MouseEvent) => setSubEdit({ todoId: t.id, subId: sub.id, rect: (e.currentTarget as HTMLElement).getBoundingClientRect() })
        : openTodoEdit(t.id)
      return (
        <div
          key={rowKey}
          data-gid={opt.draggable ? t.id : undefined}
          className={[
            'gantt-row',
            isSub ? 'is-sub' : '',
            opt.dim ? 'is-done' : '',
            opt.unsched ? 'is-unsched' : '',
            selected ? 'is-sel' : '',
            rowDrag?.id === t.id && !isSub ? 'dragging' : '',
            dropping ? 'drop-before' : ''
          ].filter(Boolean).join(' ')}
          draggable={!!opt.unsched}
          onDragStart={opt.unsched ? (e) => {
            // 子项用另一套 payload，落点只改子项自己的日期
            if (sub) {
              e.dataTransfer.setData('application/x-ystrip-sub', `${t.id}:${sub.id}`)
              e.dataTransfer.setData('text/plain', sub.text)
            } else {
              e.dataTransfer.setData('application/x-ystrip-todo', t.id)
              e.dataTransfer.setData('text/plain', t.text)
            }
            e.dataTransfer.effectAllowed = 'copy'
          } : undefined}
        >
          <div
            className={`gantt-label gantt-gutter ${opt.dim && !opt.pending ? 'done' : ''} ${isSub ? 'sub' : ''}`}
            style={{ width: GANTT_GUTTER }}
            title={opt.unsched
              ? `${text}\n未排期：拖到右边时间轴上落日期`
              : isSub
                ? `${text}\n左键定位，右键编辑；拖动整条平移`
                : `${text}\n左键定位，右键编辑；上下拖动改顺序`}
            onPointerDown={opt.draggable ? startRowDrag(t.id, rowIds, row.start) : undefined}
            onClick={opt.unsched ? openEdit : undefined}
            onContextMenu={opt.draggable || opt.unsched || isSub ? openEdit : undefined}
          >
            {opt.subs && opt.subs.count > 0 && (
              <button
                className="gantt-caret"
                title={opt.subs.open ? '收起子任务' : `展开 ${opt.subs.count} 条子任务`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  toggleGanttSubs(t.id)
                }}
              >{opt.subs.open ? '▾' : '▸'}</button>
            )}
            <i
              className={opt.unsched || isSub ? 'hollow' : opt.pending ? 'pending' : ''}
              style={opt.unsched || isSub ? undefined : { background: color }}
            />
            <span>{text}</span>
          </div>
          <div
            className="gantt-track"
            style={{ width: trackW }}
            onPointerDown={startGanttPan}
            onDragOver={(e) => e.preventDefault()}
            onDrop={ganttDropAt(from)}
          >
            {/* 整段都落在窗口左边的（多半是「更早完成」）不画条，只留名字，省得出现半截条 */}
            {row.start && row.end && row.end >= from && (
              <div
                className={[
                  'gantt-bar',
                  isSub ? 'sub' : '',
                  opt.dim ? 'done' : '',
                  drag ? 'dragging' : '',
                  width < 34 ? 'narrow' : ''
                ].filter(Boolean).join(' ')}
                style={{ left, width, ['--bar' as string]: color } as React.CSSProperties}
                title={`${mdLabel(row.start)} – ${mdLabel(row.end)}${opt.dim ? (opt.pending ? '（子项已完成，本条还没勾）' : '（已完成）') : ''}\n${isSub ? '子任务' : ''}左键定位，右键编辑；拖动整条平移，拖两端改单边`}
                onPointerDown={opt.dim ? undefined : startGanttDrag(target, 'move')}
                onContextMenu={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  openEdit(e)
                }}
              >
                <i className="gantt-handle start" onPointerDown={startGanttDrag(target, 'start')} />
                <span>{text}</span>
                <i className="gantt-handle end" onPointerDown={startGanttDrag(target, 'end')} />
              </div>
            )}
          </div>
        </div>
      )
    }

    /** 父项 + 它的子项（展开时才铺开）：active 用未完成的，done 用已完成的 */
    const parentRows = (
      t: TodoItem,
      span: { start: Date; end: Date } | null,
      subList: SubTask[],
      opt: Parameters<typeof ganttRow>[1] & { subDim?: boolean } = {}
    ) => {
      const open = ganttSubOpen(t.id)
      const head = ganttRow(
        { kind: 'todo', t, start: span?.start, end: span?.end },
        { ...opt, subs: { open, count: subList.length } }
      )
      if (!open || subList.length === 0) return [head]
      return [
        head,
        ...subList.map((s) => {
          const sp = s.targetDate ? subSpan(s) : null
          return ganttRow(
            { kind: 'sub', t, s, start: opt.unsched ? undefined : sp?.start, end: opt.unsched ? undefined : sp?.end },
            { dim: opt.subDim ?? opt.dim, unsched: opt.unsched }
          )
        })
      ]
    }

    /**
     * 分段抬头：整条是一条淡底的带子，左侧标题跟待办名一样钉在左边（left: 0 sticky），
     * 所以横向拖时间轴时它不会跟着跑掉。点一下展开 / 收起；没给 toggle 的就是纯标题。
     */
    const sectionHead = (label: string, count: number, open: boolean | null, toggle?: () => void, hint?: string) => (
      <div className={`gantt-sec ${toggle ? 'clickable' : ''}`} title={hint} onClick={toggle}>
        <div className="gantt-sec-cap gantt-gutter" style={{ width: GANTT_GUTTER }}>
          <b>{open === null ? '' : open ? '▾' : '▸'}</b>
          <span>{label}</span>
          <em>{count}</em>
        </div>
      </div>
    )

    return (
      <div className="gantt-wrap">
        <div className={`gantt ${ganttPanning ? 'panning' : ''}`} ref={ganttScrollRef}>
          <div className="gantt-inner" style={{ width: GANTT_GUTTER + trackW }}>
            <div className="gantt-hrow" onPointerDown={startGanttPan}>
              <div className="gantt-hcell gantt-gutter" style={{ width: GANTT_GUTTER }}>
                {from.getMonth() === last.getMonth()
                  ? `${from.getMonth() + 1} 月`
                  : `${from.getMonth() + 1} 月–${last.getMonth() + 1} 月`}
              </div>
              {segs.map((s) => (
                <div
                  key={s.key}
                  className={[
                    'gantt-hseg',
                    s.len > 1 ? 'hgroup' : 'hday',
                    s.len === 1 && sameDay(s.day, today) ? 'today' : '',
                    s.len === 1 && (s.day.getDay() === 0 || s.day.getDay() === 6) ? 'weekend' : ''
                  ].filter(Boolean).join(' ')}
                  style={{ width: s.len * ganttW }}
                  title={`拖一条待办到 ${mdLabel(s.day)} 就落在这一天`}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={ganttDropAt(from)}
                >
                  <b>{s.label}</b>
                  {s.sub && <span>{s.sub}</span>}
                </div>
              ))}
            </div>

            {active.length === 0 && doneGroups.length === 0 && unscheduled.length === 0 && (
              <div className="empty" style={{ padding: 24 }}>
                这 {GANTT_DAYS} 天里没有带截止日的待办
              </div>
            )}

            {active.flatMap((r, i) =>
              parentRows(r.t, { start: r.start, end: r.end }, (r.t.subtasks ?? []).filter((s) => !s.done), {
                index: i,
                draggable: true
              })
            )}

            {unscheduled.length > 0 && (
              <div className="gantt-grp">
                {sectionHead('未排期', unscheduled.length, showUnscheduled, () => setShowUnscheduled((v) => !v), '没定截止日的待办；拖到右边任意日期格上就落日期')}
                {showUnscheduled && unscheduled.flatMap((t) =>
                  parentRows(t, null, (t.subtasks ?? []).filter((s) => !s.done), { unsched: true })
                )}
              </div>
            )}

            {doneWeek.length > 0 && (
              <div className="gantt-grp">
                {sectionHead('本周完成', doneWeek.length, ganttDoneWeekOpen, () => setGanttDoneWeekOpen((v) => !v), '本周完成的条目，淡色只读；点一下收起')}
                {ganttDoneWeekOpen && doneWeek.flatMap((g) =>
                  parentRows(
                    g.t,
                    g.span,
                    g.doneSubs,
                    // 父项自己没勾完却出现在完成区的，用 ◔ 标一下，别跟真完成混
                    { dim: true, pending: !g.t.done, subDim: true }
                  )
                )}
              </div>
            )}

            {doneOlder.length > 0 && (
              <div className="gantt-grp">
                {sectionHead('更早完成', doneOlder.length, ganttArchOpen, () => setGanttArchOpen((v) => !v), '本周以前完成的，折在这里；点一下展开')}
                {ganttArchOpen && doneOlder.flatMap((g) =>
                  parentRows(g.t, g.span, g.doneSubs, { dim: true, pending: !g.t.done, subDim: true })
                )}
              </div>
            )}

            <div
              className="gantt-now"
              style={{ left: GANTT_GUTTER + diffDays(from, today) * ganttW + ganttW / 2 }}
            />
          </div>
        </div>
      </div>
    )
  }

  const listView = weekDays(cursor, set.weekStart as 0 | 1)

  return (
    <WidgetShell cfg={cfg}>
      <div className="cal-head">
        <div className="cal-title" style={{ fontSize: 12 }}>{titleText()}</div>
        <div className="cal-nav">
          <button className="icon-btn sm" title="上一个" onClick={() => go(-1)}>‹</button>
          <button
            className="icon-btn sm"
            title="今天"
            onClick={() => {
              setCursor(today)
              setSelected(today)
              // 甘特的窗口是自己的一份，也要对回本周
              if (view === 'gantt') {
                const start = weekDays(today, set.weekStart as 0 | 1)[0]
                setGanttFrom(start)
                const el = ganttScrollRef.current
                if (el) el.scrollLeft = Math.max(0, GANTT_GUTTER + diffDays(start, today) * ganttW - el.clientWidth * 0.35)
              }
            }}
          >今</button>
          <button className="icon-btn sm" title="下一个" onClick={() => go(1)}>›</button>
        </div>
        <div style={{ flex: '1 1 auto' }} />
        <div className="cal-views">
          {VIEWS.map((v) => (
            <button
              key={v.key}
              className={view === v.key ? 'on' : ''}
              onClick={() => { setView(v.key); void call('widget:update', cfg.id, { calendarView: v.key }) }}
            >{v.label}</button>
          ))}
        </div>
      </div>

      {view === 'month' && renderMonth()}
      {view === 'week' && renderTimeGrid(listView, 'week')}
      {view === 'day' && renderTimeGrid([startOfDay(cursor)], 'day')}
      {view === 'agenda' && renderAgenda()}
      {view === 'gantt' && renderGantt()}

      {menu && (
        <Popover anchor={menu.rect} onClose={() => setMenu(null)}>
          <div className="row" style={{ color: 'var(--muted)', fontSize: 11 }}>
            <span>{menu.ev.time ?? '全天'}</span>
            <span>{menu.ev.source === 'lark' ? '来自飞书（只读）' : menu.ev.source === 'todo' ? '来自待办' : '本地日程'}</span>
          </div>
          <div style={{ fontSize: 12, fontWeight: 600, wordBreak: 'break-word' }}>{menu.ev.title}</div>
          {menu.ev.note && (
            <div style={{ fontSize: 10.5, color: 'var(--muted)', whiteSpace: 'pre-wrap' }}>{menu.ev.note}</div>
          )}
          <div className="sep" />
          {menu.ev.source === 'lark' ? (
            <div className="menu-item" style={{ opacity: 0.6, cursor: 'default' }}>飞书日程在飞书里修改</div>
          ) : (
            <>
              <button
                className="menu-item"
                onClick={() => { void call('event:toggle', menu.ev.id, menu.date); setMenu(null) }}
              >✓ 标记完成</button>
              <button
                className="menu-item danger"
                onClick={() => { void call('event:delete', menu.ev.id); setMenu(null) }}
              >✕ 删除日程</button>
            </>
          )}
        </Popover>
      )}
      {/* 甘特里点开一条：标题 / 起止期限 / 时限 / 完成 / 删除，都在这里改 */}
      {todoEdit && (() => {
        const t = db.todos.find((x) => x.id === todoEdit.id)
        if (!t) return null
        const list = db.lists.find((l) => l.id === t.listId)
        // 子项进度：这里只读（展开 / 勾子项都在待办挂件里），但「标记完成」得跟着它置灰，
        // 否则子项没做完的人点一下会没反应
        const subTotal = t.subtasks?.length ?? 0
        const subDone = t.subtasks?.filter((s) => s.done).length ?? 0
        const subPending = subTotal - subDone
        const setStart = (v: string | null) => {
          // 开始日晚于截止日 → 截止日一起顺延，别把区间画反
          const target = t.targetDate && (!v || v <= t.targetDate) ? t.targetDate : v
          void call('todo:update', t.id, {
            startDate: v,
            ...(target !== t.targetDate ? { targetDate: target, dueSlot: t.dueSlot ?? 'end' } : {})
          })
        }
        const setEnd = (v: string | null) => {
          void call('todo:update', t.id, v
            ? { targetDate: v, dueSlot: t.dueSlot ?? 'end', ...(t.startDate && t.startDate > v ? { startDate: v } : {}) }
            : { targetDate: null, dueSlot: null, startDate: null })
        }
        return (
          <Popover anchor={todoEdit.rect} onClose={() => setTodoEdit(null)} width={252}>
            <div className="row" style={{ color: 'var(--muted)', fontSize: 11 }}>
              <span>{list?.name ?? '清单'}</span>
              <span>{t.done ? '已完成' : t.targetDate ? '有截止日' : '未排期'}</span>
            </div>
            <input
              className="field"
              defaultValue={t.text}
              placeholder="待办内容"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  const v = e.currentTarget.value.trim()
                  if (v && v !== t.text) void call('todo:update', t.id, { text: v })
                  setTodoEdit(null)
                }
                if (e.key === 'Escape') setTodoEdit(null)
              }}
              onBlur={(e) => {
                const v = e.currentTarget.value.trim()
                if (v && v !== t.text) void call('todo:update', t.id, { text: v })
              }}
            />
            <div className="row">
              <span>开始日</span>
              <input
                type="date"
                value={t.startDate ?? ''}
                onChange={(e) => setStart(e.target.value || null)}
              />
            </div>
            <div className="row">
              <span>截止日</span>
              <input
                type="date"
                value={t.targetDate ?? ''}
                onChange={(e) => setEnd(e.target.value || null)}
              />
            </div>
            <div className="row">
              <span>时限</span>
              <div style={{ display: 'flex', gap: 4 }}>
                {(['lunch', 'end'] as DueSlot[]).map((s) => (
                  <button
                    key={s}
                    className={`chip chip-btn ${t.dueSlot === s ? '' : 'plain'}`}
                    disabled={!t.targetDate}
                    title={t.targetDate ? undefined : '先选截止日'}
                    onClick={() => void call('todo:update', t.id, { dueSlot: s })}
                  >{s === 'lunch' ? '午休前' : '下班前'}</button>
                ))}
              </div>
            </div>
            <div className="sep" />
            {subTotal > 0 && (
              <div className="row">
                <span>子项</span>
                <span
                  style={{
                    fontSize: 11,
                    color: subPending ? 'var(--text-dim)' : 'var(--accent)',
                    fontVariantNumeric: 'tabular-nums'
                  }}
                >
                  {subDone}/{subTotal}
                  {subPending ? ` · 还有 ${subPending} 项` : ' · 全部完成'}
                </span>
              </div>
            )}
            <button
              className="menu-item"
              disabled={!t.done && subPending > 0}
              title={!t.done && subPending > 0 ? `还有 ${subPending} 项子任务没完成，去待办挂件里勾` : undefined}
              onClick={() => { void call('todo:toggle', t.id); setTodoEdit(null) }}
            >{t.done ? '↺ 标记未完成' : '✓ 标记完成'}</button>
            <button
              className="menu-item danger"
              onClick={() => { void call('todo:delete', t.id); setTodoEdit(null) }}
            >✕ 删除待办</button>
          </Popover>
        )
      })()}

      {/* 甘特里右键子项条：文字 / 起止 / 完成 / 删除。起止跟父项同一个入口语义 */}
      {subEdit && (() => {
        const parent = db.todos.find((x) => x.id === subEdit.todoId)
        const sub = parent?.subtasks?.find((s) => s.id === subEdit.subId)
        if (!parent || !sub) return null
        const pid = parent.id
        const sid = sub.id
        const patch = (v: { text?: string; startDate?: string | null; targetDate?: string | null }) =>
          void call('todo:sub:update', pid, sid, v)
        return (
          <Popover anchor={subEdit.rect} onClose={() => setSubEdit(null)} width={236}>
            <div className="row" style={{ color: 'var(--muted)', fontSize: 10.5 }}>
              <span>子任务</span>
              <span title={parent.text}>↳ {parent.text}</span>
            </div>
            <input
              className="field"
              defaultValue={sub.text}
              placeholder="子项内容"
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  const v = e.currentTarget.value.trim()
                  if (v && v !== sub.text) patch({ text: v })
                  setSubEdit(null)
                }
                if (e.key === 'Escape') setSubEdit(null)
              }}
              onBlur={(e) => {
                const v = e.currentTarget.value.trim()
                if (v && v !== sub.text) patch({ text: v })
              }}
            />
            <div className="row">
              <span>开始日</span>
              <input type="date" value={sub.startDate ?? ''} onChange={(e) => patch({ startDate: e.target.value || null })} />
            </div>
            <div className="row">
              <span>截止日</span>
              <input type="date" value={sub.targetDate ?? ''} onChange={(e) => patch({ targetDate: e.target.value || null })} />
            </div>
            <div className="sep" />
            <button
              className="menu-item"
              onClick={() => { void call('todo:sub:toggle', pid, sid); setSubEdit(null) }}
            >{sub.done ? '↺ 标记未完成' : '✓ 标记完成'}</button>
            <button
              className="menu-item danger"
              onClick={() => { void call('todo:sub:delete', pid, sid); setSubEdit(null) }}
            >✕ 删除子任务</button>
          </Popover>
        )
      })()}
    </WidgetShell>
  )
}

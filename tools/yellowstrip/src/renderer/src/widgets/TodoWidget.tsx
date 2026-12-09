import { useEffect, useMemo, useRef, useState } from 'react'
import type { TodoItem, WidgetConfig, RepeatFreq, DueSlot, SubTask } from '@shared/types'
import { call, useApp, useToday, useSubsOpen } from '../api'
import { diffDays, extractTags, makeWorkdayCheck, pad2, parseYmd, REPEAT_LABEL, startOfDay, workdaysBetween, ymd } from '@shared/util'
import { WidgetShell } from '../components/WidgetShell'
import { Popover } from '../components/Popover'
import { DatePick, dateShort, slotName } from '../components/DatePick'
import { ListPick } from '../components/ListPick'

type PickerState = { kind: 'date' | 'list'; anchor: DOMRect; todoId: string | null }

const toLocalInput = (ts: number | null) => {
  if (!ts) return ''
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** yyyy-MM-dd → M/D，chip 上的短标签 */
const mdOf = (v: string) => {
  const d = parseYmd(v)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

/**
 * 目标日倒数。口径跟设置里的「剩余天数按工作日算」走：
 *   - 自然日：还有 6 天
 *   - 工作日：还有 4 个工作日（跳过周末，调休表里有数据时也跳过法定假期 / 算上补班）
 */
function countdownOf(
  t: { targetDate: string | null },
  workdayMode: boolean,
  isWorkday: (d: Date) => boolean,
  today: Date
) {
  if (!t.targetDate) return null
  const now = today
  const target = parseYmd(t.targetDate)
  if (workdayMode) {
    const n = workdaysBetween(now, target, isWorkday)
    if (n === 0) return { text: '就是今天', past: false, soon: true }
    if (n > 0) return { text: `还有 ${n} 个工作日`, past: false, soon: n <= 3 }
    return { text: `已经 ${-n} 个工作日`, past: true, soon: false }
  }
  const days = diffDays(now, target)
  if (days === 0) return { text: '就是今天', past: false, soon: true }
  if (days > 0) return { text: `还有 ${days} 天`, past: false, soon: days <= 3 }
  return { text: `已经 ${-days} 天`, past: true, soon: false }
}

/** 子项状态的四档：没排期 / 未开始 / 进行中 / 已过期 / 已完成 */
type SubTone = 'idle' | 'active' | 'soon' | 'over' | 'done'

/**
 * 子项的状态 + 起止，都塞在行尾同一个槽位里（不再单开 chip）。
 * 口径跟父项完全一致：未开始报「哪天开始」，进行中报倒数，过期变红，完成显示 ✓ 完成日。
 */
function subStatusOf(
  s: SubTask,
  workdayMode: boolean,
  isWorkday: (d: Date) => boolean,
  today: Date
): { text: string; tone: SubTone } {
  if (s.done) return { text: s.doneAt ? md(s.doneAt) : '已完成', tone: 'done' }
  if (!s.targetDate) {
    // 还没排期：显示「＋ 日期」，让这个槽位始终可点（否则新加的子项没入口排期）
    return { text: '日期', tone: 'idle' }
  }
  const start = s.startDate ? parseYmd(s.startDate) : null
  if (start && today < start) return { text: `${mdOf(ymd(start))} 开始`, tone: 'idle' }
  const r = countdownOf(s, workdayMode, isWorkday, today)
  if (!r) return { text: '日期', tone: 'idle' }
  return { text: r.text, tone: r.past ? 'over' : r.soon ? 'soon' : 'active' }
}

/* ------------------------------ 已完成归档档位 ------------------------------ */

type ArchKey = 'month' | 'quarter' | 'older'

/**
 * 已完成页签里的一组：一个父项 + 它下面**已经做完**的子项。
 *
 * 结构和待办页签完全一样（父项行 + 缩进的子项区），只是子项只留勾掉的；
 * 没勾完的子项不出现在已完成里。父项自己勾了、或者有子项勾了，这一组才进来。
 * 排序按「这一组里最近一次完成的时间」，所以周报从头往下就是一条时间线。
 */
interface DoneGroup {
  todo: TodoItem
  /** 这一组里最近一次完成的时间（父项完成 or 某个子项完成） */
  at: number
  /** 只含已完成子项，按完成时间倒序 */
  subs: SubTask[]
}

interface ArchBucket {
  key: ArchKey
  label: string
  range: string
  items: DoneGroup[]
}

interface ArchData {
  /** 本周完成的：直接留在列表里，不进抽屉 */
  weekItems: DoneGroup[]
  /** 真正压在归档里的条数（档位有包含关系，不能把各档相加） */
  archivedCount: number
  /** 本周以前的，按 本月 / 本季度 / 更早 归档 */
  buckets: ArchBucket[]
}

const DAY = 86400000
const md = (ms: number) => {
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()}`
}
/** 子项完成时间的完整写法，放 tooltip 里（行上只放 M/D） */
const fullTime = (ms: number) => {
  const d = new Date(ms)
  return `${ymd(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/**
 * 把待办库收成「已完成分组」：父项 + 它做完的子项。
 * 一条 2/3 的父项会带着那两个做完的子项进来（父项自己还没勾也照样进）；
 * 一个子项都没做完、父项也没勾的，不进来。
 */
function doneGroups(all: TodoItem[]): DoneGroup[] {
  const out: DoneGroup[] = []
  for (const t of all) {
    const subs = (t.subtasks ?? []).filter((s) => s.done)
    if (!t.done && subs.length === 0) continue
    const times = [
      ...(t.done ? [t.doneAt ?? t.createdAt] : []),
      ...subs.map((s) => s.doneAt ?? t.createdAt)
    ]
    out.push({
      todo: t,
      at: Math.max(...times),
      subs: [...subs].sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0))
    })
  }
  return out
}

/**
 * 已完成分两半：
 *   - 本周（含今天）完成的 → 留在列表里，看得见
 *   - 本周以前的 → 折进抽屉，列表不再越滚越长
 *
 * 三个档位是**包含关系**：本月含本周，本季度含本月（做季度 OKR 时点一次就能看到整季），
 * 所以档位起点取「该周期起点」与「更短周期起点」的较早者，月初 / 季初也不会漏。
 */
function splitArchive(groups: DoneGroup[], weekStart: 0 | 1, today: Date): ArchData {
  const now = today
  const today0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const weekFrom = today0 - ((now.getDay() - weekStart + 7) % 7) * DAY
  const monthFrom = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
  const qIdx = Math.floor(now.getMonth() / 3)
  const quarterFrom = new Date(now.getFullYear(), qIdx * 3, 1).getTime()

  const monthStart = Math.min(monthFrom, weekFrom)
  const quarterStart = Math.min(quarterFrom, monthStart)

  const pick = (from: number, to = Number.MAX_SAFE_INTEGER) =>
    groups.filter((g) => g.at >= from && g.at < to).sort((a, b) => b.at - a.at)

  return {
    weekItems: pick(weekFrom),
    archivedCount: groups.filter((g) => g.at < weekFrom).length,
    buckets: [
      { key: 'month', label: '本月', range: `${now.getMonth() + 1} 月`, items: pick(monthStart) },
      { key: 'quarter', label: '本季度', range: `Q${qIdx + 1}`, items: pick(quarterStart) },
      { key: 'older', label: '更早', range: `Q${qIdx + 1} 之前`, items: pick(0, quarterStart) }
    ]
  }
}

/* ------------------------------ 子项：进度环 + 输入 ------------------------------ */

type RingState = 'partial' | 'ready' | 'done'

/**
 * 父项左侧的进度环，正好占原来勾选圈的位置（15px 不变，行首视觉重心不挪）。
 *
 * 它只干两件事：显示子项进度、当开合把手。**不再承担「点一下就算完成」**——
 * 完成只走展开区里那颗「标记完成」按钮，免得手一滑把整条任务收掉。
 */
function ProgressRing({
  done,
  total,
  state,
  open,
  onToggle
}: {
  done: number
  total: number
  state: RingState
  open: boolean
  onToggle: () => void
}) {
  const R = 6.6
  const C = 2 * Math.PI * R
  const p = total > 0 ? done / total : 0
  const stateText =
    state === 'done'
      ? '父任务已完成'
      : state === 'ready'
        ? '子项全部完成，待标记完成'
        : `还有 ${total - done} 项未完成`
  const label = `子项 ${done}/${total} · ${stateText}（点击${open ? '收起' : '展开'}）`
  return (
    <button className={`ring ${state} ${open ? 'open' : ''}`} title={label} onClick={onToggle}>
      <svg className="ring-svg" viewBox="0 0 16 16" aria-hidden>
        {state === 'done' ? (
          <circle className="ring-disc" cx="8" cy="8" r="7.4" />
        ) : (
          <>
            <circle className="ring-track" cx="8" cy="8" r={R} />
            <circle
              className="ring-bar"
              cx="8"
              cy="8"
              r={R}
              strokeDasharray={C}
              strokeDashoffset={C * (1 - p)}
            />
          </>
        )}
      </svg>
      <span className="ring-center">{state === 'partial' ? '' : '✓'}</span>
    </button>
  )
}

/**
 * 子项输入：回车连加（输入框留着，方便一口气敲一条清单），Esc / 空内容失焦收起。
 * 有内容时失焦也算保存——跟父项的行内编辑同一个脾气。
 */
function SubAdd({
  placeholder,
  onAdd,
  onClose
}: {
  placeholder: string
  onAdd: (text: string) => void
  onClose: () => void
}) {
  const [v, setV] = useState('')
  const closed = useRef(false)
  return (
    <input
      autoFocus
      className="field sub-input"
      placeholder={placeholder}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => {
        if (closed.current) return
        closed.current = true
        const t = v.trim()
        if (t) onAdd(t)
        onClose()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          const t = v.trim()
          if (!t) return
          onAdd(t)
          setV('')
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          closed.current = true
          onClose()
        }
      }}
    />
  )
}

/* ------------------------------ 行内编辑 ------------------------------ */

/**
 * 编辑一条已有待办的文字。
 * 自己管住「只收尾一次」：Enter / 失焦 / Esc 三者只会生效一个，
 * 不会出现按 Esc 取消反而被失焦又存回去的情况。
 */
function InlineEdit({
  initial,
  onSave,
  onCancel,
  className = 'field todo-edit',
  placeholder
}: {
  initial: string
  onSave: (v: string) => void
  onCancel: () => void
  className?: string
  placeholder?: string
}) {
  const [v, setV] = useState(initial)
  const done = useRef(false)
  const finish = (save: boolean) => {
    if (done.current) return
    done.current = true
    if (save) onSave(v)
    else onCancel()
  }
  return (
    <input
      autoFocus
      className={className}
      placeholder={placeholder}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onFocus={(e) => e.currentTarget.setSelectionRange(v.length, v.length)}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish(true) }
        if (e.key === 'Escape') { e.preventDefault(); finish(false) }
      }}
    />
  )
}

/**
 * 编辑面板里的文字类字段：输入时不写库，回车 / 失焦才存一次。
 * onSave 返回 false 表示这次输入无效（比如清成空标题），输入框退回原值。
 */
function PanelInput({
  value,
  onSave,
  placeholder
}: {
  value: string
  onSave: (v: string) => boolean
  placeholder?: string
}) {
  const [v, setV] = useState(value)
  const dirty = useRef(false)
  useEffect(() => {
    setV(value)
    dirty.current = false
  }, [value])
  const commit = () => {
    if (!dirty.current) return
    dirty.current = false
    if (!onSave(v)) setV(value)
  }
  return (
    <input
      className="field pop-edit"
      value={v}
      placeholder={placeholder}
      onChange={(e) => { setV(e.target.value); dirty.current = true }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); e.currentTarget.blur() }
        if (e.key === 'Escape') { setV(value); dirty.current = false; e.currentTarget.blur() }
      }}
    />
  )
}

export function TodoWidget({ cfg }: { cfg: WidgetConfig }) {
  const app = useApp()!
  const db = app.db
  const prefs = db.settings
  /** 真实日期（每天零点自动前进）：倒计时 / 本周归档都认它，别各取各的 new Date() */
  const today = useToday()
  const [tab, setTab] = useState<'todo' | 'done'>('todo')
  const [text, setText] = useState('')
  const [draftDate, setDraftDate] = useState<string | null>(null)
  const [draftStart, setDraftStart] = useState<string | null>(null)
  const [draftSlot, setDraftSlot] = useState<DueSlot | null>(null)
  const [draftList, setDraftList] = useState<string | null>(null)
  const [picker, setPicker] = useState<PickerState | null>(null)
  /** 底部那条一次性的提示：切清单、或者子项刚刚全部勾完 */
  const [hint, setHint] = useState<{ text: string; action?: { label: string; run: () => void } } | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  /** 归档行的文字编辑：和列表行的 editing 分开，归档桶里可能同时出现本周那一条 */
  const [archEditing, setArchEditing] = useState<string | null>(null)
  /** 正在改的那一个标签：{ 条目 id, 原标签 } */
  const [tagEdit, setTagEdit] = useState<{ id: string; tag: string } | null>(null)
  const [menu, setMenu] = useState<{ item: TodoItem; rect: DOMRect } | null>(null)
  /** 改完成日期：归档行的日期按钮、已完成条目的 ✓ 日期 chip 都开它 */
  const [donePick, setDonePick] = useState<{ id: string; rect: DOMRect } | null>(null)
  /** 改子项完成日期：已完成子项行尾那枚 M/D */
  const [subDonePick, setSubDonePick] = useState<{ parentId: string; subId: string; rect: DOMRect } | null>(null)
  /** 归档条目的完整编辑面板 */
  const [fullEdit, setFullEdit] = useState<{ id: string; rect: DOMRect } | null>(null)
  const [creatingList, setCreatingList] = useState(false)
  const [newList, setNewList] = useState('')
  const [archOpen, setArchOpen] = useState<ArchKey | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)
  const [overId, setOverId] = useState<string | null>(null)
  /** 子项展开态存在 db.ui.subsOpen 里（三个面分开记，见 shared/types 的 UIState） */
  /** 正在录子项的父项 id */
  const [addingSub, setAddingSub] = useState<string | null>(null)
  /** 正在改文字的子项 id */
  const [subEditing, setSubEditing] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const hintTimer = useRef<number | null>(null)

  const lists = useMemo(() => [...db.lists].sort((a, b) => a.order - b.order), [db.lists])

  /** 上午 / 下午对应的时间点，跟着设置里的午休 / 下班时间走 */
  const slotTimes = useMemo(
    () => ({ lunch: prefs.lunchStart || '13:00', end: prefs.workEnd || '19:00' }),
    [prefs.lunchStart, prefs.workEnd]
  )

  /** 当前清单下的全部待办（父项），子项挂在各自父项里 */
  const pool = useMemo(
    () => db.todos.filter((t) => !cfg.listId || t.listId === cfg.listId),
    [db.todos, cfg.listId]
  )
  /**
   * 已完成分组：父项 + 它做完的子项，组内子项按完成时间倒序。
   * 已完成页签和归档抽屉都喂这个，周报里能照着时间线直接抄。
   */
  const groups = useMemo(() => doneGroups(pool), [pool])
  const arch = useMemo(
    () => splitArchive(groups, prefs.weekStart as 0 | 1, today),
    [groups, prefs.weekStart, today]
  )
  const buckets = arch.buckets
  /** 已完成页签上的数字 = 本周列出来的组数（每条父项算一组，子项在它底下） */
  const doneCount = arch.weekItems.length
  const archTotal = arch.archivedCount

  /** 倒数口径：设置里开了「按工作日」就用工作日，否则自然日 */
  const workdayMode = prefs.countdownWorkdays === true
  const isWorkday = useMemo(() => makeWorkdayCheck(app.boot.holidays ?? []), [app.boot.holidays])

  /**
   * 列表行（两个页签共用同一套渲染，只是喂进去的子项不同）：
   *   - 待办页签 → 未完成的父项，子项全给（没勾的也要能勾）
   *   - 已完成页签 → 本周的完成分组，子项只给勾掉的；一行 = 一个父项
   */
  const rows = useMemo(() => {
    if (tab === 'todo') {
      const list = pool.filter((t) => !t.done).sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
        return a.order - b.order
      })
      return list.map((item) => ({
        item,
        at: item.createdAt,
        subs: item.subtasks ?? [],
        /** 已完成页签默认展开（那几行子项就是来看的东西），待办页签默认收起 */
        defaultOpen: false
      }))
    }
    return arch.weekItems
      .sort((a, b) => {
        if (a.todo.pinned !== b.todo.pinned) return a.todo.pinned ? -1 : 1
        return b.at - a.at
      })
      .map((g) => ({ item: g.todo, at: g.at, subs: g.subs, defaultOpen: true }))
  }, [pool, tab, arch])

  const activeList = lists.find((l) => l.id === cfg.listId) ?? null

  /** 录入目标清单：本次手动选的 → 插件绑定 → 上次用的 → 第一个 */
  const fallbackListId = useMemo(() => {
    const stored = prefs.lastListId && lists.some((l) => l.id === prefs.lastListId) ? prefs.lastListId : null
    return cfg.listId ?? stored ?? lists[0]?.id ?? null
  }, [cfg.listId, prefs.lastListId, lists])
  const targetListId = draftList ?? fallbackListId
  const targetList = lists.find((l) => l.id === targetListId) ?? null

  // 插件换了绑定的清单时，丢掉本次的临时选择
  useEffect(() => { setDraftList(null) }, [cfg.listId])

  useEffect(() => () => {
    if (hintTimer.current) window.clearTimeout(hintTimer.current)
  }, [])

  const flash = (text: string, action?: { label: string; run: () => void }) => {
    setHint({ text, action })
    if (hintTimer.current) window.clearTimeout(hintTimer.current)
    hintTimer.current = window.setTimeout(() => setHint(null), action ? 5200 : 3600)
  }

  /* ------------------------------ 子项 ------------------------------ */

  /**
   * 子项区开合：状态存在 db.ui.subsOpen 里（按面分开记），没记过就用该面的默认值。
   *   - 待办页签 默认收起
   *   - 已完成页签 默认展开（进来就是看做完的那几条）
   */
  /**
   * 子项区开合：状态存在 db.ui.subsOpen 里（按面分开记），没记过就用该面的默认值。
   *   - 待办页签 默认收起
   *   - 已完成页签 默认展开（进来就是看做完的那几条）
   * 实际读写走 useSubsOpen：它先本地乐观更新，避免连点两下被异步写库吃掉一次。
   */
  const subsUi = useSubsOpen(db.ui)
  const subOpenOf = (id: string, surface: 'todo' | 'done', defaultOpen: boolean) =>
    subsUi.isOpen(id, surface, defaultOpen)

  const toggleSubs = (id: string, surface: 'todo' | 'done', defaultOpen: boolean) => {
    subsUi.toggle(id, surface, defaultOpen)
  }

  const closeSubs = (id: string, surface: 'todo' | 'done') => {
    subsUi.setOpen(id, surface, false)
  }

  /** 子项全完成之后的「标记完成」：勾父项，顺手把当前这一面的子项区折起来 */
  const finishParent = async (id: string, surface: 'todo' | 'done' = 'todo') => {
    const r = await call<{ ok: boolean; pending: number }>('todo:toggle', id)
    if (r?.ok === false) {
      flash(`还有 ${r.pending} 项子任务没完成`)
      return
    }
    closeSubs(id, surface)
    setHint(null)
  }

  /**
   * 父项左侧圆圈的点击 = 开合。
   * 它不负责「点一下就算完成」：那件事只由展开区里的「✓ 标记完成」按钮干，
   * 圆环只是进度 + 抽屉把手（已完成状态下也一样，取消完成走 ⋯ 菜单）。
   */
  const onRing = (id: string, surface: 'todo' | 'done', defaultOpen: boolean) =>
    toggleSubs(id, surface, defaultOpen)

  const addSub = async (parentId: string, text: string) => {
    const r = await call<{ sub: SubTask; reopened: boolean } | null>('todo:sub:add', parentId, text)
    if (r?.reopened) flash('父任务原已完成，已退回待办')
  }

  const saveSubText = async (parentId: string, subId: string, raw: string) => {
    setSubEditing(null)
    const v = raw.trim()
    if (!v) return
    await call('todo:sub:update', parentId, subId, { text: v })
  }

  const delSub = async (parentId: string, subId: string) => {
    await call('todo:sub:delete', parentId, subId)
  }

  /**
   * 改子项的完成日期：只改「哪一天」，时分秒沿用原来的（跟父项改完成日期一个口径）。
   * 归档档位是按完成时间切的，所以这个日期改完，这条子项事件会跟着换档。
   */
  const setSubDoneDate = (parentId: string, subId: string, v: string) => {
    if (!v) return
    const sub = db.todos.find((t) => t.id === parentId)?.subtasks?.find((s) => s.id === subId)
    const base = sub?.doneAt ? new Date(sub.doneAt) : new Date()
    const d = parseYmd(v)
    d.setHours(base.getHours(), base.getMinutes(), base.getSeconds(), base.getMilliseconds())
    void call('todo:sub:update', parentId, subId, { doneAt: d.getTime() })
  }

  /** 子项的起止日：面板里改完立刻落库（跟父项「点哪儿改哪儿」一个脾气） */
  const setSubDate = (parentId: string, subId: string, patch: { startDate?: string | null; targetDate?: string | null }) => {
    void call('todo:sub:update', parentId, subId, patch)
  }

  const openSubPick = (parentId: string, subId: string) => (e: React.MouseEvent) => {
    e.stopPropagation()
    setSubDonePick({ parentId, subId, rect: (e.currentTarget as HTMLElement).getBoundingClientRect() })
  }

  const toggleSub = async (item: TodoItem, sub: SubTask) => {
    const r = await call<{ done: boolean; remaining: number; reopened: boolean }>(
      'todo:sub:toggle', item.id, sub.id
    )
    if (!r) return
    if (r.reopened) {
      flash('还有子项没完成，父任务已回到待办')
      return
    }
    // 勾上最后一项：满环 + 脉冲，同时给一条能直接收尾的提示（顺便把这条规则教一次）
    if (r.done && r.remaining === 0) {
      const name = item.text.length > 12 ? `${item.text.slice(0, 12)}…` : item.text
      flash(`「${name}」子项已全部完成`, { label: '标为完成', run: () => { void finishParent(item.id) } })
    }
  }

  const openAddSub = (item: TodoItem) => {
    // 走同一套乐观更新，不然刚点开就点收起会被异步写库吃掉
    subsUi.setOpen(item.id, 'todo', true)
    setAddingSub(item.id)
    setMenu(null)
  }

  const openPicker = (kind: 'date' | 'list', todoId: string | null) => (e: React.MouseEvent) => {
    e.stopPropagation()
    setPicker({ kind, anchor: (e.currentTarget as HTMLElement).getBoundingClientRect(), todoId })
  }

  const openDonePick = (id: string) => (e: React.MouseEvent) => {
    e.stopPropagation()
    setDonePick({ id, rect: (e.currentTarget as HTMLElement).getBoundingClientRect() })
  }

  const openFullEdit = (id: string) => (e: React.MouseEvent) => {
    e.stopPropagation()
    setFullEdit({ id, rect: (e.currentTarget as HTMLElement).getBoundingClientRect() })
  }

  /**
   * 手动改完成日期：只改「哪一天」，时分秒沿用原来的，
   * 归档档位按 doneAt 算，别因为改日期把同一天里的时间也洗掉。
   */
  const setDoneDate = (id: string, v: string) => {
    if (!v) return
    const item = db.todos.find((t) => t.id === id)
    const base = item?.doneAt ? new Date(item.doneAt) : new Date()
    const d = parseYmd(v)
    d.setHours(base.getHours(), base.getMinutes(), base.getSeconds(), base.getMilliseconds())
    void call('todo:update', id, { doneAt: d.getTime() })
  }

  /** 标签：支持 `[标签] [标签]` 和逗号分隔两种写法 */
  const applyTags = (id: string, raw: string) => {
    const tags: string[] = []
    for (const part of raw.includes('[') ? extractTags(raw).tags : raw.split(/[,，;；]+/)) {
      const v = part.replace(/[[\]]/g, ' ').trim()
      if (v && !tags.includes(v)) tags.push(v)
    }
    void call('todo:update', id, { tags })
  }

  const submit = async () => {
    const raw = text.trim()
    if (!raw) return
    const listId = targetListId
    if (!listId) { setCreatingList(true); return }
    const parsed = extractTags(raw)
    const def = lists.find((l) => l.id === listId)
    // 默认标签交给主进程决定：渲染层的 lists 可能还没跟上刚新建的清单
    await call('todo:create', {
      listId,
      text: parsed.text || raw,
      tags: parsed.tags,
      targetDate: draftDate,
      startDate: draftStart,
      dueSlot: draftDate ? (draftSlot ?? 'end') : null
    })
    if (prefs.lastListId !== listId) void call('settings:update', { lastListId: listId })
    setText('')
    setDraftDate(null)
    setDraftStart(null)
    setDraftSlot(null)
    if (cfg.listId && cfg.listId !== listId) {
      flash(`已加入「${def?.name ?? '清单'}」，不在当前视图`, {
        label: '切过去',
        run: () => { void call('widget:update', cfg.id, { listId }) }
      })
    }
    inputRef.current?.focus()
  }

  const applyDate = async (v: string | null) => {
    if (!picker) return
    // 面板不关：先挑日期、再挑上午/下午是一套动作，选完日期还要能接着点时限
    if (picker.todoId) {
      // 清日期时把时限一起清掉；设了日期就默认「下午」
      const cur = pickerItem?.dueSlot ?? null
      const start = pickerItem?.startDate ?? null
      // 开始日晚于新的截止日 → 开始日收到同一天，别让区间反过来
      await call('todo:update', picker.todoId, v
        ? { targetDate: v, dueSlot: cur ?? 'end', ...(start && start > v ? { startDate: v } : {}) }
        : { targetDate: null, dueSlot: null, startDate: null })
    } else {
      setDraftDate(v)
      setDraftSlot(v ? (draftSlot ?? 'end') : null)
      if (!v) setDraftStart(null)
      else if (draftStart && draftStart > v) setDraftStart(v)
    }
  }

  /** 开始日只服务于甘特（区间起点）：它晚于截止日时把截止日一起推过去 */
  const applyStart = async (v: string | null) => {
    if (!picker) return
    const target = picker.todoId ? pickerItem?.targetDate ?? null : draftDate
    const next = v && (!target || v > target) ? v : target
    if (picker.todoId) {
      await call('todo:update', picker.todoId, {
        startDate: v,
        ...(next !== target ? { targetDate: next, dueSlot: pickerItem?.dueSlot ?? 'end' } : {})
      })
    } else {
      setDraftStart(v)
      if (next !== draftDate) {
        setDraftDate(next)
        setDraftSlot(next ? (draftSlot ?? 'end') : null)
      }
    }
  }

  const applySlot = async (v: DueSlot | null) => {
    if (!picker) return
    if (picker.todoId) await call('todo:update', picker.todoId, { dueSlot: v })
    else setDraftSlot(v)
  }

  const applyList = async (id: string) => {
    if (!picker) return
    if (picker.todoId) await call('todo:update', picker.todoId, { listId: id })
    else {
      setDraftList(id)
      void call('settings:update', { lastListId: id })
    }
    setPicker(null)
  }

  const saveText = async (id: string, value: string) => {
    const parsed = extractTags(value)
    // 改成空 → 当放弃处理，别把条目清成空标题，也别把人卡在编辑态
    if (!parsed.text) { setEditing(null); return }
    // 没写标签就保持原样，别把已有标签清掉
    const patch: Partial<TodoItem> = { text: parsed.text }
    if (parsed.tags.length) patch.tags = parsed.tags
    setEditing(null)
    await call('todo:update', id, patch)
  }

  /**
   * 改一个标签：清空 = 删掉它；改名 = 原位替换；
   * 改成已存在的标签就不重复加（等于把两个合并成一个）。
   */
  const saveTag = async (id: string, oldTag: string, raw: string) => {
    setTagEdit(null)
    const item = db.todos.find((t) => t.id === id)
    if (!item) return
    const next = raw.replace(/[[\]]/g, ' ').trim()
    if (next === oldTag) return
    const tags: string[] = []
    for (const t of item.tags) {
      const v = t === oldTag ? next : t
      if (v && !tags.includes(v)) tags.push(v)
    }
    await call('todo:update', id, { tags })
  }

  /**
   * 拖拽重排：按「当前视图里看到的顺序」写 order。
   * 不按 listId 分组——「全部清单」视图里条目来自多个清单，
   * 按清单过滤会让目标条目找不到，表现就是「拖了没反应」。
   * 落点语义跟那条横线一致：插到目标条目**前面**。
   */
  const doReorder = async (targetId: string) => {
    if (!dragId || dragId === targetId) return
    const ids = rows.map((r) => r.item.id)
    const from = ids.indexOf(dragId)
    const to = ids.indexOf(targetId)
    if (from < 0 || to < 0 || from === to) return
    const [moved] = ids.splice(from, 1)
    // 先把被拖的一条摘出来，往前扔时目标的索引会左移一位
    ids.splice(from < to ? to - 1 : to, 0, moved)
    await call('todo:reorder', null, ids)
  }

  const createList = async () => {
    const name = newList.trim()
    if (!name) { setCreatingList(false); return }
    const list = await call<{ id: string }>('list:create', name)
    setNewList('')
    setCreatingList(false)
    await call('widget:update', cfg.id, { listId: list.id })
  }

  const pickerItem = picker?.todoId ? db.todos.find((t) => t.id === picker.todoId) ?? null : null
  const donePickItem = donePick ? db.todos.find((t) => t.id === donePick.id) ?? null : null
  const fullEditItem = fullEdit ? db.todos.find((t) => t.id === fullEdit.id) ?? null : null
  const fullEditList = fullEditItem ? lists.find((l) => l.id === fullEditItem.listId) ?? null : null

  return (
    <WidgetShell
      cfg={cfg}
      headerExtra={
        <select
          className="list-select"
          value={cfg.listId ?? 'all'}
          onChange={(e) => call('widget:update', cfg.id, { listId: e.target.value === 'all' ? null : e.target.value })}
          style={{ border: 'none', outline: 'none' }}
        >
          <option value="all">全部清单</option>
          {lists.map((l) => (
            <option key={l.id} value={l.id}>{l.name}</option>
          ))}
        </select>
      }
    >
      <div className="todo-toolbar">
        <div className="todo-tabs">
          <button className={tab === 'todo' ? 'on' : ''} onClick={() => { setArchEditing(null); setTab('todo') }}>
            待办 {rows.length && tab === 'todo' ? rows.length : ''}
          </button>
          <button className={tab === 'done' ? 'on' : ''} onClick={() => { setArchEditing(null); setTab('done') }}>
            已完成 {doneCount || ''}
          </button>
        </div>
        <div style={{ flex: '1 1 auto' }} />
        <button className={`icon-btn sm ${creatingList ? 'on' : ''}`} title="新建清单" onClick={() => setCreatingList((v) => !v)}>
          ＋
        </button>
      </div>

      {creatingList && (
        <div className="todo-input-row" style={{ marginTop: 6 }}>
          <input
            autoFocus
            value={newList}
            placeholder="新清单名称，回车创建"
            onChange={(e) => setNewList(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void createList()
              if (e.key === 'Escape') { setCreatingList(false); setNewList('') }
            }}
          />
          <button className="icon-btn sm" onClick={() => void createList()}>↵</button>
        </div>
      )}

      <div className="todo-scroll">
        {rows.length === 0 && (
          <div className="empty">
            <div className="big">{tab === 'todo' ? '☑' : '🗂'}</div>
            <div>{tab === 'todo' ? '这里空空如也，在下面添加一条' : '本周还没有完成的事项'}</div>
          </div>
        )}
        {rows.map((row) => {
          const item = row.item
          /** 这一行属于哪个面：待办页签或已完成页签，展开态按面分开记 */
          const surface: 'todo' | 'done' = tab === 'todo' ? 'todo' : 'done'
          const cd = countdownOf(item, workdayMode, isWorkday, today)
          const list = lists.find((l) => l.id === item.listId)
          // 起始日没填就按创建日算（跟日历 / 甘特一个口径）
          const startDay = item.startDate ? parseYmd(item.startDate) : startOfDay(new Date(item.createdAt))
          const notStarted = today < startDay
          /** 一个 chip 按状态换内容：还没开始报「哪天开始」，开始了报「还剩几天」 */
          const dateChip = notStarted ? `${mdOf(ymd(startDay))} 开始` : cd?.text ?? ''
          /* ---- 子项：进度按**全部**子项算，列表只列这一页签该看到的 ---- */
          const allSubs = item.subtasks ?? []
          const subDone = allSubs.filter((s) => s.done).length
          const allSubsDone = allSubs.length > 0 && subDone === allSubs.length
          const subOpen = row.subs.length > 0 && subOpenOf(item.id, surface, row.defaultOpen)
          // 刚点「＋ 子任务」但还没有任何子项时，也要把输入框显示出来
          const showSubs = subOpen || addingSub === item.id
          const ringState: RingState = item.done ? 'done' : allSubsDone ? 'ready' : 'partial'
          return (
            <div
              key={item.id}
              className={`todo-item ${overId === item.id ? 'drop-before' : ''} ${dragId === item.id ? 'dragging' : ''}`}
            >
              <div
                className="todo-row"
                draggable={tab === 'todo' && editing !== item.id}
                onDragStart={(e) => {
                  setDragId(item.id)
                  e.dataTransfer.setData('application/x-ystrip-todo', item.id)
                  e.dataTransfer.setData('text/plain', item.text)
                  e.dataTransfer.effectAllowed = 'move'
                }}
                onDragEnd={() => { setDragId(null); setOverId(null) }}
                onDragOver={(e) => {
                  if (!dragId) return
                  e.preventDefault()
                  setOverId(item.id)
                }}
                onDragLeave={() => setOverId((v) => (v === item.id ? null : v))}
                onDrop={(e) => {
                  e.preventDefault()
                  setOverId(null)
                  void doReorder(item.id)
                }}
              >
                {allSubs.length > 0 ? (
                  <ProgressRing
                    done={subDone}
                    total={allSubs.length}
                    state={ringState}
                    open={subOpen}
                    onToggle={() => onRing(item.id, surface, row.defaultOpen)}
                  />
                ) : (
                  <button
                    className={`check ${item.done ? 'checked' : ''}`}
                    title={item.done ? '标记未完成' : '标记完成'}
                    onClick={() => void call('todo:toggle', item.id)}
                  />
                )}
                <div className="todo-main">
                  {editing === item.id ? (
                    <InlineEdit
                      initial={item.text}
                      onSave={(v) => void saveText(item.id, v)}
                      onCancel={() => setEditing(null)}
                    />
                  ) : (
                    <div
                      className={`todo-text ${item.done ? 'done' : ''}`}
                      title="点击修改文字"
                      onClick={() => setEditing(item.id)}
                    >
                      {item.text}
                    </div>
                  )}
                  {(allSubs.length > 0 || item.tags.length > 0 || cd || item.startDate || item.remindAt || item.repeat.freq !== 'none' || (cfg.listId === null && list) || (item.done && item.doneAt)) && (
                    <div className="todo-meta">
                      {/* 子项进度：任何状态都能开合（满环时圆圈被「收尾」占了，这里是唯一的把手） */}
                      {allSubs.length > 0 && (
                        <button
                          className={`chip plain chip-btn sub-chip ${allSubsDone && !item.done ? 'ready' : ''}`}
                          title={`子项 ${subDone}/${allSubs.length}（点击${subOpen ? '收起' : '展开'}）`}
                          onClick={(e) => {
                            e.stopPropagation()
                            toggleSubs(item.id, surface, row.defaultOpen)
                          }}
                        >
                          {subOpen ? '▾' : '▸'} {subDone}/{allSubs.length}
                        </button>
                      )}
                      {/* 下面每个 chip 都能点：点哪儿改哪儿，不用去找右边的小按钮 */}
                      {cfg.listId === null && list && !item.tags.includes(list.name) && (
                        <button
                          className="chip plain chip-btn"
                          style={{ background: 'transparent', color: 'var(--muted)' }}
                          title={`清单：${list.name}（点击换一个）`}
                          onClick={openPicker('list', item.id)}
                        >
                          <i style={{ width: 5, height: 5, borderRadius: '50%', background: list.color, display: 'inline-block' }} />
                          {list.name}
                        </button>
                      )}
                      {item.tags.map((t) =>
                        tagEdit && tagEdit.id === item.id && tagEdit.tag === t ? (
                          <InlineEdit
                            key={t}
                            initial={t}
                            className="field chip-input"
                            placeholder="标签名"
                            onSave={(v) => void saveTag(item.id, t, v)}
                            onCancel={() => setTagEdit(null)}
                          />
                        ) : (
                          <button
                            key={t}
                            className="chip chip-btn"
                            title={`标签 [${t}]（点击修改）`}
                            onClick={() => setTagEdit({ id: item.id, tag: t })}
                          >[{t}]</button>
                        )
                      )}
                      {(dateChip || item.startDate) && (
                        <button
                          className={`chip chip-btn ${notStarted ? 'plain' : cd?.past ? 'ghost' : cd?.soon ? '' : 'plain'}`}
                          title={`日期：${item.startDate ? `${item.startDate} → ` : ''}${item.targetDate ?? '未定'}${item.dueSlot ? ` · ${slotName(item.dueSlot)}` : ''}（点击修改）`}
                          onClick={openPicker('date', item.id)}
                        >
                          {dateChip}
                          {item.dueSlot && !notStarted ? ` · ${slotName(item.dueSlot)}` : ''}
                        </button>
                      )}
                      {item.remindAt && (
                        <button
                          className="chip plain chip-btn"
                          title="提醒（点击修改）"
                          onClick={(e) => {
                            const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
                            setMenu({ item, rect: r })
                          }}
                        >
                          ⏰ {new Date(item.remindAt).getMonth() + 1}/{new Date(item.remindAt).getDate()}{' '}
                          {pad2(new Date(item.remindAt).getHours())}:{pad2(new Date(item.remindAt).getMinutes())}
                        </button>
                      )}
                      {item.repeat.freq !== 'none' && (
                        <button
                          className="chip plain chip-btn"
                          title="重复（点击修改）"
                          onClick={(e) => {
                            const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
                            setMenu({ item, rect: r })
                          }}
                        >↻ {REPEAT_LABEL[item.repeat.freq]}</button>
                      )}
                      {item.done && item.doneAt && (
                        <button
                          className="chip ghost chip-btn"
                          title="完成日期（点击修改）"
                          onClick={openDonePick(item.id)}
                        >
                          ✓ {new Date(item.doneAt).getMonth() + 1}/{new Date(item.doneAt).getDate()}
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <div className="todo-actions">
                  {/* 加子项：跟其它按钮一样悬浮才出（不常驻，列表保持干净）。
                      两个例外都不给这个入口：
                      - 父项已完成：加一条会把父项退回待办，容易误触
                      - 在已完成页签：那边只列已完成的子项，新加的一条（未完成）会立刻「消失」，
                        看着像没加上；加子项统一回待办页签做 */}
                  {!item.done && tab === 'todo' && (
                    <button
                      className="icon-btn sm"
                      title={allSubs.length ? '再加一条子任务' : '添加子任务'}
                      onClick={(e) => {
                        e.stopPropagation()
                        openAddSub(item)
                      }}
                    >＋</button>
                  )}
                  <button className="icon-btn sm" title={item.targetDate ? `截止：${item.startDate ? `${item.startDate} → ` : ''}${item.targetDate}` : '设置截止日'} onClick={openPicker('date', item.id)}>
                    📅
                  </button>
                  <button className="icon-btn sm" title={list ? `清单：${list.name}` : '换个清单'} onClick={openPicker('list', item.id)}>
                    <i className="cdot" style={{ background: list?.color ?? 'var(--muted)' }} />
                  </button>
                  {/* 置顶排在 ⋯ 左边：⋯ 永远在最右，置顶后这枚常驻 */}
                  <button
                    className={`icon-btn sm pin ${item.pinned ? 'on' : ''}`}
                    title={item.pinned ? '取消置顶' : '置顶'}
                    onClick={(e) => {
                      e.stopPropagation()
                      void call('todo:update', item.id, { pinned: !item.pinned })
                    }}
                  >📌</button>
                  <button
                    className="icon-btn sm"
                    title="更多"
                    onClick={(e) => {
                      e.stopPropagation()
                      const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
                      setMenu({ item, rect: r })
                    }}
                  >
                    ⋯
                  </button>
                </div>
              </div>

              {/* 子项区：左侧一条 1px 导线接在圆环圆心，勾选框跟父项文字左对齐。
                  这一页签该看到哪几个子项由 row.subs 决定（已完成页签只放勾掉的） */}
              {showSubs && (
                <div className="todo-sub">
                  {row.subs.map((s) => (
                    <div key={s.id} className="sub-row">
                      <button
                        className={`sub-check ${s.done ? 'checked' : ''}`}
                        title={s.done ? '标记未完成' : '标记完成'}
                        onClick={() => void toggleSub(item, s)}
                      />
                      {subEditing === s.id ? (
                        <InlineEdit
                          initial={s.text}
                          className="field sub-edit"
                          placeholder="子项内容"
                          onSave={(v) => void saveSubText(item.id, s.id, v)}
                          onCancel={() => setSubEditing(null)}
                        />
                      ) : (
                        <div
                          className={`sub-text ${s.done ? 'done' : ''}`}
                          title="点击修改文字"
                          onClick={() => setSubEditing(s.id)}
                        >
                          {s.text}
                        </div>
                      )}
                      {/* 状态 + 起止共用行尾这一个槽位：未开始报开始日、进行中报倒数、
                          过期变红、完成显示 ✓ 完成日；点开改起止（完成态还能改完成日） */}
                      {(() => {
                        const st = subStatusOf(s, workdayMode, isWorkday, today)
                        const range = s.startDate || s.targetDate
                          ? `${s.startDate ?? '—'} → ${s.targetDate ?? '—'}`
                          : '还没排期'
                        return (
                          <button
                            className={`sub-status ${st.tone}`}
                            title={s.done && s.doneAt
                              ? `${range}\n完成于 ${fullTime(s.doneAt)}（点击改日期）`
                              : `${range}（点击改起止）`}
                            onClick={openSubPick(item.id, s.id)}
                          >
                            {st.tone === 'done' ? `✓ ${st.text}` : st.text}
                          </button>
                        )
                      })()}
                      <div className="sub-actions">
                        <button className="icon-btn sm" title="删除子项" onClick={() => void delSub(item.id, s.id)}>
                          ✕
                        </button>
                      </div>
                    </div>
                  ))}
                  {/* 勾完最后一项后，抬头就能收尾：这里才是「完成」的唯一出口 */}
                  {allSubsDone && !item.done && (
                    <button
                      className="ghost-btn primary sub-finish"
                      title="子项已全部完成，把这条待办标记为已完成"
                      onClick={() => void finishParent(item.id, surface)}
                    >
                      ✓ 标记完成
                    </button>
                  )}
                  {/* 录入框只在录的时候出现；平时靠行尾 ＋ 或 ⋯ 菜单进来，
                      不再单独占一行「＋ 添加子项」 */}
                  {addingSub === item.id && (
                    <div className="sub-add">
                      <span className="sub-plus">＋</span>
                      <SubAdd
                        placeholder="子项内容，回车添加"
                        onAdd={(v) => void addSub(item.id, v)}
                        onClose={() => setAddingSub(null)}
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>

      {tab === 'done' && (
        <div className="arch">
          <div className="arch-head">
            <span>本周以前的归档</span>
            {archTotal > 0 && <span>{archTotal} 条</span>}
          </div>
          {buckets.map((b) => (
            <div key={b.key} className={`arch-drawer ${archOpen === b.key ? 'open' : ''}`}>
              {archOpen === b.key && (
                <div className={`arch-panel ${b.items.some((g) => g.subs.length > 0 && subOpenOf(g.todo.id, 'done', true)) ? 'expanded' : ''}`}>
                  {b.items.length === 0 ? (
                    <div className="arch-empty">这段时间没有已完成的事项</div>
                  ) : (
                    b.items.map((g) => {
                      const it = g.todo
                      const list = lists.find((l) => l.id === it.listId)
                      /** 归档里也只列勾掉的子项，跟已完成页签一个口径 */
                      const itSubs = g.subs
                      const itOpen = itSubs.length > 0 && subOpenOf(it.id, 'done', true)
                      return (
                        <div key={it.id} className="arch-item">
                          <div className={`arch-row ${itOpen ? 'expanded' : ''}`}>
                            <span className={`arch-check ${it.done ? '' : 'open'}`}>{it.done ? '✓' : '◔'}</span>
                            <button
                              className="arch-dot-btn"
                              title={list ? `清单：${list.name}（点击换一个）` : '换个清单'}
                              onClick={openPicker('list', it.id)}
                            >
                              <span className="arch-dot" style={{ background: list?.color ?? 'var(--muted)' }} />
                            </button>
                            {archEditing === it.id ? (
                              <InlineEdit
                                initial={it.text}
                                className="field todo-edit arch-edit"
                                onSave={(v) => { setArchEditing(null); void saveText(it.id, v) }}
                                onCancel={() => setArchEditing(null)}
                              />
                            ) : (
                              <span className="arch-text" title="点击修改文字" onClick={() => setArchEditing(it.id)}>
                                {it.text}
                              </span>
                            )}
                            <div className="arch-end">
                              <div className="arch-tools">
                                <button className="icon-btn sm" title="编辑" onClick={openFullEdit(it.id)}>
                                  ✎
                                </button>
                                <button
                                  className="icon-btn sm"
                                  title="取消已完成"
                                  onClick={async () => {
                                    await call('todo:toggle', it.id)
                                    if (fullEdit?.id === it.id) setFullEdit(null)
                                  }}
                                >
                                  ↩
                                </button>
                              </div>
                              {/* 开合放在 arch-end 里、日期左边：hover 工具条是浮在 arch-end 左侧的，
                                  放外面会被那两个按钮盖住，点不到 */}
                              {itSubs.length > 0 && (
                                <button
                                  className="arch-sub-btn"
                                  title={`已完成子项 ${itSubs.length} 条（点击${itOpen ? '收起' : '展开'}）`}
                                  onClick={() => toggleSubs(it.id, 'done', false)}
                                >
                                  {itOpen ? '▾' : '▸'} {itSubs.length}
                                </button>
                              )}
                              <button
                                className="arch-date arch-date-btn"
                                title={`完成日期：${ymd(new Date(g.at))}（点击修改）`}
                                onClick={openDonePick(it.id)}
                              >
                                {md(g.at)}
                              </button>
                            </div>
                          </div>
                          {itOpen && (
                            <div className="arch-subs">
                              {itSubs.map((s) => (
                                <div key={s.id} className="arch-sub-row">
                                  <span className="arch-sub-check on">✓</span>
                                  <span className="arch-sub-text">{s.text}</span>
                                  {s.doneAt && (
                                    <button
                                      className="arch-sub-date-btn"
                                      title={`完成于 ${fullTime(s.doneAt)}（点击改日期）`}
                                      onClick={openSubPick(it.id, s.id)}
                                    >
                                      {md(s.doneAt)}
                                    </button>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )
                    })
                  )}
                </div>
              )}
              <button
                className={`arch-bar ${b.items.length ? '' : 'empty'}`}
                onClick={() => {
                  setArchEditing(null)
                  setArchOpen((v) => (v === b.key ? null : b.key))
                }}
              >
                <span className="arch-caret">{archOpen === b.key ? '▾' : '▸'}</span>
                <span className="arch-label">{b.label}</span>
                <span className="arch-range">{b.range}</span>
                <span className="arch-count">{b.items.length}</span>
              </button>
            </div>
          ))}
        </div>
      )}

      {hint && (
        <div className="todo-hint">
          <span>{hint.text}</span>
          {hint.action && (
            <button
              onClick={() => {
                hint.action!.run()
                setHint(null)
              }}
            >
              {hint.action.label}
            </button>
          )}
        </div>
      )}

      <div className="todo-input-row">
        <span className="ti-plus">＋</span>
        <input
          ref={inputRef}
          value={text}
          placeholder={activeList ? `添加到「${activeList.name}」` : '记一条…'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submit()
          }}
        />
        <button
          className={`ti-chip ${draftDate ? 'on' : ''}`}
          title={draftDate ? `截止：${draftStart ? `${draftStart} → ` : ''}${draftDate}（点击修改）` : '设置截止日'}
          onClick={openPicker('date', null)}
        >
          <span>📅</span>
          {draftDate ? <span>{dateShort(draftDate)}</span> : null}
        </button>
        <button className="ti-chip" title="选择清单" onClick={openPicker('list', null)}>
          <i className="cdot" style={{ background: targetList?.color ?? 'var(--muted)' }} />
          <span className="ti-name">{targetList?.name ?? '清单'}</span>
        </button>
      </div>

      {picker?.kind === 'date' && (
        <DatePick
          anchor={picker.anchor}
          value={picker.todoId ? pickerItem?.targetDate ?? null : draftDate}
          slot={picker.todoId ? pickerItem?.dueSlot ?? null : draftSlot}
          onSlot={(v) => void applySlot(v)}
          times={slotTimes}
          start={picker.todoId ? pickerItem?.startDate ?? null : draftStart}
          onStart={(v) => void applyStart(v)}
          onPick={(v) => void applyDate(v)}
          onClose={() => setPicker(null)}
        />
      )}
      {picker?.kind === 'list' && (
        <ListPick
          anchor={picker.anchor}
          value={picker.todoId ? pickerItem?.listId ?? null : targetListId}
          lists={lists}
          onPick={(id) => void applyList(id)}
          onClose={() => setPicker(null)}
        />
      )}

      {donePick && donePickItem && (
        <Popover anchor={donePick.rect} onClose={() => setDonePick(null)} width={200}>
          <div className="row">
            <span>完成日期</span>
            <input
              type="date"
              value={donePickItem.doneAt ? ymd(new Date(donePickItem.doneAt)) : ''}
              onChange={(e) => setDoneDate(donePickItem.id, e.target.value)}
            />
          </div>
        </Popover>
      )}

      {subDonePick && (() => {
        const parent = db.todos.find((t) => t.id === subDonePick.parentId)
        const sub = parent?.subtasks?.find((s) => s.id === subDonePick.subId)
        if (!sub) return null
        const pid = subDonePick.parentId
        const sid = sub.id
        return (
          <Popover anchor={subDonePick.rect} onClose={() => setSubDonePick(null)} width={228}>
            <div className="pop-edit-title" style={{ fontSize: 11, color: 'var(--muted)' }}>
              {sub.text}
            </div>
            <div className="row">
              <span>开始日</span>
              <input
                type="date"
                value={sub.startDate ?? ''}
                onChange={(e) => setSubDate(pid, sid, { startDate: e.target.value || null })}
              />
            </div>
            <div className="row">
              <span>截止日</span>
              <input
                type="date"
                value={sub.targetDate ?? ''}
                onChange={(e) => setSubDate(pid, sid, { targetDate: e.target.value || null })}
              />
            </div>
            {sub.done && sub.doneAt && (
              <div className="row">
                <span>完成日</span>
                <input
                  type="date"
                  value={ymd(new Date(sub.doneAt))}
                  onChange={(e) => setSubDoneDate(pid, sid, e.target.value)}
                />
              </div>
            )}
            <div className="row" style={{ color: 'var(--muted)', fontSize: 10.5 }}>
              <span>{subStatusOf(sub, workdayMode, isWorkday, today).text}</span>
              <span>甘特里也能直接拖</span>
            </div>
          </Popover>
        )
      })()}

      {fullEdit && fullEditItem && (
        <Popover anchor={fullEdit.rect} onClose={() => setFullEdit(null)} width={240}>
          <div
            className="pop-edit-title"
            title="点击改文字"
            onClick={() => {
              setFullEdit(null)
              setArchEditing(fullEditItem.id)
            }}
          >
            {fullEditItem.text}
          </div>
          <div className="row">
            <span>清单</span>
            <span className="pop-edit-list">
              <i className="cdot" style={{ background: fullEditList?.color ?? 'var(--muted)' }} />
              <select
                value={fullEditItem.listId}
                onChange={(e) => void call('todo:update', fullEditItem.id, { listId: e.target.value })}
              >
                {lists.map((l) => (
                  <option key={l.id} value={l.id}>{l.name}</option>
                ))}
              </select>
            </span>
          </div>
          <div className="row">
            <span>标签</span>
            <PanelInput
              value={fullEditItem.tags.map((t) => `[${t}]`).join(' ')}
              placeholder="[标签] 或逗号分隔"
              onSave={(v) => { applyTags(fullEditItem.id, v); return true }}
            />
          </div>
          <div className="sep" />
          <button
            className="menu-item"
            onClick={async () => {
              await call('todo:create', {
                listId: fullEditItem.listId,
                text: fullEditItem.text,
                tags: fullEditItem.tags,
                targetDate: fullEditItem.targetDate
              })
              setFullEdit(null)
            }}
          >
            ⧉ 复制一条
          </button>
          <button
            className="menu-item danger"
            onClick={async () => {
              await call('todo:delete', fullEditItem.id)
              setFullEdit(null)
            }}
          >
            ✕ 删除
          </button>
        </Popover>
      )}

      {menu && (
        <Popover anchor={menu.rect} onClose={() => setMenu(null)}>
          <div className="row">
            <span>提醒</span>
            <input
              type="datetime-local"
              value={toLocalInput(menu.item.remindAt)}
              onChange={(e) =>
                call('todo:update', menu.item.id, { remindAt: e.target.value ? new Date(e.target.value).getTime() : null })
              }
            />
          </div>
          <div className="row">
            <span>重复</span>
            <select
              value={menu.item.repeat.freq}
              onChange={(e) => call('todo:update', menu.item.id, { repeat: { freq: e.target.value as RepeatFreq, interval: 1 } })}
            >
              {Object.entries(REPEAT_LABEL).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </select>
          </div>
          <div className="sep" />
          {/* 圆圈退出「完成」职能后，已经完成的条目退回待办走这里 */}
          {menu.item.done && (
            <button
              className="menu-item"
              onClick={async () => {
                await call('todo:toggle', menu.item.id)
                setMenu(null)
              }}
            >
              ↩ 标记未完成
            </button>
          )}
          {/* 跟行尾那颗 ＋ 同一套规矩：已完成的行、以及已完成页签里都不给（在那边新加的子项
              不满足「只列已完成子项」，会立刻看不见，像没加上） */}
          {!menu.item.done && tab === 'todo' && (
            <button className="menu-item" onClick={() => openAddSub(menu.item)}>＋ 子任务</button>
          )}
          <button
            className="menu-item"
            onClick={async () => {
              await call('todo:create', {
                listId: menu.item.listId,
                text: menu.item.text,
                tags: menu.item.tags,
                targetDate: menu.item.targetDate
              })
              setMenu(null)
            }}
          >
            ⧉ 复制一条
          </button>
          <button
            className="menu-item danger"
            onClick={async () => {
              await call('todo:delete', menu.item.id)
              setMenu(null)
            }}
          >
            ✕ 删除
          </button>
        </Popover>
      )}
    </WidgetShell>
  )
}

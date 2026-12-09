/** 与主进程无关的纯工具：日期、农历、天气代码、重复规则 */

import type { HolidayEntry } from './types'

export const pad2 = (n: number) => String(n).padStart(2, '0')

export const ymd = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`

export const parseYmd = (s: string) => {
  const [y, m, d] = s.split('-').map(Number)
  return new Date(y, (m || 1) - 1, d || 1)
}

export const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate())

export const addDays = (d: Date, n: number) => {
  const x = new Date(d)
  x.setDate(x.getDate() + n)
  return x
}

export const addMonths = (d: Date, n: number) => {
  const x = new Date(d.getFullYear(), d.getMonth() + n, 1)
  const day = Math.min(d.getDate(), new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate())
  x.setDate(day)
  return x
}

export const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()

export const diffDays = (from: Date, to: Date) =>
  Math.round((startOfDay(to).getTime() - startOfDay(from).getTime()) / 86400000)

/**
 * 工作日判定函数。优先用调休表（`workday` = 补班、`holiday` = 放假），
 * 没有对应数据时退回「周一到周五」——调休表只维护到 2025，2026 之后就是纯周末口径。
 */
export function makeWorkdayCheck(holidays: HolidayEntry[] = []) {
  const m = new Map(holidays.map((h) => [h.date, h.type]))
  return (d: Date) => {
    const t = m.get(ymd(d))
    if (t === 'workday') return true
    if (t === 'holiday') return false
    const wd = d.getDay()
    return wd !== 0 && wd !== 6
  }
}

/**
 * 两个日期之间差多少个工作日：**不含起点、含终点**。
 * 今天周三、目标下周三 → 周四/五/一/二/三 = 5；逾期的返回负数。
 */
export function workdaysBetween(from: Date, to: Date, isWorkday: (d: Date) => boolean) {
  const total = diffDays(from, to)
  if (total === 0) return 0
  const step = total > 0 ? 1 : -1
  let count = 0
  for (let i = 1; i <= Math.abs(total); i++) {
    if (isWorkday(addDays(startOfDay(from), i * step))) count++
  }
  return count * step
}

export const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六']

export const fmtDateCN = (d: Date) =>
  `${d.getMonth() + 1}月${d.getDate()}日 星期${WEEK_CN[d.getDay()]}`

/** 日历网格：返回 42 格（6 周）或按需要补齐 5 周 */
export function monthGrid(year: number, month: number, weekStart: 0 | 1) {
  const first = new Date(year, month, 1)
  const offset = (first.getDay() - weekStart + 7) % 7
  const start = addDays(first, -offset)
  const cells: Date[] = []
  for (let i = 0; i < 42; i++) cells.push(addDays(start, i))
  // 若最后一周全属于下月则裁掉
  const last = cells[41]
  if (last.getMonth() !== month && cells[34].getMonth() !== month) cells.length = 35
  return cells
}

export function weekDays(anchor: Date, weekStart: 0 | 1) {
  const d = startOfDay(anchor)
  const offset = (d.getDay() - weekStart + 7) % 7
  const start = addDays(d, -offset)
  return Array.from({ length: 7 }, (_, i) => addDays(start, i))
}

/** 从文本里抽取 [标签]，返回去掉标签后的纯文本与标签数组 */
export function extractTags(input: string): { text: string; tags: string[] } {
  const tags: string[] = []
  const text = input.replace(/\[([^\][\n]{1,20})\]/g, (_, t: string) => {
    const clean = t.trim()
    if (clean && !tags.includes(clean)) tags.push(clean)
    return ''
  })
  return { text: text.replace(/\s{2,}/g, ' ').trim(), tags }
}

export function nextOccurrence(date: Date, rule: { freq: string; interval: number }) {
  const step = Math.max(1, rule.interval || 1)
  switch (rule.freq) {
    case 'daily': return addDays(date, step)
    case 'weekday': {
      let d = addDays(date, 1)
      while (d.getDay() === 0 || d.getDay() === 6) d = addDays(d, 1)
      return d
    }
    case 'weekly': return addDays(date, 7 * step)
    case 'monthly': return addMonths(date, step)
    case 'yearly': return addMonths(date, 12 * step)
    default: return null
  }
}

export const REPEAT_LABEL: Record<string, string> = {
  none: '不重复',
  daily: '每天',
  weekday: '工作日',
  weekly: '每周',
  monthly: '每月',
  yearly: '每年'
}

/* ------------------------------ 节假日 ------------------------------ */

export interface HolidayInfo { name: string; type: 'holiday' | 'workday' }

export function holidayMap(entries: { date: string; name: string; type: 'holiday' | 'workday' }[]) {
  const map = new Map<string, HolidayInfo>()
  for (const e of entries) map.set(e.date, { name: e.name, type: e.type })
  return map
}

/* ------------------------------ 天气 ------------------------------ */

export const WMO: Record<number, { text: string; day: string; night: string }> = {
  0: { text: '晴', day: '☀️', night: '🌙' },
  1: { text: '晴间多云', day: '🌤️', night: '🌙' },
  2: { text: '多云', day: '⛅', night: '☁️' },
  3: { text: '阴', day: '☁️', night: '☁️' },
  45: { text: '雾', day: '🌫️', night: '🌫️' },
  48: { text: '雾凇', day: '🌫️', night: '🌫️' },
  51: { text: '小毛毛雨', day: '🌦️', night: '🌦️' },
  53: { text: '毛毛雨', day: '🌦️', night: '🌦️' },
  55: { text: '大毛毛雨', day: '🌧️', night: '🌧️' },
  56: { text: '冻毛毛雨', day: '🌧️', night: '🌧️' },
  57: { text: '强冻毛毛雨', day: '🌧️', night: '🌧️' },
  61: { text: '小雨', day: '🌦️', night: '🌦️' },
  63: { text: '中雨', day: '🌧️', night: '🌧️' },
  65: { text: '大雨', day: '🌧️', night: '🌧️' },
  66: { text: '冻雨', day: '🌧️', night: '🌧️' },
  67: { text: '强冻雨', day: '🌧️', night: '🌧️' },
  71: { text: '小雪', day: '🌨️', night: '🌨️' },
  73: { text: '中雪', day: '🌨️', night: '🌨️' },
  75: { text: '大雪', day: '❄️', night: '❄️' },
  77: { text: '雪粒', day: '🌨️', night: '🌨️' },
  80: { text: '阵雨', day: '🌦️', night: '🌦️' },
  81: { text: '强阵雨', day: '🌧️', night: '🌧️' },
  82: { text: '暴雨', day: '⛈️', night: '⛈️' },
  85: { text: '阵雪', day: '🌨️', night: '🌨️' },
  86: { text: '强阵雪', day: '❄️', night: '❄️' },
  95: { text: '雷阵雨', day: '⛈️', night: '⛈️' },
  96: { text: '雷阵雨伴冰雹', day: '⛈️', night: '⛈️' },
  99: { text: '强雷暴冰雹', day: '⛈️', night: '⛈️' }
}

export const weatherText = (code: number) => WMO[code]?.text ?? '未知'
export const weatherIcon = (code: number, isDay = true) => {
  const w = WMO[code]
  if (!w) return '🌡️'
  return isDay ? w.day : w.night
}

/** a > b 返回正数；按 1.0.10 这种点分版本比 */
export function cmpVersion(a: string, b: string): number {
  const parts = (v: string) => (v.replace(/^v/i, '').match(/\d+/g) ?? []).map((n) => Number(n))
  const x = parts(a)
  const y = parts(b)
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/**
 * 这次更新里「用户该看的说明」：只挑比当前版本新的那几版。
 *
 * 跨版本更新（1.0.3 直接跳到 1.0.5）时，如果只显示最新一版的 notes，中间版本改了什么就漏了。
 * 清单里没有 changelog 字段（老格式 / 老仓库）就退回单条 notes。
 */
export function newerUpdateNotes(
  manifest: { version: string; notes?: string; changelog?: { version: string; publishedAt?: string; notes: string }[] } | null | undefined,
  current: string
): { version: string; publishedAt?: string; notes: string }[] {
  if (!manifest) return []
  const list = (manifest.changelog ?? []).filter((c) => c.notes && cmpVersion(c.version, current) > 0)
  if (list.length) return list
  return manifest.notes ? [{ version: manifest.version, notes: manifest.notes }] : []
}

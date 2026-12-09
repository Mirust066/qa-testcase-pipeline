import { Solar } from 'lunar-javascript'
import { WEEK_CN } from '@shared/util'

export interface LunarInfo {
  day: string
  month: string
  /** 节日优先取农历（春节等），其次取公历（元旦等） */
  festival: string | null
  jieQi: string | null
}

const cache = new Map<string, LunarInfo | null>()

export function lunarOf(d: Date): LunarInfo | null {
  const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
  if (cache.has(key)) return cache.get(key) ?? null
  let info: LunarInfo | null = null
  try {
    const solar = Solar.fromDate(d)
    const lunar = solar.getLunar()
    const lunarFest = lunar.getFestivals() ?? []
    const solarFest = solar.getFestivals() ?? []
    info = {
      day: lunar.getDayInChinese(),
      month: lunar.getMonthInChinese(),
      festival: lunarFest[0] ?? solarFest[0] ?? null,
      jieQi: lunar.getJieQi() || null
    }
  } catch {
    info = null
  }
  cache.set(key, info)
  return info
}

/** 日历格子里的第二行：节日 > 节气 > 初一显示月份 > 农历日 */
export function calendarSubText(d: Date): { text: string; kind: 'holiday' | 'term' | 'lunar' } {
  const l = lunarOf(d)
  if (!l) return { text: '', kind: 'lunar' }
  if (l.festival) return { text: l.festival, kind: 'holiday' }
  if (l.jieQi) return { text: l.jieQi, kind: 'term' }
  if (l.day === '初一') return { text: `${l.month}月`, kind: 'lunar' }
  return { text: l.day, kind: 'lunar' }
}

export function lunarLine(d: Date): string {
  const l = lunarOf(d)
  if (!l) return ''
  const parts = [`农历${l.month}月${l.day}`, l.jieQi ?? '', l.festival ?? ''].filter(Boolean)
  return parts.join(' · ')
}

export function weekdayCn(d: Date) {
  return `星期${WEEK_CN[d.getDay()]}`
}

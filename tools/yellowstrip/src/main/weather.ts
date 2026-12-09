import type { WeatherNow, WeatherCity, WeatherDay } from '../shared/types'
import { WMO } from '../shared/util'

let cache: { at: number; key: string; data: WeatherNow } | null = null
const TTL = 10 * 60 * 1000

const textOf = (code: number) => WMO[code]?.text ?? '未知'
const iconOf = (code: number, isDay = true) => (isDay ? WMO[code]?.day : WMO[code]?.night) ?? '🌡️'

export async function fetchWeather(city: WeatherCity, units: 'c' | 'f' = 'c', force = false): Promise<WeatherNow | null> {
  const key = `${city.latitude.toFixed(3)},${city.longitude.toFixed(3)},${units}`
  if (!force && cache && cache.key === key && Date.now() - cache.at < TTL) return cache.data

  const params = new URLSearchParams({
    latitude: String(city.latitude),
    longitude: String(city.longitude),
    current: 'temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,wind_speed_10m',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
    timezone: 'auto',
    forecast_days: '7',
    temperature_unit: units === 'f' ? 'fahrenheit' : 'celsius'
  })
  const url = `https://api.open-meteo.com/v1/forecast?${params}`

  const attempt = async (retries: number): Promise<WeatherNow | null> => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(12000) })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const j: any = await res.json()
      const cur = j.current ?? {}
      const d = j.daily ?? {}
      const days: WeatherDay[] = (d.time ?? []).map((t: string, i: number) => {
        const c = Number(d.weather_code?.[i] ?? 0)
        return {
          date: t,
          code: c,
          text: textOf(c),
          icon: iconOf(c, true),
          tMax: Math.round(Number(d.temperature_2m_max?.[i] ?? 0)),
          tMin: Math.round(Number(d.temperature_2m_min?.[i] ?? 0)),
          pop: Math.round(Number(d.precipitation_probability_max?.[i] ?? 0))
        }
      })
      const code = Number(cur.weather_code ?? 0)
      const data: WeatherNow = {
        updatedAt: Date.now(),
        city: city.name,
        temp: Math.round(Number(cur.temperature_2m ?? 0)),
        feelsLike: Math.round(Number(cur.apparent_temperature ?? 0)),
        humidity: Math.round(Number(cur.relative_humidity_2m ?? 0)),
        wind: Math.round(Number(cur.wind_speed_10m ?? 0)),
        code,
        text: textOf(code),
        icon: iconOf(code, Number(cur.is_day ?? 1) === 1),
        isDay: Number(cur.is_day ?? 1) === 1,
        days
      }
      cache = { at: Date.now(), key, data }
      return data
    } catch (e) {
      console.warn('[weather] 获取失败：', (e as Error).message)
      if (retries > 0) {
        await new Promise((r) => setTimeout(r, 1200))
        return attempt(retries - 1)
      }
      return cache?.data ?? null
    }
  }

  return attempt(2)
}

/**
 * 城市搜索。
 *
 * Open-Meteo 的 geocoding 对中文名很宽松：搜「上海」会连云南、浙江几个同名小村落
 * 一起返回，界面上就是一长串「上海」。这里做三件事：
 *   1. 只留居民点（feature_code 以 PPL 开头），岛/山峰之类扔掉
 *   2. 只要有一条像样的城市（人口 ≥ 5 万），就把零人口的自然村全部滤掉
 *   3. 同名同省去重，并按「名字完全一致 → 人口 → 行政级别」排序
 */
const FEATURE_RANK: Record<string, number> = { PPLC: 5, PPLA: 4, PPLA2: 3, PPLA3: 2, PPLA4: 2, PPL: 1 }

/** 人口达到这个量级才算「真城市」，低于它的同名村落会被滤掉 */
const CITY_POP_MIN = 50_000

export async function searchCity(q: string): Promise<WeatherCity[]> {
  const query = q.trim()
  if (!query) return []

  const url =
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}` +
    `&count=50&language=zh&format=json`
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) })
    if (!res.ok) return []
    const j: any = await res.json()
    const raw: any[] = Array.isArray(j.results) ? j.results : []
    const lower = query.toLowerCase()

    const rows = raw.map((r, i) => {
      const name = String(r.name ?? '')
      const fc = String(r.feature_code ?? '')
      return {
        r,
        i,
        name,
        fc,
        pop: Number(r.population ?? 0) || 0,
        city: fc.startsWith('PPL'),
        exact: name.toLowerCase() === lower
      }
    })

    const cities = rows.filter((x) => x.city)
    let pool = cities.length ? cities : rows

    // 有真城市就只要真城市
    const strong = pool.filter((x) => x.pop >= CITY_POP_MIN)
    if (strong.length) pool = strong

    pool.sort((a, b) => {
      if (a.exact !== b.exact) return a.exact ? -1 : 1
      if (b.pop !== a.pop) return b.pop - a.pop
      return (FEATURE_RANK[b.fc] ?? 0) - (FEATURE_RANK[a.fc] ?? 0) || a.i - b.i
    })

    const seen = new Set<string>()
    const out: WeatherCity[] = []
    for (const x of pool) {
      const r = x.r
      // admin1/2/3 在直辖市和地级市常常两两重复（上海市 / 上海市），去重后再拼
      const parts: string[] = []
      for (const p of [r.admin1, r.admin2, r.admin3]) {
        const v = typeof p === 'string' ? p.trim() : ''
        if (v && !parts.includes(v)) parts.push(v)
      }
      const country = String(r.country ?? '').trim()
      const key = `${x.name}|${parts.join(',')}|${r.country_code ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        name: x.name,
        latitude: Number(r.latitude),
        longitude: Number(r.longitude),
        admin: [...parts, country].filter(Boolean).join(' · ')
      })
      if (out.length >= 8) break
    }
    return out
  } catch {
    return []
  }
}

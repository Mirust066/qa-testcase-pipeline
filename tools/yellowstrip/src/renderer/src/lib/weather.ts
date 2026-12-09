import { useEffect, useState } from 'react'
import type { WeatherNow } from '@shared/types'
import { call } from '../api'

let cache: WeatherNow | null = null
let at = 0
const TTL = 8 * 60 * 1000

export function useWeather(enabled: boolean) {
  const [w, setW] = useState<WeatherNow | null>(cache)
  useEffect(() => {
    if (!enabled) return
    let alive = true
    const load = async (force = false) => {
      if (!force && cache && Date.now() - at < TTL) {
        setW(cache)
        return
      }
      const data = await call<WeatherNow | null>('weather:get', force)
      if (alive && data) {
        cache = data
        at = Date.now()
        setW(data)
      }
    }
    void load()
    const t = setInterval(() => void load(true), 10 * 60 * 1000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [enabled])
  return w
}

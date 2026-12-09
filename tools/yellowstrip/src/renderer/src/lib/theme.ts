import { useEffect, useState } from 'react'
import type { ThemeMode } from '@shared/types'
import { useApp } from '../api'

export type ResolvedTheme = 'light' | 'dark'

/**
 * 主题是两层的，别混：
 *   插件 theme: 'auto' → 跟随应用主题；'dark' / 'light' → 这个插件自己定
 *   应用 theme: 'auto' → 跟随系统；'dark' / 'light' → 强制
 */
export function useResolvedTheme(cfg?: { theme: ThemeMode } | null): ResolvedTheme {
  const app = useApp()
  const [sysDark, setSysDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches)

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const h = () => setSysDark(mq.matches)
    mq.addEventListener('change', h)
    return () => mq.removeEventListener('change', h)
  }, [])

  const system: ResolvedTheme = sysDark ? 'dark' : 'light'
  const appMode: ThemeMode = app?.db.settings.theme ?? 'dark'
  const appResolved: ResolvedTheme = appMode === 'auto' ? system : appMode

  const widgetMode: ThemeMode = cfg?.theme ?? 'auto'
  return widgetMode === 'auto' ? appResolved : widgetMode
}

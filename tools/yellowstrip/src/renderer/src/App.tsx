import { useEffect, type ReactNode } from 'react'
import { useAppReady, useHistoryHotkeys } from './api'
import { ToastHost } from './components/Toast'
import { WidgetShell } from './components/WidgetShell'
import { TodoWidget } from './widgets/TodoWidget'
import { CalendarWidget } from './widgets/CalendarWidget'
import { NotesWidget } from './widgets/NotesWidget'
import { ClockWidget } from './widgets/ClockWidget'
import { ControlCenter } from './windows/ControlCenter'
import { QuickPanel } from './windows/QuickPanel'

type Route =
  | { type: 'widget'; id: string }
  | { type: 'control'; tab: string }
  | { type: 'quick'; mode: 'add' | 'search' }

function parseRoute(): Route {
  const raw = window.location.hash.replace(/^#\/?/, '')
  const [head, tail] = raw.split('/')
  if (head === 'widget' && tail) return { type: 'widget', id: tail }
  if (head === 'quick') return { type: 'quick', mode: tail === 'search' ? 'search' : 'add' }
  return { type: 'control', tab: tail || 'widgets' }
}

function WidgetHost({ id }: { id: string }) {
  const { state, error } = useAppReady(id)

  const kind = state?.db.widgets.find((w) => w.id === id)?.kind

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F5' || (e.ctrlKey && e.key === 'r')) e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  if (error) return <div className="loading">加载失败：{error}</div>
  if (!state) return null
  const cfg = state.db.widgets.find((w) => w.id === id)
  if (!cfg) return <div className="loading">这个插件已经不存在了</div>

  if (!kind) return null

  switch (cfg.kind) {
    case 'todo': return <TodoWidget cfg={cfg} />
    case 'calendar': return <CalendarWidget cfg={cfg} />
    case 'notes': return <NotesWidget cfg={cfg} />
    case 'clock': return <ClockWidget cfg={cfg} />
    default: return <WidgetShell cfg={cfg}><div className="empty">未知插件</div></WidgetShell>
  }
}

export function App() {
  const route = parseRoute()
  const { state } = useAppReady(route.type === 'widget' ? route.id : null)

  // 撤销 / 恢复的快捷键与提示条对三种窗口一视同仁（挂件 / 控制台 / 快速面板）
  useHistoryHotkeys()

  let body: ReactNode
  if (route.type === 'widget') body = <WidgetHost id={route.id} />
  else if (route.type === 'quick') body = <QuickPanel mode={route.mode} />
  else if (!state) body = <div className="loading">加载中…</div>
  else body = <ControlCenter initialTab={route.tab} />

  return (
    <>
      {body}
      <ToastHost />
    </>
  )
}

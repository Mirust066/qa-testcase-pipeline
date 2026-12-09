import { useEffect, type CSSProperties, type ReactNode } from 'react'
import type { WidgetConfig } from '@shared/types'
import { call, useWindowResize } from '../api'
import { useResolvedTheme } from '../lib/theme'
import { Icon } from './Icon'

const DIRS = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as const

export function WidgetShell({
  cfg,
  children,
  headerExtra
}: {
  cfg: WidgetConfig
  children: ReactNode
  headerExtra?: ReactNode
}) {
  const theme = useResolvedTheme(cfg)
  const startResize = useWindowResize()

  /**
   * 以配置为准同步一次鼠标忽略状态。
   * 关键：关闭穿透后必须把窗口恢复成可接收鼠标，否则窗口就"死"了。
   * （标题栏悬停解锁由主进程轮询光标实现，见 windows.ts tickClickThrough）
   */
  useEffect(() => {
    void call('window:ignoreMouse', cfg.id, cfg.clickThrough)
  }, [cfg.clickThrough, cfg.id])

  return (
    <div
      className={`widget theme-${theme}`}
      style={{ '--accent': cfg.accent, '--font-size': `${cfg.fontSize}px`, '--w-opacity': cfg.opacity } as CSSProperties}
    >
      <div className="widget-head">
        <span
          className={`dot ${cfg.clickThrough ? 'hollow' : ''}`}
          title={cfg.clickThrough ? '点击穿透中：鼠标停在标题栏可恢复可点，或在控制台/托盘关掉' : undefined}
        />
        <span className="head-title">{cfg.title}</span>
        {headerExtra}
        <div className="head-actions">
          <button
            className={`icon-btn ${cfg.alwaysOnTop ? 'on' : ''}`}
            title={cfg.alwaysOnTop ? '已置顶（点击取消）' : '置顶显示'}
            onClick={() => call('widget:update', cfg.id, { alwaysOnTop: !cfg.alwaysOnTop })}
          >
            <Icon name="pin" size={12} />
          </button>
          <button className="icon-btn" title="更多" onClick={() => call('window:menu', cfg.id)}>
            <Icon name="dots" size={13} strokeWidth={2.4} />
          </button>
        </div>
      </div>
      <div className="widget-body">{children}</div>
      {DIRS.map((d) => (
        <div key={d} className={`rz rz-${d}`} onPointerDown={startResize(d)} />
      ))}
    </div>
  )
}


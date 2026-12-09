import { useState } from 'react'
import type { CalendarView, ThemeMode, WidgetConfig, WidgetKind } from '@shared/types'
import { call, useApp } from '../api'
import { Icon } from '../components/Icon'

const KIND_LABEL: Record<WidgetKind, string> = { todo: '待办', calendar: '日历', notes: '便签', clock: '天气' }
const KIND_FULL: Record<WidgetKind, string> = { todo: '待办清单', calendar: '日历', notes: '便签', clock: '时间天气' }
const KIND_ICON: Record<WidgetKind, string> = { todo: 'todo', calendar: 'calendar', notes: 'notes', clock: 'clock' }
const VIEW_LABEL: Record<CalendarView, string> = { month: '月视图', week: '周视图', day: '日视图', agenda: '列表视图', gantt: '甘特视图' }

function situationOf(w: WidgetConfig, lists: { id: string; name: string }[], noteCount: number): string {
  switch (w.kind) {
    case 'todo': {
      const l = lists.find((x) => x.id === w.listId)
      return l ? `只看「${l.name}」` : '全部清单'
    }
    case 'notes':
      return w.noteId ? '固定显示一张便签' : `便签列表 · ${noteCount} 张`
    case 'calendar':
      return VIEW_LABEL[w.calendarView]
    default:
      return '时钟 · 农历 · 天气'
  }
}

export function PluginPanel() {
  const app = useApp()!
  const db = app.db
  const widgets = db.widgets
  const [openId, setOpenId] = useState<string | null>(null)
  const thru = widgets.filter((w) => w.clickThrough).length

  const up = (w: WidgetConfig, patch: Partial<WidgetConfig>) => call('widget:update', w.id, patch)

  return (
    <>
      <h2>插件</h2>
      <div className="hint">
        每个插件是一个贴在桌面上的透明窗口。点一行展开它自己的设置，改完立即生效。
      </div>

      {thru > 0 && (
        <div className="notice">
          <Icon name="info" size={14} />
          <span>有 {thru} 个插件开着「点击穿透」，鼠标点不到它们。鼠标停在那个插件标题栏可临时恢复，或在这里关掉。</span>
          <button className="btn sm" onClick={() => call('widget:clearClickThrough')}>全部关掉</button>
        </div>
      )}

      <div className="plist-head">
        <h3 style={{ margin: 0 }}>已放置 {widgets.length}</h3>
        <span style={{ flex: '1 1 auto' }} />
        <span className="plist-add">
          {(Object.keys(KIND_LABEL) as WidgetKind[]).map((k) => {
            const has = widgets.some((w) => w.kind === k)
            return (
              <button
                key={k}
                className="btn sm"
                disabled={has}
                title={has ? `已有${KIND_FULL[k]}，每种插件只需一个` : `添加${KIND_FULL[k]}`}
                onClick={() => call('widget:create', k)}
              >
                ＋ {KIND_LABEL[k]}
              </button>
            )
          })}
        </span>
      </div>

      <div className="card">
        {widgets.length === 0 && (
          <div className="row-item">
            <div className="ri-main"><div className="ri-sub">还没有插件，点右上角「＋ 待办 / 日历 / 便签 / 天气」加一个。</div></div>
          </div>
        )}
        {widgets.map((w) => {
          const open = openId === w.id
          return (
            <div className={`pcard ${w.visible ? '' : 'off'}`} key={w.id}>
              <div className="pcard-head" onClick={() => setOpenId(open ? null : w.id)}>
                <span className="prow-ico"><Icon name={KIND_ICON[w.kind]} size={16} /></span>
                <span className="prow-main">
                  <span className="prow-title">
                    {w.title}
                    {w.title !== KIND_FULL[w.kind] && <span className="prow-kind">{KIND_FULL[w.kind]}</span>}
                  </span>
                  <span className="prow-sub">
                    {situationOf(w, db.lists, db.notes.length)} · {w.bounds.width}×{w.bounds.height}
                  </span>
                </span>

                <span className="prow-chips" onClick={(e) => e.stopPropagation()}>
                  <button
                    className={`wchip ${w.alwaysOnTop ? 'on' : ''}`}
                    title="始终显示在其他窗口之上"
                    onClick={() => up(w, { alwaysOnTop: !w.alwaysOnTop })}
                  >
                    置顶
                  </button>
                  <button
                    className={`wchip ${w.clickThrough ? 'on warn' : ''}`}
                    title="鼠标点穿这个插件；开着时鼠标停在标题栏可恢复"
                    onClick={() => up(w, { clickThrough: !w.clickThrough })}
                  >
                    穿透
                  </button>
                  <button
                    className={`pill ${w.visible ? 'on' : ''}`}
                    title={w.visible ? '点一下收起' : '点一下显示'}
                    onClick={() => call(w.visible ? 'widget:hide' : 'widget:show', w.id)}
                  >
                    {w.visible ? '显示中' : '已隐藏'}
                  </button>
                </span>

                <span className="pcard-chev"><Icon name={open ? 'minus' : 'plus'} size={12} /></span>
              </div>

              {open && (
                <div className="pcard-body">
                  <div className="pfield">
                    <span className="pfield-label">透明度</span>
                    <input
                      className="range"
                      type="range"
                      min={30}
                      max={100}
                      value={Math.round(w.opacity * 100)}
                      onChange={(e) => up(w, { opacity: Number(e.target.value) / 100 })}
                    />
                    <b className="pfield-val">{Math.round(w.opacity * 100)}%</b>
                  </div>
                  <div className="pfield">
                    <span className="pfield-label">字号</span>
                    <input
                      className="range"
                      type="range"
                      min={11}
                      max={20}
                      value={w.fontSize}
                      onChange={(e) => up(w, { fontSize: Number(e.target.value) })}
                    />
                    <b className="pfield-val">{w.fontSize}px</b>
                  </div>

                  {w.kind === 'todo' && (
                    <div className="pfield">
                      <span className="pfield-label">显示内容</span>
                      <select
                        className="ctl-select"
                        value={w.listId ?? 'all'}
                        onChange={(e) => up(w, { listId: e.target.value === 'all' ? null : e.target.value })}
                      >
                        <option value="all">全部清单</option>
                        {db.lists.map((l) => (
                          <option key={l.id} value={l.id}>{l.name}</option>
                        ))}
                      </select>
                    </div>
                  )}
                  {w.kind === 'notes' && (
                    <div className="pfield">
                      <span className="pfield-label">显示内容</span>
                      <select
                        className="ctl-select"
                        value={w.noteId ?? 'list'}
                        onChange={(e) => up(w, { noteId: e.target.value === 'list' ? null : e.target.value })}
                      >
                        <option value="list">便签列表</option>
                        {db.notes.map((n) => (
                          <option key={n.id} value={n.id}>{n.title || '无标题'}</option>
                        ))}
                      </select>
                    </div>
                  )}
                  {w.kind === 'calendar' && (
                    <div className="pfield">
                      <span className="pfield-label">默认视图</span>
                      <select
                        className="ctl-select"
                        value={w.calendarView}
                        onChange={(e) => up(w, { calendarView: e.target.value as CalendarView })}
                      >
                        {Object.entries(VIEW_LABEL).map(([k, v]) => (
                          <option key={k} value={k}>{v}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div className="pfield">
                    <span className="pfield-label">主题</span>
                    <select
                      className="ctl-select"
                      value={w.theme}
                      onChange={(e) => up(w, { theme: e.target.value as ThemeMode })}
                    >
                      <option value="auto">跟随应用</option>
                      <option value="dark">深色</option>
                      <option value="light">浅色</option>
                    </select>
                  </div>



                  <div className="pchips">
                    <button
                      className="btn sm"
                      onClick={() =>
                        up(w, {
                          bounds: {
                            x: Math.round((window.screen.width - w.bounds.width) / 2),
                            y: Math.round((window.screen.height - w.bounds.height) / 2),
                            width: w.bounds.width,
                            height: w.bounds.height
                          }
                        })
                      }
                    >
                      挪到屏幕中间
                    </button>
                    <button className="btn sm danger" onClick={() => call('widget:remove', w.id)}>移除</button>
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>

      <h3>插件之间的联动</h3>
      <div className="card">
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">日历格子里显示天气图标</div>
            <div className="ri-sub">关掉后日历只显示日期与日程</div>
          </div>
          <button
            className={`switch ${db.settings.calendarWeather ? 'on' : ''}`}
            onClick={() => call('settings:update', { calendarWeather: !db.settings.calendarWeather })}
          />
        </div>
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">待办 → 日历：拖进格子变日程</div>
            <div className="ri-sub">在日历里展开「待安排的待办」拖到日期，同时写回待办目标日</div>
          </div>
          <span className="badge y">已启用</span>
        </div>
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">日程到点提醒</div>
            <div className="ri-sub">日程开始时间到了弹系统通知；待办的提醒时间同样生效</div>
          </div>
          <span className="badge y">已启用</span>
        </div>
      </div>
    </>
  )
}

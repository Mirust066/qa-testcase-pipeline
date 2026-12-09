import { useEffect, useState } from 'react'
import type { ThemeMode, WidgetKind, WeatherCity, UpdateStatus, GitlabStatus } from '@shared/types'
import { call, useApp } from '../api'
import { useResolvedTheme } from '../lib/theme'
import { Icon } from '../components/Icon'
import { Md } from '../components/Md'
import { PluginPanel } from './PluginPanel'
import { ymd, newerUpdateNotes } from '@shared/util'

const KIND_LABEL: Record<WidgetKind, string> = {
  todo: '待办清单',
  calendar: '日历',
  notes: '便签',
  clock: '时间天气'
}
const KIND_ICON: Record<WidgetKind, string> = { todo: 'todo', calendar: 'calendar', notes: 'notes', clock: 'clock' }
const KIND_DESC: Record<WidgetKind, string> = {
  todo: '极简待办清单：标签分类、拖拽排序、日期倒数、重复事项、提醒。',
  calendar: '月 / 周 / 日 / 列表四种视图，节假日与天气，把待办拖进日历变日程。',
  notes: '极简文本便签：多张便签、自动保存、标签、颜色、置顶。',
  clock: '数字时钟 + 日期 + 农历 + 实时天气与 7 天预报。'
}

interface NavItem { key: string; label: string; ic: string }

/** 分组只是视觉上的小标题，点进去每个页签只管一件事 */
const NAV: { group: string; items: NavItem[] }[] = [
  {
    group: '插件',
    items: [
      { key: 'widgets', label: '插件', ic: 'grid' },
      { key: 'lists', label: '清单', ic: 'list' }
    ]
  },
  {
    group: '全局',
    items: [
      { key: 'appearance', label: '外观', ic: 'half' },
      { key: 'weather', label: '天气', ic: 'sun' }
    ]
  },
  {
    group: '我的',
    items: [
      { key: 'account', label: '账号', ic: 'user' },
      { key: 'data', label: '数据', ic: 'swap' },
      { key: 'about', label: '关于', ic: 'info' }
    ]
  }
]

const TAB_KEYS = NAV.flatMap((g) => g.items.map((i) => i.key))

/** 老页签 key → 新页签；顺手带上要滚过去的锚点 */
function resolveTab(key: string): { tab: string; anchor: string | null } {
  switch (key) {
    case 'lark': return { tab: 'account', anchor: 'sect-lark' }
    case 'gitlab': return { tab: 'account', anchor: 'sect-gitlab' }
    case 'update': return { tab: 'about', anchor: 'sect-update' }
    case 'welcome': return { tab: 'welcome', anchor: null }
    default:
      return TAB_KEYS.includes(key) ? { tab: key, anchor: null } : { tab: 'widgets', anchor: null }
  }
}

/** 页内小节标题：独立页用 h2，并进别的页签时用小节样式 */
function PanelTitle({ nested, children }: { nested?: boolean; children: React.ReactNode }) {
  return nested ? <h3 className="sect-title">{children}</h3> : <h2>{children}</h2>
}

export function ControlCenter({ initialTab }: { initialTab: string }) {
  const app = useApp()
  const [tab, setTab] = useState(resolveTab(initialTab || 'widgets').tab)
  const theme = useResolvedTheme()

  /** 从托盘 / 通知跳过来时，滚到对应小节 */
  const goAnchor = (anchor: string | null) => {
    if (!anchor) return
    setTimeout(() => {
      document.getElementById(anchor)?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    }, 80)
  }

  useEffect(() => {
    goAnchor(resolveTab(initialTab || 'widgets').anchor)
    const off = window.ystrip.onCommand((cmd) => {
      if (cmd.type === 'control:tab' && typeof cmd.tab === 'string') {
        const r = resolveTab(cmd.tab)
        setTab(r.tab)
        goAnchor(r.anchor)
      }
    })
    return off
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!app) return <div className="loading">加载中…</div>

  return (
    <div className={`shell theme-${theme}`}>
      <div className="shell-titlebar">
        <span className="logo" />
        <span className="name">黄条</span>
        <span className="ver">v{app.boot.version}</span>
        <span className="spacer" />
        <button className="win-btn" title="最小化" onClick={() => call('window:minimize')}>
          <Icon name="minus" size={13} />
        </button>
        <button className="win-btn close" title="关闭" onClick={() => call('window:close')}>
          <Icon name="close" size={13} />
        </button>
      </div>
      <div className="shell-main">
        <div className="shell-nav">
          {NAV.map((g) => (
            <div className="nav-group" key={g.group}>
              <div className="nav-group-title">{g.group}</div>
              {g.items.map((t) => (
                <button key={t.key} className={`nav-item ${tab === t.key ? 'on' : ''}`} onClick={() => setTab(t.key)}>
                  <span className="ic"><Icon name={t.ic} size={15} /></span>
                  {t.label}
                </button>
              ))}
            </div>
          ))}
          <div style={{ flex: '1 1 auto' }} />
          <button className="nav-item" onClick={() => call('app:hideAll')}>
            <span className="ic"><Icon name="half" size={15} /></span> 隐藏全部插件
          </button>
          <button className="nav-item" onClick={() => call('app:quit')}>
            <span className="ic"><Icon name="power" size={15} /></span> 退出黄条
          </button>
        </div>
        <div className="shell-content">
          {tab === 'welcome' && <WelcomePanel onGo={setTab} />}
          {tab === 'widgets' && <PluginPanel />}
          {tab === 'lists' && <ListsPanel />}
          {tab === 'appearance' && <AppearancePanel />}
          {tab === 'weather' && <WeatherPanel />}
          {tab === 'account' && (
            <>
              <h2>账号</h2>
              <div className="hint">
                这里放需要登录的外部服务。登录信息只存在这台机器上（系统加密），不会上传到别处。
              </div>
              <div className="sect" id="sect-lark"><LarkPanel nested /></div>
              <div className="sect" id="sect-gitlab"><GitlabPanel nested /></div>
            </>
          )}
          {tab === 'data' && <DataPanel />}
          {tab === 'about' && (
            <>
              <h2>关于</h2>
              <div className="hint">
                黄条是一个透明桌面插件应用：待办、日历、便签、时间天气四类插件贴在壁纸上，不抢焦点、不挡视线。
                交互参考了「小黄条」，代码为独立实现。
              </div>
              <div className="sect" id="sect-update"><UpdatePanel nested onGo={setTab} /></div>
              <div className="sect" id="sect-about"><AboutPanel nested /></div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/* -------------------------------- 新手引导 -------------------------------- */

function WelcomePanel({ onGo }: { onGo: (t: string) => void }) {
  const items: [string, string, string][] = [
    ['todo', '待办清单', '一句话记下来，支持 [标签]、日期倒数、重复与提醒。'],
    ['calendar', '日历', '月/周/日/列表四种视图，显示节假日与天气，待办拖进格子就变成日程。'],
    ['notes', '便签', '多张便签贴在桌面，随手写，自动保存。'],
    ['clock', '时间天气', '大号时钟 + 农历 + 实时天气和 7 天预报。']
  ]
  return (
    <>
      <h2>欢迎使用黄条</h2>
      <div className="hint">
        把待办、日历、便签、天气时间做成透明的桌面插件，贴在壁纸上，随手就能看见、随手就能记。
      </div>
      <div className="card" style={{ padding: '4px 0' }}>
        {items.map(([ic, name, desc]) => (
          <div className="row-item" key={name}>
            <span style={{ width: 24, display: 'inline-flex', justifyContent: 'center', opacity: 0.8 }}>
              <Icon name={ic} size={18} />
            </span>
            <div className="ri-main">
              <div className="ri-title">{name}</div>
              <div className="ri-sub">{desc}</div>
            </div>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 10, marginTop: 18 }}>
        <button className="btn y" onClick={() => onGo('widgets')}>去放置插件</button>
        <button className="btn" onClick={() => onGo('appearance')}>调整外观</button>
      </div>
      <h3>几个快捷操作</h3>
      <div className="hint" style={{ marginBottom: 0 }}>
        插件标题栏可拖动；边角拖动可改大小；<span className="kbd">Alt</span> + <span className="kbd">Q</span> 一键隐藏全部插件；
        右键托盘图标可以开关插件、退出。
      </div>
    </>
  )
}

/* --------------------------------- 清单管理 -------------------------------- */

const SWATCHES = ['#FFD84D', '#7CC6FF', '#A8E6A3', '#FFB4A2', '#C7B9FF', '#FF9ECD']

function ListsPanel({ nested }: { nested?: boolean }) {
  const app = useApp()!
  const lists = [...app.db.lists].sort((a, b) => a.order - b.order)
  const [name, setName] = useState('')

  return (
    <>
      <PanelTitle nested={nested}>清单</PanelTitle>
      <div className="hint">待办按清单分组。每个清单可以设一个默认标签，新增待办时会自动贴上。</div>

      <div className="card">
        {lists.map((l) => {
          const count = app.db.todos.filter((t) => t.listId === l.id && !t.done).length
          return (
            <div className="row-item" key={l.id}>
              <span
                style={{ width: 10, height: 10, borderRadius: '50%', background: l.color, flex: '0 0 auto', cursor: 'pointer' }}
                title="换个颜色"
                onClick={() => {
                  const next = SWATCHES[(SWATCHES.indexOf(l.color) + 1) % SWATCHES.length]
                  call('list:update', l.id, { color: next })
                }}
              />
              <div className="ri-main">
                <input
                  className="inline-input"
                  defaultValue={l.name}
                  onBlur={(e) => {
                    const v = e.target.value.trim()
                    if (v && v !== l.name) call('list:update', l.id, { name: v })
                  }}
                />
                <div className="ri-sub">{count} 个未完成</div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 10.5, opacity: 0.4 }}>默认标签</span>
                <input
                  className="ctl-input"
                  style={{ width: 90, height: 26 }}
                  defaultValue={l.defaultTag}
                  onBlur={(e) => call('list:update', l.id, { defaultTag: e.target.value.trim() })}
                />
              </div>
              <button className="btn sm danger" onClick={() => call('list:delete', l.id)}>删除</button>
            </div>
          )
        })}
      </div>

      <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
        <input
          className="ctl-input"
          style={{ width: 200 }}
          placeholder="新清单名称"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={async (e) => {
            if (e.key === 'Enter' && name.trim()) {
              await call('list:create', name.trim())
              setName('')
            }
          }}
        />
        <button
          className="btn y"
          onClick={async () => {
            if (!name.trim()) return
            await call('list:create', name.trim())
            setName('')
          }}
        >
          新建清单
        </button>
      </div>
    </>
  )
}

/* --------------------------------- 外观设置 -------------------------------- */

function AppearancePanel() {
  const app = useApp()!
  const s = app.db.settings

  return (
    <>
      <h2>外观</h2>
      <div className="hint">主题、字号、日历排布。单个插件的透明度和字号在上面「插件」里单独调。</div>

      <h3>日历时间轴</h3>
      <div className="hint">周视图和日视图的时间线范围。上班时段会铺一层底色，午休时段用斜纹区分。</div>
      <div className="card">
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">上班 / 下班</div>
            <div className="ri-sub">时间轴默认展示这个区间前后各一小时</div>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              className="ctl-input" style={{ width: 78 }} type="time" value={s.workStart ?? '10:00'}
              onChange={(e) => call('settings:update', { workStart: e.target.value || '10:00' })}
            />
            <span style={{ color: 'var(--muted)', fontSize: 11 }}>–</span>
            <input
              className="ctl-input" style={{ width: 78 }} type="time" value={s.workEnd ?? '19:00'}
              onChange={(e) => call('settings:update', { workEnd: e.target.value || '19:00' })}
            />
          </div>
        </div>
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">午休</div>
            <div className="ri-sub">这段时间在时间轴上用斜纹标出来</div>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input
              className="ctl-input" style={{ width: 78 }} type="time" value={s.lunchStart ?? '13:00'}
              onChange={(e) => call('settings:update', { lunchStart: e.target.value || '13:00' })}
            />
            <span style={{ color: 'var(--muted)', fontSize: 11 }}>–</span>
            <input
              className="ctl-input" style={{ width: 78 }} type="time" value={s.lunchEnd ?? '14:00'}
              onChange={(e) => call('settings:update', { lunchEnd: e.target.value || '14:00' })}
            />
          </div>
        </div>
      </div>

      <h3>全局</h3>
      <div className="card">
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">主题</div><div className="ri-sub">跟随系统会在深浅色之间自动切换</div></div>
          <select className="ctl-select" value={s.theme} onChange={(e) => call('settings:update', { theme: e.target.value as ThemeMode })}>
            <option value="auto">跟随系统</option>
            <option value="dark">深色（透明）</option>
            <option value="light">浅色（透明）</option>
          </select>
        </div>
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">每周起始日</div><div className="ri-sub">影响日历排布</div></div>
          <select
            className="ctl-select"
            value={String(s.weekStart)}
            onChange={(e) => call('settings:update', { weekStart: Number(e.target.value) as 0 | 1 })}
          >
            <option value="1">星期一</option>
            <option value="0">星期日</option>
          </select>
        </div>
      </div>

      <h3>时钟与日历</h3>
      <div className="card">
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">24 小时制</div><div className="ri-sub">关闭后显示上午 / 下午</div></div>
          <button
            className={`switch ${s.hourFormat === '24' ? 'on' : ''}`}
            onClick={() => call('settings:update', { hourFormat: s.hourFormat === '24' ? '12' : '24' })}
          />
        </div>
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">显示秒数</div></div>
          <button className={`switch ${s.clockSeconds ? 'on' : ''}`} onClick={() => call('settings:update', { clockSeconds: !s.clockSeconds })} />
        </div>
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">日历显示节假日与调休</div><div className="ri-sub">放假日与补班日都会标出来</div></div>
          <button className={`switch ${s.showHoliday ? 'on' : ''}`} onClick={() => call('settings:update', { showHoliday: !s.showHoliday })} />
        </div>
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">日历上显示天气图标</div></div>
          <button className={`switch ${s.calendarWeather ? 'on' : ''}`} onClick={() => call('settings:update', { calendarWeather: !s.calendarWeather })} />
        </div>
      </div>

      <h3>待办倒数</h3>
      <div className="card">
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">剩余时间按工作日算</div>
            <div className="ri-sub">
              {s.countdownWorkdays ?? false
                ? '显示「还有 3 个工作日」：跳过周末，有调休数据时也算上法定假期与补班'
                : '显示「还有 5 天」：按自然日算，含周末'}
            </div>
          </div>
          <button
            className={`switch ${s.countdownWorkdays ? 'on' : ''}`}
            onClick={() => call('settings:update', { countdownWorkdays: !(s.countdownWorkdays ?? false) })}
          />
        </div>
      </div>
    </>
  )
}
/* -------------------------------- 飞书日历 -------------------------------- */

interface LarkStatus {
  appId: string
  builtin?: boolean
  hasSecret: boolean
  loggedIn: boolean
  userName: string | null
  lastSyncAt: number | null
}

interface DeviceAuth {
  deviceCode: string
  userCode: string
  verificationUrl: string
  expiresIn: number
  interval: number
}

function LarkPanel({ nested }: { nested?: boolean }) {
  const app = useApp()!
  const s = app.db.settings
  const [appId, setAppId] = useState(s.larkAppId ?? '')
  const [secret, setSecret] = useState('')
  const [st, setSt] = useState<LarkStatus | null>(null)
  const [dev, setDev] = useState<DeviceAuth | null>(null)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const loadStatus = async () => {
    try { setSt(await call<LarkStatus>('lark:status')) } catch { /* ignore */ }
  }

  useEffect(() => { void loadStatus() }, [])

  // 拿到 deviceCode 后按 interval 轮询
  useEffect(() => {
    if (!dev) return
    let cancelled = false
    const timer = setInterval(async () => {
      try {
        const r = await call<{ state: string; userName?: string | null }>('lark:pollLogin', dev.deviceCode)
        if (cancelled) return
        if (r.state === 'ok') {
          setDev(null)
          setMsg(`已登录：${r.userName ?? '飞书用户'}`)
          await loadStatus()
          void call('db:get')
        }
      } catch (e) {
        if (cancelled) return
        setDev(null)
        setErr(String(e instanceof Error ? e.message : e))
      }
    }, Math.max(3, dev.interval) * 1000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [dev])

  const saveApp = async () => {
    setErr(''); setMsg('')
    if (!appId.trim()) { setErr('请填写 App ID'); return }
    if (!secret.trim() && !st?.hasSecret) { setErr('请填写 App Secret'); return }
    setBusy(true)
    try {
      await call('lark:setApp', appId.trim(), secret.trim())
      setSecret('')
      setMsg('已保存')
      await loadStatus()
    } catch (e) {
      setErr(String(e instanceof Error ? e.message : e))
    } finally { setBusy(false) }
  }

  const startLogin = async () => {
    setErr(''); setMsg(''); setBusy(true)
    try {
      const d = await call<DeviceAuth>('lark:startLogin')
      setDev(d)
      setMsg('')
    } catch (e) {
      setErr(String(e instanceof Error ? e.message : e))
    } finally { setBusy(false) }
  }

  const doSync = async () => {
    setErr(''); setMsg(''); setBusy(true)
    try {
      const r = await call<{ count: number; calendars: { name: string }[] }>('lark:sync')
      setMsg(`同步完成：${r.count} 个日程，来自 ${r.calendars.length} 个日历`)
      await loadStatus()
    } catch (e) {
      setErr(String(e instanceof Error ? e.message : e))
    } finally { setBusy(false) }
  }

  const doLogout = async () => {
    await call('lark:logout')
    setDev(null); setMsg('已退出登录'); setErr('')
    await loadStatus()
  }

  const fmtTime = (ts: number | null) =>
    ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '从未'

  return (
    <>
      <PanelTitle nested={nested}>飞书日历</PanelTitle>
      <div className="hint">
        登录后每天定时把飞书日程同步到日历插件里，<b>只读</b>：不会修改或删除飞书上的任何日程。
        只需要一个权限 <code>calendar:calendar:readonly</code>。
      </div>

      {st?.builtin ? (
        <div className="card">
          <div className="row-item">
            <div className="ri-main">
              <div className="ri-title">应用凭据已内置</div>
              <div className="ri-sub">分发版自带应用信息，你只需要登录授权自己的账号</div>
            </div>
          </div>
        </div>
      ) : (
      <div className="card">
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">应用凭据</div>
            <div className="ri-sub">在飞书开放平台 → 你的应用 → 凭证与基础信息里获取</div>
          </div>
        </div>
        <div className="row-item">
          <span style={{ width: 74, fontSize: 11, color: 'var(--muted)' }}>App ID</span>
          <input
            className="ctl-input"
            style={{ flex: '1 1 auto' }}
            value={appId}
            placeholder="cli_xxxxxxxxxxxxxxxx"
            onChange={(e) => setAppId(e.target.value)}
          />
        </div>
        <div className="row-item">
          <span style={{ width: 74, fontSize: 11, color: 'var(--muted)' }}>App Secret</span>
          <input
            className="ctl-input"
            style={{ flex: '1 1 auto' }}
            type="password"
            value={secret}
            placeholder={st?.hasSecret ? '已保存（留空则不修改）' : '应用密钥'}
            onChange={(e) => setSecret(e.target.value)}
          />
        </div>
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-sub">密钥用系统级加密（DPAPI）保存在本机，不进 store.json、不上传。</div>
          </div>
          <button className="btn sm y" disabled={busy} onClick={() => void saveApp()}>保存</button>
        </div>
      </div>
      )}

      <div className="card" style={{ marginTop: 12 }}>
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">
              {st?.loggedIn ? `已登录：${st.userName ?? '飞书用户'}` : '未登录'}
            </div>
            <div className="ri-sub">上次同步：{fmtTime(st?.lastSyncAt ?? null)}</div>
          </div>
          {st?.loggedIn ? (
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn sm y" disabled={busy} onClick={() => void doSync()}>立即同步</button>
              <button className="btn sm" disabled={busy} onClick={() => void doLogout()}>退出登录</button>
            </div>
          ) : (
            <button className="btn sm y" disabled={busy} onClick={() => void startLogin()}>登录飞书</button>
          )}
        </div>

        {dev && (
          <div className="row-item" style={{ alignItems: 'flex-start' }}>
            <div className="ri-main" style={{ gap: 6 }}>
              <div className="ri-title">在浏览器里打开下面的链接并确认</div>
              <a
                href={dev.verificationUrl}
                onClick={(e) => { e.preventDefault(); void call('lark:openUrl', dev.verificationUrl) }}
                style={{ fontSize: 11.5, color: 'var(--accent)', wordBreak: 'break-all' }}
              >
                {dev.verificationUrl}
              </a>
              <div className="ri-sub">
                配对码 <b style={{ fontSize: 15, letterSpacing: 1 }}>{dev.userCode}</b>
                ，{Math.round(dev.expiresIn / 60)} 分钟内有效，确认后自动完成登录
              </div>
            </div>
            <button
              className="btn sm"
              onClick={() => { void navigator.clipboard.writeText(dev.verificationUrl); setMsg('链接已复制') }}
            >
              复制链接
            </button>
          </div>
        )}
      </div>

      {msg && <div className="hint" style={{ color: 'var(--accent)', marginTop: 10 }}>{msg}</div>}
      {err && <div className="hint" style={{ color: '#ff9c8b', marginTop: 10 }}>{err}</div>}
    </>
  )
}

function WeatherPanel({ nested }: { nested?: boolean }) {
  const app = useApp()!
  const s = app.db.settings
  const [q, setQ] = useState('')
  const [results, setResults] = useState<WeatherCity[]>([])
  const [busy, setBusy] = useState(false)
  const [searched, setSearched] = useState(false)

  const search = async () => {
    if (!q.trim()) return
    setBusy(true)
    setSearched(true)
    try {
      setResults(await call<WeatherCity[]>('weather:search', q.trim()))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <PanelTitle nested={nested}>天气</PanelTitle>
      <div className="hint">天气数据来自 Open-Meteo，不需要 API Key。城市设置后时钟插件与日历共用同一个位置。</div>

      <h3>当前城市</h3>
      <div className="card">
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">{s.weatherCity ? s.weatherCity.name : '未设置'}</div>
            <div className="ri-sub">
              {s.weatherCity ? s.weatherCity.admin || '—' : '搜索一个城市'}
            </div>
          </div>
          <select
            className="ctl-select"
            value={s.weatherUnits}
            onChange={(e) => call('settings:update', { weatherUnits: e.target.value as 'c' | 'f' })}
          >
            <option value="c">摄氏度 °C</option>
            <option value="f">华氏度 °F</option>
          </select>
        </div>
      </div>

      <h3>换个城市</h3>
      <div style={{ display: 'flex', gap: 8 }}>
        <input
          className="ctl-input"
          style={{ width: 220 }}
          placeholder="输入城市名，例如 杭州 / Tokyo"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void search() }}
        />
        <button className="btn" disabled={busy} onClick={() => void search()}>{busy ? '搜索中…' : '搜索'}</button>
      </div>
      {searched && !busy && results.length === 0 && (
        <div className="hint" style={{ marginTop: 10 }}>没有找到这个城市，换个写法试试（例如只输入市名）。</div>
      )}
      {results.length > 0 && (
        <div className="card" style={{ marginTop: 12 }}>
          {results.map((c) => (
            <div className="row-item" key={`${c.latitude},${c.longitude}`}>
              <div className="ri-main">
                <div className="ri-title">{c.name}</div>
                <div className="ri-sub">{c.admin}</div>
              </div>
              <button
                className="btn sm y"
                onClick={async () => {
                  await call('weather:setCity', c)
                  setResults([])
                  setQ('')
                  setSearched(false)
                }}
              >
                使用
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

/* --------------------------------- 数据面板 -------------------------------- */

function DataPanel({ nested }: { nested?: boolean }) {
  const app = useApp()!
  const s = app.db.settings
  const [msg, setMsg] = useState('')
  const [backups, setBackups] = useState<{ name: string; at: number; size: number }[]>([])

  const loadBackups = async () => {
    setBackups(await call<{ name: string; at: number; size: number }[]>('backup:list'))
  }
  useEffect(() => { void loadBackups() }, [])

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      const r = await fn()
      if (r) setMsg(ok)
    } catch (e) {
      setMsg(`失败：${String(e)}`)
    }
  }

  return (
    <>
      <PanelTitle nested={nested}>数据</PanelTitle>
      <div className="hint">
        所有数据都保存在本机一个 JSON 文件里，随时可以导出带走。想做多端同步，把数据目录放进同步盘也可以。
      </div>

      <h3>备份与恢复</h3>
      <div className="card">
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">导出全部数据</div>
            <div className="ri-sub">
              {app.db.lists.length} 个清单 · {app.db.todos.length} 条待办 · {app.db.notes.length} 张便签 · {app.db.events.length} 个日程
            </div>
          </div>
          <button className="btn y" onClick={() => void run(() => call('data:export'), '已导出')}>导出 JSON</button>
        </div>
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">从 JSON 导入</div><div className="ri-sub">会覆盖当前全部数据</div></div>
          <button className="btn" onClick={() => void run(() => call('data:import'), '已导入')}>选择文件</button>
        </div>
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">数据文件位置</div><div className="ri-sub" style={{ wordBreak: 'break-all' }}>{app.boot.storePath}</div></div>
          <button className="btn sm" onClick={() => call('app:openStoreFolder')}>打开目录</button>
        </div>
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">恢复默认数据</div><div className="ri-sub">清空所有待办、便签与日程</div></div>
          <button className="btn sm danger" onClick={() => void run(() => call('data:reset'), '已恢复')}>恢复默认</button>
        </div>
      </div>

      <h3>自动备份（保留最近 14 份）</h3>
      <div className="card">
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">立即备份一份</div>
            <div className="ri-sub">
              {backups.length ? `已有 ${backups.length} 份快照` : '还没有快照'} · 启动时与每 6 小时自动备份
            </div>
          </div>
          <button
            className="btn sm y"
            onClick={async () => {
              await call('backup:now')
              await loadBackups()
              setMsg('已备份')
            }}
          >
            立即备份
          </button>
        </div>
        {backups.slice(0, 6).map((b) => (
          <div className="row-item" key={b.name}>
            <div className="ri-main">
              <div className="ri-title">{new Date(b.at).toLocaleString('zh-CN')}</div>
              <div className="ri-sub">{b.name} · {Math.round(b.size / 1024)} KB</div>
            </div>
            <button
              className="btn sm"
              onClick={async () => {
                const ok = await call<boolean>('backup:restore', b.name)
                setMsg(ok ? '已回滚到该快照' : '回滚失败')
              }}
            >
              回滚
            </button>
          </div>
        ))}
      </div>

      <h3>快捷键</h3>
      <div className="card">
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">一键隐藏 / 显示全部插件</div><div className="ri-sub">例如 Alt+Q、Ctrl+Shift+H</div></div>
          <input
            className="ctl-input"
            style={{ width: 140 }}
            defaultValue={s.hideAllHotkey}
            onBlur={(e) => call('settings:update', { hideAllHotkey: e.target.value.trim() })}
          />
        </div>
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">切换桌面层</div><div className="ri-sub">在「置顶」与「桌面层」之间切换所有插件</div></div>
          <input
            className="ctl-input"
            style={{ width: 140 }}
            defaultValue={s.toggleDesktopHotkey}
            onBlur={(e) => call('settings:update', { toggleDesktopHotkey: e.target.value.trim() })}
          />
        </div>
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">快速录入</div><div className="ri-sub">任何界面下唤出，回车即存</div></div>
          <input
            className="ctl-input"
            style={{ width: 140 }}
            defaultValue={s.quickAddHotkey}
            onBlur={(e) => call('settings:update', { quickAddHotkey: e.target.value.trim() })}
          />
        </div>
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">全局搜索</div><div className="ri-sub">跨待办、便签、日程</div></div>
          <input
            className="ctl-input"
            style={{ width: 140 }}
            defaultValue={s.searchHotkey}
            onBlur={(e) => call('settings:update', { searchHotkey: e.target.value.trim() })}
          />
        </div>
      </div>

      <h3>启动</h3>
      <div className="card">
        <div className="row-item">
          <div className="ri-main"><div className="ri-title">开机自启</div><div className="ri-sub">登录 Windows 后自动把插件贴回桌面</div></div>
          <button className={`switch ${s.autoStart ? 'on' : ''}`} onClick={() => call('settings:update', { autoStart: !s.autoStart })} />
        </div>
      </div>

      {msg && <div style={{ marginTop: 14, fontSize: 12, opacity: 0.7 }}>{msg}</div>}
      <div style={{ marginTop: 18, fontSize: 11, opacity: 0.35 }}>今日 {ymd(new Date())}</div>
    </>
  )
}

/* --------------------------------- 账号 · GitLab -------------------------------- */

function GitlabPanel({ nested }: { nested?: boolean }) {
  const [st, setSt] = useState<GitlabStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [showToken, setShowToken] = useState(false)
  const [token, setToken] = useState('')

  const reload = async () => setSt(await call<GitlabStatus>('gitlab:status'))
  useEffect(() => { void reload() }, [])

  const doLogin = async () => {
    setBusy(true)
    setErr('')
    setMsg('已打开浏览器，请在里面完成授权（完成或取消后这里会更新）')
    try {
      const r = await call<{ ok: boolean; error?: string; name?: string | null }>('gitlab:login')
      if (!r.ok) {
        setErr(r.error ?? '登录失败')
        setMsg('')
      } else {
        setMsg(`登录成功：${r.name ?? '已授权'}`)
      }
      await reload()
    } finally {
      setBusy(false)
    }
  }

  const doTokenLogin = async () => {
    setBusy(true)
    setErr('')
    try {
      const r = await call<{ ok: boolean; error?: string; name?: string | null }>('gitlab:loginWithToken', token)
      if (!r.ok) setErr(r.error ?? '登录失败')
      else { setMsg(`登录成功：${r.name ?? '已授权'}`); setToken(''); setShowToken(false) }
      await reload()
    } finally {
      setBusy(false)
    }
  }

  if (!st) return <div className="loading">加载中…</div>

  return (
    <>
      <PanelTitle nested={nested}>GitLab（自动更新的源）</PanelTitle>
      <div className="hint">
        自动更新默认走本机 <code>git</code>：只要这台机器上 git 已经认证过那个仓库，
        就用 Windows 里记住的凭据直接拉，<b>不用在这里登录</b>。
        没装 git、或者 git 没凭据时，才需要在这里登录一次（OAuth，只申请 <code>read_api</code> 只读权限）。
        账号没有这个仓库的权限就查不到更新——这是预期行为。
      </div>

      <div className="card">
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">
              {st.loggedIn ? `已登录为 ${st.name ?? st.username ?? 'GitLab 用户'}` : '未登录'}
            </div>
            <div className="ri-sub">
              {st.origin || '没有内置 GitLab 地址'}
              {st.loggedIn && st.username ? ` · @${st.username}` : ''}
            </div>
          </div>
          {st.loggedIn ? (
            <div style={{ display: 'flex', gap: 6 }}>
              <button className="btn sm" disabled={busy || !st.configured} onClick={() => void doLogin()}>
                重新授权
              </button>
              <button
                className="btn sm"
                onClick={async () => { await call('gitlab:logout'); await reload(); setMsg('已退出登录') }}
              >
                退出登录
              </button>
            </div>
          ) : (
            <button className="btn y" disabled={busy || !st.configured} onClick={() => void doLogin()}>
              {busy ? '等待授权…' : '登录 GitLab'}
            </button>
          )}
        </div>
        {!st.configured && (
          <div className="row-item">
            <div className="ri-main">
              <div className="ri-sub">
                这个构建没有内置 OAuth 应用（构建时未注入应用凭据），
                登录按钮不可用；可以先用手动令牌兜底。
              </div>
            </div>
          </div>
        )}
      </div>

      <div style={{ marginTop: 10, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="btn sm" onClick={() => setShowToken((v) => !v)}>
          {showToken ? '收起' : '用访问令牌登录'}
        </button>
        <span style={{ fontSize: 11, opacity: 0.4 }}>
          授权页面回调地址：<code>{st.redirectUri}</code>
        </span>
      </div>

      {showToken && (
        <div className="card" style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center', padding: 12 }}>
          <input
            className="ctl-input"
            style={{ flex: '1 1 auto' }}
            type="password"
            placeholder="只读令牌（read_api），粘贴后登录"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void doTokenLogin() }}
          />
          <button className="btn sm y" disabled={busy || !token.trim()} onClick={() => void doTokenLogin()}>
            登录
          </button>
        </div>
      )}

      {msg && <div className="hint" style={{ color: 'var(--accent)', marginTop: 10 }}>{msg}</div>}
      {err && <div className="hint" style={{ color: '#ff9c8b', marginTop: 10 }}>{err}</div>}
    </>
  )
}

/* ---------------------------------- 更新 ---------------------------------- */

/** 更新通道 = 仓库分支名。要加通道（比如 ea）时，这里加一项、仓库里多一条分支即可 */
const CHANNELS: { id: string; label: string }[] = [
  { id: 'release', label: 'release（稳定版本）' },
  { id: 'dev', label: 'dev（开发中的版本）' }
]

function UpdatePanel({ nested, onGo }: { nested?: boolean; onGo: (tab: string) => void }) {
  const [st, setSt] = useState<UpdateStatus | null>(null)
  const [busy, setBusy] = useState<'check' | 'download' | 'install' | ''>('')
  const [msg, setMsg] = useState('')

  const apply = (s: UpdateStatus) => setSt(s)
  const reload = async () => apply(await call<UpdateStatus>('update:status'))

  // 打开更新页：登录过就顺手查一次（10 分钟内查过的不用重复查）
  useEffect(() => {
    void (async () => {
      const s = await call<UpdateStatus>('update:status')
      apply(s)
      if ((s.loggedIn || s.gitAvailable) && (!s.lastCheckAt || Date.now() - s.lastCheckAt > 10 * 60 * 1000)) {
        await doCheck()
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 主进程后台检查完，通知这里刷新
  useEffect(() => {
    const off = window.ystrip.onCommand((cmd) => {
      if (cmd.type === 'update:changed') void reload()
    })
    return off
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 下载中轮询进度
  useEffect(() => {
    if (busy !== 'download') return
    const t = setInterval(() => { void reload() }, 600)
    return () => clearInterval(t)
  }, [busy])

  const saveCfg = async (patch: Record<string, unknown>) => {
    apply(await call<UpdateStatus>('update:setConfig', patch))
    setMsg('已保存')
    setTimeout(() => setMsg(''), 1600)
  }

  const doCheck = async () => {
    setBusy('check')
    try {
      apply(await call<UpdateStatus>('update:check'))
    } finally {
      setBusy('')
    }
  }

  const doDownload = async (thenInstall: boolean) => {
    setBusy('download')
    try {
      const s = await call<UpdateStatus>('update:download')
      apply(s)
      if (thenInstall) {
        if (!s.readyPath) { setMsg(`下载失败：${s.error ?? '未知原因'}`); return }
        setBusy('install')
        const r = await call<{ ok: boolean; error?: string }>('update:install')
        if (!r.ok) setMsg(`安装启动失败：${r.error ?? ''}`)
        else setMsg('正在安装，黄条会自动重启…')
      }
    } finally {
      setBusy('')
    }
  }

  if (!st) return <div className="loading">加载中…</div>

  const ver = st.manifest?.version ?? ''
  const newer = st.available && !!ver
  const checking = busy === 'check'
  const downloading = busy === 'download' || (st.progress !== null && st.progress < 1)

  return (
    <>
      <PanelTitle nested={nested}>自动更新</PanelTitle>
      <div className="hint">
        每次打开都会去 <code>release</code> 分支查一次，有新版本弹窗提示；之后每 6 小时再查一次。
        取文件优先用本机 <code>git</code>（复用 Windows 里记住的 GitLab 凭据），不行才走账号页登录。
      </div>

      <div className="card">
        <div className="row-item">
          <div className="ri-main">
            <div className="ri-title">v{st.current}</div>
            <div className="ri-sub">
              {st.mode === 'installed' ? '安装版' : '免安装 / 开发运行'}
              {' · '}
              {st.gitAvailable
                ? '本机有 git（用 git 凭据拉）'
                : st.loggedIn
                  ? `已登录 ${st.userName ?? 'GitLab'}`
                  : '没装 git，也没登录 GitLab'}
              {' · 通道 '}
              {st.channel}
            </div>
          </div>
          {newer ? (
            <span className="btn sm y" style={{ pointerEvents: 'none' }}>有新版本 v{ver}</span>
          ) : !st.gitAvailable && !st.loggedIn ? (
            <button className="btn sm y" onClick={() => onGo('account')}>去登录</button>
          ) : null}
        </div>
        <div className="row-item">
          <span style={{ width: 64, fontSize: 11.5, opacity: 0.6 }}>分支</span>
          <select
            className="ctl-select"
            value={st.channel}
            onChange={(e) => void saveCfg({ channel: e.target.value })}
          >
            {CHANNELS.map((c) => (
              <option key={c.id} value={c.id}>{c.label}</option>
            ))}
          </select>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, opacity: 0.75, marginLeft: 'auto' }}>
            <input
              type="checkbox"
              checked={st.autoCheck}
              onChange={(e) => void saveCfg({ autoCheck: e.target.checked })}
            />
            启动时自动检查
          </label>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12, flexWrap: 'wrap' }}>
        <button className="btn y" disabled={checking || !!downloading} onClick={() => void doCheck()}>
          {checking ? '检查中…' : '检查更新'}
        </button>
        {st.lastCheckAt && (
          <span style={{ fontSize: 11, opacity: 0.45 }}>
            上次检查 {new Date(st.lastCheckAt).toLocaleString('zh-CN', { hour12: false })}
          </span>
        )}
        {newer && st.manifest && (
          <button className="btn sm" onClick={async () => apply(await call<UpdateStatus>('update:skip', st.manifest!.version))}>
            跳过这个版本
          </button>
        )}
        {st.skipped && (
          <button className="btn sm" onClick={async () => apply(await call<UpdateStatus>('update:skip', null))}>
            取消跳过 {st.skipped}
          </button>
        )}
      </div>

      {st.error && <div className="hint" style={{ color: '#ff9c8b', marginTop: 10 }}>{st.error}</div>}

      {newer && st.manifest && (
        <>
          <h3>v{ver} 可以更新</h3>
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="ri-sub">
              {st.manifest.publishedAt ? `${st.manifest.publishedAt} 发布` : '发布时间未知'}
              {st.manifest.installer?.size ? ` · 安装包 ${(st.manifest.installer.size / 1048576).toFixed(1)} MB` : ''}
            </div>
            {(() => {
              const list = newerUpdateNotes(st.manifest, st.current)
              if (!list.length) return null
              return (
                <div style={{ maxHeight: 320, overflowY: 'auto' }}>
                  {list.map((n, i) => (
                    <div key={n.version} style={{ marginTop: i ? 12 : 0 }}>
                      {list.length > 1 && (
                        <div className="ri-sub" style={{ marginBottom: 3 }}>v{n.version} 的改动</div>
                      )}
                      <Md text={n.notes} />
                    </div>
                  ))}
                </div>
              )
            })()}
            {st.mode === 'portable' && (
              <div className="hint" style={{ margin: 0 }}>
                当前是免安装 / 开发运行，自动更新会把它装成安装版（%LOCALAPPDATA%\Programs\黄条）；
                想继续免安装就点「只下载」再手动替换。
              </div>
            )}
            {downloading && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <div style={{ flex: '1 1 auto', height: 4, borderRadius: 4, background: 'var(--hover-strong)' }}>
                  <div
                    style={{
                      width: `${Math.round((st.progress ?? 0) * 100)}%`,
                      height: '100%',
                      borderRadius: 4,
                      background: 'var(--accent)',
                      transition: 'width 0.2s'
                    }}
                  />
                </div>
                <span style={{ fontSize: 11, opacity: 0.5 }}>{Math.round((st.progress ?? 0) * 100)}%</span>
              </div>
            )}
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn y" disabled={!!busy} onClick={() => void doDownload(true)}>
                {busy === 'install' ? '正在安装…' : downloading ? '下载中…' : '下载并安装'}
              </button>
              <button className="btn" disabled={!!busy} onClick={() => void doDownload(false)}>只下载</button>
              {st.readyPath && <button className="btn" onClick={() => void call('update:openDownload')}>打开文件夹</button>}
            </div>
          </div>
        </>
      )}

      {!newer && !checking && st.manifest && (
        <div className="hint" style={{ marginTop: 12 }}>
          已是最新（仓库里是 v{st.manifest.version}，当前 v{st.current}）。
        </div>
      )}

      {msg && <div className="hint" style={{ color: 'var(--accent)', marginTop: 10 }}>{msg}</div>}
    </>
  )
}

/* ---------------------------------- 关于 ---------------------------------- */

function AboutPanel({ nested }: { nested?: boolean }) {
  const app = useApp()!
  const rows: [string, string][] = [
    ['版本', `v${app.boot.version}`],
    ['运行环境', `${app.boot.platform} · Electron`],
    ['桌面层能力', app.boot.desktopSupported ? '可用（koffi + Win32）' : '不可用（缺少 koffi）'],
    ['天气数据', 'Open-Meteo（免费、无需 Key）'],
    ['农历 / 节气', 'lunar-javascript'],
    ['数据目录', app.boot.storePath]
  ]
  const features = [
    '透明无边框插件窗口，拖动标题栏移动、拖动边角缩放，位置大小自动记忆',
    '待办：多清单、[标签]自动识别、拖拽排序、置顶、目标日倒数、重复规则、提醒、按完成日期查看',
    '日历：月 / 周 / 日 / 列表四种视图，农历、节气、法定节假日与调休、天气图标',
    '日历：双击格子新建日程，把待办拖进格子变成日程，日程支持重复、颜色、完成',
    '便签：多张便签、自动保存、标签、颜色、置顶、更新时间',
    '时间天气：大号时钟、日期、农历、实时天气、7 天预报',
    '点击穿透、置顶 / 桌面层、一键隐藏全部、开机自启',
    '托盘菜单、数据导入导出'
  ]

  return (
    <>
      <PanelTitle nested={nested}>版本信息</PanelTitle>

      <div className="card">
        {rows.map(([k, v]) => (
          <div className="row-item" key={k}>
            <div className="ri-main">
              <div className="ri-title">{k}</div>
              <div className="ri-sub" style={{ wordBreak: 'break-all' }}>{v}</div>
            </div>
          </div>
        ))}
      </div>

      <h3>已实现的功能</h3>
      <div className="card" style={{ padding: '4px 15px' }}>
        {features.map((t) => (
          <div className="row-item" key={t}>
            <span style={{ color: '#ffd84d', display: 'inline-flex' }}><Icon name="check" size={13} /></span>
            <div className="ri-main"><div className="ri-title" style={{ fontSize: 12, lineHeight: 1.6 }}>{t}</div></div>
          </div>
        ))}
      </div>
    </>
  )
}

/**
 * 飞书日历同步（只读）
 *
 * 登录走飞书 OAuth 2.0 设备流（Device Flow）：用户扫码/打开链接确认，
 * 不需要配置重定向 URL，也不需要在本机起 HTTP 服务。
 *
 * 端点（飞书 / Lark 开放平台，国际版域名为 larksuite.com）：
 *   POST https://accounts.larksuite.com/oauth/v1/device_authorization
 *   POST https://open.larksuite.com/open-apis/authen/v2/oauth/token
 *        grant_type = urn:ietf:params:oauth:grant-type:device_code
 *
 * 权限只需一个：calendar:calendar:readonly
 * （覆盖 calendars.list / calendars.primary / events.instance_view / attendees.list）
 */

import { app, safeStorage } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * 本作品集副本不内置任何 OAuth 应用凭据（原实现由构建期从本地凭据文件注入）。
 * 两项留空时「内置应用」不可用，需要在控制台自行填写 App ID / App Secret。
 */
const BUILTIN_APP_ID = ''
const BUILTIN_APP_SECRET = ''

const ACCOUNTS = 'https://accounts.larksuite.com'
const API = 'https://open.larksuite.com'
const SCOPE = 'calendar:calendar:readonly offline_access'
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'

/** 单次 instance_view 的时间跨度必须小于 40 天 */
const WINDOW_DAYS = 30

interface Stored {
  appId: string
  encSecret: string | null
  encRefresh: string | null
  encAccess: string | null
  accessExpiresAt: number
  userName: string | null
  lastSyncAt: number | null
}

const emptyStored = (): Stored => ({
  appId: '',
  encSecret: null,
  encRefresh: null,
  encAccess: null,
  accessExpiresAt: 0,
  userName: null,
  lastSyncAt: null
})

let cache: Stored | null = null

/** 诊断日志：只记状态与字段名，绝不写 token / secret 明文 */
export function logLine(msg: string) {
  try {
    const f = join(app.getPath('userData'), 'lark-sync.log')
    let keep = ''
    if (existsSync(f)) {
      const raw = readFileSync(f, 'utf8')
      // 超过 64KB 只留最后 60 行，免得日志无限长
      if (raw.length > 64 * 1024) keep = raw.split('\n').slice(-60).join('\n') + '\n'
      else keep = raw
    }
    writeFileSync(f, `${keep}[${new Date().toISOString()}] ${msg}\n`, 'utf8')
  } catch { /* ignore */ }
}

function filePath() {
  return join(app.getPath('userData'), 'lark.json')
}

function read(): Stored {
  if (cache) return cache
  try {
    if (existsSync(filePath())) {
      cache = { ...emptyStored(), ...(JSON.parse(readFileSync(filePath(), 'utf8')) as Stored) }
      // 内置应用换了 → 旧 token 属于上一个应用，必须作废
      if (BUILTIN_APP_ID && cache.appId !== BUILTIN_APP_ID) {
        cache = {
          ...cache,
          appId: BUILTIN_APP_ID,
          encAccess: null,
          encRefresh: null,
          accessExpiresAt: 0,
          userName: null,
          lastSyncAt: null
        }
        write(cache)
      }
      return cache
    }
  } catch (e) {
    console.warn('[lark] 读取凭据失败', e)
  }
  cache = emptyStored()
  return cache
}

function write(next: Stored) {
  cache = next
  try {
    const f = filePath()
    const dir = dirname(f)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(f, JSON.stringify(next, null, 2), 'utf8')
  } catch (e) {
    console.warn('[lark] 写入凭据失败', e)
  }
}

/** 优先用系统加密（DPAPI），不可用时才退化为 base64 并给出警告 */
function encrypt(plain: string): string {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(plain).toString('base64')
    }
  } catch { /* fallthrough */ }
  console.warn('[lark] 系统加密不可用，凭据将以 base64 存储')
  return 'b64:' + Buffer.from(plain, 'utf8').toString('base64')
}

function decrypt(stored: string | null): string | null {
  if (!stored) return null
  try {
    if (stored.startsWith('enc:')) {
      return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'))
    }
    if (stored.startsWith('b64:')) {
      return Buffer.from(stored.slice(4), 'base64').toString('utf8')
    }
    return stored
  } catch (e) {
    console.warn('[lark] 解密失败，需要重新登录', e)
    return null
  }
}

/* ------------------------------- HTTP ------------------------------- */

/** 单次 HTTP 超时：飞书偶发挂住，不能让同步一直悬着 */
const HTTP_TIMEOUT = 20_000

async function postJson(url: string, body: unknown, token?: string) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT)
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* keep raw */ }
  return { status: res.status, json, text }
}

async function getJson(url: string, token: string) {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(HTTP_TIMEOUT)
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* keep raw */ }
  return { status: res.status, json, text }
}

/* ------------------------------- 应用配置 ------------------------------- */

export function setApp(appId: string, appSecret: string) {
  const cur = read()
  write({
    ...cur,
    appId: appId.trim(),
    encSecret: appSecret.trim() ? encrypt(appSecret.trim()) : cur.encSecret,
    // 换了应用就作废旧 token
    encRefresh: appId.trim() === cur.appId ? cur.encRefresh : null,
    encAccess: null,
    accessExpiresAt: 0,
    userName: appId.trim() === cur.appId ? cur.userName : null
  })
  return { ok: true, appId: read().appId, hasSecret: !!read().encSecret }
}

function creds() {
  if (BUILTIN_APP_ID && BUILTIN_APP_SECRET) {
    return { appId: BUILTIN_APP_ID, secret: BUILTIN_APP_SECRET, builtin: true }
  }
  const s = read()
  return { appId: s.appId, secret: decrypt(s.encSecret), builtin: false }
}

export function hasBuiltinApp() {
  return !!(BUILTIN_APP_ID && BUILTIN_APP_SECRET)
}

/* ------------------------------- 登录 ------------------------------- */

export interface DeviceAuth {
  deviceCode: string
  userCode: string
  verificationUrl: string
  expiresIn: number
  interval: number
}

export async function startLogin(): Promise<DeviceAuth> {
  const { appId, secret } = creds()
  if (!appId || !secret) throw new Error('请先在控制台填写飞书的 App ID 与 App Secret')

  const r = await postJson(`${ACCOUNTS}/oauth/v1/device_authorization`, {
    client_id: appId,
    client_secret: secret,
    scope: SCOPE
  })
  const j = r.json
  if (!j || r.status >= 400 || j.error) {
    throw new Error(`设备授权失败：${j?.error_description ?? j?.error ?? r.text.slice(0, 200)}`)
  }
  return {
    deviceCode: j.device_code,
    userCode: j.user_code ?? '',
    verificationUrl: j.verification_url ?? j.verification_uri ?? '',
    expiresIn: j.expires_in ?? 600,
    interval: j.interval ?? 5
  }
}

/** 轮询一次；pending 表示用户还没确认 */
export async function pollLogin(deviceCode: string): Promise<
  { state: 'ok'; userName: string | null } | { state: 'pending' } | { state: 'slow' }
> {
  const { appId, secret } = creds()
  if (!appId || !secret) throw new Error('缺少应用凭据')

  const r = await postJson(`${API}/open-apis/authen/v2/oauth/token`, {
    grant_type: DEVICE_GRANT,
    client_id: appId,
    client_secret: secret,
    device_code: deviceCode
  })
  const j = r.json

  if (j && (j.access_token || j.data?.access_token)) {
    const tok = j.access_token ? j : j.data
    logLine(`token keys: ${Object.keys(tok).join(',')} | refresh=${!!tok.refresh_token}`)
    saveTokens(tok)
    const name = await fetchUserName()
    return { state: 'ok', userName: name }
  }

  const err = String(j?.error ?? j?.code ?? '')
  const desc = String(j?.error_description ?? j?.msg ?? r.text)
  if (err.includes('authorization_pending') || desc.includes('pending')) return { state: 'pending' }
  if (err.includes('slow_down') || desc.includes('slow_down')) return { state: 'slow' }
  if (err.includes('expired') || desc.includes('expired')) {
    throw new Error('配对码已过期，请重新获取')
  }
  throw new Error(`登录失败：${desc.slice(0, 200)}`)
}

function saveTokens(tok: any) {
  const cur = read()
  write({
    ...cur,
    encAccess: tok.access_token ? encrypt(tok.access_token) : null,
    encRefresh: tok.refresh_token ? encrypt(tok.refresh_token) : cur.encRefresh,
    accessExpiresAt: Date.now() + Number(tok.expires_in ?? 7200) * 1000
  })
}

async function fetchUserName(): Promise<string | null> {
  try {
    const t = await accessToken()
    if (!t) return null
    const r = await getJson(`${API}/open-apis/authen/v1/user_info`, t)
    const name = r.json?.data?.name ?? null
    if (name) write({ ...read(), userName: name })
    return name
  } catch {
    return null
  }
}

/* ------------------------------- token ------------------------------- */

let refreshing: Promise<string | null> | null = null

async function accessToken(): Promise<string | null> {
  const s = read()
  if (s.encAccess && s.accessExpiresAt - 60_000 > Date.now()) {
    return decrypt(s.encAccess)
  }
  if (refreshing) return refreshing
  refreshing = (async () => {
    const { appId, secret } = creds()
    const refresh = decrypt(s.encRefresh)
    if (!appId || !secret || !refresh) return null
    const r = await postJson(`${API}/open-apis/authen/v2/oauth/token`, {
      grant_type: 'refresh_token',
      client_id: appId,
      client_secret: secret,
      refresh_token: refresh
    })
    const j = r.json
    if (j && (j.access_token || j.data?.access_token)) {
      saveTokens(j.access_token ? j : j.data)
      return decrypt(read().encAccess)
    }
    console.warn('[lark] 刷新 token 失败，需要重新登录', r.text.slice(0, 200))
    write({ ...read(), encRefresh: null, encAccess: null, accessExpiresAt: 0 })
    return null
  })()
  try {
    return await refreshing
  } finally {
    refreshing = null
  }
}

/* ------------------------------- 同步 ------------------------------- */

export interface LarkEvent {
  externalId: string
  calendarId: string
  title: string
  date: string
  endDate: string | null
  time: string | null
  durationMin: number
  note: string
}

const pad2 = (n: number) => String(n).padStart(2, '0')
const ymdOf = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
const hmOf = (d: Date) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`

/** 把一个 instance 归一化成我们的事件模型；全天日程返回 time=null */
function normalize(item: any, calendarId: string): LarkEvent | null {
  if (!item?.event_id) return null
  if (item.status === 'cancelled') return null

  const s = item.start_time ?? {}
  const e = item.end_time ?? {}
  const allDay = !!s.date

  let date: string
  let time: string | null = null
  let durationMin = 60

  if (allDay) {
    date = String(s.date)
    const endDate = e.date ? String(e.date) : date
    // 飞书全天日程的 end.date 是"次日后"语义，这里只做展示用途，保留原值
    durationMin = 24 * 60
    return {
      externalId: String(item.event_id),
      calendarId,
      title: String(item.summary ?? '（无标题）'),
      date,
      endDate: endDate !== date ? endDate : null,
      time: null,
      durationMin,
      note: String(item.description ?? '')
    }
  }

  const st = Number(s.timestamp)
  const et = Number(e.timestamp)
  if (!Number.isFinite(st)) return null
  const sd = new Date(st * 1000)
  const ed = Number.isFinite(et) ? new Date(et * 1000) : sd
  date = ymdOf(sd)
  time = hmOf(sd)
  durationMin = Math.max(5, Math.round((ed.getTime() - sd.getTime()) / 60000))

  const place = item.location?.name ? `地点：${item.location.name}` : ''
  const note = [item.description ?? '', place].filter(Boolean).join('\n')

  return {
    externalId: String(item.event_id),
    calendarId,
    title: String(item.summary ?? '（无标题）'),
    date,
    endDate: null,
    time,
    durationMin,
    note
  }
}

/** 拉取 [-back, +fwd] 天范围内所有日历的事件 */
export async function sync(daysBack = 30, daysFwd = 30): Promise<{
  events: LarkEvent[]
  calendars: { id: string; name: string }[]
}> {
  const token = await accessToken()
  if (!token) throw new Error('未登录飞书，请先登录')

  const listRes = await getJson(`${API}/open-apis/calendar/v4/calendars?page_size=100`, token)
  if (listRes.status === 401) throw new Error('飞书登录已失效，请重新登录')
  if (listRes.json?.code && listRes.json.code !== 0) {
    throw new Error(`获取日历列表失败：${listRes.json.msg ?? listRes.json.code}`)
  }
  const calendars: { id: string; name: string }[] =
    (listRes.json?.data?.calendar_list ?? []).map((c: any) => ({
      id: String(c.calendar_id),
      name: String(c.summary ?? c.description ?? '日历')
    })).filter((c: { id: string }) => c.id)

  // 主日历通常已经在列表里，缺了才补
  const hasPrimary = calendars.some((c) => c.id.includes('primary') || c.id.includes('@'))
  if (!hasPrimary) {
    const pri = await getJson(`${API}/open-apis/calendar/v4/calendars/primary`, token)
    const id = pri.json?.data?.calendars?.[0]?.calendar?.calendar_id
    if (id && !calendars.some((c) => c.id === id)) {
      calendars.unshift({ id: String(id), name: '主日历' })
    }
  }

  const now = Date.now()
  const from = now - daysBack * 86400000
  const to = now + daysFwd * 86400000
  const out: LarkEvent[] = []

  for (const cal of calendars) {
    // instance_view 单次跨度必须 < 40 天，这里按 30 天切段
    for (let start = from; start < to; start += WINDOW_DAYS * 86400000) {
      const end = Math.min(start + WINDOW_DAYS * 86400000 - 1000, to)
      const url =
        `${API}/open-apis/calendar/v4/calendars/${encodeURIComponent(cal.id)}/events/instance_view` +
        `?start_time=${Math.floor(start / 1000)}&end_time=${Math.floor(end / 1000)}&page_size=1000`
      const r = await getJson(url, token)
      if (r.status === 401) throw new Error('飞书登录已失效，请重新登录')
      if (r.json?.code && r.json.code !== 0) {
        console.warn('[lark] 拉取日程失败', cal.name, r.json.msg)
        continue
      }
      for (const item of r.json?.data?.items ?? []) {
        const ev = normalize(item, cal.id)
        if (ev) out.push(ev)
      }
    }
  }

  write({ ...read(), lastSyncAt: Date.now() })
  return { events: out, calendars }
}

/* ------------------------------- 状态 ------------------------------- */

export function status() {
  const s = read()
  const { appId, builtin } = creds()
  return {
    appId,
    builtin,
    hasSecret: builtin || !!s.encSecret,
    // 有 refresh 或未过期的 access 都算登录态
    loggedIn: !!(s.encRefresh || s.encAccess),
    userName: s.userName,
    lastSyncAt: s.lastSyncAt
  }
}

export function logout() {
  const s = read()
  write({ ...s, encAccess: null, encRefresh: null, accessExpiresAt: 0, userName: null, lastSyncAt: null })
  return { ok: true }
}

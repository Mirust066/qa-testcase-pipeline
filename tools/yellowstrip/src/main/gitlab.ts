/**
 * GitLab 登录（OAuth 2.0 授权码流程，桌面版）
 *
 * 用途：自动更新要读私有仓库，所以要求用户登录一次。
 * 流程：点登录 → 打开系统浏览器 → 用户在 GitLab 上授权 → GitLab 跳回本机回环地址
 *       → 拿到 code → 换取 access_token / refresh_token → 存起来（DPAPI 加密）
 *
 * 回环地址固定成 http://127.0.0.1:18341/callback，
 * 注册 GitLab OAuth 应用时 Redirect URI 必须一字不差地填这个。
 *
 * client id / secret 由构建期注入。本作品集副本不携带任何凭据（见下方常量），
 * 因此这一路登录默认不可用；自动更新仍可走「本机 git」通道。
 *
 * 权限：只要 read_api —— 够读仓库文件，也就够检查更新。
 * 用户没有这个仓库的权限时，API 会回 404，更新自然就不可用（符合预期）。
 */

import { app, safeStorage, shell } from 'electron'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
/**
 * 本作品集副本不内置任何 OAuth 应用凭据（原实现由构建期从本地凭据文件注入）。
 * 三项留空时，账号页的 GitLab 登录不可用；自动更新走本机 git 通道不受影响。
 */
const GITLAB_ORIGIN = ''
const GITLAB_CLIENT_ID = ''
const GITLAB_CLIENT_SECRET = ''

/** 和 GitLab OAuth 应用里填的回调地址必须完全一致 */
const CALLBACK_PORT = 18341
const CALLBACK_PATH = '/callback'
export const REDIRECT_URI = `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`
/** 只读 API 权限，够判断更新、拉安装包 */
const SCOPE = 'read_api'
const LOGIN_TIMEOUT = 5 * 60 * 1000

interface Stored {
  origin: string
  encAccess: string | null
  encRefresh: string | null
  /** access_token 过期时间戳 */
  expiresAt: number
  name: string | null
  username: string | null
}

const empty = (): Stored => ({
  origin: GITLAB_ORIGIN,
  encAccess: null,
  encRefresh: null,
  expiresAt: 0,
  name: null,
  username: null
})

let cache: Stored | null = null
let server: Server | null = null
let refreshing: Promise<string | null> | null = null

/** 内置 OAuth 应用是否配置好 */
export function configured() {
  return !!(GITLAB_ORIGIN && GITLAB_CLIENT_ID && GITLAB_CLIENT_SECRET)
}

function filePath() {
  return join(app.getPath('userData'), 'gitlab-auth.json')
}

function read(): Stored {
  if (cache) return cache
  try {
    if (existsSync(filePath())) {
      const j = JSON.parse(readFileSync(filePath(), 'utf8')) as Stored
      cache = { ...empty(), ...j }
      // 换了 GitLab 实例就当没登录
      if (GITLAB_ORIGIN && cache.origin !== GITLAB_ORIGIN) cache = empty()
      return cache
    }
  } catch (e) {
    console.warn('[gitlab] 读取登录信息失败', e)
  }
  cache = empty()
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
    console.warn('[gitlab] 写入登录信息失败', e)
  }
}

function encrypt(plain: string): string {
  try {
    if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(plain).toString('base64')
  } catch { /* fallthrough */ }
  return 'b64:' + Buffer.from(plain, 'utf8').toString('base64')
}

function decrypt(stored: string | null): string | null {
  if (!stored) return null
  try {
    if (stored.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'))
    if (stored.startsWith('b64:')) return Buffer.from(stored.slice(4), 'base64').toString('utf8')
    return stored
  } catch (e) {
    console.warn('[gitlab] 解密失败，需要重新登录', e)
    return null
  }
}

/* ------------------------------- 状态 ------------------------------- */

export interface GitlabStatus {
  configured: boolean
  origin: string
  redirectUri: string
  loggedIn: boolean
  name: string | null
  username: string | null
  expiresAt: number
  /** 有 refresh_token 就能自动续期，不用反复登录 */
  canRefresh: boolean
}

export function status(): GitlabStatus {
  const s = read()
  return {
    configured: configured(),
    origin: GITLAB_ORIGIN,
    redirectUri: REDIRECT_URI,
    loggedIn: !!(s.encAccess || s.encRefresh),
    name: s.name,
    username: s.username,
    expiresAt: s.expiresAt,
    canRefresh: !!s.encRefresh
  }
}

/* ------------------------------- 登录 ------------------------------- */

function landingPage(title: string, body: string, ok: boolean) {
  const color = ok ? '#4ade80' : '#ff9c8b'
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>黄条 · ${title}</title>
<style>
html,body{height:100%;margin:0}
body{display:flex;align-items:center;justify-content:center;background:#15161a;color:#e8e8ea;
  font:15px/1.7 -apple-system,"Segoe UI",system-ui,"Microsoft YaHei",sans-serif}
.box{text-align:center;padding:40px 48px;border-radius:16px;background:#1d1f24;border:1px solid #2c2f36}
h1{font-size:20px;margin:0 0 10px;color:${color}}
p{margin:0;color:#9aa0a6;font-size:13px}
</style></head><body><div class="box"><h1>${title}</h1><p>${body}</p></div></body></html>`
}

async function exchange(body: Record<string, string>) {
  const res = await fetch(`${GITLAB_ORIGIN}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(body).toString(),
    signal: AbortSignal.timeout(20_000)
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* keep raw */ }
  if (!res.ok || !json?.access_token) {
    throw new Error(`换取令牌失败：${json?.error_description ?? json?.error ?? `HTTP ${res.status}`}`)
  }
  return json
}

async function fetchUser(token: string): Promise<{ name: string | null; username: string | null }> {
  try {
    const r = await apiGet('/api/v4/user', token)
    return { name: r.json?.name ?? null, username: r.json?.username ?? null }
  } catch {
    return { name: null, username: null }
  }
}

export async function apiGet(pathname: string, token: string) {
  const res = await fetch(`${GITLAB_ORIGIN}${pathname}`, {
    headers: { Authorization: `Bearer ${token}`, accept: 'application/json' },
    signal: AbortSignal.timeout(20_000)
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { /* keep raw */ }
  return { status: res.status, json, text }
}

export interface LoginResult { ok: boolean; name?: string | null; username?: string | null; error?: string }

/**
 * 打开浏览器走一遍授权。返回的 Promise 在授权完成 / 超时 / 出错时 resolve，
 * 所以界面可以放心 await（最多等 5 分钟）。
 */
export function login(): Promise<LoginResult> {
  if (!configured()) {
    return Promise.resolve({ ok: false, error: '没有内置 GitLab OAuth 应用（本副本未配置）' })
  }
  if (server) {
    return Promise.resolve({ ok: false, error: '上一次登录还没结束，稍等一下' })
  }

  const state = randomBytes(16).toString('hex')
  return new Promise<LoginResult>((resolve) => {
    let settled = false
    const finish = (r: LoginResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { server?.close() } catch { /* ignore */ }
      server = null
      resolve(r)
    }
    const timer = setTimeout(() => {
      finish({ ok: false, error: '授权超时（5 分钟），请重新点登录' })
    }, LOGIN_TIMEOUT)

    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${CALLBACK_PORT}`)
      if (url.pathname !== CALLBACK_PATH) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('404')
        return
      }
      const code = url.searchParams.get('code')
      const back = url.searchParams.get('state')
      const err = url.searchParams.get('error')

      if (err) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(landingPage('授权被取消', '可以回到黄条重新点一次登录。', false))
        finish({ ok: false, error: `授权被取消：${url.searchParams.get('error_description') ?? err}` })
        return
      }
      if (!code || back !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(landingPage('授权失败', '参数不对（state 不匹配），请重新登录。', false))
        finish({ ok: false, error: '回调参数不正确，请重试' })
        return
      }

      try {
        const tok = await exchange({
          client_id: GITLAB_CLIENT_ID,
          client_secret: GITLAB_CLIENT_SECRET,
          code,
          grant_type: 'authorization_code',
          redirect_uri: REDIRECT_URI
        })
        const user = await fetchUser(tok.access_token)
        write({
          origin: GITLAB_ORIGIN,
          encAccess: encrypt(tok.access_token),
          encRefresh: tok.refresh_token ? encrypt(tok.refresh_token) : null,
          expiresAt: Date.now() + Number(tok.expires_in ?? 7200) * 1000,
          name: user.name,
          username: user.username
        })
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(landingPage('登录成功', `已登录为 ${user.name ?? user.username ?? 'GitLab 用户'}，回到黄条即可。`, true))
        finish({ ok: true, name: user.name, username: user.username })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(landingPage('登录失败', msg, false))
        finish({ ok: false, error: msg })
      }
    })

    server.on('error', (e: any) => {
      const msg = e?.code === 'EADDRINUSE'
        ? `端口 ${CALLBACK_PORT} 被占用了，关掉占用它的程序再试`
        : `本地回调服务起不来：${e?.message ?? e}`
      finish({ ok: false, error: msg })
    })

    server.listen(CALLBACK_PORT, '127.0.0.1', () => {
      const auth = new URL(`${GITLAB_ORIGIN}/oauth/authorize`)
      auth.searchParams.set('client_id', GITLAB_CLIENT_ID)
      auth.searchParams.set('redirect_uri', REDIRECT_URI)
      auth.searchParams.set('response_type', 'code')
      auth.searchParams.set('state', state)
      auth.searchParams.set('scope', SCOPE)
      void shell.openExternal(auth.toString())
    })
  })
}

/** 手动填 token（OAuth 没配好时的兜底，也给开发调试用） */
export async function loginWithToken(token: string): Promise<LoginResult> {
  const t = token.trim()
  if (!t) return { ok: false, error: '令牌是空的' }
  if (!GITLAB_ORIGIN) return { ok: false, error: '没有内置 GitLab 地址' }
  const r = await apiGet('/api/v4/user', t).catch((e) => ({ status: 0, json: null, text: String(e) }))
  if (r.status === 401) return { ok: false, error: '令牌无效或已过期' }
  if (r.status !== 200 || !r.json?.username) return { ok: false, error: `校验令牌失败：HTTP ${r.status}` }
  write({
    origin: GITLAB_ORIGIN,
    encAccess: encrypt(t),
    encRefresh: null,
    expiresAt: 0, // 令牌不过期（或说不知道），每次直接用
    name: r.json.name ?? null,
    username: r.json.username ?? null
  })
  return { ok: true, name: r.json.name ?? null, username: r.json.username ?? null }
}

export function logout() {
  write(empty())
  return status()
}

/* ------------------------------- 取令牌 ------------------------------- */

/** 拿一个可用的 access_token；过期就用 refresh_token 续 */
export async function accessToken(): Promise<string | null> {
  const s = read()
  if (s.encAccess && (s.expiresAt === 0 || s.expiresAt - 60_000 > Date.now())) {
    return decrypt(s.encAccess)
  }
  if (!s.encRefresh) return null
  if (refreshing) return refreshing
  refreshing = (async () => {
    const refresh = decrypt(s.encRefresh)
    if (!refresh) return null
    try {
      const tok = await exchange({
        client_id: GITLAB_CLIENT_ID,
        client_secret: GITLAB_CLIENT_SECRET,
        refresh_token: refresh,
        grant_type: 'refresh_token',
        redirect_uri: REDIRECT_URI
      })
      write({
        ...read(),
        encAccess: encrypt(tok.access_token),
        encRefresh: tok.refresh_token ? encrypt(tok.refresh_token) : read().encRefresh,
        expiresAt: Date.now() + Number(tok.expires_in ?? 7200) * 1000
      })
      return decrypt(read().encAccess)
    } catch (e) {
      console.warn('[gitlab] 续期失败，需要重新登录', e)
      write({ ...read(), encAccess: null, encRefresh: null, expiresAt: 0 })
      return null
    }
  })()
  try {
    return await refreshing
  } finally {
    refreshing = null
  }
}

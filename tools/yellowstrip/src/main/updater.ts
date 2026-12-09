/**
 * 自动更新（自建 git 仓库 + 分支原始文件）
 *
 * 为什么不用 electron-updater：
 *   electron-updater 的 Windows 通道只认 electron-builder 自己打的 NSIS 安装包
 *   （quitAndInstall 传的是 /S /D= 那套参数），而我们的安装包是 Inno Setup，
 *   所以这里自己做「查清单 → 下载 → 校验 → 调安装包」四步，反而更可控。
 *
 * 仓库约定（每个分支各自一份）：
 *   https://<host>/<group>/<project>/-/raw/<channel>/update/update.json
 *   https://<host>/<group>/<project>/-/raw/<channel>/update/<installer.name>
 *
 *   update.json 结构见 shared/types.ts 的 UpdateManifest。
 *
 * 私有仓库：可以填一个只读 GitLab Access Token（read_api / read_repository），
 * 用 PRIVATE-TOKEN 头带上去。token 用系统加密（DPAPI）落在 updater.json，不写明文。
 */

import { app, safeStorage, shell } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync, createWriteStream, statSync, rmSync, openSync, closeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import type { UpdateChannel, UpdateManifest, UpdateStatus } from '../shared/types'
import { newerUpdateNotes } from '../shared/util'
import * as gitlab from './gitlab'

/** 仓库里放更新文件的固定目录 */
const UPDATE_DIR = 'update'
/** 清单文件名 */
const MANIFEST = 'update.json'
const HTTP_TIMEOUT = 20_000

/** 默认更新源：占位地址，换成自己的仓库即可（客户端默认读 release 分支，开发期可改成 dev 试） */
export const DEFAULT_REPO = 'https://github.com/USER/REPO'
/** 客户端默认跟发布分支走，dev 用来自己试新版本 */
const DEFAULT_CHANNEL: UpdateChannel = 'release'

interface Cfg {
  repo: string
  channel: UpdateChannel
  encToken: string | null
  autoCheck: boolean
  lastCheckAt: number | null
  skipped: string | null
}

const emptyCfg = (): Cfg => ({
  repo: '',
  channel: DEFAULT_CHANNEL,
  encToken: null,
  autoCheck: true,
  lastCheckAt: null,
  skipped: null
})

let cfgCache: Cfg | null = null
/** 最近一次成功拉到的清单 */
let manifest: UpdateManifest | null = null
/** 最近一次检查的错误 */
let lastError: string | null = null
/** 下载进度 0-1 */
let progress: number | null = null
/** 下好并校验通过的安装包 */
let readyPath: string | null = null
/** 防止并发检查/下载 */
let busy: 'check' | 'download' | null = null

function cfgPath() {
  return join(app.getPath('userData'), 'updater.json')
}

function load(): Cfg {
  if (cfgCache) return cfgCache
  try {
    if (existsSync(cfgPath())) {
      cfgCache = { ...emptyCfg(), ...(JSON.parse(readFileSync(cfgPath(), 'utf8')) as Cfg) }
      return cfgCache
    }
  } catch (e) {
    console.warn('[update] 读取配置失败', e)
  }
  cfgCache = emptyCfg()
  return cfgCache
}

function save(next: Cfg) {
  cfgCache = next
  try {
    const f = cfgPath()
    const dir = dirname(f)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(f, JSON.stringify(next, null, 2), 'utf8')
  } catch (e) {
    console.warn('[update] 写入配置失败', e)
  }
}

function encrypt(plain: string): string {
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(plain).toString('base64')
    }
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
    console.warn('[update] token 解密失败，需要重新填写', e)
    return null
  }
}

/* ------------------------------ 仓库地址 ------------------------------ */

/**
 * 拆出 origin 和项目路径
 *   https://github.com/USER/REPO
 *     → origin=https://github.com, path=USER/REPO
 *   group/project  → 默认 gitlab.com
 *
 * 注意：不能用 `/-/raw/<branch>/...` 那种网页路径——私有仓库会 302 到登录页，
 * 拿到的是 200 一大坨 HTML。走 API v4 才有干净的 401/404，而且只读 token（read_api）就够。
 */
function splitRepo(repo: string): { origin: string; path: string } | null {
  const raw = (repo || DEFAULT_REPO).trim().replace(/\.git$/i, '').replace(/\/+$/, '')
  if (!raw) return null
  const m = raw.match(/^(https?:\/\/[^/]+)\/(.+)$/i)
  if (m) return { origin: m[1], path: m[2] }
  const m2 = raw.match(/^([^/]+\/[^/]+)$/)
  if (m2) return { origin: 'https://gitlab.com', path: m2[1] }
  return null
}

/** 用哪个仓库：没填就用内置的固定仓库 */
const effectiveRepo = (cfg: Cfg) => cfg.repo.trim() || DEFAULT_REPO

/** 某个文件在当前分支上的 API 地址 */
function fileUrl(cfg: Cfg, relPath: string): string | null {
  const parts = splitRepo(effectiveRepo(cfg))
  if (!parts) return null
  return (
    `${parts.origin}/api/v4/projects/${encodeURIComponent(parts.path)}` +
    `/repository/files/${encodeURIComponent(relPath)}/raw?ref=${encodeURIComponent(cfg.channel)}`
  )
}

/**
 * git 远端地址。除了 https，也支持本地路径 / UNC 共享（`\\server\share\repo.git`）——
 * 那种情况下认证完全交给 Windows 会话，最贴近「验证 Windows 登录」的做法。
 */
function gitRemote(cfg: Cfg): string | null {
  const raw = effectiveRepo(cfg).trim().replace(/\/+$/, '')
  if (!raw) return null
  if (/^https?:\/\//i.test(raw)) {
    const parts = splitRepo(raw)
    return parts ? `${parts.origin}/${parts.path}.git` : null
  }
  if (/^(file:\/\/|\\\\|[a-zA-Z]:[\\/])/.test(raw)) {
    return /\.git$/i.test(raw) ? raw : `${raw}.git`
  }
  return null
}

/* ------------------------------ 版本比较 ------------------------------ */

const parts = (v: string) => {
  const m = v.replace(/^v/i, '').match(/\d+/g) ?? []
  return [Number(m[0] ?? 0), Number(m[1] ?? 0), Number(m[2] ?? 0)]
}

/** a > b 返回正数 */
function cmpVersion(a: string, b: string): number {
  const x = parts(a)
  const y = parts(b)
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] - y[i]
  }
  return 0
}

/* ------------------------------ 运行形态 ------------------------------ */

/**
 * 是不是「用安装包装出来的」一份。
 *
 * 不能只看 %LOCALAPPDATA%\Programs\黄条：有人会自定义路径（例如装到 D:\Program Files\黄条），
 * 旧判据会把这种情况当成免安装版——界面提示「自动更新会把它装成安装版」，然后 install()
 * 又不带 /DIR，静默安装落到默认目录，机器上就多出一套旧版本。
 * Inno 装出来的目录里一定有 unins000.exe，拿它当判据跟装到哪儿无关。
 */
function isInstalled(): boolean {
  if (!app.isPackaged) return false
  try {
    return existsSync(join(dirname(process.execPath), 'unins000.exe'))
  } catch {
    return false
  }
}

/** 这个目录现在能不能写：装到要管理员权限的地方时，静默安装会悄悄失败 */
function canWrite(dir: string): boolean {
  const probe = join(dir, '.ystrip-write-test')
  try {
    writeFileSync(probe, '')
    return true
  } catch {
    return false
  } finally {
    try { rmSync(probe, { force: true }) } catch { /* ignore */ }
  }
}

/* ------------------------------ 网络 ------------------------------ */

async function fetchText(url: string, token: string, what: string) {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, accept: 'application/json' },
    signal: AbortSignal.timeout(HTTP_TIMEOUT),
    cache: 'no-store'
  })
  const ct = res.headers.get('content-type') ?? ''
  const text = await res.text()
  if (res.status === 401 || res.status === 403) throw new Error(NEED_TOKEN)
  if (res.status === 404) {
    // GitLab 对没有权限的项目一律回 404（连项目存在与否都不告诉），所以这里要分开说
    throw new Error(`读不到 ${what}：这个账号没有该仓库的权限（或者分支上还没推这个文件）`)
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  // 万一拿到的是登录页 HTML，说明凭证没生效
  if (ct.includes('text/html') || /^\s*</.test(text.slice(0, 40))) throw new Error(NEED_TOKEN)
  return text
}

const NEED_TOKEN = '登录已失效：去「账号」页重新登录 GitLab'

/* ------------------------------ git 通道 ------------------------------ */

/**
 * 用系统 git 直接拉 update/ 里的文件（凭据走 Windows 凭据管理器和 git 的 credential helper）。
 *
 * 为什么要这条：绝大多数开发机的 git 早就配好了凭据（credential helper），
 * 那套认证是 git + Windows 凭据，用户不需要在产品里再登录一次。
 * 这里的做法：临时目录 init 一个空仓库 → fetch 目标分支（depth 1，尽量只取需要的 blob）
 * → 用 `git show FETCH_HEAD:<path>` 把单个文件写到临时文件里。
 *
 * 全程不读管道的 stdout（写到文件里），避免被某些环境的管道限制影响。
 */

const GIT_TIMEOUT_FETCH = 60_000
const GIT_TIMEOUT_FILE = 10 * 60 * 1000

let gitCmd: string | null | undefined

async function runGit(args: string[], cwd: string, outFile: string | null, errFile: string | null, timeout: number) {
  const cmd = gitCmd
  if (!cmd) return { code: -1, error: '没有 git' }
  return new Promise<{ code: number; error?: string }>((resolve) => {
    let outFd: number | 'ignore' = 'ignore'
    let errFd: number | 'ignore' = 'ignore'
    try {
      if (outFile) outFd = openSync(outFile, 'w')
      if (errFile) errFd = openSync(errFile, 'w')
    } catch (e) {
      resolve({ code: -1, error: e instanceof Error ? e.message : String(e) })
      return
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, {
        cwd,
        stdio: ['ignore', outFd as any, errFd as any],
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }
      })
    } catch (e) {
      resolve({ code: -1, error: e instanceof Error ? e.message : String(e) })
      return
    }
    let done = false
    const finish = (code: number, error?: string) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (typeof outFd === 'number') { try { closeSync(outFd) } catch { /* ignore */ } }
      if (typeof errFd === 'number') { try { closeSync(errFd) } catch { /* ignore */ } }
      resolve({ code, error })
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish(-1, '超时')
    }, timeout)
    child.on('error', (e) => finish(-1, e.message))
    child.on('close', (code) => finish(code ?? -1))
  })
}

/** 找系统里的 git：先试 PATH，再看几个常见安装位置 */
async function detectGit(): Promise<string | null> {
  if (gitCmd !== undefined) return gitCmd
  const candidates = [
    'git',
    ...(process.env.ProgramFiles ? [join(process.env.ProgramFiles, 'Git', 'cmd', 'git.exe')] : []),
    ...(process.env['ProgramFiles(x86)'] ? [join(process.env['ProgramFiles(x86)'], 'Git', 'cmd', 'git.exe')] : []),
    ...(process.env.LOCALAPPDATA ? [join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe')] : [])
  ]
  for (const c of candidates) {
    gitCmd = c
    const r = await runGit(['--version'], app.getPath('temp'), null, null, 8000)
    if (r.code === 0) {
      console.log('[update] 用 git:', c)
      return c
    }
  }
  gitCmd = null
  return null
}

function updateDir() {
  return join(app.getPath('temp'), '黄条-update')
}

function gitErrText(file: string) {
  try {
    const t = readFileSync(file, 'utf8')
    if (/Authentication failed|could not read Username|terminal prompts disabled|403/i.test(t)) {
      return 'git 没有这个仓库的凭据：先 git clone 一次让凭据进 Windows 凭据管理器，或去「账号」页登录'
    }
    if (/not found|does not exist|couldn't find remote ref/i.test(t)) {
      return '仓库或分支不存在（确认仓库地址和分支）'
    }
    const lines = t.trim().split(/\r?\n/).filter(Boolean)
    return lines[lines.length - 1] ?? 'git 拉取失败'
  } catch {
    return 'git 拉取失败'
  }
}

/** fetch 一份仓库（只到 update/ 需要的程度） */
async function gitFetch(cfg: Cfg): Promise<{ ok: boolean; dir?: string; error?: string }> {
  if (!(await detectGit())) return { ok: false, error: '没有安装 git' }
  const url = gitRemote(cfg)
  if (!url) return { ok: false, error: '仓库地址看不懂' }
  const root = updateDir()
  const dir = join(root, 'repo')
  const log = join(root, 'git.log')
  try { mkdirSync(root, { recursive: true }) } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }

  let r = await runGit(['init', '-q'], dir, null, log, 15000)
  if (r.code !== 0) return { ok: false, error: r.error ?? 'git init 失败' }
  r = await runGit(['remote', 'add', 'origin', url], dir, null, log, 15000)
  if (r.code !== 0) return { ok: false, error: r.error ?? 'git remote 失败' }
  // 先按「只要文件、不要历史」拉；服务端不支持 partial clone 就退回普通浅克隆
  r = await runGit(['fetch', '--depth', '1', '--filter=blob:none', 'origin', cfg.channel], dir, null, log, GIT_TIMEOUT_FETCH)
  if (r.code !== 0) {
    r = await runGit(['fetch', '--depth', '1', 'origin', cfg.channel], dir, null, log, GIT_TIMEOUT_FETCH)
  }
  if (r.code !== 0) return { ok: false, error: gitErrText(log) }
  return { ok: true, dir }
}

/** 把 FETCH_HEAD 里的某个文件写到 dest */
async function gitShowToFile(dir: string, relPath: string, dest: string): Promise<{ ok: boolean; error?: string }> {
  mkdirSync(dirname(dest), { recursive: true })
  const err = join(updateDir(), 'git-show.log')
  const r = await runGit(['show', `FETCH_HEAD:${relPath}`], dir, dest, err, GIT_TIMEOUT_FILE)
  if (r.code !== 0) return { ok: false, error: r.error ?? `git 里没有 ${relPath}` }
  return { ok: true }
}

/* ------------------------------ 对外接口 ------------------------------ */

/**
 * 用哪个令牌读仓库：
 *   1. GitLab 登录（OAuth）拿到的 access_token —— 正常路径
 *   2. 手动填的只读令牌 —— OAuth 没配好时的兜底
 */
async function tokenFor(cfg: Cfg): Promise<string | null> {
  return (await gitlab.accessToken()) ?? decrypt(cfg.encToken)
}

/** 这次更新涉及几版说明（跨版本时弹窗里提一句「含 N 个版本的更新」） */
export function newerNoteCount(m: UpdateManifest, current: string): number {
  return newerUpdateNotes(m, current).length
}

export function status(): UpdateStatus {
  const cfg = load()
  const current = app.getVersion()
  const gl = gitlab.status()
  return {
    current,
    channel: cfg.channel,
    repo: effectiveRepo(cfg),
    loggedIn: gl.loggedIn,
    userName: gl.name ?? gl.username ?? null,
    hasManualToken: !!cfg.encToken,
    gitAvailable: !!gitCmd,
    autoCheck: cfg.autoCheck,
    mode: isInstalled() ? 'installed' : 'portable',
    lastCheckAt: cfg.lastCheckAt,
    error: lastError,
    manifest,
    available: !!manifest && cmpVersion(manifest.version, current) > 0 && manifest.version !== cfg.skipped,
    progress,
    readyPath,
    skipped: cfg.skipped
  }
}

export function setConfig(patch: { repo?: string; channel?: UpdateChannel; token?: string | null; autoCheck?: boolean }) {
  const cur = load()
  const next: Cfg = {
    ...cur,
    repo: patch.repo !== undefined ? patch.repo.trim() : cur.repo,
    channel: patch.channel && (patch.channel === 'dev' || patch.channel === 'release') ? patch.channel : cur.channel,
    autoCheck: patch.autoCheck !== undefined ? !!patch.autoCheck : cur.autoCheck,
    encToken: patch.token !== undefined ? (patch.token ? encrypt(patch.token.trim()) : null) : cur.encToken
  }
  // 换仓库或换通道就清掉上一次的结果，避免显示别的分支的版本
  if (next.repo !== cur.repo || next.channel !== cur.channel) {
    manifest = null
    lastError = null
    next.skipped = null
    readyPath = null
  }
  save(next)
  return status()
}

export function skip(version: string | null) {
  save({ ...load(), skipped: version })
  return status()
}

/** 启动时预热一下 git 检测，界面能早点显示「不用登录」 */
export async function warmup() {
  await detectGit()
}

/** 这次检查走通了哪条通道 */
let transport: 'git' | 'oauth' | null = null
/** git 通道已经 fetch 好的临时仓库目录，下载安装包时直接复用 */
let gitReadyDir: string | null = null

/** 读 update.json：先走 git（复用 Windows/凭据管理器），不行再走 API 通道（账号页登录） */
async function readManifest(cfg: Cfg): Promise<{ ok: boolean; manifest?: UpdateManifest; error?: string }> {
  const errs: string[] = []

  const g = await gitFetch(cfg)
  if (g.ok && g.dir) {
    const tmp = join(updateDir(), 'update.json')
    const r = await gitShowToFile(g.dir, `${UPDATE_DIR}/${MANIFEST}`, tmp)
    if (r.ok) {
      try {
        const m = JSON.parse(readFileSync(tmp, 'utf8')) as UpdateManifest
        if (m && typeof m.version === 'string') {
          transport = 'git'
          gitReadyDir = g.dir
          return { ok: true, manifest: m }
        }
        errs.push('update.json 里没有 version')
      } catch {
        errs.push('update.json 不是合法 JSON')
      }
    } else {
      errs.push(`${cfg.channel} 分支里没有 ${UPDATE_DIR}/${MANIFEST}`)
    }
  } else if (g.error) {
    errs.push(g.error)
  }

  // git 走不通 → 试 API
  const token = await tokenFor(cfg)
  if (!token) {
    errs.push('也没有登录更新源（账号页登录一次，或先让 git 记住这个仓库的凭据）')
    return { ok: false, error: errs.filter(Boolean).join('；') }
  }
  const url = fileUrl(cfg, `${UPDATE_DIR}/${MANIFEST}`)
  if (!url) return { ok: false, error: '仓库地址看不懂' }
  try {
    const text = await fetchText(url, token, `${UPDATE_DIR}/${MANIFEST}（${cfg.channel} 分支）`)
    const m = JSON.parse(text) as UpdateManifest
    if (!m || typeof m.version !== 'string') return { ok: false, error: 'update.json 里没有 version' }
    transport = 'oauth'
    return { ok: true, manifest: m }
  } catch (e) {
    errs.push(e instanceof Error ? e.message : String(e))
    return { ok: false, error: errs.filter(Boolean).join('；') }
  }
}

/** 拉清单；返回最新状态 */
export async function check(): Promise<UpdateStatus> {
  const cfg = load()
  if (busy === 'check') return status()
  busy = 'check'
  try {
    const got = await readManifest(cfg)
    if (!got.ok || !got.manifest) {
      lastError = got.error ?? '检查失败'
      console.warn('[update] 检查失败', lastError)
      return status()
    }
    manifest = got.manifest
    lastError = null
    save({ ...cfg, lastCheckAt: Date.now() })
  } finally {
    busy = null
  }
  return status()
}

/** 校验并登记下好的安装包 */
function finishDownload(file: { name: string; size?: number; sha256?: string }, target: string): UpdateStatus {
  const size = statSync(target).size
  if (file.size && size !== file.size) {
    rmSync(target, { force: true })
    throw new Error(`大小对不上（期望 ${file.size}，实际 ${size}）`)
  }
  if (file.sha256) {
    const digest = createHash('sha256').update(readFileSync(target)).digest('hex')
    if (digest.toLowerCase() !== file.sha256.toLowerCase()) {
      rmSync(target, { force: true })
      throw new Error('sha256 校验失败，可能下载不完整')
    }
  }
  readyPath = target
  progress = 1
  return status()
}

/** 下载安装包到临时目录，校验 sha256 */
export async function download(): Promise<UpdateStatus> {
  const cfg = load()
  if (busy === 'download') return status()
  if (!manifest || !manifest.installer?.name) {
    lastError = '还没有可用的更新信息，先检查一次'
    return status()
  }
  const file = manifest.installer
  const dir = updateDir()
  const target = join(dir, file.name)

  busy = 'download'
  progress = 0
  readyPath = null
  lastError = null
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    // 上次下到一半的残留先删掉
    try { if (existsSync(target)) rmSync(target, { force: true }) } catch { /* ignore */ }

    // 1) 先试 git：复用刚才 fetch 好的目录，没有就再 fetch 一次
    let gitErr: string | null = null
    if (await detectGit()) {
      let gdir = gitReadyDir && existsSync(gitReadyDir) ? gitReadyDir : null
      if (!gdir) {
        const g = await gitFetch(cfg)
        if (g.ok && g.dir) { gdir = g.dir; gitReadyDir = g.dir } else gitErr = g.error ?? null
      }
      if (gdir) {
        const r = await gitShowToFile(gdir, `${UPDATE_DIR}/${file.name}`, target)
        if (r.ok) {
          progress = 1
          return finishDownload(file, target)
        }
        gitErr = r.error ?? null
      }
    }

    // 2) 退到 API 通道（带进度条）
    const url = fileUrl(cfg, `${UPDATE_DIR}/${file.name}`)
    const token = await tokenFor(cfg)
    if (!url || !token) {
      throw new Error(gitErr ?? '没有 git 凭据，也没有登录更新源')
    }
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, accept: 'application/octet-stream' },
      signal: AbortSignal.timeout(10 * 60 * 1000)
    })
    if (res.status === 401 || res.status === 403) throw new Error(NEED_TOKEN)
    if (res.status === 404) throw new Error(`仓库里找不到 ${file.name}（或者你的账号没有这个仓库的权限）`)
    if (!res.ok || !res.body) throw new Error(`下载失败：HTTP ${res.status}`)

    const total = Number(res.headers.get('content-length') ?? file.size ?? 0)
    let got = 0
    const out = createWriteStream(target)
    const body = Readable.fromWeb(res.body as any)
    await new Promise<void>((resolve, reject) => {
      body.on('data', (chunk: Buffer) => {
        got += chunk.length
        if (total > 0) progress = Math.min(1, got / total)
      })
      body.on('error', reject)
      out.on('error', reject)
      out.on('finish', resolve)
      body.pipe(out)
    })

    return finishDownload(file, target)
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e)
    progress = null
    console.warn('[update] 下载失败', lastError)
  } finally {
    busy = null
  }
  return status()
}

export function openDownload() {
  if (readyPath && existsSync(readyPath)) {
    shell.showItemInFolder(readyPath)
    return true
  }
  const dir = join(app.getPath('temp'), '黄条-update')
  if (existsSync(dir)) shell.openPath(dir)
  return false
}

/**
 * 跑安装包并退出自己。
 *
 * 安装包是 Inno 打的：/VERYSILENT 静默、/SUPPRESSMSGBOXES 不弹框、/NORESTART 不重启电脑，
 * /update 是我们自己约定的标记——安装包看到它就会等黄条进程退出再开始复制、装完自动重新打开。
 * 另外两件事单独说：
 *
 *   - 装回自己现在所在的目录（/DIR）：Inno 的「记住上次目录」同一个 AppId 只有一条记录，
 *     自定义路径、或者这条记录被别的安装覆盖过，就会落回默认目录，装出第二套来
 *   - 装之前先试写那个目录：装到 Program Files 这种要管理员权限的地方，静默安装写不进去，
 *     又因为 /SUPPRESSMSGBOXES 不报错，用户只会看到「软件自己退了、版本还是旧的」
 *
 * 传完参数立刻退出，让安装包拿到文件锁。
 */
export function install(): { ok: boolean; error?: string } {
  if (!readyPath || !existsSync(readyPath)) return { ok: false, error: '安装包还没下好' }
  if (!readyPath.toLowerCase().endsWith('.exe')) return { ok: false, error: '下载的不是 exe，没法自动安装' }

  const appDir = dirname(process.execPath)
  const installed = isInstalled()
  if (installed && !canWrite(appDir)) {
    return {
      ok: false,
      error: `装不回现在这个目录（${appDir}）：它需要管理员权限。` +
        '请手动运行下载好的安装包（右键「以管理员身份运行」），或者点「只下载」自己覆盖。'
    }
  }

  try {
    const args = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/update']
    // 装回原处；免安装 / 开发运行不传，让它按安装包的默认目录走
    if (installed) args.push(`/DIR=${appDir}`)
    const child = spawn(readyPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: false
    })
    child.unref()
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  // 给安装包一点时间启动，然后退出，避免文件被占用
  setTimeout(() => app.quit(), 400)
  return { ok: true }
}

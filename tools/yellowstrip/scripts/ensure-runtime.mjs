import { existsSync, mkdirSync, cpSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

/**
 * Chromium 在某些工作区目录里启动会直接崩溃，
 * 把 electron 运行时放到 %LOCALAPPDATA% 下再启动就一切正常。
 * 所以运行时只复制一次，之后 dev / start 都复用它。
 *
 * 注意：这是被 node 直接执行的 .mjs，不要写 TS 语法。
 */
const root = dirname(fileURLToPath(new URL('.', import.meta.url)))
const base = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData/Local'), 'YellowStrip')
export const runtimeDir = join(base, 'runtime')
const exe = join(runtimeDir, 'electron.exe')

export function ensureRuntime() {
  if (existsSync(exe)) return exe
  const src = join(root, 'node_modules/electron/dist')
  if (!existsSync(src)) throw new Error('找不到 electron 运行时，请先 npm install')
  mkdirSync(runtimeDir, { recursive: true })
  console.log('[runtime] 首次复制 Electron 运行时到', runtimeDir, '（约 300MB，只做一次）')
  cpSync(src, runtimeDir, { recursive: true })
  return exe
}

if (process.argv[1] && process.argv[1].endsWith('ensure-runtime.mjs')) {
  console.log(ensureRuntime())
}

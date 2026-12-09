import { spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureRuntime } from './ensure-runtime.mjs'

const root = dirname(fileURLToPath(new URL('.', import.meta.url)))
const PORT = 5288

// 1. 先构建 main / preload
await new Promise((resolve, reject) => {
  const p = spawn(process.execPath, [join(root, 'scripts/build.mjs')], { stdio: 'inherit', cwd: root })
  p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('build failed'))))
})

// 2. 启动 vite dev server
const vite = spawn(
  process.execPath,
  [join(root, 'node_modules/vite/bin/vite.js'), '--port', String(PORT)],
  { stdio: 'inherit', cwd: root }
)

// 3. 等端口就绪后拉起 electron（运行时放在 %LOCALAPPDATA%，避开工作区路径问题）
const url = `http://localhost:${PORT}`
let started = false
for (let i = 0; i < 60; i++) {
  try {
    const res = await fetch(url)
    if (res.ok || res.status === 404) { started = true; break }
  } catch { /* not up yet */ }
  await new Promise((r) => setTimeout(r, 400))
}
if (!started) console.warn('[dev] vite 未在预期时间内就绪，仍尝试启动 Electron')

const electronExe = ensureRuntime()
console.log('[dev] electron =', electronExe)
const app = spawn(electronExe, [root], {
  stdio: 'inherit',
  cwd: root,
  env: { ...process.env, VITE_DEV_SERVER_URL: url }
})

app.on('exit', (code) => { vite.kill(); process.exit(code ?? 0) })
process.on('SIGINT', () => { app.kill(); vite.kill(); process.exit(0) })

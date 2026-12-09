// 把当前版本的安装包 + 免安装包整理成可以推到 GitLab 的更新目录
//
//   node scripts/publish-update.mjs [--out <目录>] [--installer-only]
//
// 产出（默认写到项目根的 update/）：
//   update/update.json                       ← 客户端读这个清单
//   update/yellowstrip-<version>-setup.exe   ← 自动更新用
//   update/yellowstrip-<version>-portable.zip
//
// 推法（在 dev 分支上）：
//   git add update && git commit -m "release: <version>" && git push origin dev
//
// 说明：文件名刻意用纯 ASCII，GitLab 的 raw 链接对中文名要做百分号编码，容易踩坑。
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const outArgIdx = args.indexOf('--out')
const outDir = join(outArgIdx >= 0 && args[outArgIdx + 1] ? args[outArgIdx + 1] : join(root, 'update'))
const installerOnly = args.includes('--installer-only')

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = pkg.version
const rel = join(root, 'release')

const setupSrc = join(rel, `黄条-${version}-安装包.exe`)
const zipSrc = join(rel, `黄条-${version}-免安装.zip`)
if (!existsSync(setupSrc)) {
  console.error(`缺少 ${setupSrc}\n先跑 npm run dist 打出安装包`)
  process.exit(1)
}

const sha256 = (f) => createHash('sha256').update(readFileSync(f)).digest('hex')
const sizeOf = (f) => statSync(f).size

/** 去掉标题行；太长就截断（客户端面板里显示，不是仓库文档） */
function bodyOf(file) {
  const text = readFileSync(file, 'utf8')
  const body = text.replace(/^#\s.*\r?\n/, '').trim()
  return body.length > 1400 ? body.slice(0, 1400) + '\n…' : body
}

const p2 = (n) => String(n).padStart(2, '0')
const stamp = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`

function notesOf() {
  const f = join(rel, `CHANGELOG-${version}.md`)
  return existsSync(f) ? bodyOf(f) : ''
}

/**
 * 每版一条说明（从旧到新）。客户端只挑比自己新的那几条显示，
 * 所以从 1.0.3 直接跳到 1.0.5 的人也能看到 1.0.4 改了什么。
 * 版本号取文件名，publishedAt 用文件时间（够用，只做展示）。
 */
function changelogOf() {
  const items = []
  for (const f of readdirSync(rel)) {
    const m = f.match(/^CHANGELOG-(\d+\.\d+\.\d+)\.md$/i)
    if (!m) continue
    const v = m[1]
    try {
      items.push({ version: v, publishedAt: stamp(statSync(join(rel, f)).mtime), notes: bodyOf(join(rel, f)) })
    } catch {
      /* 读不了就跳过 */
    }
  }
  const parts = (v) => v.split('.').map((n) => Number(n) || 0)
  items.sort((a, b) => {
    const x = parts(a.version)
    const y = parts(b.version)
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
    return 0
  })
  return items
}

// 清掉上一版的产物，避免 update/ 里越堆越多
if (existsSync(outDir)) {
  for (const f of readdirSync(outDir)) {
    if (/^yellowstrip-.*\.(exe|zip)$/i.test(f) || f === 'update.json') rmSync(join(outDir, f), { force: true })
  }
}
mkdirSync(outDir, { recursive: true })

const setupName = `yellowstrip-${version}-setup.exe`
copyFileSync(setupSrc, join(outDir, setupName))
console.log(`[update] ${setupName}  ${(sizeOf(join(outDir, setupName)) / 1048576).toFixed(1)} MB`)

let portable = null
if (!installerOnly && existsSync(zipSrc)) {
  const zipName = `yellowstrip-${version}-portable.zip`
  copyFileSync(zipSrc, join(outDir, zipName))
  portable = { name: zipName, size: sizeOf(join(outDir, zipName)), sha256: sha256(join(outDir, zipName)) }
  console.log(`[update] ${zipName}  ${(sizeOf(join(outDir, zipName)) / 1048576).toFixed(1)} MB`)
}

const d = new Date()
const changelog = changelogOf()
const manifest = {
  version,
  publishedAt: stamp(d),
  notes: notesOf(),
  ...(changelog.length ? { changelog } : {}),
  installer: {
    name: setupName,
    size: sizeOf(join(outDir, setupName)),
    sha256: sha256(join(outDir, setupName))
  },
  ...(portable ? { portable } : {})
}

writeFileSync(join(outDir, 'update.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
console.log(`[update] update.json  →  ${outDir}`)
console.log(`
下一步（在放更新的那条分支上执行）：
  git add update
  git commit -m "release: ${version}"
  git push origin dev        # 或 release

客户端读取的地址（把 <host>/<group>/<project> 换成你的仓库）：
  https://<host>/<group>/<project>/-/raw/dev/update/update.json
`)

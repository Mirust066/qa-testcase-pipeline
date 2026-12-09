// 用 Inno Setup 打安装包（electron-builder 的 NSIS 在本机装不上，见 scripts/installer.iss 顶部说明）
// 用法：node scripts/make-installer.mjs [--skip-pack]
//   前置：dist/ 已构建、release/win-unpacked/ 已由 electron-builder --dir 生成
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = pkg.version

const srcDir = join(root, 'release', 'win-unpacked')
if (!existsSync(join(srcDir, '黄条.exe'))) {
  console.error('release/win-unpacked 里没有 黄条.exe，先跑 npm run pack')
  process.exit(1)
}

// 1. 生成 assets/icon.ico（Inno 只吃 ico）
execFileSync(process.execPath, [join(root, 'scripts', 'make-ico.mjs')], { stdio: 'inherit' })

// 2. 找 ISCC.exe
const candidates = [
  process.env.INNO_ISCC,
  join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Inno Setup 6', 'ISCC.exe'),
  'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
  'C:\\Program Files\\Inno Setup 6\\ISCC.exe'
].filter(Boolean)
const iscc = candidates.find((p) => existsSync(p))
if (!iscc) {
  console.error('没找到 ISCC.exe，装一个 Inno Setup 6 或设置 INNO_ISCC 环境变量')
  process.exit(1)
}

// 3. 编译
const args = [
  join(root, 'scripts', 'installer.iss'),
  `/DAppVersion=${version}`,
  `/DSrcDir=${srcDir}`,
  `/DOutputDir=${join(root, 'release')}`
]
console.log('[inno]', iscc, args.slice(1).join(' '))
execFileSync(iscc, args, { stdio: 'inherit', cwd: join(root, 'scripts') })
console.log(`[inno] 完成：release/黄条-${version}-安装包.exe`)

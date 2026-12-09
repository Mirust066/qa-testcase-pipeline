// 把 assets/icon.png 打包成 Windows .ico（ICO 允许直接内嵌 PNG，Vista+ 认）
// 用法：node scripts/make-ico.mjs
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pngPath = join(root, 'assets', 'icon.png')
const icoPath = join(root, 'assets', 'icon.ico')

if (!existsSync(pngPath)) {
  console.error('缺少 assets/icon.png')
  process.exit(1)
}

const png = readFileSync(pngPath)

// 解析 IHDR 拿宽高（PNG: 8 字节签名 + 4 长度 + 4 类型 + 13 数据）
const w = png.readUInt32BE(16)
const h = png.readUInt32BE(20)
if (w > 256 || h > 256) {
  console.error(`icon.png 需要 <= 256x256，当前 ${w}x${h}`)
  process.exit(1)
}

const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0) // reserved
header.writeUInt16LE(1, 2) // type = icon
header.writeUInt16LE(1, 4) // 1 张图

const entry = Buffer.alloc(16)
entry[0] = w === 256 ? 0 : w
entry[1] = h === 256 ? 0 : h
entry[2] = 0 // 调色板数
entry[3] = 0 // reserved
entry.writeUInt16LE(1, 4) // color planes
entry.writeUInt16LE(32, 6) // bits per pixel
entry.writeUInt32LE(png.length, 8)
entry.writeUInt32LE(6 + 16, 12)

writeFileSync(icoPath, Buffer.concat([header, entry, png]))
console.log(`[ico] ${icoPath} (${w}x${h}, ${png.length} bytes png)`)

import { build } from 'esbuild'
import { rmSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(new URL('.', import.meta.url)))
const dist = join(root, 'dist')

/*
 * 第三方登录（飞书日历 / GitLab 更新源）的应用凭据不随仓库分发：
 * 原实现由构建期从本地凭据文件注入，本作品集副本把对应常量留空
 * （见 src/main/lark.ts 与 src/main/gitlab.ts 顶部的 BUILTIN_* / GITLAB_* 常量）。
 * 需要时在那里填入自己的应用信息即可，不涉及任何构建步骤。
 */

rmSync(join(dist, 'main'), { recursive: true, force: true })
rmSync(join(dist, 'preload'), { recursive: true, force: true })
mkdirSync(join(dist, 'main'), { recursive: true })
mkdirSync(join(dist, 'preload'), { recursive: true })

const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  sourcemap: true,
  logLevel: 'warning',
  define: { 'process.env.NODE_ENV': '"production"' }
}

await build({
  ...common,
  entryPoints: [join(root, 'src/main/index.ts')],
  outfile: join(dist, 'main/index.js'),
  external: ['electron', 'koffi']
})

await build({
  ...common,
  entryPoints: [join(root, 'src/preload/index.ts')],
  outfile: join(dist, 'preload/index.js'),
  external: ['electron']
})

console.log('main + preload built →', dist)

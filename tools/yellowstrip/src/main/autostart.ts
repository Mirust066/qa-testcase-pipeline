import { app } from 'electron'
import { execFileSync } from 'node:child_process'

/** 开机自启项写在 HKCU 的 Run 键里 */
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'

/**
 * 注册表值名。必须跟 `app.setAppUserModelId('com.ystrip.desktop')`（`index.ts` 顶部）一致：
 * 老版本是通过 Electron 的 API 写的，用的就是这个 AUMID。换个名字会在
 * 「任务管理器 → 启动」里多出一条再也关不掉的旧项。
 */
const VALUE_NAME = 'com.ystrip.desktop'

/**
 * 自启项要拉起的「黄条本体」。
 * 打包后 `process.execPath` 就是 黄条.exe；但 `npm start` / `scripts/run.ps1` 的暂存运行里
 * 它是 `runtime\electron.exe`，必须把 app 目录当参数带上——不然开机会拉起 Electron
 * 默认应用（欢迎页），也就是「自启动的不是黄条本身」。
 */
export function autoStartTarget(): { exe: string; args: string[] } {
  return { exe: process.execPath, args: app.isPackaged ? [] : [app.getAppPath()] }
}

/**
 * 自启命令行，**每段都带引号**。
 * 不用 `app.setLoginItemSettings` 的原因就在这儿：它在 Windows 上把 path 和 args 用空格
 * 拼起来写进注册表、不加引号。安装目录一带空格（`D:\Program Files\黄条`）开机就被拆成
 * exe=`D:\Program` + 参数=`Files\黄条\黄条.exe`，于是「起了，但起的不是黄条」。
 */
export function autoStartCommand(): string {
  const { exe, args } = autoStartTarget()
  return [exe, ...args].map((part) => `"${part}"`).join(' ')
}

/** 写 / 删 Run 值；`command` 传 null 表示删除。返回是否写成功 */
function writeRunValue(command: string | null): boolean {
  try {
    execFileSync(
      'reg.exe',
      command === null
        ? ['delete', RUN_KEY, '/v', VALUE_NAME, '/f']
        : ['add', RUN_KEY, '/v', VALUE_NAME, '/t', 'REG_SZ', '/d', command, '/f'],
      { windowsHide: true, stdio: 'ignore' }
    )
    return true
  } catch {
    // 删一个本来就不存在的值 reg.exe 也会返回非 0，这里统一当「没写成」
    return false
  }
}

/** 开关开机自启：Windows 上直接写注册表（能把引号写对），写不进去才退回 Electron API */
export function setAutoStart(enabled: boolean): void {
  if (process.platform === 'win32' && writeRunValue(enabled ? autoStartCommand() : null)) return
  const { exe, args } = autoStartTarget()
  try {
    app.setLoginItemSettings({ openAtLogin: enabled, path: exe, args })
  } catch (e) {
    console.warn('[autostart] 写自启项失败：', (e as Error).message)
  }
}

/**
 * 启动时对齐一次：设置里说开着，就按「当前正在跑的这个程序」把注册表项重写一遍。
 * 会过期的场景不少——旧版本按 `args: []` 写的 electron.exe、换安装目录之后的老路径、
 * 安装版和暂存运行来回切换。每次启动重写最省事，也省掉读注册表比对。
 */
export function syncAutoStart(enabled: boolean): void {
  if (enabled) setAutoStart(true)
}

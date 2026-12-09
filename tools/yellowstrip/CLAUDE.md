# CLAUDE.md · 黄条（yellowstrip）

给在本仓库里干活的 AI / 人看：**怎么改、改哪里、别踩什么坑**。产品说明看 `README.md`。

Electron 桌面透明挂件：待办 / 日历 / 便签 / 时间天气，四个独立 BrowserWindow 贴在桌面上，数据是一个本机 JSON。

> 本文件是作品集副本里的开发说明，已去掉只对作者本机/私有仓库有效的运维细节。

## 命令

```bash
npm run typecheck   # 必跑
npm run build       # vite(渲染层) + esbuild(主进程/preload) → dist/
npm start           # 构建 + 用启动器启动（推荐）
npm run pack        # electron-builder --dir → release/win-unpacked/
npm run dist        # 上面那步 + Inno Setup → release/黄条-<version>-安装包.exe
```

启动脚本 `scripts/run.ps1` 会把运行时和构建产物 stage 到 `%LOCALAPPDATA%\YellowStrip\`，再从那里启动——
作者机器上的工作区目录里直接跑 `electron.exe` 会以 `0xC0000005` 崩，启动器规避了这一点。
你的机器上没这个现象就 `npm run build && npx electron .`。

## 目录与职责

| 路径 | 职责 |
| --- | --- |
| `src/main/index.ts` | 生命周期、**所有 IPC 路由**（`handlers` 表）、托盘、快捷键、提醒调度、日历定时同步 |
| `src/main/store.ts` | JSON 存储：原子写、`migrate()` 逐字段补默认、`DEFAULT_SETTINGS`、默认布局 |
| `src/main/windows.ts` | 挂件窗口：透明 / 无边框 / 点击穿透 / 桌面层（Win32 koffi） |
| `src/main/weather.ts` | Open-Meteo 天气 + 城市搜索 |
| `src/main/lark.ts` | 飞书日历只读同步：设备流登录、token 刷新、`instance_view` 拉取 |
| `src/main/updater.ts` | 自动更新：读 `<分支>/update/update.json`、下载校验、跑安装包 |
| `src/main/gitlab.ts` | 更新源登录（OAuth 授权码流程 + 回环回调） |
| `src/preload/index.ts` | contextBridge：`invoke` + `db:changed` 订阅 |
| `src/renderer/src/api.ts` | 前端唯一状态源 `state` + `useApp()`；写操作后靠 `db:changed` 自动 `refresh()` |
| `src/renderer/src/widgets/*` | 四个挂件 |
| `src/renderer/src/windows/*` | 控制台、插件面板、快速录入 |
| `src/renderer/src/components/*` | `WidgetShell`、`Popover`、`DatePick`、`ListPick` |
| `src/shared/*` | 主进程与渲染层共用：`types.ts` / `util.ts` / `colors.ts` / `holidays.ts` |

**加一个字段的固定动作**：`types.ts` → `store.ts` 的 `DEFAULT_SETTINGS` 或 `migrate()` 补默认值（**必做**，
否则老 `store.json` 读出 `undefined`）→ IPC handler 允许写入 → 渲染层一律 `?? 默认值` 兜底。
老用户数据必须能直接读，**不允许要求重装或清数据**。

## 约定与坑

- **不要用 PowerShell 5.1 的 `Get-Content`/`Set-Content` 改源码**：按 ANSI 读写，中文会变 `U+FFFD`。
  用编辑工具，或 `[System.IO.File]::ReadAllText/WriteAllText` + `UTF8Encoding($false)`。
- 数据在 `%APPDATA%\黄条`（`store.json`、`lark.json`、`gitlab-auth.json`、`updater.json`、`backups\`）。
  **任何脚本都不要删这个目录**，安装/卸载也保留它（`deleteAppDataOnUninstall: false`）。
- **不要拿真实 profile 做脚本化实验**：动数据前先备份 `store.json`，验完还原；真出事要**按字段手术式修**
  （比对 `backups\store-<时间>.json` 只补回被误删/误改的部分），别整库覆盖——会丢掉那次快照之后的操作。
- 透明靠 CSS `--w-opacity`，**不要用 `win.setOpacity`**（和 blur / 圆角打架）。
- 渲染层没有路由库：`App.tsx` 按 `location.hash` 分派（`#/widget/<id>`、`#/control/<tab>`）。
- 主题两层解析（全局 `settings.theme` + 每挂件 `cfg.theme`），见 `lib/theme.ts`。
- `koffi` 是原生模块，打包必须 `asarUnpack`，否则桌面层能力失效。
- 凭据：本副本不内置任何 OAuth 应用（`src/main/lark.ts`、`src/main/gitlab.ts` 顶部的常量留空）。
  **Secret 不写进任何会被提交的文件**；需要时在本地注入，不要顺手提交。
- 输入法：待办输入靠 `onKeyDown` + `Enter`，组合期间不会误提交（见组件的 `isComposing` 处理）。
- 给 `button` 加样式**别写 `font: inherit`**（简写会把 `.chip` 的 9.5px 顶成正文 13px）。

## 提交与版本

- 提交消息：中文 conventional commits，`<type>(<scope>): <一句话>`；
  `type` = `feat`/`fix`/`style`/`refactor`/`docs`/`chore`/`build`，`scope` = 插件或模块名（`todo`/`calendar`/`notes`/`control`/`update`…）。
- 一笔 = 一个可独立理解的交付单元，同一目的的一轮小改合成一笔；要试错 / 跨多文件的改动开分支做。
- **禁止 `git commit -m` 写多行中文**：消息先写到临时文件，再 `git commit -F <路径>`。
- **版本号**：`package.json` 的 `version` 是唯一版本源（安装包名、更新清单、客户端比较都看它）。
  **只在发版时 bump**，开发中不动；发完打轻量 tag `v<version>`。

## 验证手段

```powershell
# 数据层自检（16 项，跑完自动退出）。YSTRIP_SELFTEST=1 时 userData 被指到 <temp>\ystrip-selftest，
# 真实库一个字节都不动——早期版本直接跑在真库上，会删掉用户真实插件
$env:YSTRIP_SELFTEST="1"
& "$env:LOCALAPPDATA\YellowStrip\runtime\electron.exe" "$env:LOCALAPPDATA\YellowStrip\app"

# 逐窗口截图核对渲染（产物：<dir>\<widgetId>.png、control.png、files.json）
$env:YSTRIP_CAPTURE="$env:TEMP\shots"; $env:YSTRIP_CAPTURE_TAB="widgets"
& "$env:LOCALAPPDATA\YellowStrip\runtime\electron.exe" "$env:LOCALAPPDATA\YellowStrip\app"

$env:YSTRIP_DEBUG="1"   # 主进程运行时日志
```

改渲染层后一律出图自检，再人工确认一眼。要截「点开的面板 / 菜单」就在 `index.ts` 的 capture 块里
**临时**加几行 `executeJavaScript` 把浮层点开，**截完删掉**。

- 合成拖拽：`dragstart` 与 `drop` 之间必须隔一帧（300–400ms），否则 `setState` 未生效、`dragId` 还是 `null`，
  会被误判成「拖不动」
- 原生 dialog（更新弹窗）截不到：整屏截 `SystemInformation.VirtualScreen` + `Graphics.CopyFromScreen`
- 悬停态：先 `[Cursor]::Position = New-Object Drawing.Point x,y` 再截

## 已定的口径（别改回去，要改先问）

**定位**是桌面便签式备忘录：一个日期 chip + 一个清单 chip 就够。不要 GTD、智能视图、子任务、统计看板、
优先级四象限；少弹窗、少二级菜单，能一行点完的不要穿两层。

- **点哪儿改哪儿**：条目上日期 / 清单 / 标签 / `⏰` / `↻` 每个 chip 本身就是编辑入口；文字点击即改
  （Enter 存、Esc 取消）
- **时限**文案固定 `午休前` / `下班前`（本质是当天 ddl），钟点跟「外观 → 日历时间轴」的午休开始 / 下班时间同步；
  日期面板右侧那条竖条常驻，没选日期时是灰的
- **悬浮按钮**顺序 `📅 ● 📌 ⋯`：`⋯` 永远最右、置顶后 `📌` 常驻，`⋯` 里只留提醒 / 重复 / 复制 / 删除
- **拖拽排序**按当前视图看到的顺序写 `order`（全部清单视图跨清单也能拖），落点是插到目标条目**之前**
- 已完成永远「本周留在列表、更早进抽屉」，**没有清空已完成**

## 自动更新（实现要点）

更新源在 `src/main/updater.ts` 的 `DEFAULT_REPO`（本副本是占位地址），取文件**两条通道，git 优先**：

1. **本机 git**：临时 `git init` + `remote add` + `fetch --depth 1 [--filter=blob:none] origin <branch>`，
   再 `git show FETCH_HEAD:<path>`。凭据走 git credential helper，用户不用在产品里登录。
   **必须 `GIT_TERMINAL_PROMPT=0`**（否则没凭据会卡在交互提示），子进程 stdout **重定向到文件**、不读管道。
2. **API 通道 + OAuth 登录**（`src/main/gitlab.ts`）：`/api/v4/projects/<urlencode 项目>/repository/files/<urlencode 文件>/raw?ref=<分支>`。
   不要用网页 `/-/raw/`（私有库会 302 到登录页，200 + HTML 分不清成败）；没权限时 API 回 **404 而不是 401**。

- 仓库地址也支持本地路径 / UNC 共享，认证交给 Windows 会话
- 安装包约定：客户端传 `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /update`，`installer.iss` 的
  `InitializeSetup` 等 `黄条.exe` 退出再复制，`ShouldRelaunch` 决定装完自动重开
- 不想连真仓库也能验：`tmp` 目录里造一份 `update/` 丢进本地 bare 仓库，把测试 profile 的 `updater.json`
  的 `repo` 指向它即可走通 git 通道；改完 `.iss` 想快验编译：`ISCC /DSetupCompression=none /DOutputDir=<临时目录> ...`

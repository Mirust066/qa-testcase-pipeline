/** 共享类型 —— 主进程与渲染进程共用 */

export type WidgetKind = 'todo' | 'calendar' | 'notes' | 'clock'
export type ThemeMode = 'light' | 'dark' | 'auto'
export type CalendarView = 'month' | 'week' | 'day' | 'agenda' | 'gantt'
export type RepeatFreq = 'none' | 'daily' | 'weekday' | 'weekly' | 'monthly' | 'yearly'

export interface Bounds { x: number; y: number; width: number; height: number }

/** 目标日的时限口径：lunch = 当天午休前，end = 当天上班结束前 */
export type DueSlot = 'lunch' | 'end'

export interface RepeatRule {
  freq: RepeatFreq
  interval: number
}

export interface WidgetConfig {
  id: string
  kind: WidgetKind
  title: string
  bounds: Bounds
  /** 上次所在的显示器 id，换屏/换分辨率后用来把插件放回原屏 */
  displayId: number | null
  visible: boolean
  /** 0.25 - 1 */
  opacity: number
  theme: ThemeMode
  accent: string
  /** 12 - 26 */
  fontSize: number
  alwaysOnTop: boolean
  clickThrough: boolean
  /** 置于桌面层（在所有窗口之下） */
  desktop: boolean
  /** 实验特性：真正挂到桌面 WorkerW 上 */
  embed: boolean
  /** 待办插件显示哪个清单（null = 全部） */
  listId: string | null
  /** 便签插件显示哪条便签（null = 列表模式） */
  noteId: string | null
  calendarView: CalendarView
  showLunar: boolean
  showWeather: boolean
}

export interface TodoList {
  id: string
  name: string
  color: string
  /** 新增待办时自动贴上的标签（不含方括号） */
  defaultTag: string
  pinned: boolean
  order: number
  createdAt: number
  archived: boolean
}

/**
 * 子项（子待办）：挂在某一条待办下面的一根清单条目。
 *
 * 刻意做成父项里的数组、而不是带 parentId 的 TodoItem：所有插件都是遍历 `db.todos` 的，
 * 子项不落在那个数组里，搜索 / 提醒 / 日历 DDL / 统计天生就碰不到它。
 * 唯一会读它的是甘特图（当项目视图看，父项展开显示子项条）。
 */
export interface SubTask {
  id: string
  text: string
  done: boolean
  doneAt: number | null
  createdAt: number
  /**
   * 起止日（yyyy-MM-dd）。创建时继承父项，之后只在子项自己的状态组件 / 甘特拖动里改。
   * 允许越界父项区间（实际工作里常有前置准备），不做夹紧。
   */
  startDate: string | null
  targetDate: string | null
}

export interface TodoItem {
  id: string
  listId: string
  text: string
  tags: string[]
  done: boolean
  doneAt: number | null
  createdAt: number
  order: number
  pinned: boolean
  /** 目标日（yyyy-MM-dd），用于「还有 N 天」倒数 */
  targetDate: string | null
  /**
   * 开始日（yyyy-MM-dd），甘特图那条的起点；null = 没填，
   * 甘特按「创建日 → 截止日」推，不影响其它地方的逻辑
   */
  startDate: string | null
  /** 目标日的时限口径，null = 当天内即可 */
  dueSlot: DueSlot | null
  /** 提醒时间戳 */
  remindAt: number | null
  /** 完成时若命中提醒则不再重复提醒 */
  notified: boolean
  repeat: RepeatRule
  note: string
  /**
   * 子项。只在这里维护，不进 `db.todos`。
   * 不变量：父项 done ⇒ 子项全 done（主进程的 todo:sub:* / todo:toggle 一起保证）。
   */
  subtasks: SubTask[]
}

export interface Note {
  id: string
  title: string
  content: string
  color: string
  tags: string[]
  pinned: boolean
  order: number
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export type EventSource = 'local' | 'todo' | 'lark'

export interface CalEvent {
  id: string
  title: string
  /** yyyy-MM-dd */
  date: string
  /** 结束日期，跨天日程才填 */
  endDate: string | null
  /** HH:mm，为空表示全天 */
  time: string | null
  durationMin: number
  color: string
  done: boolean
  repeat: RepeatRule
  source: EventSource
  todoId: string | null
  note: string
  /** 重复日程里被单独标记完成的日期（yyyy-MM-dd） */
  exceptions: string[]
  createdAt: number
  /** 外部来源的事件 id（飞书 instance id），用于增量更新与去重 */
  externalId: string | null
  /** 外部来源的日历 id */
  externalCalendar: string | null
}

export interface WeatherCity { name: string; latitude: number; longitude: number; admin?: string }

export interface Settings {
  theme: ThemeMode
  globalOpacity: number
  hideAllHotkey: string
  toggleDesktopHotkey: string
  /** 全局快速录入 */
  quickAddHotkey: string
  /** 全局搜索 */
  searchHotkey: string
  weatherCity: WeatherCity | null
  autoStart: boolean
  firstRun: boolean
  weekStart: 1 | 0
  hourFormat: '24' | '12'
  showHoliday: boolean
  /** 待办倒数的口径：false = 自然日（还有 3 天），true = 工作日（还有 3 个工作日） */
  countdownWorkdays: boolean
  /** 日历格子里显示天气图标 */
  calendarWeather: boolean
  weatherUnits: 'c' | 'f'
  clockSeconds: boolean
  /** 完成项自动归档天数为 0 表示不归档 */
  archiveAfterDays: number
  showTray: boolean
  /** 上次录入用的清单，下次录入沿用它 */
  lastListId: string | null
  /** 飞书日历同步 */
  larkEnabled: boolean
  larkAppId: string
  larkUserName: string | null
  larkLastSyncAt: number | null
  /** 要同步的日历 id，空数组表示"全部" */
  larkCalendars: string[]
  /** 日历时间轴：上班 / 下班 / 午休，HH:mm */
  workStart: string
  workEnd: string
  lunchStart: string
  lunchEnd: string
}

export interface WeatherDay {
  date: string
  code: number
  text: string
  icon: string
  tMax: number
  tMin: number
  pop: number
}

export interface WeatherNow {
  updatedAt: number
  city: string
  temp: number
  feelsLike: number
  humidity: number
  wind: number
  code: number
  text: string
  icon: string
  isDay: boolean
  days: WeatherDay[]
}

/**
 * 纯界面状态。不进业务模型，但也要跨窗口同步 + 重启保留，所以落在 DB 里。
 * 没记过某个 id 时，各面用自己的默认展开态（见 subsOpen 的注释）。
 */
export interface UIState {
  /**
   * 子项展开态，key = 待办 id。
   *   todo  = 待办页签  默认收起
   *   done  = 已完成页签 默认展开
   *   gantt = 甘特图     默认收起
   * 三个面分开记：在哪边点开的，不影响另一边。
   */
  subsOpen: Record<string, { todo?: boolean; done?: boolean; gantt?: boolean }>
}

export interface DB {
  version: number
  widgets: WidgetConfig[]
  lists: TodoList[]
  todos: TodoItem[]
  notes: Note[]
  events: CalEvent[]
  settings: Settings
  ui: UIState
  meta: { createdAt: number; lastExportAt: number | null }
}

export interface WindowInfo {
  id: string
  kind: WidgetKind | 'control'
  config: WidgetConfig | null
  bounds: Bounds
}

export interface Bootstrap {
  db: DB
  window: WindowInfo
  platform: string
  version: string
  storePath: string
  holidays: HolidayEntry[]
  now: number
  desktopSupported: boolean
}

export interface HolidayEntry {
  date: string
  name: string
  /** holiday = 放假，workday = 调休上班 */
  type: 'holiday' | 'workday'
}

/* ------------------------------- 自动更新 ------------------------------- */

export type UpdateChannel = 'dev' | 'release'

/** GitLab 登录状态（设置 → 账号） */
export interface GitlabStatus {
  /** 内置 OAuth 应用配置好了没 */
  configured: boolean
  origin: string
  /** 注册 OAuth 应用时该填的回调地址 */
  redirectUri: string
  loggedIn: boolean
  name: string | null
  username: string | null
  expiresAt: number
  /** 有 refresh_token 就能自动续期 */
  canRefresh: boolean
}

/** 更新包里一个可下载文件 */
export interface UpdateFile {
  /** 文件名，必须和 update.json 同目录（建议纯 ASCII，GitLab raw 链接好处理） */
  name: string
  size?: number
  /** 十六进制 sha256，给了就校验 */
  sha256?: string
}

/** 仓库 update/update.json 的内容 */
export interface UpdateManifest {
  version: string
  /** 面向用户的更新说明（纯文本或简单 markdown 都行）。只有最新一版，给不认 changelog 的老客户端 */
  notes?: string
  publishedAt?: string
  /**
   * 每个版本各一条说明（从旧到新）。跨版本更新时客户端只挑「比自己新」的那几条显示，
   * 免得从 1.0.3 一路跳到 1.0.5 的人漏掉中间版本的改动。老客户端不认识这个字段，会忽略。
   */
  changelog?: { version: string; publishedAt?: string; notes: string }[]
  /** 安装包（自动更新走这个） */
  installer?: UpdateFile
  /** 免安装 zip，手动下载用 */
  portable?: UpdateFile
}

export interface UpdateStatus {
  current: string
  channel: UpdateChannel
  repo: string
  /** 已经登录 GitLab（更新需要登录一次） */
  loggedIn: boolean
  /** 登录的 GitLab 用户名，用来显示「已登录为 xxx」 */
  userName: string | null
  /** 是否配了手动令牌（OAuth 没配好时的兜底） */
  hasManualToken: boolean
  /** 本机有没有 git —— 有的话直接复用 Windows/git 凭据，不需要登录 */
  gitAvailable: boolean
  autoCheck: boolean
  /** installed = 装到 %LOCALAPPDATA%\Programs 的安装版；portable = 免安装/开发运行 */
  mode: 'installed' | 'portable'
  lastCheckAt: number | null
  /** 上次检查的错误（如果有） */
  error: string | null
  manifest: UpdateManifest | null
  /** manifest 是否比当前版本新 */
  available: boolean
  /** 下载进度 0-1；null = 没在下载 */
  progress: number | null
  /** 已经下好、校验过的安装包路径 */
  readyPath: string | null
  /** 用户手动跳过的版本 */
  skipped: string | null
}

export type ApiMethod =
  | 'app:bootstrap'
  | 'app:quit'
  | 'app:openControl'
  | 'app:openStoreFolder'
  | 'app:hideAll'
  | 'app:showAll'
  | 'db:get'
  | 'settings:update'
  | 'list:create' | 'list:update' | 'list:delete'
  | 'todo:create' | 'todo:update' | 'todo:delete' | 'todo:toggle' | 'todo:reorder'
  | 'todo:sub:add' | 'todo:sub:update' | 'todo:sub:toggle' | 'todo:sub:delete'
  | 'ui:subs-open'
  | 'note:create' | 'note:update' | 'note:delete' | 'note:reorder'
  | 'event:create' | 'event:update' | 'event:delete' | 'event:reorder' | 'event:toggle'
  | 'widget:create' | 'widget:update' | 'widget:remove' | 'widget:show' | 'widget:hide' | 'widget:toggle'
  | 'window:setBounds' | 'window:focus' | 'window:close' | 'window:menu'
  | 'weather:get' | 'weather:search' | 'weather:setCity'
  | 'lark:status' | 'lark:setApp' | 'lark:startLogin' | 'lark:pollLogin'
  | 'lark:logout' | 'lark:sync' | 'lark:openUrl'
  | 'update:status' | 'update:setConfig' | 'update:check' | 'update:download' | 'update:install'
  | 'update:openDownload' | 'update:skip'
  | 'gitlab:status' | 'gitlab:login' | 'gitlab:loginWithToken' | 'gitlab:logout' | 'gitlab:openProfile'
  | 'data:export' | 'data:import' | 'data:reset'
  | 'debug:capture'

import type { Store } from './store'
import type { TodoItem, CalEvent, SubTask, Note } from '../shared/types'
import { ymd, parseYmd, addDays } from '../shared/util'

type Handler = (ctx: { widgetId: string | null }, ...args: any[]) => any

interface Result { name: string; ok: boolean; info?: string }

/**
 * 数据层自检：直接调用 IPC handler，验证重复规则、排序、级联删除等逻辑。
 * 通过环境变量 YSTRIP_SELFTEST=1 触发，跑完自动退出。
 */
export async function runSelfTest(handlers: Record<string, Handler>, store: Store): Promise<Result[]> {
  const out: Result[] = []
  const check = (name: string, ok: boolean, info?: string) => out.push({ name, ok, info })
  const db = () => store.data()
  const ctx = { widgetId: null as string | null }

  try {
    // 1) 清单
    const list = handlers['list:create'](ctx, '自检清单')
    check('新建清单', !!list?.id && db().lists.some((l) => l.id === list.id))

    // 2) 待办
    const a = handlers['todo:create'](ctx, { listId: list.id, text: '任务A', tags: ['自检'] })
    const b = handlers['todo:create'](ctx, { listId: list.id, text: '任务B', tags: [] }) as TodoItem
    check('新建待办', db().todos.filter((t) => t.listId === list.id).length === 2)

    // 3) 排序
    handlers['todo:reorder'](ctx, list.id, [b.id, a.id])
    const orderOk = db().todos.find((t) => t.id === a.id)!.order === 1 &&
      db().todos.find((t) => t.id === b.id)!.order === 0
    check('拖拽排序落库', orderOk)

    // 4) 重复规则：完成时自动生成下一次
    const target = ymd(addDays(new Date(), 3))
    handlers['todo:update'](ctx, a.id, { targetDate: target, repeat: { freq: 'weekly', interval: 1 } })
    handlers['todo:toggle'](ctx, a.id)
    const next = db().todos.find((t) => t.listId === list.id && t.text === '任务A' && !t.done)
    const expectNext = ymd(addDays(parseYmd(target), 7))
    check('重复待办自动生成下一期', !!next && next.targetDate === expectNext,
      next ? `next=${next.targetDate} 期望=${expectNext}` : '没有生成')

    // 5) 完成 / 取消完成
    handlers['todo:toggle'](ctx, b.id)
    const bDone = db().todos.find((t) => t.id === b.id)!.done === true
    handlers['todo:toggle'](ctx, b.id)
    const bUndone = db().todos.find((t) => t.id === b.id)!.done === false
    check('完成 / 取消完成', bDone && bUndone)

    // 6) 倒数目标日
    const cd = db().todos.find((t) => t.id === a.id)
    check('目标日写入', cd?.targetDate === target)

    // 7) 日程 + 重复日程的例外日期
    const today = ymd(new Date())
    const ev = handlers['event:create'](ctx, {
      title: '自检日程', date: today, time: '09:30', repeat: { freq: 'weekly', interval: 1 }
    }) as CalEvent
    handlers['event:toggle'](ctx, ev.id, today)
    const ex = (db().events.find((e) => e.id === ev.id) as CalEvent).exceptions ?? []
    check('重复日程标记某次完成', ex.includes(today))
    handlers['event:toggle'](ctx, ev.id, today)
    const ex2 = (db().events.find((e) => e.id === ev.id) as CalEvent).exceptions ?? []
    check('重复日程取消该次完成', !ex2.includes(today))

    // 8) 日程改日期
    const tomorrow = ymd(addDays(new Date(), 1))
    handlers['event:update'](ctx, ev.id, { date: tomorrow })
    check('日程改期', db().events.find((e) => e.id === ev.id)!.date === tomorrow)

    // 9) 便签
    const note = handlers['note:create'](ctx, { title: '自检便签', content: '内容 [标签A]' })
    handlers['note:update'](ctx, note.id, { content: '内容变了 [标签B]', tags: ['标签B'] })
    const n = db().notes.find((x) => x.id === note.id)!
    check('便签自动保存', n.content.includes('标签B') && n.tags.includes('标签B'))

    // 10) 插件窗口配置
    // 注意：每种插件只允许一个，widget:create 拿到的是已有那个、widget:remove 删的也是它。
    // 所以这里改成「改现有插件的字段 → 校验 → 改回去」，全程不新建也不删除。
    const w0 = db().widgets[0]
    const wCount = db().widgets.length
    const oldOpacity = w0.opacity
    const oldFont = w0.fontSize
    handlers['widget:update'](ctx, w0.id, { opacity: 0.8, fontSize: 15 })
    const w2 = db().widgets.find((x) => x.id === w0.id)!
    check('插件配置可写入', w2.opacity === 0.8 && w2.fontSize === 15)
    handlers['widget:update'](ctx, w0.id, { opacity: oldOpacity, fontSize: oldFont })
    const w3 = db().widgets.find((x) => x.id === w0.id)!
    check('插件配置可还原', w3.opacity === oldOpacity && w3.fontSize === oldFont && db().widgets.length === wCount)

    // 11) 级联删除清单
    handlers['list:delete'](ctx, list.id)
    const leftover = db().todos.filter((t) => t.listId === list.id).length
    check('删除清单级联清理待办', leftover === 0 && !db().lists.some((l) => l.id === list.id))

    // 12) 设置
    handlers['settings:update'](ctx, { theme: 'light', weekStart: 0 })
    check('设置持久化', db().settings.theme === 'light' && db().settings.weekStart === 0)

    // 13) 提醒调度不去重误报
    const t = handlers['todo:create'](ctx, { listId: db().lists[0].id, text: '提醒测试' }) as TodoItem
    handlers['todo:update'](ctx, t.id, { remindAt: Date.now() + 60000 })
    check('提醒时间写入', db().todos.find((x) => x.id === t.id)!.remindAt !== null)
    handlers['todo:delete'](ctx, t.id)
    check('删除待办', !db().todos.some((x) => x.id === t.id))

    // 14) 子项（子待办）：不变量是「父项完成 ⇒ 子项全完成」
    const parent = handlers['todo:create'](ctx, { listId: db().lists[0].id, text: '父任务' }) as TodoItem
    const sub1 = (handlers['todo:sub:add'](ctx, parent.id, '子项一') as { sub: SubTask }).sub
    const sub2 = (handlers['todo:sub:add'](ctx, parent.id, '子项二') as { sub: SubTask }).sub
    check('新增子项', db().todos.find((x) => x.id === parent.id)!.subtasks.length === 2)

    const blocked = handlers['todo:toggle'](ctx, parent.id) as { ok: boolean; pending: number }
    check('子项没做完不能勾父项', blocked?.ok === false && blocked.pending === 2)
    handlers['todo:update'](ctx, parent.id, { done: true })
    check('todo:update 也拦得住', db().todos.find((x) => x.id === parent.id)!.done === false)

    handlers['todo:sub:toggle'](ctx, parent.id, sub1.id)
    handlers['todo:sub:toggle'](ctx, parent.id, sub2.id)
    const allowed = handlers['todo:toggle'](ctx, parent.id) as { ok: boolean }
    check('子项全完成可以勾父项', allowed?.ok === true && db().todos.find((x) => x.id === parent.id)!.done === true)

    // 子项完成日期可改：只动 doneAt，不动「勾没勾」
    const sub1DoneAt = db().todos.find((x) => x.id === parent.id)!.subtasks.find((s) => s.id === sub1.id)!.doneAt!
    handlers['todo:sub:update'](ctx, parent.id, sub1.id, { doneAt: sub1DoneAt - 2 * 86400000 })
    const editedSub = db().todos.find((x) => x.id === parent.id)!.subtasks.find((s) => s.id === sub1.id)!
    check('子项完成日期可改', editedSub.doneAt === sub1DoneAt - 2 * 86400000 && editedSub.done === true)

    const back = handlers['todo:sub:toggle'](ctx, parent.id, sub1.id) as { reopened: boolean }
    const afterBack = db().todos.find((x) => x.id === parent.id)!
    check('取消子项让父项退回待办', back?.reopened === true && afterBack.done === false && afterBack.doneAt === null)

    // 重复待办：下一期要把子项深拷贝并重置，跟新条目共用一个数组的话勾一条两条一起变
    const rep = handlers['todo:create'](ctx, {
      listId: db().lists[0].id,
      text: '重复父',
      targetDate: ymd(new Date()),
      repeat: { freq: 'daily', interval: 1 }
    }) as TodoItem
    const repSub = (handlers['todo:sub:add'](ctx, rep.id, '子项') as { sub: SubTask }).sub
    handlers['todo:sub:toggle'](ctx, rep.id, repSub.id)
    handlers['todo:toggle'](ctx, rep.id)
    const clone = db().todos.find((x) => x.text === '重复父' && !x.done)
    check(
      '重复待办复制子项并重置',
      !!clone && clone.subtasks.length === 1 && clone.subtasks[0].done === false && clone.subtasks[0].id !== repSub.id
    )

    handlers['todo:delete'](ctx, parent.id)
    if (clone) handlers['todo:delete'](ctx, clone.id)
    check('删除父项带走子项', !db().todos.some((x) => x.id === parent.id))

    // 15) 子项起止日 / 甘特相关
    const d0 = new Date()
    const pStart = ymd(addDays(d0, -2))
    const pEnd = ymd(addDays(d0, 4))
    const g = handlers['todo:create'](ctx, {
      listId: db().lists[0].id, text: '甘特父', startDate: pStart, targetDate: pEnd
    }) as TodoItem
    const gSub = (handlers['todo:sub:add'](ctx, g.id, '继承日期的子项') as { sub: SubTask }).sub
    check('子项创建时继承父项起止', gSub.startDate === pStart && gSub.targetDate === pEnd)

    const sStart = ymd(addDays(d0, 1))
    const sEnd = ymd(addDays(d0, 2))
    handlers['todo:sub:update'](ctx, g.id, gSub.id, { startDate: sStart, targetDate: sEnd })
    const after = db().todos.find((x) => x.id === g.id)!.subtasks.find((s) => s.id === gSub.id)!
    check('子项起止可改', after.startDate === sStart && after.targetDate === sEnd)

    // 越界允许：子项排到父项区间外面也照存（甘特会画出来，不夹紧）
    const outEnd = ymd(addDays(d0, 9))
    handlers['todo:sub:update'](ctx, g.id, gSub.id, { targetDate: outEnd })
    check(
      '子项允许越界父项区间',
      db().todos.find((x) => x.id === g.id)!.subtasks.find((s) => s.id === gSub.id)!.targetDate === outEnd
    )

    // 反向区间兜底：开始日改成晚于截止日 → 收回到截止日，别画出反向条
    handlers['todo:sub:update'](ctx, g.id, gSub.id, { startDate: ymd(addDays(d0, 20)) })
    const flipped = db().todos.find((x) => x.id === g.id)!.subtasks.find((s) => s.id === gSub.id)!
    check('子项反向区间自动收口', flipped.startDate === flipped.targetDate)

    // 展开态：三个面分开记，互不影响；同一面重复点能翻回来
    handlers['ui:subs-open'](ctx, g.id, 'gantt', true)
    handlers['ui:subs-open'](ctx, g.id, 'todo', false)
    const ui = db().ui.subsOpen[g.id]
    check('展开态按面分开记', ui?.gantt === true && ui?.todo === false && ui?.done === undefined)
    handlers['ui:subs-open'](ctx, g.id, 'gantt', false)
    check('展开态可翻回', db().ui.subsOpen[g.id]?.gantt === false)

    // 删除条目要把 ui 里的孤儿 key 一起清掉
    handlers['todo:delete'](ctx, g.id)
    check('删除条目清理展开态', db().ui.subsOpen[g.id] === undefined)

    // 重复待办：子项日期按父项偏移一起平移
    const shiftBase = handlers['todo:create'](ctx, {
      listId: db().lists[0].id,
      text: '重复平移',
      startDate: ymd(addDays(d0, -1)),
      targetDate: ymd(d0),
      repeat: { freq: 'daily', interval: 1 }
    }) as TodoItem
    const shiftSub = (handlers['todo:sub:add'](ctx, shiftBase.id, '跟着挪的子项') as { sub: SubTask }).sub
    handlers['todo:sub:toggle'](ctx, shiftBase.id, shiftSub.id)
    handlers['todo:toggle'](ctx, shiftBase.id)
    const moved = db().todos.find((x) => x.text === '重复平移' && !x.done)
    check(
      '重复待办平移子项日期',
      !!moved && moved.subtasks[0].targetDate === ymd(addDays(d0, 1)) &&
        moved.subtasks[0].startDate === ymd(addDays(d0, -1 + 1))
    )
    if (moved) handlers['todo:delete'](ctx, moved.id)

    /* ---------- 对抗性用例：边界 / 脏输入 / 不变量守不守得住 ---------- */

    // 非法面名不接受（防渲染层写错字把 ui 撑坏）
    const badSurface = handlers['ui:subs-open'](ctx, shiftBase.id, 'gantt2' as never, true)
    check('非法展开面名被拒绝', badSurface === false && db().ui.subsOpen[shiftBase.id] === undefined)

    // 未完成的子项不接受 doneAt（完成日期是完成态的附属字段）
    const notchk = handlers['todo:create'](ctx, { listId: db().lists[0].id, text: '未勾子项' }) as TodoItem
    const ns = (handlers['todo:sub:add'](ctx, notchk.id, '还没做完') as { sub: SubTask }).sub
    handlers['todo:sub:update'](ctx, notchk.id, ns.id, { doneAt: 1234567890 })
    const nsAfter = db().todos.find((x) => x.id === notchk.id)!.subtasks[0]
    check('未完成子项不写入完成日', nsAfter.doneAt === null && nsAfter.done === false)

    // 已完成父项里再加子项 → 父项退回待办（否则「已完成 ⇒ 子项全完成」被破坏）
    handlers['todo:sub:toggle'](ctx, notchk.id, ns.id)
    handlers['todo:toggle'](ctx, notchk.id)
    check('父项先标完成', db().todos.find((x) => x.id === notchk.id)!.done === true)
    const addBack = handlers['todo:sub:add'](ctx, notchk.id, '又加一条') as { reopened: boolean }
    const reopenedParent = db().todos.find((x) => x.id === notchk.id)!
    check('已完成父项加子项会退回待办', addBack.reopened === true && reopenedParent.done === false)

    // 空文本 / 纯空白的子项不落库
    const before = db().todos.find((x) => x.id === notchk.id)!.subtasks.length
    handlers['todo:sub:add'](ctx, notchk.id, '   ')
    check('空白子项被拒绝', db().todos.find((x) => x.id === notchk.id)!.subtasks.length === before)

    // 删除清单要连带清掉它名下待办的展开态（不然 ui 里留一堆孤儿 key）
    const lst = handlers['list:create'](ctx, '自检清态清单') as { id: string }
    const lt = handlers['todo:create'](ctx, { listId: lst.id, text: '清单里的条目' }) as TodoItem
    handlers['ui:subs-open'](ctx, lt.id, 'gantt', true)
    handlers['list:delete'](ctx, lst.id)
    check('删清单清理展开态', db().ui.subsOpen[lt.id] === undefined)

    // 子项 update 传不存在的 subId 不该炸、也不该改动任何东西
    const snapshot = JSON.stringify(db().todos.find((x) => x.id === notchk.id)!.subtasks)
    const ghost = handlers['todo:sub:update'](ctx, notchk.id, 'no-such-sub', { text: 'x' })
    check(
      '不存在的子项 id 安全返回',
      ghost === false && JSON.stringify(db().todos.find((x) => x.id === notchk.id)!.subtasks) === snapshot
    )

    // 父项删除后，残留的子项 IPC 调用不该复活任何东西
    handlers['todo:delete'](ctx, notchk.id)
    handlers['todo:sub:toggle'](ctx, notchk.id, ns.id)
    handlers['todo:sub:add'](ctx, notchk.id, '幽灵子项')
    check('删除后的子项调用不复活父项', !db().todos.some((x) => x.id === notchk.id))

    /* ---------- 撤销 / 恢复（Ctrl+Z / Ctrl+Y）：只验数据层 store.undo / redo ---------- */
    const hs = () => store.historyState()

    store.clearHistory()
    const ul = handlers['list:create'](ctx, '撤销清单') as { id: string }
    const ut = handlers['todo:create'](ctx, { listId: ul.id, text: '撤销目标' }) as TodoItem
    check('写操作进撤销历史', hs().canUndo && hs().undoLabel === '新建待办')

    handlers['todo:delete'](ctx, ut.id)
    store.undo()
    check('撤销删除把待办放回来', db().todos.some((t) => t.id === ut.id) && hs().undoLabel === '新建待办')
    store.redo()
    check('恢复又把待办删掉', !db().todos.some((t) => t.id === ut.id))
    store.undo()
    check('再撤销一次回来', db().todos.some((t) => t.id === ut.id))

    // 便签 / 日程各走一遍（它们跟待办不是一个数组）
    store.clearHistory()
    const un = handlers['note:create'](ctx, { title: '撤销便签', content: '原样' }) as Note
    handlers['note:update'](ctx, un.id, { content: '改过', tags: ['改过'] })
    check('便签改动可撤销', hs().undoLabel === '修改便签')
    store.undo()
    check('撤销便签正文', db().notes.find((n) => n.id === un.id)!.content === '原样')

    store.clearHistory()
    const ue = handlers['event:create'](ctx, { title: '撤销日程', date: ymd(new Date()) }) as CalEvent
    handlers['event:update'](ctx, ue.id, { date: ymd(addDays(new Date(), 2)) })
    store.undo()
    check('撤销日程改期', db().events.find((e) => e.id === ue.id)!.date === ymd(new Date()))

    // 级联删除要整体回滚：清单 + 名下待办 + 挂在清单上的插件 listId
    store.clearHistory()
    handlers['list:delete'](ctx, ul.id)
    check('删清单后待办确实走了', !db().todos.some((t) => t.listId === ul.id))
    store.undo()
    check(
      '撤销删清单把清单和待办一起带回来',
      db().lists.some((l) => l.id === ul.id) && db().todos.some((t) => t.listId === ul.id)
    )

    // 连续编辑合并：同一 key 的刷新（便签 450ms 节流落库那种）不该一个字符一步
    store.clearHistory()
    const m0 = handlers['todo:create'](ctx, { listId: ul.id, text: '合并前' }) as TodoItem
    handlers['todo:update'](ctx, m0.id, { text: '合并中' })
    handlers['todo:update'](ctx, m0.id, { text: '合并后' })
    check('连续编辑合并成一步', hs().undoDepth === 2, `depth=${hs().undoDepth}`)
    store.undo()
    check('一步退回编辑前', db().todos.find((t) => t.id === m0.id)!.text === '合并前')

    check('撤销之后可以恢复', hs().canRedo)
    handlers['todo:update'](ctx, m0.id, { text: '撤销后的新改动' })
    check('新操作剪掉恢复链', !hs().canRedo)

    // 勾选重复待办会顺带生成下一期：撤销必须连那一期一起收回
    store.clearHistory()
    const rp = handlers['todo:create'](ctx, {
      listId: ul.id, text: '撤销重复', targetDate: ymd(new Date()), repeat: { freq: 'daily', interval: 1 }
    }) as TodoItem
    handlers['todo:toggle'](ctx, rp.id)
    check('勾选重复待办生成了下一期', db().todos.filter((t) => t.text === '撤销重复').length === 2)
    store.undo()
    check('撤销勾选连下一期一起收回', db().todos.filter((t) => t.text === '撤销重复').length === 1)

    // 界面态（子项展开）不是「操作」，不该攒出一步空撤销
    store.clearHistory()
    handlers['ui:subs-open'](ctx, m0.id, 'todo', true)
    check('展开态不进撤销历史', !hs().canUndo)

    // 窗口位置 / 显隐 / 穿透是界面即时状态：撤销外观改动时不能顺手把窗口挪回去
    store.clearHistory()
    const uw = db().widgets[0]
    const opacity0 = uw.opacity
    const movedBounds = { x: uw.bounds.x + 40, y: uw.bounds.y + 30, width: uw.bounds.width, height: uw.bounds.height }
    handlers['widget:update'](ctx, uw.id, { opacity: 0.55 })
    handlers['window:setBounds'](ctx, uw.id, movedBounds) // 静默落库，等同拖完窗口
    store.undo()
    const uw2 = db().widgets.find((w) => w.id === uw.id)!
    check('撤销插件外观改动', uw2.opacity === opacity0)
    check('撤销不动窗口位置', uw2.bounds.x === movedBounds.x && uw2.bounds.y === movedBounds.y)

    // 删插件可撤销（窗口由主进程的 syncWidgetWindows 重新开出来，这里只验数据）
    store.clearHistory()
    handlers['widget:remove'](ctx, uw.id)
    check('删插件进历史', hs().undoLabel === '删除插件' && !db().widgets.some((w) => w.id === uw.id))
    store.undo()
    check('撤销删插件把配置放回来', db().widgets.some((w) => w.id === uw.id))

    // 上限：攒到 50 步就丢最老的
    store.clearHistory()
    const spill = handlers['list:create'](ctx, '溢出清单') as { id: string }
    for (let i = 0; i < 60; i++) handlers['todo:create'](ctx, { listId: spill.id, text: `溢出${i}` })
    check('撤销历史最多留 50 步', hs().undoDepth === 50, `depth=${hs().undoDepth}`)
    handlers['list:delete'](ctx, spill.id)
    store.clearHistory()

    /* ---------- 老库迁移（v4 → v5）：1.0.5 那批用户升上来必须能直接读 ---------- */
    // 一份 v4 的库：子项存在但没有 startDate/targetDate，整个 DB 上也没有 ui 字段。
    // 走 store.replace()，它内部就是 load 时用的那条 migrate 路径。
    const legacy = {
      version: 4,
      widgets: db().widgets,
      lists: db().lists,
      todos: [{
        id: 'legacy-todo',
        listId: db().lists[0].id,
        text: '老库里的父任务',
        tags: [],
        done: false,
        doneAt: null,
        createdAt: Date.now() - 86400000,
        order: 0,
        pinned: false,
        targetDate: ymd(addDays(new Date(), 3)),
        startDate: null,
        dueSlot: 'end',
        remindAt: null,
        notified: false,
        repeat: { freq: 'none', interval: 1 },
        note: '',
        // v4 的子项只有这五个字段
        subtasks: [
          { id: 'legacy-s1', text: '老子项（完成）', done: true, doneAt: Date.now() - 3600000, createdAt: Date.now() - 86400000 },
          { id: 'legacy-s2', text: '老子项（未完成）', done: false, doneAt: null, createdAt: Date.now() - 86400000 }
        ]
      }],
      notes: [],
      events: [],
      settings: db().settings,
      meta: { createdAt: Date.now(), lastExportAt: null }
      // 故意不带 ui
    }
    store.replace(legacy as never)
    const migrated = store.data()
    const migratedSubs = migrated.todos.find((t) => t.id === 'legacy-todo')!.subtasks
    check('老库版本升到 5', migrated.version === 5)
    check('老库补出 ui 字段', !!migrated.ui && typeof migrated.ui.subsOpen === 'object')
    check(
      '老库子项补出起止日 = null',
      migratedSubs.length === 2 && migratedSubs.every((s) => s.startDate === null && s.targetDate === null)
    )
    check(
      '老库子项勾选状态原样保留',
      migratedSubs[0].done === true && migratedSubs[0].doneAt !== null && migratedSubs[1].done === false
    )
    // 迁移完还能正常用：给老子项排个期
    handlers['todo:sub:update'](ctx, 'legacy-todo', 'legacy-s1', { startDate: ymd(addDays(new Date(), 1)) })
    check(
      '迁移后的子项能排期',
      !!store.data().todos.find((t) => t.id === 'legacy-todo')!.subtasks[0].startDate
    )
  } catch (e) {
    out.push({ name: '自检异常', ok: false, info: (e as Error).stack })
  }

  store.flush()
  return out
}

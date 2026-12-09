import type { DueSlot } from '@shared/types'
import { addDays, diffDays, parseYmd, ymd } from '@shared/util'
import { Popover } from './Popover'

/** 日期短标签：今天 / 明天 / 后天 / 昨天 / M/D */
export function dateShort(v: string | null) {
  if (!v) return null
  const days = diffDays(new Date(), parseYmd(v))
  if (days === 0) return '今天'
  if (days === 1) return '明天'
  if (days === 2) return '后天'
  if (days === -1) return '昨天'
  const d = parseYmd(v)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

export function isOverdue(v: string | null) {
  if (!v) return false
  return diffDays(new Date(), parseYmd(v)) < 0
}

/** 时限口径的中文名：午休前（lunch）/ 下班前（end）。本质是当天的 ddl */
export const slotName = (slot: DueSlot | null | undefined) =>
  slot === 'lunch' ? '午休前' : slot === 'end' ? '下班前' : ''

/**
 * 轻量日期面板：左边选日期（今天/明天/后天、自选、清除），右边一条竖着的时限按钮。
 *
 * 两条稳定的规则：
 *   1. 面板长相与「有没有日期」无关——时限按钮常驻，只是没日期时点不动（变灰），
 *      不会出现「默认状态一个样子、选了明天又是另一个样子」。
 *   2. 任何一次选择（快选 / 自选 / 时限 / 清除）都**不关闭**面板，
 *      先挑日期再挑午休前/下班前是一套连贯动作；点外面或 Esc 才收起。
 */
export function DatePick({
  anchor,
  value,
  onPick,
  onClose,
  slot = null,
  onSlot,
  times = { lunch: '13:00', end: '19:00' },
  start = null,
  onStart
}: {
  anchor: DOMRect
  value: string | null
  onPick: (v: string | null) => void
  onClose: () => void
  /** 当前时限口径 */
  slot?: DueSlot | null
  /** 传了才显示右侧的时限竖条 */
  onSlot?: (v: DueSlot) => void
  /** 设置里配置的钟点 */
  times?: { lunch: string; end: string }
  /** 开始日（甘特的起点）；传了 onStart 才显示这一行 */
  start?: string | null
  onStart?: (v: string | null) => void
}) {
  const now = new Date()
  const quick = [
    { label: '今天', v: ymd(now) },
    { label: '明天', v: ymd(addDays(now, 1)) },
    { label: '后天', v: ymd(addDays(now, 2)) }
  ]
  const has = !!value
  const slots: { key: DueSlot; label: string; time: string; hint: string }[] = [
    { key: 'lunch', label: '午休前', time: times.lunch, hint: `当天 ${times.lunch} 午休前` },
    { key: 'end', label: '下班前', time: times.end, hint: `当天 ${times.end} 下班前` }
  ]

  return (
    <Popover anchor={anchor} onClose={onClose} width={onSlot ? 226 : 214}>
      <div className="dpick">
        <div className="dpick-main">
          <div className="dquick">
            {quick.map((q) => (
              <button key={q.label} className={value === q.v ? 'on' : ''} onClick={() => onPick(q.v)}>
                {q.label}
              </button>
            ))}
          </div>
          {/* 起始在上、截止在下：上面那行只有待办才有（甘特用它当区间起点） */}
          {onStart && (
            <div className="row">
              <span>起始</span>
              <input
                type="date"
                value={start ?? ''}
                title="甘特图那条的起点；留空就按创建日推"
                onChange={(e) => onStart(e.target.value || null)}
              />
              {start && (
                <button className="icon-btn sm" title="清掉起始日" onClick={() => onStart(null)}>✕</button>
              )}
            </div>
          )}
          <div className="row">
            <span>截止</span>
            <input
              type="date"
              value={value ?? ''}
              title="截止日：日历上的 DDL 线、倒计时、甘特的右端都用它"
              onChange={(e) => onPick(e.target.value || null)}
            />
            {value && (
              <button className="icon-btn sm" title="清掉截止日" onClick={() => onPick(null)}>✕</button>
            )}
          </div>
          <div className="sep" />
          <button
            className="menu-item"
            disabled={!has && !start}
            onClick={() => { onPick(null); onStart?.(null) }}
            title="起始、截止和时限一起清掉"
          >✕ 清除日期</button>
        </div>
        {onSlot && (
          <div className="dstripe">
            {slots.map((s) => (
              <button
                key={s.key}
                className={has && slot === s.key ? 'on' : ''}
                disabled={!has}
                title={has ? s.hint : '先选个日期，再定午休前还是下班前'}
                onClick={() => onSlot(s.key)}
              >
                <b>{s.label}</b>
                <i>{s.time}</i>
              </button>
            ))}
          </div>
        )}
      </div>
    </Popover>
  )
}

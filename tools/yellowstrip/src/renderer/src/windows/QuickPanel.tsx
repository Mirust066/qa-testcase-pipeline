import { useEffect, useMemo, useRef, useState } from 'react'
import type { Note, TodoItem, CalEvent, DueSlot } from '@shared/types'
import { call, refresh, useAppReady } from '../api'
import { extractTags } from '@shared/util'
import { Icon } from '../components/Icon'
import { DatePick, dateShort } from '../components/DatePick'
import { ListPick } from '../components/ListPick'

interface Hit { kind: 'todo' | 'notes' | 'calendar'; id: string; title: string; sub: string }
type PickerState = { kind: 'date' | 'list'; anchor: DOMRect }

export function QuickPanel({ mode }: { mode: 'add' | 'search' }) {
  const { state } = useAppReady(null)
  const [q, setQ] = useState('')
  const [sel, setSel] = useState(0)
  const [msg, setMsg] = useState('')
  const [draftDate, setDraftDate] = useState<string | null>(null)
  const [draftSlot, setDraftSlot] = useState<DueSlot | null>(null)
  const [draftList, setDraftList] = useState<string | null>(null)
  const [picker, setPicker] = useState<PickerState | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const close = () => call('quick:close')

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); void close() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const lists = useMemo(() => {
    const all = state?.db.lists ?? []
    return [...all].sort((a, b) => a.order - b.order)
  }, [state])

  /** 录入目标清单：本次手动选的 → 上次用的 → 第一个 */
  const targetListId = useMemo(() => {
    if (draftList && lists.some((l) => l.id === draftList)) return draftList
    const last = state?.db.settings.lastListId
    if (last && lists.some((l) => l.id === last)) return last
    return lists[0]?.id ?? null
  }, [draftList, lists, state])
  const targetList = lists.find((l) => l.id === targetListId) ?? null

  /** 上午 / 下午对应的时间点，跟着设置里的午休 / 下班时间走 */
  const slotTimes = {
    lunch: state?.db.settings.lunchStart || '13:00',
    end: state?.db.settings.workEnd || '19:00'
  }

  const hits: Hit[] = useMemo(() => {
    const db = state?.db
    if (!db || mode !== 'search') return []
    const key = q.trim().toLowerCase()
    if (!key) {
      // 空搜索：给最近改动的内容
      return [
        ...db.todos.filter((t) => !t.done).slice(-5).map((t) => ({
          kind: 'todo' as const, id: t.id, title: t.text, sub: '待办'
        }))
      ]
    }
    const out: Hit[] = []
    for (const t of db.todos as TodoItem[]) {
      if (t.text.toLowerCase().includes(key) || t.note.toLowerCase().includes(key)) {
        out.push({ kind: 'todo', id: t.id, title: t.text, sub: t.done ? '待办 · 已完成' : '待办' })
      }
    }
    for (const n of db.notes as Note[]) {
      if ((n.title + n.content).toLowerCase().includes(key)) {
        out.push({ kind: 'notes', id: n.id, title: n.title || '无标题', sub: `便签 · ${n.content.slice(0, 24)}` })
      }
    }
    for (const e of db.events as CalEvent[]) {
      if (e.title.toLowerCase().includes(key)) {
        out.push({ kind: 'calendar', id: e.id, title: e.title, sub: `日程 · ${e.date}${e.time ? ' ' + e.time : ''}` })
      }
    }
    return out.slice(0, 40)
  }, [q, state, mode])

  const openPicker = (kind: 'date' | 'list') => (e: React.MouseEvent) => {
    e.stopPropagation()
    setPicker({ kind, anchor: (e.currentTarget as HTMLElement).getBoundingClientRect() })
  }

  const submitAdd = async () => {
    const raw = q.trim()
    if (!raw) return
    const db = state!.db
    const listId = targetListId
    if (!listId) { setMsg('还没有清单'); return }
    const parsed = extractTags(raw)
    const list = db.lists.find((l) => l.id === listId)
    // 默认标签由主进程兜底，这里只传用户显式写的 [标签]
    await call('todo:create', {
      listId,
      text: parsed.text || raw,
      tags: parsed.tags,
      targetDate: draftDate,
      dueSlot: draftDate ? draftSlot ?? 'end' : null
    })
    if (db.settings.lastListId !== listId) await call('settings:update', { lastListId: listId })
    await refresh()
    setQ('')
    setDraftDate(null)
    setDraftSlot(null)
    setPicker(null)
    setMsg(`已加入「${list?.name ?? '清单'}」`)
    setTimeout(() => { void close() }, 420)
  }

  const openHit = async (h: Hit) => {
    await call('quick:open', h.kind, h.id)
  }

  return (
    <div className="quick">
      <div className="quick-bar">
        <span className="quick-ico">
          <Icon name={mode === 'add' ? 'plus' : 'list'} size={14} />
        </span>
        <input
          ref={inputRef}
          value={q}
          placeholder={mode === 'add' ? '记一条待办，支持 [标签]' : '搜索待办 / 便签 / 日程…'}
          onChange={(e) => { setQ(e.target.value); setSel(0) }}
          onKeyDown={(e) => {
            if (mode === 'add') {
              if (e.key === 'Enter') { e.preventDefault(); void submitAdd() }
              return
            }
            if (e.key === 'ArrowDown') { e.preventDefault(); setSel((v) => Math.min(v + 1, hits.length - 1)) }
            if (e.key === 'ArrowUp') { e.preventDefault(); setSel((v) => Math.max(v - 1, 0)) }
            if (e.key === 'Enter' && hits[sel]) { e.preventDefault(); void openHit(hits[sel]) }
          }}
        />
        {mode === 'add' && (
          <>
            <button
              className={`qchip ${draftDate ? 'on' : ''}`}
              title={draftDate ? `日期：${draftDate}` : '设置日期'}
              onClick={openPicker('date')}
            >
              <span>📅</span>
              {draftDate ? <span>{dateShort(draftDate)}</span> : null}
            </button>
            <button className="qchip" title="选择清单" onClick={openPicker('list')}>
              <i className="cdot" style={{ background: targetList?.color ?? '#888' }} />
              <span className="ti-name">{targetList?.name ?? '清单'}</span>
            </button>
          </>
        )}
        <span className="quick-hint">{mode === 'add' ? '↵ 保存 · Esc 关闭' : `${hits.length} 条 · ↑↓ 选择 · ↵ 打开`}</span>
      </div>

      {msg && <div className="quick-msg">{msg}</div>}

      {picker?.kind === 'date' && (
        <DatePick
          anchor={picker.anchor}
          value={draftDate}
          slot={draftSlot}
          times={slotTimes}
          onSlot={(v) => setDraftSlot(v)}
          onPick={(v) => {
            // 面板不关：选完日期接着选上午/下午；清日期时把时限一起清掉
            setDraftDate(v)
            setDraftSlot(v ? (s) => s ?? 'end' : null)
          }}
          onClose={() => setPicker(null)}
        />
      )}
      {picker?.kind === 'list' && (
        <ListPick
          anchor={picker.anchor}
          value={targetListId}
          lists={lists}
          onPick={(id) => {
            setDraftList(id)
            if (state) void call('settings:update', { lastListId: id })
            setPicker(null)
          }}
          onClose={() => setPicker(null)}
        />
      )}

      {mode === 'search' && hits.length > 0 && (
        <div className="quick-list">
          {hits.map((h, i) => (
            <button
              key={`${h.kind}-${h.id}`}
              className={`quick-row ${i === sel ? 'on' : ''}`}
              onMouseEnter={() => setSel(i)}
              onClick={() => void openHit(h)}
            >
              <span className={`quick-tag ${h.kind}`}>{h.sub}</span>
              <span className="quick-title">{h.title}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

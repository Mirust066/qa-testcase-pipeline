import { useEffect, useMemo, useRef, useState } from 'react'
import type { Note, WidgetConfig } from '@shared/types'
import { call, getState, onUndoApplied, useApp } from '../api'
import { extractTags } from '@shared/util'
import { WidgetShell } from '../components/WidgetShell'
import { NOTE_COLORS } from '@shared/colors'

function relTime(ts: number) {
  const d = Date.now() - ts
  if (d < 60_000) return '刚刚'
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`
  const dt = new Date(ts)
  return `${dt.getMonth() + 1}月${dt.getDate()}日`
}

export function NotesWidget({ cfg }: { cfg: WidgetConfig }) {
  const app = useApp()!
  const db = app.db
  const notes = useMemo(
    () =>
      db.notes
        .filter((n) => !n.archivedAt)
        .sort((a, b) => (a.pinned === b.pinned ? a.order - b.order : a.pinned ? -1 : 1)),
    [db.notes]
  )
  const active = notes.find((n) => n.id === cfg.noteId) ?? null

  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latest = useRef<{ title: string; content: string }>({ title: '', content: '' })

  useEffect(() => {
    if (!active) return
    setTitle(active.title)
    setContent(active.content)
    latest.current = { title: active.title, content: active.content }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id])

  const flush = () => {
    if (timer.current) {
      clearTimeout(timer.current)
      timer.current = null
    }
    if (!active) return
    const { title: t, content: c } = latest.current
    if (t === active.title && c === active.content) return
    void call('note:update', active.id, { title: t, content: c, tags: extractTags(c).tags })
  }

  const schedule = (patch: { title?: string; content?: string }) => {
    if (!active) return
    latest.current = { ...latest.current, ...patch }
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = null
      const { title: t, content: c } = latest.current
      void call('note:update', active.id, { title: t, content: c, tags: extractTags(c).tags })
    }, 450)
  }

  useEffect(() => () => flush(), [active?.id])

  /**
   * 撤销可能把这条便签的正文改回老版本：本地草稿必须跟着回。
   * 不回的话下一次输入会拿旧草稿 + 新改动再写一次，等于把撤销结果盖掉。
   */
  const activeIdRef = useRef<string | null>(null)
  useEffect(() => {
    activeIdRef.current = active?.id ?? null
  }, [active?.id])
  useEffect(
    () =>
      onUndoApplied(() => {
        if (timer.current) {
          clearTimeout(timer.current)
          timer.current = null
        }
        const id = activeIdRef.current
        if (!id) return
        const n = getState()?.db.notes.find((x) => x.id === id)
        if (!n) return
        latest.current = { title: n.title, content: n.content }
        setTitle(n.title)
        setContent(n.content)
      }),
    []
  )

  const goList = () => { flush(); void call('widget:update', cfg.id, { noteId: null }) }

  if (active) {
    return (
      <WidgetShell
        cfg={cfg}
        headerExtra={
          <button className="icon-btn sm" title="返回便签列表" onClick={goList} style={{ opacity: 1 }}>
            ‹
          </button>
        }
      >
        <div className="note-editor">
          <input
            className="note-title"
            placeholder="标题"
            value={title}
            onChange={(e) => { setTitle(e.target.value); schedule({ title: e.target.value }) }}
            onBlur={flush}
          />
          <textarea
            placeholder="随手记下……支持 [标签]"
            value={content}
            onChange={(e) => { setContent(e.target.value); schedule({ content: e.target.value }) }}
            onBlur={flush}
          />
          <div className="note-foot">
            <div className="color-dots">
              {NOTE_COLORS.map((c) => (
                <button
                  key={c}
                  className={`color-dot ${active.color === c ? 'on' : ''}`}
                  style={{ background: c }}
                  onClick={() => call('note:update', active.id, { color: c })}
                />
              ))}
            </div>
            <span style={{ flex: '1 1 auto' }} />
            <span>{relTime(active.updatedAt)}</span>
            <button
              className={`icon-btn sm ${active.pinned ? 'on' : ''}`}
              title="置顶"
              onClick={() => call('note:update', active.id, { pinned: !active.pinned })}
            >
              📌
            </button>
            <button
              className="icon-btn sm"
              title="删除便签"
              onClick={async () => {
                await call('note:delete', active.id)
                void call('widget:update', cfg.id, { noteId: null })
              }}
            >
              ✕
            </button>
          </div>
        </div>
      </WidgetShell>
    )
  }

  const createNote = async () => {
    const note = await call<Note>('note:create', { title: '新便签', content: '' })
    await call('widget:update', cfg.id, { noteId: note.id })
  }

  return (
    <WidgetShell
      cfg={cfg}
      headerExtra={
        <button className="icon-btn sm" title="新建便签" onClick={() => void createNote()} style={{ opacity: 1 }}>
          ＋
        </button>
      }
    >
      <div className="note-list">
        {notes.length === 0 && (
          <div className="empty">
            <div className="big">🗒</div>
            <div>还没有便签，点右上角 ＋ 新建</div>
          </div>
        )}
        {notes.map((n) => (
          <div
            key={n.id}
            className="note-card"
            style={{ ['--note-color' as any]: n.color }}
            onClick={async () => {
              flush()
              await call('widget:update', cfg.id, { noteId: n.id })
            }}
          >
            <div className="t">
              {n.pinned ? '📌 ' : ''}
              {n.title || '无标题'}
            </div>
            <div className="c">{n.content || '（空）'}</div>
            <div className="m">
              <span>{relTime(n.updatedAt)}</span>
              {n.tags.slice(0, 3).map((t) => (
                <span key={t}>[{t}]</span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </WidgetShell>
  )
}

import { useState } from 'react'
import type { TodoList } from '@shared/types'
import { call } from '../api'
import { Popover } from './Popover'

/** 轻量清单选择：点一下就换，附带就地新建 */
export function ListPick({
  anchor,
  value,
  lists,
  onPick,
  onClose
}: {
  anchor: DOMRect
  value: string | null
  lists: TodoList[]
  onPick: (id: string) => void
  onClose: () => void
}) {
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')

  const create = async () => {
    const v = name.trim()
    if (!v) { setCreating(false); return }
    const list = await call<{ id: string }>('list:create', v)
    setName('')
    setCreating(false)
    onPick(list.id)
  }

  return (
    <Popover anchor={anchor} onClose={onClose} width={178}>
      <div className="plist">
        {lists.map((l) => (
          <button key={l.id} className="menu-item" onClick={() => onPick(l.id)}>
            <i className="cdot" style={{ background: l.color }} />
            <span className="pname">{l.name}</span>
            {l.id === value && <span className="ptick">✓</span>}
          </button>
        ))}
      </div>
      <div className="sep" />
      {creating ? (
        <input
          autoFocus
          className="field"
          style={{ height: 26 }}
          value={name}
          placeholder="新清单名，回车创建"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void create()
            if (e.key === 'Escape') { setCreating(false); setName('') }
          }}
        />
      ) : (
        <button className="menu-item" onClick={() => setCreating(true)}>＋ 新建清单…</button>
      )}
    </Popover>
  )
}

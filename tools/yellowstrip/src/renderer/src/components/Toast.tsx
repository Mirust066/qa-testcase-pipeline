import { useEffect, useReducer } from 'react'

/**
 * 窗口底部那一行小字（撤销 / 恢复之后说一下刚才动的是哪一步）。
 *
 * 状态放在模块里而不是 React 树里：调用方遍布各个组件，甚至不是组件（api.ts 的热键），
 * 只要 `toast('…')` 就能冒出来；每个窗口自己一个，谁被点了就出现在谁屁股底下。
 * 只留最后一条，`pointer-events: none`，不挡任何操作。
 */
let current: { id: number; text: string } | null = null
let timer: ReturnType<typeof setTimeout> | null = null
let seq = 0
const subs = new Set<() => void>()

const emit = () => subs.forEach((f) => f())

export function toast(text: string, ms = 2000) {
  if (timer) clearTimeout(timer)
  current = { id: ++seq, text }
  emit()
  timer = setTimeout(() => {
    timer = null
    current = null
    emit()
  }, ms)
}

export function ToastHost() {
  const [, force] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    subs.add(force)
    return () => { subs.delete(force) }
  }, [])
  if (!current) return null
  return (
    <div className="undo-toast" key={current.id} role="status">
      {current.text}
    </div>
  )
}

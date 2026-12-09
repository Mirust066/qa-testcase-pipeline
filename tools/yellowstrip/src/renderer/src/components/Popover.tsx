import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { onUndoApplied } from '../api'

export function Popover({
  anchor,
  onClose,
  children,
  width = 210
}: {
  anchor: DOMRect
  onClose: () => void
  children: ReactNode
  width?: number
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const h = el.offsetHeight
    const w = el.offsetWidth
    let left = Math.min(Math.max(6, anchor.left), window.innerWidth - w - 6)
    let top = anchor.bottom + 5
    if (top + h > window.innerHeight - 6) {
      const above = anchor.top - h - 5
      top = above > 6 ? above : Math.max(6, window.innerHeight - h - 6)
    }
    setPos({ left, top })
  }, [anchor])

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose()
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  /**
   * 撤销 / 恢复之后自动收起。
   * 面板里的输入框是 defaultValue / 受控自持的，库被换过一遍之后它们就都是旧值了，
   * 再动一下会把旧值写回去——不如直接关掉，用户想看结果再点开。
   */
  useEffect(() => onUndoApplied(onClose), [onClose])

  return (
    <div
      ref={ref}
      className="popover"
      style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, width }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  )
}

import type { ReactNode } from 'react'

/**
 * 极小的 Markdown 渲染，只认更新说明里真正会用到的几样：
 *
 *   ## 标题          → <h4>
 *   - 列表 / * 列表   → <ul><li>
 *   `行内代码`        → <code>
 *   **粗体**          → <b>
 *   其余非空行        → <p>
 *
 * 为什么不用现成库：客户端只依赖 react / react-dom / koffi / lunar，为一个 500 字的
 * 更新说明引一个 md 解析器不划算；也不用 dangerouslySetInnerHTML——全部走 React 文本
 * 节点，说明里写了 `<script>` 之类也只会原样显示。
 */
type Block =
  | { t: 'h'; text: string }
  | { t: 'ul'; items: string[] }
  | { t: 'p'; text: string }

/** 切成块：标题 / 列表（连续 - 行归一组）/ 段落（一行一段） */
function toBlocks(text: string): Block[] {
  const out: Block[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd()
    const t = line.trim()
    if (!t) continue
    if (/^#{1,6}\s+/.test(t)) {
      out.push({ t: 'h', text: t.replace(/^#{1,6}\s+/, '') })
      continue
    }
    if (/^[-*]\s+/.test(t)) {
      const item = t.replace(/^[-*]\s+/, '')
      const last = out[out.length - 1]
      if (last && last.t === 'ul') last.items.push(item)
      else out.push({ t: 'ul', items: [item] })
      continue
    }
    out.push({ t: 'p', text: t })
  }
  return out
}

/** 行内：`代码` 与 **粗体** */
function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const token = m[0]
    if (token.startsWith('`')) {
      out.push(<code key={`${keyBase}-c${m.index}`}>{token.slice(1, -1)}</code>)
    } else {
      out.push(<b key={`${keyBase}-b${m.index}`}>{token.slice(2, -2)}</b>)
    }
    last = m.index + token.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

export function Md({ text, className }: { text: string; className?: string }) {
  const blocks = toBlocks(text ?? '')
  return (
    <div className={['md', className].filter(Boolean).join(' ')}>
      {blocks.map((b, i) => {
        if (b.t === 'h') return <h4 key={i}>{inline(b.text, `h${i}`)}</h4>
        if (b.t === 'ul') {
          return (
            <ul key={i}>
              {b.items.map((it, j) => (
                <li key={j}>{inline(it, `u${i}-${j}`)}</li>
              ))}
            </ul>
          )
        }
        return <p key={i}>{inline(b.text, `p${i}`)}</p>
      })}
    </div>
  )
}

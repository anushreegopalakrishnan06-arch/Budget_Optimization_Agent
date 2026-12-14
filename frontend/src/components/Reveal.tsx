import type { CSSProperties, ReactNode } from 'react'
import { useReveal } from '../lib/hooks'

/**
 * One-shot fade-up wrapper.
 *
 * The hidden state is applied by the hook only when it can actually reveal
 * again (observer present, motion allowed). Content is therefore visible by
 * default: a failed observer or disabled JavaScript can never leave a section
 * blank.
 */
export function Reveal({
  children,
  delay = 0,
  as: Tag = 'div',
  className,
}: {
  children: ReactNode
  delay?: number
  as?: 'div' | 'section' | 'li' | 'article' | 'header'
  className?: string
}) {
  const ref = useReveal<HTMLDivElement>()
  const style = { '--reveal-delay': `${delay}ms` } as CSSProperties

  return (
    <Tag ref={ref as never} data-reveal="" className={className} style={style}>
      {children}
    </Tag>
  )
}

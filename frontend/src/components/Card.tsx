import type { ReactNode } from 'react'

export function Card({
  children,
  title,
  meta,
  hover = true,
  className = '',
}: {
  children?: ReactNode
  title?: ReactNode
  meta?: ReactNode
  hover?: boolean
  className?: string
}) {
  return (
    <article className={`card ${hover ? 'card--hover' : ''} ${className}`.trim()}>
      <div className="card__body stack stack--tight">
        {title ? <h3 className="card__title">{title}</h3> : null}
        {meta ? <p className="card__meta">{meta}</p> : null}
        {children}
      </div>
    </article>
  )
}

export type PillTone = 'ok' | 'warn' | 'danger' | 'neutral'

export function Pill({ tone = 'neutral', children, dot = true }: { tone?: PillTone; children: ReactNode; dot?: boolean }) {
  return (
    <span className={`pill pill--${tone}`}>
      {dot ? <span className="pill__dot" aria-hidden="true" /> : null}
      {children}
    </span>
  )
}

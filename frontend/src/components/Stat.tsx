import type { ReactNode } from 'react'
import { CountUp, type CountFormat } from './CountUp'

export function Stat({
  label,
  value,
  count,
  format = 'plain',
  note,
  hero = false,
}: {
  label: string
  /** Text value used when the number should not be animated. */
  value?: ReactNode
  /** Numeric value to count up to on first view. */
  count?: number
  format?: CountFormat
  note?: ReactNode
  hero?: boolean
}) {
  return (
    <div className={`stat ${hero ? 'stat--hero' : ''}`.trim()}>
      <span className="stat__label">{label}</span>
      <span className="stat__value">
        {typeof count === 'number' ? <CountUp value={count} format={format} /> : value}
      </span>
      {note ? <span className="stat__note">{note}</span> : null}
    </div>
  )
}

/**
 * Allocated + unallocated = budget, shown as a bar plus a text legend.
 * The bar is decorative; the legend carries the numbers for assistive tech.
 */
export function SplitBar({
  allocated,
  unallocated,
  budget,
  label,
}: {
  allocated: number
  unallocated: number
  budget: number | null
  label?: string
}) {
  const total = allocated + unallocated
  const safeTotal = total > 0 ? total : 1
  const allocatedPct = Math.max(0, Math.min(100, (allocated / safeTotal) * 100))
  const unallocatedPct = 100 - allocatedPct

  return (
    <div className="split">
      <div
        className="split__bar"
        role="img"
        aria-label={`Allocated ${allocated.toFixed(2)} US dollars and unallocated ${unallocated.toFixed(2)} US dollars of a ${(budget ?? total).toFixed(2)} dollar budget`}
      >
        <span className="split__seg split__seg--allocated" style={{ width: `${allocatedPct}%` }} aria-hidden="true" />
        <span className="split__seg split__seg--unallocated" style={{ width: `${unallocatedPct}%` }} aria-hidden="true" />
      </div>

      <div className="split__legend">
        <span className="split__key">
          <span className="split__swatch" aria-hidden="true" />
          Allocated <span className="split__amount">${allocated.toFixed(2)}</span>
        </span>
        <span className="split__key">
          <span className="split__swatch split__swatch--hatched" aria-hidden="true" />
          Unallocated <span className="split__amount">${unallocated.toFixed(2)}</span>
        </span>
        {budget !== null ? (
          <span className="split__key">
            Budget <span className="split__amount">${budget.toFixed(2)}</span>
            {label ? <span className="muted"> · {label}</span> : null}
          </span>
        ) : null}
      </div>
    </div>
  )
}

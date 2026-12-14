import { useEffect, useRef, useState } from 'react'
import { usePrefersReducedMotion } from '../lib/hooks'
import { formatNumber, formatUsdCompact } from '../lib/money'

export type CountFormat = 'usd' | 'number' | 'plain'

function format(value: number, format: CountFormat): string {
  switch (format) {
    case 'usd':
      return formatUsdCompact(value)
    case 'number':
      return formatNumber(value)
    default:
      return String(Math.round(value))
  }
}

/**
 * Counts up once when first visible. The final frame always assigns the exact
 * input value, so a formatted number can never drift from the data.
 * Reduced motion shows the final value immediately.
 */
export function CountUp({ value, format: fmt = 'plain' }: { value: number; format?: CountFormat }) {
  const reduced = usePrefersReducedMotion()
  const [display, setDisplay] = useState(() => (reduced ? value : 0))
  const frame = useRef<number | null>(null)
  const started = useRef(false)

  useEffect(() => {
    if (reduced) {
      setDisplay(value)
      return
    }
    if (started.current) {
      setDisplay(value)
      return
    }
    started.current = true
    const duration = 600
    const start = performance.now()

    const tick = (now: number) => {
      const progress = Math.min(1, (now - start) / duration)
      const eased = 1 - Math.pow(1 - progress, 3)
      setDisplay(value * eased)
      if (progress < 1) {
        frame.current = requestAnimationFrame(tick)
      } else {
        setDisplay(value)
      }
    }
    frame.current = requestAnimationFrame(tick)

    return () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current)
    }
  }, [value, reduced])

  return (
    <span>
      <span aria-hidden="true">{format(display, fmt)}</span>
      <span className="visually-hidden">{format(value, fmt)}</span>
    </span>
  )
}

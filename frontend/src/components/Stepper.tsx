import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { usePrefersReducedMotion } from '../lib/hooks'

export interface Step {
  label: string
  title: string
  body: string
}

/**
 * Vertical pipeline stepper. The accent line draws as steps enter the
 * viewport; under reduced motion it is drawn immediately.
 */
export function Stepper({ steps }: { steps: readonly Step[] }) {
  const reduced = usePrefersReducedMotion()
  const containerRef = useRef<HTMLOListElement | null>(null)
  const [done, setDone] = useState<number>(0)

  useEffect(() => {
    if (reduced) {
      setDone(steps.length)
      return
    }
    const node = containerRef.current
    if (!node) return

    // Progress is derived from geometry on every frame that follows a scroll,
    // so a fast flick or a programmatic jump still ends with the full line
    // drawn. Accumulating observer entries alone can stall on fast scrolls.
    let frame: number | null = null

    const measure = () => {
      frame = null
      const items = node.querySelectorAll<HTMLElement>('[data-step-index]')
      let reached = 0
      items.forEach((item, index) => {
        const rect = item.getBoundingClientRect()
        if (rect.top < window.innerHeight * 0.88) reached = Math.max(reached, index + 1)
      })
      setDone((current) => Math.max(current, reached))
    }

    const schedule = () => {
      if (frame !== null) return
      frame = requestAnimationFrame(measure)
    }

    measure()
    window.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      window.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [reduced, steps.length])

  const progress = steps.length === 0 ? 0 : (done / steps.length) * 100

  return (
    <ol className="stepper" ref={containerRef} style={{ '--progress': `${progress}%` } as CSSProperties}>
      <span className="stepper__progress" aria-hidden="true" />
      {steps.map((step, index) => (
        <li className="step" key={step.title} data-step-index={index} data-done={index < done}>
          <span className="step__label">{step.label}</span>
          <h3 className="step__title">{step.title}</h3>
          <p className="step__body">{step.body}</p>
        </li>
      ))}
    </ol>
  )
}

export function Accordion({
  title,
  children,
  defaultOpen = false,
}: {
  title: string
  children: ReactNode
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const panelId = `panel-${title.replaceAll(/\W+/g, '-').toLowerCase()}`

  return (
    <div className="accordion">
      <button
        type="button"
        className="accordion__trigger"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        {title}
        <span className="accordion__icon" aria-hidden="true">
          +
        </span>
      </button>
      <div className="accordion__panel" data-open={open} id={panelId} aria-hidden={!open}>
        <div className="accordion__inner">
          <div className="accordion__content">{children}</div>
        </div>
      </div>
    </div>
  )
}

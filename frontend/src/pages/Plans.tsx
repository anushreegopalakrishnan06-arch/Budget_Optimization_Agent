import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { CONFIG } from '../config'
import { useData } from '../lib/data'
import { filterPlans, type PlanTab } from '../lib/filters'
import { formatNumber, formatUsdCompact } from '../lib/money'
import { useDebouncedValue } from '../lib/hooks'
import { Pill } from '../components/Card'

const TABS = CONFIG.labels.tabs

export function Plans() {
  const { plans } = useData()
  const [query, setQuery] = useState('')
  const [tab, setTab] = useState<PlanTab>('all')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState<number | 'all'>('all')
  const [activeIndex, setActiveIndex] = useState(0)
  const debouncedQuery = useDebouncedValue(query, CONFIG.ui.searchDebounceMs)
  const listRef = useRef<HTMLUListElement | null>(null)

  const filtered = useMemo(() => filterPlans(plans, tab, debouncedQuery), [plans, tab, debouncedQuery])
  const rowsPerPage = pageSize === 'all' ? Math.max(filtered.length, 1) : pageSize
  const pageCount = Math.max(1, Math.ceil(filtered.length / rowsPerPage))
  const safePage = Math.min(page, pageCount - 1)
  const start = safePage * rowsPerPage
  const visible = filtered.slice(start, start + rowsPerPage)

  useEffect(() => {
    setPage(0)
    setActiveIndex(0)
  }, [tab, debouncedQuery])

  useEffect(() => {
    setActiveIndex(0)
  }, [safePage])

  const focusRow = (index: number) => {
    const items = listRef.current?.querySelectorAll<HTMLAnchorElement>('[data-plan-row]')
    const target = items?.[index]
    if (target) {
      target.focus()
      setActiveIndex(index)
    }
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLUListElement>) => {
    const last = visible.length - 1
    if (last < 0) return
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        focusRow(Math.min(last, activeIndex + 1))
        break
      case 'ArrowUp':
        event.preventDefault()
        focusRow(Math.max(0, activeIndex - 1))
        break
      case 'Home':
        event.preventDefault()
        focusRow(0)
        break
      case 'End':
        event.preventDefault()
        focusRow(last)
        break
      default:
        break
    }
  }

  return (
    <>
      <section className="section--tight">
        <div className="section__head">
          <div>
            <p className="eyebrow">Plans</p>
            <h1 className="section__title" style={{ fontSize: 'var(--text-display)', marginTop: 8 }}>
              Pick a plan
            </h1>
            <p className="section__lede">
              Every request the agent scored. Search by case id, ad variant, scope or wording in the rationale. Use the
              arrow keys to move through rows and Enter to open one.
            </p>
          </div>
        </div>

        <div className="toolbar">
          <div className="search">
            <span className="mono muted" aria-hidden="true">
              /
            </span>
            <label className="visually-hidden" htmlFor="plan-search">
              Search plans
            </label>
            <input
              id="plan-search"
              type="search"
              placeholder="Search case_37, ad_98, scope_655, rationale…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
          </div>

          <div className="tabs" role="group" aria-label="Filter plans">
            {TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                className="tab"
                aria-pressed={tab === item.id}
                onClick={() => setTab(item.id as PlanTab)}
              >
                {item.label}
              </button>
            ))}
          </div>

          <label className="page-size">
            <span>Rows</span>
            <select
              value={pageSize}
              onChange={(event) => {
                const value = event.target.value
                setPageSize(value === 'all' ? 'all' : Number(value))
                setPage(0)
              }}
            >
              <option value="all">All ({formatNumber(filtered.length)})</option>
              {[CONFIG.ui.pageSize, CONFIG.ui.pageSize * 2, CONFIG.ui.pageSize * 4].map((size) => (
                <option key={size} value={size}>
                  {formatNumber(size)}
                </option>
              ))}
            </select>
          </label>

          <nav className="artifact-links" aria-label="Plan data downloads">
            <a href={CONFIG.data.apiUrl} target="_blank" rel="noreferrer">
              API JSON
            </a>
            <a href={CONFIG.data.outputUrl} download="output.csv">
              CSV
            </a>
          </nav>
        </div>

        <p className="muted" role="status" aria-live="polite" style={{ marginBottom: 16, fontSize: '0.875rem' }}>
          {formatNumber(filtered.length)} plans
          {filtered.length === 0 ? '' : ` · showing ${formatNumber(start + 1)}–${formatNumber(start + visible.length)}`}
        </p>

        {visible.length === 0 ? (
          <p className="empty">Nothing matches that search. Try a case id such as case_37, or clear the filter.</p>
        ) : (
          <ul
            className={`plan-list${pageSize === 'all' ? ' plan-list--all' : ''}`}
            ref={listRef}
            onKeyDown={onKeyDown}
            aria-label="Plan list"
          >
            {visible.map((plan, index) => (
              <li key={plan.caseId}>
                <Link
                  to={`/plans/${plan.caseId}`}
                  className="plan-row"
                  data-plan-row=""
                  data-active={index === activeIndex}
                  tabIndex={index === activeIndex ? 0 : -1}
                  onFocus={() => setActiveIndex(index)}
                >
                  <span className="plan-row__id">{plan.caseId}</span>
                  <span className="plan-row__rationale">{plan.rationale || 'No rationale recorded.'}</span>
                  <span className="plan-row__amount">
                    {formatUsdCompact(plan.allocatedUsd)}
                    {plan.unallocatedUsd !== null && plan.unallocatedUsd > 0 ? (
                      <span className="muted" style={{ display: 'block', fontSize: '0.75rem' }}>
                        {formatUsdCompact(plan.unallocatedUsd)} held
                      </span>
                    ) : null}
                  </span>
                  <span className="plan-row__flags">
                    <Pill tone={plan.funded ? 'ok' : 'warn'} dot={false}>
                      {plan.funded ? 'funded' : 'held'}
                    </Pill>
                    {plan.hasTest ? (
                      <Pill tone="neutral" dot={false}>
                        A/B
                      </Pill>
                    ) : null}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}

        <div className="pagination">
          <span>
            Page {safePage + 1} of {pageCount}
          </span>
          <span style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="btn"
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={safePage === 0}
              style={safePage === 0 ? { opacity: 0.4 } : undefined}
            >
              Previous
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
              disabled={safePage >= pageCount - 1}
              style={safePage >= pageCount - 1 ? { opacity: 0.4 } : undefined}
            >
              Next
            </button>
          </span>
        </div>
      </section>
    </>
  )
}

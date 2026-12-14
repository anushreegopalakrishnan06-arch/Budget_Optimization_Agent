import { Link, NavLink, Outlet, useLocation } from 'react-router-dom'
import { CONFIG } from '../config'
import { useScrolled } from '../lib/hooks'
import { useData } from '../lib/data'
import { Ticker } from './Ticker'

const NAV = [
  { to: '/', label: 'Overview', end: true },
  { to: '/plans', label: 'Plans', end: false },
  { to: '/method', label: 'Method', end: false },
  { to: '/market-cap', label: 'Market Cap', end: false },
]

export function AppShell() {
  const scrolled = useScrolled(24)
  const location = useLocation()
  const { plans, budget, source } = useData()

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        Skip to content
      </a>

      <header className={scrolled ? 'site-header is-scrolled' : 'site-header'}>
        <div className="container site-header__inner">
          <Link to="/" className="brand">
            <img className="brand__mark" src="/logo.png" alt="" width="40" height="40" />
            <span>
              {CONFIG.brand.name}
              <span className="brand__sub" style={{ display: 'block', lineHeight: 1.2 }}>
                {CONFIG.brand.product}
              </span>
            </span>
          </Link>

          <nav className="site-nav" aria-label="Primary">
            {NAV.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className="site-nav__link"
                aria-current={location.pathname === item.to || (!item.end && location.pathname.startsWith(item.to)) ? 'page' : undefined}
              >
                {item.label}
              </NavLink>
            ))}
          </nav>
        </div>
      </header>

      <Ticker items={CONFIG.labels.ticker} />

      <main id="main" className="container" tabIndex={-1}>
        <Outlet />
      </main>

      <footer className="site-footer">
        <div className="container site-footer__inner">
          <span>
            {CONFIG.brand.name} · read-only view of <span className="mono">{source}</span>
          </span>
          <span className="mono">
            {plans.length} plans · {budget.mismatches.length} budget mismatches
          </span>
        </div>
      </footer>
    </div>
  )
}

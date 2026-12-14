import { useEffect } from 'react'
import { Route, Routes, useLocation } from 'react-router-dom'
import { AppShell } from './components/AppShell'
import { Overview } from './pages/Overview'
import { Plans } from './pages/Plans'
import { PlanDetail } from './pages/PlanDetail'
import { Method } from './pages/Method'
import { MarketCap } from './pages/MarketCap'
import { useData } from './lib/data'

function ScrollToTop() {
  const { pathname } = useLocation()
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [pathname])
  return null
}

function DataGate({ children }: { children: React.ReactNode }) {
  const { status, error, plans } = useData()

  if (status === 'loading') {
    return (
      <p className="empty" role="status">
        Reading output.csv…
      </p>
    )
  }

  if (status === 'error') {
    return (
      <div className="notice notice--danger" style={{ marginBlock: 32 }}>
        <span className="notice__title">The dataset could not be loaded</span>
        <span>{error}</span>
      </div>
    )
  }

  if (plans.length === 0) {
    return <p className="empty">The dataset loaded but contains no plan rows.</p>
  }

  return <>{children}</>
}

export function App() {
  return (
    <>
      <ScrollToTop />
      <Routes>
        <Route element={<AppShell />}>
          <Route
            index
            element={
              <DataGate>
                <Overview />
              </DataGate>
            }
          />
          <Route
            path="plans"
            element={
              <DataGate>
                <Plans />
              </DataGate>
            }
          />
          <Route
            path="plans/:caseId"
            element={
              <DataGate>
                <PlanDetail />
              </DataGate>
            }
          />
          <Route path="method" element={<Method />} />
          <Route path="market-cap" element={<MarketCap />} />
          <Route
            path="*"
            element={
              <div className="section--tight">
                <h1 className="section__title">Page not found</h1>
                <p className="section__lede">That route does not exist.</p>
              </div>
            }
          />
        </Route>
      </Routes>
    </>
  )
}

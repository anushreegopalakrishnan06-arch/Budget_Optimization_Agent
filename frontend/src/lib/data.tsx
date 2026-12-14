import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { CONFIG } from '../config'
import { checkBudget, type BudgetCheck } from './budget'
import { parseOutputCsv, parsePlansApiResponse, parseRequestsCsv } from './plans'
import type { Plan, PlanDataset, RequestRow } from './types'

type Status = 'loading' | 'ready' | 'error'

interface DataState {
  status: Status
  plans: Plan[]
  requests: Map<string, RequestRow>
  budget: BudgetCheck
  source: string
  warnings: string[]
  error: string | null
}

interface DataContextValue extends DataState {
  reload: () => void
  useFile: (file: File) => Promise<void>
}

const EMPTY_BUDGET: BudgetCheck = {
  verified: 0,
  unverified: 0,
  mismatches: [],
  totalBudget: 0,
  totalAllocated: 0,
  totalUnallocated: 0,
  ok: true,
  source: 'unavailable',
}

const DataContext = createContext<DataContextValue | null>(null)

async function fetchFirst(urls: readonly string[]): Promise<{ text: string; url: string } | null> {
  for (const url of urls) {
    try {
      const response = await fetch(url, { cache: 'no-store' })
      if (!response.ok) continue
      const text = await response.text()
      if (text.trim() !== '') return { text, url }
    } catch {
      // Try the next candidate path; the caller reports a single clear error.
    }
  }
  return null
}

export function DataProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<DataState>({
    status: 'loading',
    plans: [],
    requests: new Map(),
    budget: EMPTY_BUDGET,
    source: CONFIG.data.outputUrl,
    warnings: [],
    error: null,
  })
  const [nonce, setNonce] = useState(0)

  const load = useCallback(async () => {
    setState((prev) => ({ ...prev, status: 'loading', error: null }))
    const api = await fetchFirst([CONFIG.data.apiUrl])
    let dataset: PlanDataset

    try {
      if (api) {
        dataset = parsePlansApiResponse(api.text)
      } else {
        const output = await fetchFirst([CONFIG.data.outputUrl, ...CONFIG.data.outputFallbacks])
        if (!output) {
          setState((prev) => ({
            ...prev,
            status: 'error',
            error: `Could not load plan data from ${CONFIG.data.apiUrl} or ${CONFIG.data.outputUrl}. You can also open a CSV with the file picker.`,
          }))
          return
        }
        dataset = parseOutputCsv(output.text, output.url)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown plan data error.'
      setState((prev) => ({ ...prev, status: 'error', error: `Could not read plan data: ${message}` }))
      return
    }

    const requestsFile = await fetchFirst([CONFIG.data.requestsUrl, ...CONFIG.data.requestsFallbacks])
    const requests = requestsFile ? parseRequestsCsv(requestsFile.text) : new Map<string, RequestRow>()
    const budget = checkBudget(dataset.plans, requests)

    setState({
      status: 'ready',
      plans: dataset.plans,
      requests,
      budget,
      source: dataset.source,
      warnings: dataset.warnings,
      error: null,
    })
  }, [])

  useEffect(() => {
    void load()
  }, [load, nonce])

  const useFile = useCallback(async (file: File) => {
    const text = await file.text()
    const dataset = parseOutputCsv(text, file.name)
    const requests = new Map<string, RequestRow>()
    const budget = checkBudget(dataset.plans, requests)
    setState({
      status: 'ready',
      plans: dataset.plans,
      requests,
      budget,
      source: file.name,
      warnings: dataset.warnings,
      error: null,
    })
  }, [])

  const reload = useCallback(() => setNonce((n) => n + 1), [])

  const value = useMemo<DataContextValue>(() => ({ ...state, reload, useFile }), [state, reload, useFile])

  return <DataContext.Provider value={value}>{children}</DataContext.Provider>
}

export function useData(): DataContextValue {
  const ctx = useContext(DataContext)
  if (!ctx) throw new Error('useData must be used inside a DataProvider')
  return ctx
}

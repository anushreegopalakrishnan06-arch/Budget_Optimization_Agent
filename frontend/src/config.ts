/** Single place for paths, labels and copy. No secrets, no write endpoints. */

export const CONFIG = {
  brand: {
    name: 'Ledgerline',
    product: 'Campaign budget agent',
    tagline: 'Every dollar has a reason.',
  },
  data: {
    apiUrl: '/api/plans.json',
    /** Served by the dev/preview plugin straight from the repository root. */
    outputUrl: '/data/output.csv',
    /** Tried in order if the primary path is not served (static hosting). */
    outputFallbacks: ['../output.csv', 'output.csv'],
    /** Request budgets and as_of cutoffs, used for the budget identity check. */
    requestsUrl: '/data/marketing_requests.csv',
    requestsFallbacks: ['../dataset/marketing_requests.csv', 'dataset/marketing_requests.csv'],
  },
  ui: {
    pageSize: 25,
    searchDebounceMs: 150,
  },
  labels: {
    ticker: ['Budget', 'Evidence', 'Limits', 'Proof', 'Cutoffs', 'Caps', 'Receipts'],
    tabs: [
      { id: 'all', label: 'All' },
      { id: 'funded', label: 'Funded' },
      { id: 'held', label: 'Held back' },
      { id: 'test', label: 'Has test' },
    ] as const,
  },
} as const

export type AppConfig = typeof CONFIG

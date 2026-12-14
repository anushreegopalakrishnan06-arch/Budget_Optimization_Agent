import type { Plan, RequestRow } from './types'

export interface BudgetMismatch {
  caseId: string
  allocated: number
  unallocated: number
  budget: number
  delta: number
}

export interface BudgetCheck {
  /** Rows whose identity could be verified against a request budget. */
  verified: number
  /** Rows with no request budget available in this session. */
  unverified: number
  mismatches: BudgetMismatch[]
  totalBudget: number
  totalAllocated: number
  totalUnallocated: number
  ok: boolean
  source: 'requests' | 'unavailable'
}

const EPSILON = 0.005

/**
 * allocated + unallocated must equal the request budget.
 *
 * The budget is not a column of output.csv; it comes from
 * dataset/marketing_requests.csv. When that file is not loadable (for example a
 * CSV dropped in through the file input), the identity cannot be verified here
 * and the UI must say so instead of claiming a pass.
 */
export function checkBudget(plans: Plan[], requests: Map<string, RequestRow>): BudgetCheck {
  const mismatches: BudgetMismatch[] = []
  let verified = 0
  let unverified = 0
  let totalAllocated = 0
  let totalUnallocated = 0
  let totalBudget = 0

  for (const plan of plans) {
    const allocated = plan.allocatedUsd
    const unallocated = plan.unallocatedUsd ?? 0
    totalAllocated += allocated
    totalUnallocated += unallocated

    const request = requests.get(plan.caseId)
    const budget = request?.budgetUsd ?? null
    if (budget === null) {
      unverified += 1
      continue
    }

    verified += 1
    totalBudget += budget

    const delta = Number((allocated + unallocated - budget).toFixed(2))
    if (Math.abs(delta) > EPSILON) {
      mismatches.push({ caseId: plan.caseId, allocated, unallocated, budget, delta })
    }
  }

  return {
    verified,
    unverified,
    mismatches,
    totalBudget,
    totalAllocated,
    totalUnallocated,
    ok: mismatches.length === 0,
    source: verified > 0 ? 'requests' : 'unavailable',
  }
}

export function planBudget(plan: Plan, requests: Map<string, RequestRow>): number | null {
  const request = requests.get(plan.caseId)
  if (request?.budgetUsd !== null && request?.budgetUsd !== undefined) return request.budgetUsd
  if (plan.unallocatedUsd === null) return null
  return Number((plan.allocatedUsd + plan.unallocatedUsd).toFixed(2))
}

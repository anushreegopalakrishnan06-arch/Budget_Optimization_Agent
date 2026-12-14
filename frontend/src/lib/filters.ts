import type { DecisionMetric, Plan } from './types'

export type PlanTab = 'all' | 'funded' | 'held' | 'test'

export const PLAN_TABS: ReadonlyArray<{ id: PlanTab; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'funded', label: 'Funded' },
  { id: 'held', label: 'Held back' },
  { id: 'test', label: 'Has test' },
]

function haystack(plan: Plan): string {
  if (plan.funded === false && plan.rationale === '') return plan.caseId
  const parts: string[] = [plan.caseId, plan.rationale]
  for (const a of plan.allocations) {
    if (a.ad_variant_id) parts.push(a.ad_variant_id)
    if (a.scope?.scope_id) parts.push(a.scope.scope_id)
  }
  for (const m of plan.metrics) {
    if (m.ad_variant_id) parts.push(m.ad_variant_id)
    if (m.primary?.name) parts.push(m.primary.name)
    if (m.secondary?.name) parts.push(m.secondary.name)
  }
  for (const c of plan.comparisons) {
    if (typeof c.comparison_id === 'string') parts.push(c.comparison_id)
  }
  return parts.join(' ').toLowerCase()
}

const haystackCache = new WeakMap<Plan, string>()

function cachedHaystack(plan: Plan): string {
  const cached = haystackCache.get(plan)
  if (cached !== undefined) return cached
  const value = haystack(plan)
  haystackCache.set(plan, value)
  return value
}

export function matchesTab(plan: Plan, tab: PlanTab): boolean {
  switch (tab) {
    case 'funded':
      return plan.funded
    case 'held':
      return !plan.funded
    case 'test':
      return plan.hasTest
    case 'all':
      return true
    default:
      return true
  }
}

export function matchesQuery(plan: Plan, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (q === '') return true
  return cachedHaystack(plan).includes(q)
}

export function filterPlans(plans: Plan[], tab: PlanTab, query: string): Plan[] {
  const q = query.trim()
  if (tab === 'all' && q === '') return plans
  return plans.filter((plan) => matchesTab(plan, tab) && (q === '' || matchesQuery(plan, q)))
}

export interface Stats {
  totalBudget: number
  totalAllocated: number
  totalUnallocated: number
  plans: number
  fundedPlans: number
  heldPlans: number
  plansWithTest: number
  creativeRecs: number
  analysedComparisons: number
  proposedComparisons: number
  placementsWithinLimit: number
  placementsWithLimitData: number
  pendingMetrics: number
}

export function isWithinLimit(metric: DecisionMetric): boolean | null {
  const meets = metric.secondary?.meets_limit
  if (typeof meets === 'boolean') return meets
  return null
}

export function computeStats(plans: Plan[]): Stats {
  let fundedPlans = 0
  let plansWithTest = 0
  let creativeRecs = 0
  let analysedComparisons = 0
  let proposedComparisons = 0
  let placementsWithinLimit = 0
  let placementsWithLimitData = 0
  let pendingMetrics = 0

  for (const plan of plans) {
    if (plan.funded) fundedPlans += 1
    if (plan.hasTest) plansWithTest += 1
    creativeRecs += plan.creatives.length
    for (const c of plan.comparisons) {
      if (c.status === 'analyzed' || c.status === 'analysed') analysedComparisons += 1
      else proposedComparisons += 1
    }
    for (const metric of plan.metrics) {
      if (metric.primary?.status === 'pending' || metric.secondary?.status === 'pending') pendingMetrics += 1
      const within = isWithinLimit(metric)
      if (within !== null) {
        placementsWithLimitData += 1
        if (within) placementsWithinLimit += 1
      }
    }
  }

  return {
    totalBudget: 0,
    totalAllocated: 0,
    totalUnallocated: 0,
    plans: plans.length,
    fundedPlans,
    heldPlans: plans.length - fundedPlans,
    plansWithTest,
    creativeRecs,
    analysedComparisons,
    proposedComparisons,
    placementsWithinLimit,
    placementsWithLimitData,
    pendingMetrics,
  }
}

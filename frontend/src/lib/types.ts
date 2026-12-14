/** Domain types for the scored artifacts. Unknown keys are preserved, not dropped. */

export interface Scope {
  scope_id?: string
  [key: string]: unknown
}

export interface Allocation {
  ad_variant_id?: string
  scope?: Scope
  allocation_usd?: number | null
  [key: string]: unknown
}

export interface MetricValue {
  name?: string
  unit?: string
  value?: number | null
  status?: string
  limit?: number | null
  operator?: string
  meets_limit?: boolean | null
  [key: string]: unknown
}

export interface DecisionMetric {
  ad_variant_id?: string
  scope?: Scope
  spend_usd?: number | null
  qualifying_outcomes?: number | null
  primary?: MetricValue
  secondary?: MetricValue
  [key: string]: unknown
}

export interface CreativeAsset {
  kind?: string
  media_path?: string
  orientation?: string
  [key: string]: unknown
}

export interface CreativeRecommendation {
  ad_variant_id?: string
  element?: string
  reference?: string
  proposed_change?: string
  reason?: string
  source_id?: string
  asset?: CreativeAsset
  ai_analysis?: Record<string, unknown>
  [key: string]: unknown
}

export type Comparison = Record<string, unknown> & {
  status?: string
  comparison_id?: string
  arms?: unknown
  varied?: unknown
  held_fixed?: unknown
  finding?: unknown
  decision_rule?: unknown
}

export interface EvidenceRef {
  source_id?: string
  detail?: string
  [key: string]: unknown
}

export interface Plan {
  caseId: string
  allocations: Allocation[]
  unallocatedUsd: number | null
  metrics: DecisionMetric[]
  creatives: CreativeRecommendation[]
  comparisons: Comparison[]
  evidence: EvidenceRef[]
  rationale: string
  allocatedUsd: number
  funded: boolean
  hasTest: boolean
  warnings: string[]
}

/** Raw request row, used only for the budget identity check and cutoff display. */
export interface RequestRow {
  caseId: string
  budgetUsd: number | null
  asOf: string | null
  objective: string | null
  successEvent: string | null
  secondaryMetric: string | null
  secondaryLimitPct: number | null
}

export interface PlanDataset {
  plans: Plan[]
  requests: Map<string, RequestRow>
  source: string
  warnings: string[]
}

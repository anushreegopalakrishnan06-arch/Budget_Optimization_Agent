import { parseCsvRecords } from './csv'
import type {
  Allocation,
  Comparison,
  CreativeRecommendation,
  DecisionMetric,
  EvidenceRef,
  Plan,
  PlanDataset,
  RequestRow,
} from './types'

export const OUTPUT_COLUMNS = [
  'case_id',
  'allocations_json',
  'unallocated_budget_usd',
  'decision_metrics_json',
  'creative_recommendations_json',
  'comparisons_json',
  'evidence_refs_json',
  'rationale',
] as const

function toNumber(value: string | undefined): number | null {
  if (value === undefined) return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * JSON columns are strings produced by the agent. A malformed cell must not
 * take down the page: record a warning, keep the row visible, and let the UI
 * show the raw text.
 */
function parseJsonArray<T>(raw: string, caseId: string, column: string, warnings: string[]): T[] {
  const trimmed = (raw ?? '').trim()
  if (trimmed === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    warnings.push(`${caseId}: ${column} is not valid JSON`)
    return []
  }
  if (!Array.isArray(parsed)) {
    warnings.push(`${caseId}: ${column} is not an array`)
    return []
  }
  return parsed as T[]
}

function sumAllocations(allocations: Allocation[]): number {
  return allocations.reduce((total, a) => {
    const value = typeof a.allocation_usd === 'number' ? a.allocation_usd : 0
    return total + (Number.isFinite(value) ? value : 0)
  }, 0)
}

export function parsePlanRow(row: Record<string, string>, index: number): Plan {
  const warnings: string[] = []
  const caseId = (row['case_id'] ?? '').trim() || `row_${index + 1}`

  const allocations = parseJsonArray<Allocation>(row['allocations_json'] ?? '', caseId, 'allocations_json', warnings)
  const metrics = parseJsonArray<DecisionMetric>(row['decision_metrics_json'] ?? '', caseId, 'decision_metrics_json', warnings)
  const creatives = parseJsonArray<CreativeRecommendation>(
    row['creative_recommendations_json'] ?? '',
    caseId,
    'creative_recommendations_json',
    warnings,
  )
  const comparisons = parseJsonArray<Comparison>(row['comparisons_json'] ?? '', caseId, 'comparisons_json', warnings)
  const evidence = parseJsonArray<EvidenceRef>(row['evidence_refs_json'] ?? '', caseId, 'evidence_refs_json', warnings)

  const allocatedUsd = sumAllocations(allocations)

  return {
    caseId,
    allocations,
    unallocatedUsd: toNumber(row['unallocated_budget_usd']),
    metrics,
    creatives,
    comparisons,
    evidence,
    rationale: row['rationale'] ?? '',
    allocatedUsd,
    funded: allocations.length > 0,
    hasTest: comparisons.length > 0,
    warnings,
  }
}

export function parseRequestsCsv(text: string): Map<string, RequestRow> {
  const { records } = parseCsvRecords(text)
  const map = new Map<string, RequestRow>()
  for (const row of records) {
    const caseId = (row['case_id'] ?? '').trim()
    if (!caseId) continue
    map.set(caseId, {
      caseId,
      budgetUsd: toNumber(row['budget_usd']),
      asOf: (row['as_of'] ?? '').trim() || null,
      objective: (row['objective'] ?? '').trim() || null,
      successEvent: (row['success_event'] ?? '').trim() || null,
      secondaryMetric: (row['secondary_metric'] ?? '').trim() || null,
      secondaryLimitPct: toNumber(row['secondary_limit_pct']),
    })
  }
  return map
}

export function parseOutputCsv(text: string, source: string): PlanDataset {
  const { header, records } = parseCsvRecords(text)
  const warnings: string[] = []

  for (const column of OUTPUT_COLUMNS) {
    if (!header.includes(column)) warnings.push(`output.csv is missing the "${column}" column`)
  }

  const plans = records.map((row, index) => parsePlanRow(row, index))

  const seen = new Set<string>()
  for (const plan of plans) {
    if (seen.has(plan.caseId)) warnings.push(`duplicate case_id: ${plan.caseId}`)
    seen.add(plan.caseId)
    warnings.push(...plan.warnings)
  }

  return { plans, requests: new Map(), source, warnings }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPlan(value: unknown): value is Plan {
  if (!isRecord(value)) return false
  return (
    typeof value.caseId === 'string' &&
    Array.isArray(value.allocations) &&
    (typeof value.unallocatedUsd === 'number' || value.unallocatedUsd === null) &&
    Array.isArray(value.metrics) &&
    Array.isArray(value.creatives) &&
    Array.isArray(value.comparisons) &&
    Array.isArray(value.evidence) &&
    typeof value.rationale === 'string' &&
    typeof value.allocatedUsd === 'number' &&
    typeof value.funded === 'boolean' &&
    typeof value.hasTest === 'boolean' &&
    Array.isArray(value.warnings) &&
    value.warnings.every((warning) => typeof warning === 'string')
  )
}

export function parsePlansApiResponse(text: string): PlanDataset {
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error('The plans API returned invalid JSON.')
  }

  if (!isRecord(payload) || typeof payload.source !== 'string' || typeof payload.count !== 'number') {
    throw new Error('The plans API response is missing its source or count.')
  }

  const plans = payload.plans
  if (!Array.isArray(plans) || !plans.every(isPlan)) {
    throw new Error('The plans API response contains invalid plan records.')
  }

  const warnings = payload.warnings
  if (
    !Array.isArray(warnings) ||
    !warnings.every((warning) => typeof warning === 'string') ||
    payload.count !== plans.length
  ) {
    throw new Error('The plans API response has inconsistent count or warning data.')
  }

  return {
    plans,
    requests: new Map(),
    source: payload.source,
    warnings,
  }
}

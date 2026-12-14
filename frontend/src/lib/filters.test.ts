import { describe, expect, it } from 'vitest'
import { computeStats, filterPlans, matchesQuery } from './filters'
import { parseOutputCsv } from './plans'

const HEADER =
  'case_id,allocations_json,unallocated_budget_usd,decision_metrics_json,creative_recommendations_json,comparisons_json,evidence_refs_json,rationale'

function buildCsv(): string {
  const fundedAllocations = JSON.stringify([
    { ad_variant_id: 'ad_09', scope: { scope_id: 'scope_1379' }, allocation_usd: 125 },
  ]).replace(/"/g, '""')
  const metrics = JSON.stringify([
    {
      ad_variant_id: 'ad_09',
      scope: { scope_id: 'scope_1379' },
      primary: { name: 'net_value', unit: 'USD', value: 4819.36, status: 'confirmed' },
      secondary: {
        name: 'late_gift_fulfillment_rate',
        unit: 'percent',
        value: 3.61,
        status: 'confirmed',
        operator: '<=',
        limit: 6,
        meets_limit: true,
      },
    },
  ]).replace(/"/g, '""')

  return [
    HEADER,
    `case_36,"${fundedAllocations}",0,"${metrics}",[],[],[],"Funds ad_09"`,
    `case_50,[],100,"${metrics}",[],[],[],"No candidate clears the floor"`,
  ].join('\n')
}

describe('filters', () => {
  const { plans } = parseOutputCsv(buildCsv(), 'test')

  it('separates funded from held back', () => {
    expect(filterPlans(plans, 'funded', '').map((p) => p.caseId)).toEqual(['case_36'])
    expect(filterPlans(plans, 'held', '').map((p) => p.caseId)).toEqual(['case_50'])
  })

  it('searches case ids, rationale and placement ids', () => {
    expect(filterPlans(plans, 'all', 'case_50')).toHaveLength(1)
    expect(filterPlans(plans, 'all', 'floor')).toHaveLength(1)
    expect(filterPlans(plans, 'all', 'ad_09')).toHaveLength(2)
  })

  it('ignores case and whitespace', () => {
    expect(matchesQuery(plans[0]!, '  CASE_36 ')).toBe(true)
  })

  it('reports plans with a test', () => {
    expect(filterPlans(plans, 'test', '')).toEqual([])
  })
})

describe('computeStats', () => {
  it('counts funded placements inside the secondary limit', () => {
    const { plans } = parseOutputCsv(buildCsv(), 'test')
    const stats = computeStats(plans)
    expect(stats.plans).toBe(2)
    expect(stats.fundedPlans).toBe(1)
    expect(stats.heldPlans).toBe(1)
    expect(stats.placementsWithLimitData).toBe(2)
    expect(stats.placementsWithinLimit).toBe(2)
  })
})

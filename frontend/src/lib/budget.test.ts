import { describe, expect, it } from 'vitest'
import { checkBudget, planBudget } from './budget'
import { parseOutputCsv, parseRequestsCsv } from './plans'

const HEADER =
  'case_id,allocations_json,unallocated_budget_usd,decision_metrics_json,creative_recommendations_json,comparisons_json,evidence_refs_json,rationale'

function outputRow(caseId: string, allocationsJson: string, unallocated: string): string {
  const quoted = allocationsJson.replace(/"/g, '""')
  return `${caseId},"${quoted}",${unallocated},[],[],[],[],reason`
}

describe('checkBudget', () => {
  it('passes when allocated plus unallocated equals the request budget', () => {
    const csv = [
      HEADER,
      outputRow('case_a', JSON.stringify([{ ad_variant_id: 'ad_1', scope: { scope_id: 's1' }, allocation_usd: 100 }]), '30'),
    ].join('\n')
    const { plans } = parseOutputCsv(csv, 'test')
    const requests = parseRequestsCsv('case_id,budget_usd\ncase_a,130\n')
    const result = checkBudget(plans, requests)
    expect(result.ok).toBe(true)
    expect(result.mismatches).toEqual([])
    expect(result.verified).toBe(1)
    expect(result.totalBudget).toBe(130)
    expect(result.totalAllocated).toBe(100)
    expect(result.totalUnallocated).toBe(30)
  })

  it('flags the exact failing case instead of hiding it', () => {
    const csv = [
      HEADER,
      outputRow('case_ok', JSON.stringify([{ ad_variant_id: 'ad_1', scope: { scope_id: 's1' }, allocation_usd: 65 }]), '35'),
      outputRow('case_bad', JSON.stringify([{ ad_variant_id: 'ad_2', scope: { scope_id: 's2' }, allocation_usd: 10 }]), '0'),
    ].join('\n')
    const { plans } = parseOutputCsv(csv, 'test')
    const requests = parseRequestsCsv('case_id,budget_usd\ncase_ok,100\ncase_bad,50\n')
    const result = checkBudget(plans, requests)
    expect(result.ok).toBe(false)
    expect(result.mismatches).toEqual([
      { caseId: 'case_bad', allocated: 10, unallocated: 0, budget: 50, delta: -40 },
    ])
  })

  it('reports rows it cannot verify rather than claiming a pass', () => {
    const csv = [HEADER, outputRow('case_a', '[]', '50')].join('\n')
    const { plans } = parseOutputCsv(csv, 'test')
    const result = checkBudget(plans, new Map())
    expect(result.source).toBe('unavailable')
    expect(result.unverified).toBe(1)
    expect(result.ok).toBe(true)
  })

  it('treats a two-placement row with held budget as an identity, not a mismatch', () => {
    const allocations = [
      { ad_variant_id: 'ad_98', scope: { scope_id: 'scope_655' }, allocation_usd: 65 },
      { ad_variant_id: 'ad_98', scope: { scope_id: 'scope_656' }, allocation_usd: 35 },
    ]
    const csv = [HEADER, outputRow('case_37', JSON.stringify(allocations), '30')].join('\n')
    const { plans } = parseOutputCsv(csv, 'test')
    const requests = parseRequestsCsv('case_id,budget_usd\ncase_37,130\n')
    const plan = plans[0]!
    expect(plan.allocatedUsd).toBe(100)
    expect(planBudget(plan, requests)).toBe(130)
    expect(checkBudget(plans, requests).ok).toBe(true)
  })
})

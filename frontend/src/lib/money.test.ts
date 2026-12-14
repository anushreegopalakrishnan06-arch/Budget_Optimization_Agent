import { describe, expect, it } from 'vitest'
import { formatMetricValue, formatPercent, formatUsd } from './money'
import { parseOutputCsv, parsePlansApiResponse } from './plans'

describe('money formatting', () => {
  it('formats USD through Intl with two decimals', () => {
    expect(formatUsd(1340.64)).toBe('$1,340.64')
    expect(formatUsd(0)).toBe('$0.00')
  })

  it('shows measured zero as 0, not as pending', () => {
    expect(formatMetricValue(0, 'USD')).toBe('$0.00')
    expect(formatMetricValue(0, 'count')).toBe('0')
  })

  it('treats null as pending', () => {
    expect(formatMetricValue(null, 'USD')).toBe('pending')
    expect(formatUsd(null)).toBe('pending')
  })

  it('does not multiply percent values again', () => {
    expect(formatPercent(3.61)).toBe('3.61%')
    expect(formatMetricValue(3.61, 'percent')).toBe('3.61%')
  })
})

const HEADER =
  'case_id,allocations_json,unallocated_budget_usd,decision_metrics_json,creative_recommendations_json,comparisons_json,evidence_refs_json,rationale'

function row(caseId: string, decisionMetrics: string): string {
  const quoted = (value: string) => `"${value.replace(/"/g, '""')}"`
  return `${caseId},[],0,${quoted(decisionMetrics)},[],[],[],reason`
}

describe('parseOutputCsv', () => {
  it('treats a missing value key as pending and a zero as measured', () => {
    const metrics = JSON.stringify([
      {
        ad_variant_id: 'ad_09',
        scope: { scope_id: 'scope_1379' },
        primary: { name: 'net_value', unit: 'USD', value: null, status: 'pending' },
        secondary: {
          name: 'late_gift_fulfillment_rate',
          unit: 'percent',
          value: 0,
          status: 'confirmed',
          operator: '<=',
          limit: 6,
          meets_limit: true,
        },
      },
    ])
    const { plans } = parseOutputCsv([HEADER, row('case_x', metrics)].join('\n'), 'test')
    const metric = plans[0]!.metrics[0]!
    expect(metric.primary?.value).toBeNull()
    expect(formatMetricValue(metric.primary?.value, metric.primary?.unit)).toBe('pending')
    expect(formatMetricValue(metric.secondary?.value, metric.secondary?.unit)).toBe('0%')
  })

  it('keeps the row visible when a JSON column is malformed', () => {
    const csv = [HEADER, row('case_bad', '{not json')].join('\n')
    const dataset = parseOutputCsv(csv, 'test')
    expect(dataset.plans).toHaveLength(1)
    expect(dataset.plans[0]!.metrics).toEqual([])
    expect(dataset.warnings.some((w) => w.includes('decision_metrics_json'))).toBe(true)
  })

  it('derives funded and has-test flags', () => {
    const csv = [
      HEADER,
      `case_36,"[{""ad_variant_id"":""ad_09"",""scope"":{""scope_id"":""s""},""allocation_usd"":125.0}]",0,[],[],"[{""status"":""proposed"",""comparison_id"":""cmp_1""}]",[],reason`,
    ].join('\n')
    const { plans } = parseOutputCsv(csv, 'test')
    expect(plans[0]!.funded).toBe(true)
    expect(plans[0]!.hasTest).toBe(true)
    expect(plans[0]!.allocatedUsd).toBe(125)
  })
})

describe('parsePlansApiResponse', () => {
  it('accepts a consistent plan payload and preserves the source and records', () => {
    const dataset = parseOutputCsv([HEADER, row('case_x', '[]')].join('\n'), '/data/output.csv')
    const response = JSON.stringify({
      source: dataset.source,
      count: dataset.plans.length,
      plans: dataset.plans,
      warnings: dataset.warnings,
    })

    expect(parsePlansApiResponse(response)).toMatchObject({
      plans: dataset.plans,
      source: '/data/output.csv',
      warnings: dataset.warnings,
    })
  })

  it('rejects a count that does not match the returned records', () => {
    const dataset = parseOutputCsv([HEADER, row('case_x', '[]')].join('\n'), '/data/output.csv')
    const response = JSON.stringify({
      source: dataset.source,
      count: dataset.plans.length + 1,
      plans: dataset.plans,
      warnings: dataset.warnings,
    })

    expect(() => parsePlansApiResponse(response)).toThrow('inconsistent count')
  })
})

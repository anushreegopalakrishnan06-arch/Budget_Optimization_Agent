import { formatMetricValue, formatUsd } from '../lib/money'
import type { Allocation, DecisionMetric } from '../lib/types'
import { Pill } from './Card'

function keyOf(adVariantId: string | undefined, scopeId: string | undefined): string {
  return `${adVariantId ?? ''}::${scopeId ?? ''}`
}

/**
 * Allocations joined to the decision metrics for the same ad/scope pair.
 * Metrics with no allocation are still listed, marked as not funded, so a
 * reader can see what was considered and rejected.
 */
export function PlacementTable({
  allocations,
  metrics,
}: {
  allocations: Allocation[]
  metrics: DecisionMetric[]
}) {
  const funded = new Map<string, number>()
  for (const allocation of allocations) {
    const key = keyOf(allocation.ad_variant_id, allocation.scope?.scope_id)
    funded.set(key, (funded.get(key) ?? 0) + (allocation.allocation_usd ?? 0))
  }

  const rows = metrics.map((metric) => {
    const key = keyOf(metric.ad_variant_id, metric.scope?.scope_id)
    return { metric, allocated: funded.get(key) ?? null }
  })

  const allocatedKeys = new Set(funded.keys())
  for (const [key, amount] of funded) {
    if (rows.some((row) => keyOf(row.metric.ad_variant_id, row.metric.scope?.scope_id) === key)) continue
    const [adVariantId, scopeId] = key.split('::')
    rows.push({
      metric: { ad_variant_id: adVariantId, scope: { scope_id: scopeId } },
      allocated: amount,
    })
    allocatedKeys.delete(key)
  }

  if (rows.length === 0) {
    return <p className="empty">No placements recorded for this plan.</p>
  }

  return (
    <div className="table-wrap">
      <table className="table">
        <caption>Placements, allocation and measured metrics (scrolls sideways on a narrow screen)</caption>
        <thead>
          <tr>
            <th scope="col">Ad</th>
            <th scope="col">Scope</th>
            <th scope="col">Allocated</th>
            <th scope="col">Primary</th>
            <th scope="col">Secondary vs limit</th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ metric, allocated }, index) => {
            const secondary = metric.secondary
            const tone = secondary?.meets_limit === true ? 'ok' : secondary?.meets_limit === false ? 'danger' : 'warn'
            return (
              <tr key={`${metric.ad_variant_id ?? 'row'}-${metric.scope?.scope_id ?? index}`}>
                <td className="mono">{metric.ad_variant_id ?? '—'}</td>
                <td className="mono">{metric.scope?.scope_id ?? '—'}</td>
                <td className="num">{allocated === null ? 'not funded' : formatUsd(allocated)}</td>
                <td>
                  <span className="muted">{metric.primary?.name ?? 'primary'}</span>{' '}
                  <span className="mono">{formatMetricValue(metric.primary?.value, metric.primary?.unit)}</span>
                </td>
                <td>
                  <span className="mono">{formatMetricValue(secondary?.value, secondary?.unit)}</span>{' '}
                  <span className="muted">
                    {secondary?.operator ?? '≤'} {formatMetricValue(secondary?.limit, secondary?.unit)}
                  </span>
                </td>
                <td>
                  <Pill tone={tone} dot={false}>
                    {secondary?.meets_limit === true
                      ? 'within limit'
                      : secondary?.meets_limit === false
                        ? 'over limit'
                        : (secondary?.status ?? 'pending')}
                  </Pill>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

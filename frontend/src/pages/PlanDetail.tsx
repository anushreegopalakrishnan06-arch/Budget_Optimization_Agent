import { Link, useParams } from 'react-router-dom'
import { useData } from '../lib/data'
import { planBudget } from '../lib/budget'
import { formatNumber, formatPercent, formatUsdCompact } from '../lib/money'
import { SplitBar } from '../components/Stat'
import { Pill } from '../components/Card'
import { MetricTile } from '../components/MetricTile'
import { PlacementTable } from '../components/PlacementTable'
import { CreativeCard, ComparisonCard } from '../components/CreativeCard'
import { EvidenceList } from '../components/EvidenceList'
import { Reveal } from '../components/Reveal'

export function PlanDetail() {
  const { caseId } = useParams<{ caseId: string }>()
  const { plans, requests } = useData()
  const plan = plans.find((candidate) => candidate.caseId === caseId)

  if (!plan) {
    return (
      <section className="section--tight">
        <h1 className="section__title">Plan not found</h1>
        <p className="section__lede">
          No row with case id <span className="mono">{caseId ?? '—'}</span> in this dataset.
        </p>
        <p style={{ marginTop: 24 }}>
          <Link className="btn" to="/plans">
            Back to the plan list
          </Link>
        </p>
      </section>
    )
  }

  const request = requests.get(plan.caseId)
  const budget = planBudget(plan, requests)
  const unallocated = plan.unallocatedUsd ?? 0
  const identityHolds = budget === null ? null : Math.abs(plan.allocatedUsd + unallocated - budget) < 0.005
  const overLimit = plan.metrics.filter((metric) => metric.secondary?.meets_limit === false).length
  const pending = plan.metrics.filter(
    (metric) => metric.primary?.status === 'pending' || metric.secondary?.status === 'pending',
  ).length

  return (
    <>
      <section className="section--tight">
        <p className="eyebrow">
          <Link to="/plans">Plans</Link> / <span style={{ textTransform: 'none' }}>{plan.caseId}</span>
        </p>

        <div className="section__head" style={{ marginTop: 12 }}>
          <div>
            <h1 className="section__title" style={{ fontSize: 'clamp(2rem, 4.4vw, 3.2rem)' }}>
              {plan.caseId}
            </h1>
            <p className="section__lede">
              {request?.objective ? (
                <>
                  Objective <span className="mono">{request.objective}</span>
                  {request.successEvent ? (
                    <>
                      {' '}
                      · success <span className="mono">{request.successEvent}</span>
                    </>
                  ) : null}
                  {request.asOf ? (
                    <>
                      {' '}
                      · cutoff <span className="mono">{request.asOf}</span>
                    </>
                  ) : null}
                </>
              ) : (
                'Request metadata was not available for this row; only the recorded decision is shown.'
              )}
            </p>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Pill tone={plan.funded ? 'ok' : 'warn'}>{plan.funded ? 'funded' : 'held back'}</Pill>
            {plan.hasTest ? <Pill tone="neutral">A/B</Pill> : null}
            <Pill tone={identityHolds === false ? 'danger' : identityHolds === null ? 'warn' : 'ok'} dot={false}>
              {identityHolds === false
                ? 'budget identity fails'
                : identityHolds === null
                  ? 'budget identity unverified'
                  : 'budget identity holds'}
            </Pill>
          </div>
        </div>

        <Reveal>
          <div className="stack">
            <div className="card">
              <div className="card__body stack">
                <div>
                  <h2 className="card__title">Budget split</h2>
                  <p className="card__meta">
                    Allocated plus unallocated must equal the request budget
                    {budget !== null ? ` (${formatUsdCompact(budget)})` : ''}.
                  </p>
                </div>
                <SplitBar allocated={plan.allocatedUsd} unallocated={unallocated} budget={budget} label={plan.caseId} />
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Pill tone="neutral" dot={false}>
                    {formatNumber(plan.allocations.length)} placements
                  </Pill>
                  <Pill tone="neutral" dot={false}>
                    {formatNumber(plan.metrics.length)} measured
                  </Pill>
                  {request?.secondaryMetric ? (
                    <Pill tone="neutral" dot={false}>
                      limit {request.secondaryMetric} {formatPercent(request.secondaryLimitPct)}
                    </Pill>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="card">
              <div className="card__body stack stack--tight">
                <h2 className="card__title">Why this plan</h2>
                <p style={{ color: 'var(--muted-strong)', whiteSpace: 'pre-wrap' }}>{plan.rationale || 'No rationale recorded.'}</p>
              </div>
            </div>

            {plan.warnings.length > 0 ? (
              <div className="notice notice--warn">
                <span className="notice__title">Parse warnings on this row</span>
                <span className="mono" style={{ fontSize: '0.8125rem' }}>
                  {plan.warnings.join(' · ')}
                </span>
              </div>
            ) : null}
          </div>
        </Reveal>
      </section>

      <section className="section--tight" aria-labelledby="metrics-title">
        <div className="section__head">
          <div>
            <h2 className="section__title" id="metrics-title">
              Decision metrics
            </h2>
            <p className="section__lede">
              Primary metric per placement, and the protected secondary metric against its limit
              {request?.asOf ? (
                <>
                  {' '}
                  using evidence available on or before <span className="mono">{request.asOf}</span>
                </>
              ) : null}
              . Null values read as pending; a measured zero reads as 0.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            {pending > 0 ? <Pill tone="warn">{formatNumber(pending)} pending</Pill> : null}
            {overLimit > 0 ? <Pill tone="danger">{formatNumber(overLimit)} over limit</Pill> : null}
          </div>
        </div>

        {plan.metrics.length === 0 ? (
          <p className="empty">No decision metrics recorded for this plan.</p>
        ) : (
          <div className="metrics">
            {plan.metrics.map((metric, index) => (
              <MetricTile key={`${metric.ad_variant_id}-${metric.scope?.scope_id ?? index}`} metric={metric} />
            ))}
          </div>
        )}
      </section>

      <section className="section--tight" aria-labelledby="placements-title">
        <h2 className="section__title" id="placements-title">
          Placements
        </h2>
        <p className="section__lede" style={{ marginBottom: 24 }}>
          Allocation joined to the measured metric for the same ad and scope.
        </p>
        <PlacementTable allocations={plan.allocations} metrics={plan.metrics} />
      </section>

      <section className="section--tight" aria-labelledby="creative-title">
        <h2 className="section__title" id="creative-title">
          Creative recommendations
        </h2>
        <p className="section__lede" style={{ marginBottom: 24 }}>
          Quoted copy, the proposed change, and the source id behind it. Copy is rendered as text, never executed.
        </p>
        {plan.creatives.length === 0 ? (
          <p className="empty">No creative recommendations for this plan.</p>
        ) : (
          <div className="stack">
            {plan.creatives.map((creative, index) => (
              <CreativeCard key={`${creative.ad_variant_id}-${index}`} creative={creative} />
            ))}
          </div>
        )}
      </section>

      <section className="section--tight" aria-labelledby="tests-title">
        <h2 className="section__title" id="tests-title">
          A/B comparisons
        </h2>
        <p className="section__lede" style={{ marginBottom: 24 }}>
          Analysed arms carry a finding; proposed tests carry the decision rule and the cost of running them.
        </p>
        {plan.comparisons.length === 0 ? (
          <p className="empty">No comparisons recorded for this plan.</p>
        ) : (
          <div className="stack">
            {plan.comparisons.map((comparison, index) => (
              <ComparisonCard
                key={`${comparison.comparison_id ?? 'comparison'}-${index}`}
                comparison={comparison}
              />
            ))}
          </div>
        )}
      </section>

      <section className="section--tight" aria-labelledby="evidence-title">
        <h2 className="section__title" id="evidence-title">
          Evidence
        </h2>
        <p className="section__lede" style={{ marginBottom: 24 }}>
          {formatNumber(plan.evidence.length)} cited references, grouped by source id prefix.
        </p>
        <EvidenceList evidence={plan.evidence} />
      </section>
    </>
  )
}

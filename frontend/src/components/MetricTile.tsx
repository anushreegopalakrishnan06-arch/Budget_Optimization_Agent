import { formatMetricValue, formatUsd } from '../lib/money'
import type { DecisionMetric } from '../lib/types'
import { Pill } from './Card'

function statusTone(status: string | undefined): 'ok' | 'warn' | 'danger' | 'neutral' {
  switch (status) {
    case 'confirmed':
      return 'ok'
    case 'pending':
      return 'warn'
    case 'unavailable':
      return 'danger'
    default:
      return 'neutral'
  }
}

/** One placement's primary metric and its protected secondary limit. */
export function MetricTile({ metric }: { metric: DecisionMetric }) {
  const primary = metric.primary
  const secondary = metric.secondary
  const pending = primary?.status === 'pending' || secondary?.status === 'pending'
  const failed = secondary?.meets_limit === false

  return (
    <div className={`metric ${pending ? 'metric--pending' : ''} ${failed ? 'metric--fail' : ''}`.trim()}>
      <div className="metric__head">
        <div className="metric__ids">
          <span className="metric__id">
            <span className="metric__id-label">Ad</span>
            {metric.ad_variant_id ?? 'unknown ad'}
          </span>
          <span className="metric__id">
            <span className="metric__id-label">Scope</span>
            {metric.scope?.scope_id ?? 'unknown scope'}
          </span>
        </div>
        <Pill tone={statusTone(secondary?.status)}>{secondary?.status ?? 'unknown'}</Pill>
      </div>

      <dl className="metric__rows">
        <div className="metric__row">
          <dt>{primary?.name ?? 'primary'}</dt>
          <dd>{formatMetricValue(primary?.value, primary?.unit)}</dd>
        </div>
        <div className="metric__row">
          <dt>
            {secondary?.name ?? 'secondary'}{' '}
            <span className="muted">
              {secondary?.operator ?? '≤'} {formatMetricValue(secondary?.limit, secondary?.unit)}
            </span>
          </dt>
          <dd>{formatMetricValue(secondary?.value, secondary?.unit)}</dd>
        </div>
        <div className="metric__row">
          <dt>Spend</dt>
          <dd>{formatUsd(metric.spend_usd)}</dd>
        </div>
        <div className="metric__row">
          <dt>Qualifying outcomes</dt>
          <dd>{metric.qualifying_outcomes ?? 'pending'}</dd>
        </div>
      </dl>

      <Pill tone={secondary?.meets_limit === true ? 'ok' : failed ? 'danger' : 'warn'} dot={false}>
        {secondary?.meets_limit === true
          ? 'within limit'
          : failed
            ? 'over limit'
            : 'limit not settled'}
      </Pill>
    </div>
  )
}

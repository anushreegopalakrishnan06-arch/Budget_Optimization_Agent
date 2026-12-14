import type { ReactNode } from 'react'
import type { Comparison, CreativeRecommendation } from '../lib/types'
import { Pill } from './Card'

const KNOWN_CREATIVE_KEYS = new Set([
  'ad_variant_id',
  'element',
  'reference',
  'proposed_change',
  'reason',
  'source_id',
  'asset',
  'ai_analysis',
])

function text(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

function GenericExtras({ record, known }: { record: Record<string, unknown>; known: ReadonlySet<string> }) {
  const extra = Object.entries(record).filter(([key, value]) => !known.has(key) && value !== null && value !== undefined)
  if (extra.length === 0) return null
  return (
    <dl className="kv" style={{ marginTop: 8 }}>
      {extra.map(([key, value]) => (
        <div key={key} style={{ display: 'contents' }}>
          <dt>{key.replaceAll('_', ' ')}</dt>
          <dd className="mono">{text(value)}</dd>
        </div>
      ))}
    </dl>
  )
}

export function CreativeCard({ creative }: { creative: CreativeRecommendation }) {
  const asset = creative.asset
  const ai = creative.ai_analysis

  return (
    <article className="creative">
      <div className="comparison__head">
        <Pill tone="neutral" dot={false}>
          {creative.ad_variant_id ?? 'no ad id'}
        </Pill>
        {creative.element ? <span className="muted" style={{ fontSize: '0.875rem' }}>{creative.element}</span> : null}
        {creative.source_id ? <span className="mono muted" style={{ fontSize: '0.75rem' }}>{creative.source_id}</span> : null}
      </div>

      {creative.reference ? (
        <blockquote className="creative__quote">“{creative.reference}”</blockquote>
      ) : null}

      <dl className="creative__grid">
        {creative.proposed_change ? (
          <div style={{ display: 'contents' }}>
            <dt>Proposed change</dt>
            <dd>{creative.proposed_change}</dd>
          </div>
        ) : null}
        {creative.reason ? (
          <div style={{ display: 'contents' }}>
            <dt>Why</dt>
            <dd>{creative.reason}</dd>
          </div>
        ) : null}
      </dl>

      {asset ? (
        <div>
          <span className="eyebrow">Measured asset</span>
          <dl className="kv" style={{ marginTop: 6 }}>
            {Object.entries(asset).map(([key, value]) => (
              <div key={key} style={{ display: 'contents' }}>
                <dt>{key.replaceAll('_', ' ')}</dt>
                <dd className="mono">{text(value)}</dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}

      {ai ? (
        <p className="muted" style={{ fontSize: '0.875rem' }}>
          Model reading:{' '}
          <span className="mono">
            {ai.image_analyzed === true ? 'image analysed' : 'no image analysed'} · {text(ai.provider)} / {text(ai.model)}
          </span>
        </p>
      ) : null}

      <GenericExtras record={creative as Record<string, unknown>} known={KNOWN_CREATIVE_KEYS} />
    </article>
  )
}

const KNOWN_COMPARISON_KEYS = new Set([
  'status',
  'comparison_id',
  'arms',
  'varied',
  'held_fixed',
  'finding',
  'decision_rule',
])

export function ComparisonCard({ comparison }: { comparison: Comparison }) {
  const analysed = comparison.status === 'analyzed' || comparison.status === 'analysed'
  const tone = analysed ? 'ok' : 'warn'
  const headline: ReactNode = analysed ? 'Analysed' : 'Proposed'

  return (
    <article className="comparison">
      <div className="comparison__head">
        <Pill tone={tone}>{headline}</Pill>
        {comparison.comparison_id ? (
          <span className="mono muted" style={{ fontSize: '0.75rem' }}>
            {comparison.comparison_id}
          </span>
        ) : null}
      </div>

      <dl className="kv">
        {comparison.varied !== undefined ? (
          <div style={{ display: 'contents' }}>
            <dt>Varied</dt>
            <dd className="mono">{text(comparison.varied)}</dd>
          </div>
        ) : null}
        {comparison.held_fixed !== undefined ? (
          <div style={{ display: 'contents' }}>
            <dt>Held fixed</dt>
            <dd className="mono">{text(comparison.held_fixed)}</dd>
          </div>
        ) : null}
        {comparison.arms !== undefined ? (
          <div style={{ display: 'contents' }}>
            <dt>Arms</dt>
            <dd className="mono">{text(comparison.arms)}</dd>
          </div>
        ) : null}
        {comparison.finding !== undefined ? (
          <div style={{ display: 'contents' }}>
            <dt>Finding</dt>
            <dd>{text(comparison.finding)}</dd>
          </div>
        ) : null}
        {comparison.decision_rule !== undefined ? (
          <div style={{ display: 'contents' }}>
            <dt>Decision rule</dt>
            <dd>{text(comparison.decision_rule)}</dd>
          </div>
        ) : null}
      </dl>

      <GenericExtras record={comparison as Record<string, unknown>} known={KNOWN_COMPARISON_KEYS} />
    </article>
  )
}

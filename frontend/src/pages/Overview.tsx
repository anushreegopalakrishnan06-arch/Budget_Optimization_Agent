import { Link } from 'react-router-dom'
import { CONFIG } from '../config'
import { computeStats } from '../lib/filters'
import { useData } from '../lib/data'
import { formatNumber, formatPercent, formatRatio, formatUsdCompact } from '../lib/money'
import { Reveal } from '../components/Reveal'
import { SplitBar, Stat } from '../components/Stat'
import { Pill } from '../components/Card'

const reactions = [
  { image: 'reaction-01.png', alt: 'Reaction image pointing toward the viewer', caption: 'Show me the source ID.' },
  { image: 'reaction-02.png', alt: 'Reaction image giving a thumbs-up', caption: 'Limit checked. Plan ready.' },
  { image: 'reaction-03.png', alt: 'Reaction image speaking at a microphone', caption: 'The data has entered the chat.' },
  { image: 'reaction-04.png', alt: 'Reaction image with a hand over the mouth', caption: 'No unsupported claims.' },
  { image: 'reaction-05.png', alt: 'Reaction image shrugging', caption: 'When the evidence says: hold back.' },
  { image: 'reaction-06.png', alt: 'Reaction image raising a glass', caption: 'Cheers to reconciled budgets.' },
  { image: 'reaction-07.png', alt: 'Reaction image talking on a phone', caption: 'Checking the report before cutoff.' },
  { image: 'reaction-08.png', alt: 'Reaction image pointing upward', caption: 'One clear signal. One next step.' },
  { image: 'reaction-09.png', alt: 'Reaction image raising a fist', caption: 'A clean run, backed by receipts.' },
  { image: 'reaction-10.png', alt: 'Reaction image seated at a desk', caption: 'The budget identity holds.' },
  { image: 'reaction-11.png', alt: 'Side-profile reaction image at a microphone', caption: 'Explain the recommendation.' },
]

export function Overview() {
  const { plans, budget, warnings, source } = useData()
  const stats = computeStats(plans)

  const totalBudget = budget.source === 'requests' ? budget.totalBudget : budget.totalAllocated + budget.totalUnallocated
  const withinShare =
    stats.placementsWithLimitData > 0 ? (stats.placementsWithinLimit / stats.placementsWithLimitData) * 100 : 0

  return (
    <>
      <section className="hero">
        <span className="hero__grid" aria-hidden="true" />
        <div className="hero__inner">
          <Reveal>
            <p className="eyebrow">{CONFIG.brand.product} · decision log</p>
            <h1 className="hero__title">
              Every dollar has a <em>reason</em>.
            </h1>
            <p className="hero__strike">
              <s>Trust me</s> — show the receipts.
            </p>
            <p className="hero__lede">
              A read-only view of {formatNumber(plans.length)} campaign requests: what was funded, what was held back,
              and the cutoff-filtered evidence behind each call.
            </p>
          </Reveal>
          <Reveal delay={80}>
            <div className="hero__actions">
              <Link className="btn btn--primary" to="/plans">
                Browse the plans
              </Link>
              <Link className="btn" to="/method">
                How the method works
              </Link>
            </div>
            <p className="hero__note">
              source {source} · read-only · no write access to the artifacts
            </p>
          </Reveal>
        </div>
      </section>

      <section className="section--tight" aria-labelledby="numbers-title">
        <div className="section__head">
          <div>
            <h2 className="section__title" id="numbers-title">
              The numbers, unrounded
            </h2>
            <p className="section__lede">
              Totals are computed from the same rows rendered below. Every figure counts up once and then stays put.
            </p>
          </div>
          <Reveal delay={60}>
            <Pill tone={budget.ok && budget.source === 'requests' ? 'ok' : budget.ok ? 'warn' : 'danger'}>
              {budget.source === 'unavailable'
                ? 'budget identity unverified'
                : budget.ok
                  ? 'budget identity holds'
                  : `${budget.mismatches.length} mismatches`}
            </Pill>
          </Reveal>
        </div>

        <Reveal>
          <div className="bento">
            <div className="stat stat--hero">
              <span className="stat__label">Total request budget</span>
              <span className="stat__value">
                <StatValue value={formatUsdCompact(totalBudget)} />
              </span>
              <span className="stat__note">
                {budget.source === 'requests'
                  ? `Summed across ${formatNumber(budget.verified)} requests, from marketing_requests.csv`
                  : 'Summed from allocated plus unallocated; request budgets were not available in this session'}
              </span>
              <div className="split" style={{ marginTop: 16 }}>
                <SplitBar
                  allocated={budget.totalAllocated}
                  unallocated={budget.totalUnallocated}
                  budget={totalBudget}
                  label="all plans"
                />
              </div>
            </div>

            <Stat
              label="Allocated"
              count={budget.totalAllocated}
              format="usd"
              note={`${formatRatio(budget.totalAllocated, totalBudget)} of the budget committed`}
            />
            <Stat
              label="Unallocated"
              count={budget.totalUnallocated}
              format="usd"
              note="Held back rather than spread thin"
            />
            <Stat
              label="Plans funded"
              count={stats.fundedPlans}
              format="number"
              note={`${formatNumber(stats.heldPlans)} held back of ${formatNumber(stats.plans)}`}
            />
            <Stat
              label="Plans with an A/B test"
              count={stats.plansWithTest}
              format="number"
              note={`${formatNumber(stats.analysedComparisons)} analysed · ${formatNumber(stats.proposedComparisons)} proposed`}
            />
            <Stat
              label="Creative recommendations"
              count={stats.creativeRecs}
              format="number"
              note="Copy edits tied to a measured asset or a source id"
            />
            <Stat
              value={formatPercent(withinShare)}
              label="Placements within secondary limit"
              note={`${formatNumber(stats.placementsWithinLimit)} of ${formatNumber(stats.placementsWithLimitData)} settled placements`}
            />
            <Stat
              label="Metrics still pending"
              count={stats.pendingMetrics}
              format="number"
              note="Shown as pending everywhere, never as zero"
            />
          </div>
        </Reveal>
      </section>

      <section className="section--tight" aria-labelledby="integrity-title">
        <h2 className="section__title" id="integrity-title">
          Budget identity
        </h2>
        <p className="section__lede">
          Allocated plus unallocated must equal the request budget. A failing row is listed here by name, not hidden.
        </p>

        <Reveal>
          <div style={{ marginTop: 24 }} className="stack">
            {budget.source === 'unavailable' ? (
              <div className="notice notice--warn">
                <span className="notice__title">Not verifiable in this session</span>
                <span>
                  Request budgets come from <span className="mono">dataset/marketing_requests.csv</span>. It was not
                  loadable, so allocated plus unallocated cannot be compared against the request budget. Every row is
                  still shown with its own allocated and unallocated totals.
                </span>
              </div>
            ) : budget.ok ? (
              <div className="notice notice--ok">
                <span className="notice__title">Holds for every verified row</span>
                <span className="mono">
                  {formatNumber(budget.verified)} of {formatNumber(plans.length)} rows verified · 0 mismatches
                  {budget.unverified > 0 ? ` · ${formatNumber(budget.unverified)} unverified` : ''}
                </span>
              </div>
            ) : (
              <div className="notice notice--danger">
                <span className="notice__title">
                  {formatNumber(budget.mismatches.length)} row
                  {budget.mismatches.length === 1 ? '' : 's'} do not reconcile
                </span>
                <span>Allocated plus unallocated differs from the request budget on the rows below.</span>
              </div>
            )}

            {budget.mismatches.length > 0 ? (
              <div className="table-wrap">
                <table className="table">
                  <caption>Rows failing the budget identity</caption>
                  <thead>
                    <tr>
                      <th scope="col">Case</th>
                      <th scope="col">Allocated</th>
                      <th scope="col">Unallocated</th>
                      <th scope="col">Request budget</th>
                      <th scope="col">Delta</th>
                    </tr>
                  </thead>
                  <tbody>
                    {budget.mismatches.map((row) => (
                      <tr key={row.caseId}>
                        <td className="mono">
                          <Link to={`/plans/${row.caseId}`}>{row.caseId}</Link>
                        </td>
                        <td className="num">{formatUsdCompact(row.allocated)}</td>
                        <td className="num">{formatUsdCompact(row.unallocated)}</td>
                        <td className="num">{formatUsdCompact(row.budget)}</td>
                        <td className="num" style={{ color: 'var(--danger)' }}>
                          {row.delta > 0 ? '+' : ''}
                          {formatUsdCompact(row.delta)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}

            {warnings.length > 0 ? (
              <div className="notice">
                <span className="notice__title">{plural(warnings.length, 'parse warning', 'parse warnings')}</span>
                <span className="mono" style={{ fontSize: '0.8125rem' }}>
                  {warnings.slice(0, 4).join(' · ')}
                  {warnings.length > 4 ? ` · +${warnings.length - 4} more` : ''}
                </span>
              </div>
            ) : null}
          </div>
        </Reveal>
      </section>

      <section className="section--tight" aria-labelledby="run-title">
        <h2 className="section__title" id="run-title">
          What this run did
        </h2>
        <Reveal>
          <pre className="terminal" style={{ marginTop: 24 }} aria-label="Run summary">
            {[
              ['$ ', `load ${source}`],
              ['✓ ', `parsed ${formatNumber(plans.length)} plans · 8 contract columns`],
              [
                '✓ ',
                budget.source === 'requests'
                  ? `budget identity ${formatNumber(budget.verified)}/${formatNumber(plans.length)} verified · ${formatNumber(budget.mismatches.length)} mismatches`
                  : 'budget identity unverified · request budgets unavailable',
              ],
              [
                '✓ ',
                `secondary limits ${formatNumber(stats.placementsWithinLimit)}/${formatNumber(stats.placementsWithLimitData)} within limit`,
              ],
              ['! ', `${formatNumber(stats.pendingMetrics)} placements still pending a metric`],
              ['→ ', `${formatNumber(stats.fundedPlans)} plans funded · ${formatNumber(stats.heldPlans)} held back`],
            ].map(([mark, line], index) => (
              <span
                className="terminal__line"
                data-animate="true"
                key={line}
                style={{ '--log-delay': `${index * 120}ms` } as React.CSSProperties}
              >
                <span className="terminal__ok">{mark}</span>
                {line}
              </span>
            ))}
          </pre>
        </Reveal>
      </section>

      <section className="section--tight" aria-labelledby="reactions-title">
        <div className="section__head">
          <div>
            <p className="eyebrow">A little levity</p>
            <h2 className="section__title" id="reactions-title">
              Budget desk reactions
            </h2>
            <p className="section__lede">Memes for the moments. The numbers and cited evidence still do the talking.</p>
          </div>
        </div>
        <div className="reaction-grid">
          {reactions.map((reaction, index) => (
            <Reveal key={reaction.image} delay={(index % 4) * 50}>
              <figure className="reaction-card">
                <div className="reaction-card__image">
                  <img src={`/memes/${reaction.image}`} alt={reaction.alt} loading="lazy" />
                </div>
                <figcaption>{reaction.caption}</figcaption>
              </figure>
            </Reveal>
          ))}
        </div>
      </section>

      <section className="section--tight" aria-labelledby="next-title">
        <h2 className="section__title" id="next-title">
          Where to look next
        </h2>
        <div className="bento" style={{ marginTop: 24, gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
          {[
            {
              title: 'Plans',
              body: 'Search 500 decisions by case id, placement or rationale. Filter to what was funded, held back, or tested.',
              to: '/plans',
              cta: 'Open the list',
            },
            {
              title: 'Plan detail',
              body: 'Rationale, the budget split, measured metrics against the protected limit, creative edits and every cited source.',
              to: '/plans/case_37',
              cta: 'See case_37',
            },
            {
              title: 'Method',
              body: 'The eleven-step pipeline, and the rule that keeps the language model away from dollar amounts.',
              to: '/method',
              cta: 'Read the method',
            },
          ].map((card, index) => (
            <Reveal key={card.title} delay={index * 80}>
              <article className="card card--hover next-card">
                <div className="card__body stack stack--tight">
                  <h3 className="card__title">{card.title}</h3>
                  <p className="card__meta">{card.body}</p>
                  <Link className="btn btn--ghost next-card__link" to={card.to}>
                    {card.cta} →
                  </Link>
                </div>
              </article>
            </Reveal>
          ))}
        </div>
      </section>
    </>
  )
}

function StatValue({ value }: { value: string }) {
  return <span aria-label={value}>{value}</span>
}

function plural(count: number, one: string, many: string): string {
  return `${formatNumber(count)} ${count === 1 ? one : many}`
}

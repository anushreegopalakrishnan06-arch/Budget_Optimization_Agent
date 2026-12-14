import { CONFIG } from '../config'
import { OUTPUT_COLUMNS } from '../lib/plans'
import { Accordion, Stepper, type Step } from '../components/Stepper'
import { Reveal } from '../components/Reveal'

const STEPS: Step[] = [
  {
    label: '01',
    title: 'Read the request',
    body: 'One row per case from the request file: budget, objective, success event, protected secondary metric, deadline.',
  },
  {
    label: '02',
    title: 'Read the brief',
    body: 'The campaign brief supplies the goal and the qualifying outcome that the money is chasing.',
  },
  {
    label: '03',
    title: 'Resolve scopes',
    body: 'Eligible markets, audiences and channels are resolved for the campaign before any ad is considered.',
  },
  {
    label: '04',
    title: 'Collect candidates',
    body: 'Client ads are matched to the scopes. Non-eligible placements never reach the funding step.',
  },
  {
    label: '05',
    title: 'Cut off the evidence',
    body: 'Every delivery, outcome and secondary report is filtered to reported_on or delivery_date on or before as_of. Later data is invisible.',
  },
  {
    label: '06',
    title: 'Compute metrics',
    body: 'Cost per outcome, net value and confirmed-outcome counts are recomputed from the cutoff-filtered records, never read from a summary.',
  },
  {
    label: '07',
    title: 'Apply caps',
    body: 'The client budget, the minimum-outcome floor, shared caps and per-ad caps bound every decision.',
  },
  {
    label: '08',
    title: 'Allocate',
    body: 'A greedy waterfall funds placements that clear the floor and the protected limit, then records what is left rather than spreading it.',
  },
  {
    label: '09',
    title: 'Recommend creative',
    body: 'Copy and asset observations become a proposed edit with a quoted reference and a source id.',
  },
  {
    label: '10',
    title: 'Plan the test',
    body: 'Settled comparisons are reported as analysed; unsettled ones become a proposed test priced against the remaining budget.',
  },
  {
    label: '11',
    title: 'Write the row',
    body: 'One allocation record per case with all five JSON columns, the budget identity intact.',
  },
  {
    label: '12',
    title: 'Evaluate',
    body: 'A verdict per scored case covers evidence, reasoning, decision checks, schema, caps and the cutoff guarantee.',
  },
]

export function Method() {
  return (
    <>
      <section className="hero" style={{ paddingBottom: 0 }}>
        <span className="hero__grid" aria-hidden="true" />
        <div className="hero__inner">
          <Reveal>
            <p className="eyebrow">Method</p>
            <h1 className="hero__title" style={{ fontSize: 'clamp(2.4rem, 5.4vw, 4.2rem)' }}>
              Money moves, <em>receipts stay</em>.
            </h1>
            <p className="hero__lede">
              Twelve steps from a request to a funded plan. Each one is checkable against the row it produced.
            </p>
          </Reveal>
        </div>
      </section>

      <section className="section--tight" aria-labelledby="pipeline-title">
        <h2 className="section__title" id="pipeline-title">
          The pipeline
        </h2>
        <p className="section__lede" style={{ marginBottom: 32 }}>
          Ordered, not parallel: a later step can only narrow what an earlier one produced.
        </p>
        <Stepper steps={STEPS} />
      </section>

      <section className="section--tight" aria-labelledby="rule-title">
        <Reveal>
          <div className="notice notice--ok">
            <span className="notice__title" id="rule-title">
              The language model never sets dollar amounts
            </span>
            <span>
              Reasoning may interpret the brief, read a creative asset and explain a decision in words. Every
              <span className="mono"> allocation_usd</span>, cap, limit and identity is computed by the deterministic
              engine. Protected columns are compared before and after any model call, and the run aborts if a single
              value changes.
            </span>
          </div>
        </Reveal>
      </section>

      <section className="section--tight" aria-labelledby="contract-title">
        <h2 className="section__title" id="contract-title">
          What this UI reads
        </h2>
        <p className="section__lede" style={{ marginBottom: 24 }}>
          {CONFIG.brand.name} parses <span className="mono">output.csv</span> with an RFC 4180 reader, because the JSON
          columns contain quotes and commas. Budgets come from <span className="mono">dataset/marketing_requests.csv</span>.
        </p>

        <div className="table-wrap">
          <table className="table table--contract">
            <caption>output.csv contract</caption>
            <colgroup>
              <col style={{ width: '42%' }} />
              <col />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">Column</th>
                <th scope="col">Used for</th>
              </tr>
            </thead>
            <tbody>
              {[
                ['case_id', 'Identity and routing'],
                ['allocations_json', 'Placement table and allocated total'],
                ['unallocated_budget_usd', 'Budget split and identity check'],
                ['decision_metrics_json', 'Metric tiles and secondary limit status'],
                ['creative_recommendations_json', 'Creative cards'],
                ['comparisons_json', 'Analysed and proposed A/B cards'],
                ['evidence_refs_json', 'Evidence list grouped by source prefix'],
                ['rationale', 'Plan list preview and detail rationale'],
              ].map(([column, use]) => (
                <tr key={column}>
                  <td className="mono">{column}</td>
                  <td className="muted">{use}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <p className="muted" style={{ marginTop: 12, fontSize: '0.8125rem' }}>
          {OUTPUT_COLUMNS.length} contract columns. Unknown keys inside any JSON payload are rendered generically rather
          than dropped.
        </p>
      </section>

      <section className="section--tight" aria-labelledby="faq-title">
        <h2 className="section__title" id="faq-title">
          Questions worth asking
        </h2>
        <div style={{ marginTop: 24 }}>
          <Accordion title="What does the cutoff actually do?" defaultOpen>
            <p>
              Every historical claim is filtered to records reported on or before the case&apos;s <span className="mono">as_of</span>{' '}
              date. Data that arrived later is not visible to the decision, so a plan cannot be credited with knowledge it
              did not have.
            </p>
          </Accordion>
          <Accordion title="Why is money left unallocated?">
            <p>
              A placement only receives budget when the cutoff-filtered evidence clears both the primary floor and the
              protected secondary limit. If nothing clears, the row keeps its budget unallocated instead of inventing a
              recipient.
            </p>
          </Accordion>
          <Accordion title="What is the difference between pending and zero?">
            <p>
              A missing or null value is <span className="mono">pending</span>: the data was not settled by the cutoff. A
              measured zero is a real result and reads as <span className="mono">0</span>. The two are never merged.
            </p>
          </Accordion>
          <Accordion title="How is the budget identity checked?">
            <p>
              For every row with a request budget, allocated plus unallocated must equal that budget within half a cent.
              Failing rows are listed by case id on the overview, and again on their own detail page.
            </p>
          </Accordion>
          <Accordion title="Where does this page get its data?">
            <p>
              From <span className="mono">output.csv</span> at the repository root, served read-only. Nothing is written
              back, no API key is used, and you can replace the dataset at runtime with the file picker in the header area
              of the plan list.
            </p>
          </Accordion>
        </div>
      </section>
    </>
  )
}

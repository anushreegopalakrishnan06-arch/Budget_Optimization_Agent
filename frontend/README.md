# Ledgerline — campaign budget dashboard

A read-only React + TypeScript view of the scored campaign budget run. It reads
`output.csv` from the repository root (and the request budgets from
`dataset/marketing_requests.csv`) and renders the campaign dashboard plus a live
market-cap source page:

| Route            | Page                                                                  |
| ---------------- | --------------------------------------------------------------------- |
| `/`              | Overview — totals, funded count, tests, creative recs, secondary share |
| `/plans`         | All rows by default: search, filters, keyboard navigation, page-size control |
| `/plans/:caseId` | Plan detail — rationale, split, metrics, placements, creative, tests, evidence |
| `/method`        | Pipeline, the "no model-set dollars" rule, and the CSV contract        |
| `/market-cap`    | CompaniesMarketCap's live company ranking in INR                        |

The dashboard never writes anything. There is no API key, no SQLite handle, and
no code path that touches `output.csv` for writing.

## Run it

```bash
cd frontend
npm install
npm run dev          # http://localhost:5173
```

The dev server serves the repository's `output.csv` at `/data/output.csv` and
provides a read-only JSON endpoint at `/api/plans.json`. The API is generated
from the same CSV and includes the plan count, source path, parsed plans, and
warnings. Re-running the agent and refreshing shows the new data. `npm run
build` emits the API and CSV into `dist/`, which makes `npm run preview` work
without the repository around it. The Plans page links directly to the JSON API
and downloadable CSV. The Market Cap page embeds the source's INR ranking
directly; its quotes may be delayed by minutes to hours, and the dashboard does
not store or recalculate those values.

```bash
npm test            # data-layer tests (CSV, money, budget, filters)
npm run typecheck   # tsc --noEmit
npm run build       # production bundle
npm run preview     # serve dist/
```

The loader uses the JSON API first, then falls back to `/data/output.csv`,
`../output.csv`, and `output.csv`. If none resolve, the app reports the error
and the plan list stays empty rather than inventing rows. The Plans page shows
all loaded rows by default; its Rows selector can limit the view to 25, 50, or
100 at a time.

## Data to screen

Every screen element is traceable to a column in `output.csv`:

| Screen                                              | Source                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------- |
| Total request budget, allocated/unallocated split    | `allocations_json[].allocation_usd` summed + `unallocated_budget_usd`, reconciled against `budget_usd` in `dataset/marketing_requests.csv` |
| Budget identity notice and mismatch table            | `allocated + unallocated == budget_usd` per `case_id`                      |
| Plans funded / held back                             | `allocations_json` non-empty / empty                                       |
| Plans with an A/B test                               | `comparisons_json` non-empty                                               |
| Analysed vs proposed comparisons                     | `comparisons_json[].status` (`analyzed` / `proposed`)                      |
| Creative recommendations                             | `creative_recommendations_json[]`, unknown keys rendered generically        |
| Placements within secondary limit                    | `decision_metrics_json[].secondary.meets_limit`                            |
| Metrics still pending                                | `decision_metrics_json[].primary.status` / `.secondary.status == "pending"` |
| Plan list rows, search, filters                      | `case_id`, `rationale`, `allocations_json`, `decision_metrics_json`, `comparisons_json` |
| Plan detail rationale                                | `rationale` (rendered as text, never as markup)                            |
| Plan detail placements table                         | `allocations_json` joined to `decision_metrics_json` on ad variant + scope |
| Plan detail evidence groups                          | `evidence_refs_json[]`, grouped by the prefix of `source_id`               |
| Objective, success event, cutoff, secondary limit    | `dataset/marketing_requests.csv` (`objective`, `success_event`, `as_of`, `secondary_metric`, `secondary_limit_pct`) |

Parsing rules that matter:

- **CSV** — the reader is a small RFC 4180 parser (`src/lib/csv.ts`). The JSON
  columns contain quotes, commas and newlines, so splitting on commas would
  corrupt them. A truncated quoted field raises instead of silently dropping
  data.
- **Null vs zero** — a `null`/missing value renders as `pending`; a measured
  `0` renders as `0` (or `$0.00`, `0%`) with its own styling. The two are never
  merged.
- **Percent units** — values arrive already in percent units (`3.61` means
  `3.61%`), so nothing multiplies by 100 again.
- **USD** — all money goes through `Intl.NumberFormat` with `currency: 'USD'`.
- **Budget identity** — computed for every row with a request budget. When the
  request file is missing (a CSV dropped through the file picker, for example),
  the UI says "unverified" instead of claiming a pass. Failing rows are listed
  by case id with their delta, both on the overview and on the row's own page.

## Design decisions

**Accent — `#ddf247`** (acid lime). One bright colour, reserved for the primary
button, one highlighted word in a headline, the "within limit" status, the
selected-row marker and the drawn part of the pipeline. It is never used for
body copy or for a large surface: those stay on `#171717` / `#1f1f1f` /
`#262626` with `rgba(255,255,255,0.08)` hairlines. Status also carries text
(`funded`, `held`, `within limit`, `over limit`, `pending`), so colour is never
the only signal. Warning amber is `#f0b429`, failure red is `#ff6b62`.

**Type** — Inter Variable for everything structural (display weight 700,
tracking `-0.02em`, line-height 1.0–1.06; body 16px/1.6) and JetBrains Mono for
identifiers, USD figures, percentages and source ids. Both are self-hosted via
`@fontsource-variable`, so there is no third-party font request at runtime.

**Layout** — 16px card radii, pill controls, 1px borders, bento stat grid,
section rhythm of 64–112px (96–128px on wide screens, 64px on mobile).
Breakpoints at 1280 / 1024 / 768 / 390. Tables scroll inside their own bordered
wrapper, so the page itself never scrolls horizontally.

**Motion** — headlines fade up 16px over 600ms with an 80ms stagger, cards lift
2px over 180ms, counters run 600ms ease-out and always land on the exact data
value, accordions open over 200ms, the header solidifies after 24px of scroll,
and the ticker pauses on hover or focus. Under `prefers-reduced-motion: reduce`
every loop is stopped, transforms are removed, reveals are shown immediately and
counters jump straight to their final value.

**Accessibility** — skip link, one `<h1>` per page, visible focus rings,
`aria-hidden` on decorative marks/blobs/dots, `role="status"` on the result
count, a captioned table for placements, text alternates for every bar, and
arrow keys / Home / End / Enter on the plan list.

## Structure

```
frontend/
  index.html
  vite.config.ts          read-only API/CSV middleware + build-time emit
  public/favicon.svg
  src/
    config.ts             brand copy, data paths, page size, debounce
    lib/
      csv.ts              RFC 4180 parser
      plans.ts            CSV and API response parsing
      money.ts            Intl USD, percent-in-percent-units, pending vs 0
      budget.ts           allocated + unallocated == budget identity
      filters.ts          tabs, search index, aggregate stats
      data.tsx            fetch + file-input loader context
      hooks.ts            reveal, scroll, debounce, reduced motion
      types.ts            domain types (unknown keys preserved)
    components/           AppShell, Ticker, Stat, SplitBar, Card, Pill, MetricTile,
                          PlacementTable, CreativeCard, ComparisonCard, EvidenceList,
                          Stepper, Accordion, Reveal, CountUp
    pages/                Overview, Plans, PlanDetail, Method, MarketCap
    styles/               tokens.css, global.css
  screenshots/            1440px and 390px captures
```

## Tests

`npm test` covers the parts that can silently corrupt a decision:

- CSV quoting, escaped `""`, embedded newlines, CRLF, BOM, empty fields, and
  truncation.
- `pending` vs measured `0`, and percent values not being scaled twice.
- The budget identity passing, failing on the exact expected case, and reporting
  "unverified" when request budgets are absent.
- `case_37`'s two placements with `$30` held reconciling to its `$130` budget.
- Tab filters, case-insensitive search across ids/rationale/placement ids, and
  the aggregate counters.

Malformed JSON in any payload column produces a visible warning and keeps the
row on screen rather than blanking the page.

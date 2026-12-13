# Budget Optimization Agent

An evidence-grounded hybrid AI agent that recommends which marketing ads to
fund, where to run them, and how to allocate each campaign's remaining budget.

The project was built for the HackerRank Orchestrate challenge
**“Are the Campaigns Working?”**. It turns historical campaign evidence,
client objectives, secondary-metric limits, eligibility rules, spending caps,
creative information, and A/B comparisons into auditable budget plans.

## What problem it solves

Marketing teams often have a fixed amount of budget left, several possible ads
and placements, incomplete evidence, and a metric that must not be violated.
The agent answers:

- Which ad variants should receive budget?
- Which eligible scope, market, audience, or channel should be used?
- How much should be allocated to each line?
- How much should remain unallocated when evidence is insufficient?
- What primary and secondary metrics support the decision?
- What creative change or experiment should be considered next?

The implementation produces one structured record per scored request in
`output.csv`.

## Design

This is a **hybrid agent**:

### Deterministic decision engine

The code owns all financial and constraint-sensitive decisions:

- Reads requests, campaign briefs, ads, scopes, deliveries, outcomes,
  secondary reports, limits, A/B tests, and video-segment metrics.
- Applies the request's `as_of` cutoff.
- Filters ineligible scopes and unsupported placements.
- Recomputes primary and secondary metrics from source evidence.
- Applies scope caps, ad caps, shared limits, eligibility, and budget limits.
- Ranks feasible candidates according to `cost_per_outcome`, `net_value`, or
  `max_confirmed_outcomes`.
- Leaves unsupported spending unallocated.
- Reconciles every allocation and residual amount to the request budget.
- Handles special request shapes: `STANDARD`, `BLOCK`, `RESERVATION`, `AUDIT`,
  `WORST`, and `OPTIONS`.

The language model never chooses dollar amounts. This makes the financial
output reproducible and auditable.

### LLM narrative layer

The model is `opencode/big-pickle`, invoked through the local OpenCode CLI.
It is used for campaign-level prose:

- Decision principles
- Creative recommendations
- A/B comparison summaries
- Rationale wording

The model is text-only and is never claimed to have visually inspected image
or video pixels. Creative evidence is limited to copy, CTA, media paths, and
available video-segment metrics.

Model responses are cached by payload hash in `code/llm_responses/`. Responses
are checked for valid JSON, known campaign/ad/comparison IDs, and evidence-
grounded numbers. Invalid or unavailable responses fall back to deterministic
prose.

## Repository layout

```text
.
├── README.md
├── output.csv
└── code/
    ├── main.js                 # Output-generation CLI
    ├── evaluate.js             # Independent evaluator
    ├── package.json            # Node project metadata
    ├── lib/
    │   ├── allocate.js         # Budget allocation and special families
    │   ├── build.js            # Eight-column output assembly
    │   ├── comparisons.js      # Completed and proposed A/B tests
    │   ├── creative.js         # Evidence-grounded creative guidance
    │   ├── csv.js              # CSV parser/writer
    │   ├── data.js             # Dataset loading and indexes
    │   ├── evidence.js         # Evidence references
    │   ├── llm.js              # OpenCode CLI, cache, validation, fallback
    │   ├── metrics.js          # Metric reconstruction and cutoff logic
    │   ├── questions.js        # Request/family interpretation
    │   └── rationale.js        # Decision explanations
    ├── prompts/
    │   └── campaign_creative.md
    ├── llm_responses/          # Recorded validated campaign responses
    ├── evaluation/
    │   ├── evaluation.md       # One verdict per scored case
    │   ├── usage_report.md     # Calls, tokens, cost, and averages
    │   └── run_manifest.json
    └── tools/
        ├── selftest.js         # Sample parity and reconciliation checks
        └── diagnose.js         # Dataset diagnostics
```

The challenge's supplied `dataset/` directory is intentionally not included
in this public project repository. Provide it separately with `--dataset`.

## Requirements

- Node.js 22.5 or newer; Node 26 was used during development.
- Built-in `node:sqlite` support.
- No npm packages are required.
- For fresh model calls, an authenticated OpenCode CLI installation is needed.
- For replay, evaluation, and offline generation, no API key is required.

## Run the agent

Place the challenge dataset beside `code/`, or pass its path explicitly:

```bash
node code/main.js --dataset ./dataset --output ./output.csv
```

The default mode replays the recorded campaign responses and does not call the
model:

```bash
node code/main.js --dataset ./dataset
```

To make fresh model calls:

```bash
node code/main.js --dataset ./dataset --refresh-llm
```

To avoid all model calls and use deterministic narrative fallback text:

```bash
node code/main.js --dataset ./dataset --offline
```

Useful options:

```text
--dataset DIR       Dataset directory
--output FILE       Output CSV path
--refresh-llm       Refresh every campaign response
--llm               Call the model only on cache misses
--offline           Never call the provider
--limit N            Build a limited diagnostic run
--cases id1,id2     Build selected cases
--model PROVIDER    Override the provider/model identifier
```

## Run the checks

From the repository root:

```bash
node code/tools/selftest.js --dataset ./dataset
node code/evaluate.js --dataset ./dataset --output ./output.csv
```

The evaluator independently checks:

- Required schema and scored-case coverage
- Budget reconciliation
- Eligible campaign ads and scopes
- Scope and ad caps
- Primary and secondary metric arithmetic
- `as_of` cutoff handling
- Pending versus confirmed values
- Creative references
- Completed comparison validity
- Proposed test details
- Evidence resolution
- Rationale consistency

The recorded run produced:

- 500 scored rows
- 37/37 official sample allocation matches
- 500/500 evaluator verdicts passing
- 130 proposed comparisons
- 96 completed comparisons
- 312 creative recommendations
- 30 successful campaign-level model calls

## Output contract

`output.csv` has exactly these columns:

```text
case_id,allocations_json,unallocated_budget_usd,decision_metrics_json,creative_recommendations_json,comparisons_json,evidence_refs_json,rationale
```

Each JSON field is compact and stored on one CSV line. Pending metric values
are represented by JSON `null`; measured zero is represented by `0`.
Allocations plus unallocated budget reconcile to each request's budget.

## Reproducibility

The supplied `code/llm_responses/` directory contains the validated responses
used for the recorded output. Running without `--refresh-llm` replays those
responses and reproduces the narrative output. The allocation, metric,
evidence, and comparison arithmetic is deterministic and table-derived.

Deleting the response cache can change prose if fresh model calls are made,
but it cannot change the deterministic budget logic. `--offline` produces
deterministic fallback prose without a provider call.

## Security and data policy

- Never commit API keys, credentials, `.env` files, cookies, or private keys.
- The supplied challenge dataset and media files are not part of this public
  repository.
- Generated ZIP submission packages, agent traces, caches, and local logs are
  ignored by Git.
- Provider authentication is handled by the local OpenCode installation.

## Limitations

- The configured model cannot inspect image or video pixels.
- Request-family detection is rule-assisted and conservative; unusual wording
  may fall back to `STANDARD`.
- A loose prose grounding check does not prove every number is attached to the
  correct semantic tuple; the financial plan remains deterministic and the
  evaluator independently checks structured outputs.
- The challenge has no published answer for every scored case, so correctness
  is supported by sample parity, source-table recomputation, and independent
  validation rather than a hidden-answer guarantee.

## License

This repository contains challenge-specific solution code. Add a license
appropriate for your intended distribution before publishing it as a reusable
library.

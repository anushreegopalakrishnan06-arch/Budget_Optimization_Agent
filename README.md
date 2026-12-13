<<<<<<< HEAD
# HackerRank Orchestrate - December 2026

## Are the Campaigns Working?

Build an agent that tells a marketing agency where to spend its clients’ remaining campaign budgets.

Across 30 client campaigns, decide which ads to fund, where to run them, and how much to spend. Use each client’s goal, the metric they need to protect, and the evidence available at the decision date.

Inspect the copy, image, or video when it could change your recommendation. Use completed A/B comparisons to explain what the evidence supports, or propose a future test when the client needs more evidence.

Read [`problem_statement.md`](./problem_statement.md) for the complete challenge contract.

---

## Quick Start

Clone the repository and open it at the root.

```bash
git clone https://github.com/interviewstreet/hackerrank-orchestrate-december26.git
cd hackerrank-orchestrate-december26
```

Start your AI coding tool from the repository root. Follow the per-turn logging format in [`AGENTS.md`](./AGENTS.md).

Build your agent and evaluator in `code/`. Use the Python starter files or another language, and document your setup and run commands in your solution README.

- Read the supplied files in `dataset/` and use the sample requests and worked plans to check your implementation.
- Generate one campaign plan for each request in `dataset/marketing_requests.csv`. Write the generated file to `output.csv` in the repository root.
- Run your evaluator on the agent traces for the scored requests and include the results in `code.zip`.

After implementing the Python starter, run it with the command below.

```bash
python3 code/main.py
```

The blank template at [`dataset/output.csv`](./dataset/output.csv) shows the required header. Submit the `output.csv` generated at the repository root.

---

## Dataset

The supplied performance figures are synthetic. Each request is a separate client decision from the campaign archive. Use `case_id` to find the evidence for that request and `campaign_id` to find the shared brief.

| File or folder | Contents |
| --- | --- |
| [`marketing_requests.csv`](./dataset/marketing_requests.csv) | 500 scored requests with decision dates, budgets, and metric rules |
| [`sample_marketing_requests.csv`](./dataset/sample_marketing_requests.csv) | 37 sample requests |
| [`sample_output.csv`](./dataset/sample_output.csv) | 37 worked plans matched to the sample requests by `case_id` |
| [`campaign_briefs/`](./dataset/campaign_briefs/) | Goals, target audiences, success criteria, budgets, and deadlines for 30 campaigns |
| [`ads.sqlite`](./dataset/ads.sqlite) | Client and competitor ad copy, call-to-action labels, and media paths |
| [`media/`](./dataset/media/) | Creative assets referenced in the ad catalog |
| [`case_scopes.sqlite`](./dataset/case_scopes.sqlite) | Markets, audiences, placements, eligibility, and scope caps |
| [`delivery_report.sqlite`](./dataset/delivery_report.sqlite) | Ads that ran, delivery dates, impressions, engagement, and spend |
| [`outcome_reports.sqlite`](./dataset/outcome_reports.sqlite) | Funnel counts and qualifying outcomes by reporting date |
| [`secondary_reports.sqlite`](./dataset/secondary_reports.sqlite) | Secondary metric counts, denominators, and observation windows |
| [`ad_limits.sqlite`](./dataset/ad_limits.sqlite) | Ad-specific spending and fulfillment limits |
| [`ab_tests.sqlite`](./dataset/ab_tests.sqlite) | Completed A/B comparisons and the deliveries assigned to each arm |
| [`video_segment_metrics.sqlite`](./dataset/video_segment_metrics.sqlite) | Playback and CTA engagement by timestamp range for selected videos |
| [`output.csv`](./dataset/output.csv) | Blank submission template |

See the [problem statement](problem_statement.md#input) for how to use the request fields and reporting cutoff.

---

## Output

Write `output.csv` with these columns in this exact order.
=======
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
>>>>>>> origin/main

```text
case_id,allocations_json,unallocated_budget_usd,decision_metrics_json,creative_recommendations_json,comparisons_json,evidence_refs_json,rationale
```

<<<<<<< HEAD
Include exactly 500 data rows, one per scored `case_id`. Each plan gives the recommended ad variants, scopes, and amounts, plus the unallocated budget, supporting metrics and citations, and a brief rationale. Include a creative recommendation or A/B comparison where the request calls for one.

Each `_json` column holds a JSON array of objects. Use `[]` for an empty array, `null` for a pending or undefined value, and `0` for a measured zero. Use the [JSON field guide](./dataset/output_json.md) as references.

---

## Evaluation

Scoring considers whether each plan uses eligible ads and placements, reconciles to the request budget, and supports the client’s objective and secondary limit. It also considers whether the metrics, creative recommendations, comparison findings or test proposals, citations, and rationale follow from the evidence available by `as_of`.

Build and run an evaluator on your agent’s full scored run. Check how the agent retrieved evidence, reasoned about the available results, and reached its final decision. Include the following files in `code.zip`.

```text
evaluation/evaluation.md
evaluation/usage_report.md
```
---

## Chat Transcript

Keep an append-only `log.txt` beside `AGENTS.md`. Each turn should include `User Prompt`, `Agent Response Summary`, `Actions`, and `Context`. Mark any summaries, omissions, and redactions. Follow the [development transcript format](./AGENTS.md#development-transcript).

Export the coding-agent sessions you used to build the solution into `agent-trace.zip`. Put it alongside `log.txt` at the root of `chat_transcript.zip`. Follow the [trace export instructions](./agent_trace_instructions.md).

```text
chat_transcript.zip
├── log.txt
└── agent-trace.zip
```

---

## Packaging and Submission

| Item | Description |
| --- | --- |
| `code.zip` | Runnable agent, evaluator, and tools, plus prompts, dependencies, configuration templates, a solution README, scored agent traces, and both evaluation reports |
| `output.csv` | Generated campaign plans for the 500 scored requests |
| `chat_transcript.zip` | Development log and exported coding-agent session traces |

Include setup instructions and commands to reproduce `output.csv` and the evaluator results in your solution README. Explain how your agent uses comparisons, how your evaluator reviews decisions, and any nondeterminism that affects reproducibility.

From the repository root, archive the contents of `code/` so the reports land at `evaluation/evaluation.md` and `evaluation/usage_report.md` inside the ZIP. Follow the [Code ZIP instructions](SUBMISSION.md#code-zip) to exclude local files, and move any earlier `code.zip` aside before packaging.

**macOS and Linux**

```bash
(cd code && zip -r ../code.zip . -x '__pycache__/*' '*/__pycache__/*' '.venv/*' '*/.venv/*' 'node_modules/*' '*/node_modules/*')
```

**Windows PowerShell**

```powershell
Compress-Archive -Path .\code\* -DestinationPath .\code.zip
```

### Submit with Orchestrate MCP

1. Open the [December challenge](https://www.hackerrank.com/contests/hackerrank-orchestrate-december26/challenges/are-the-campaigns-working), click **Setup MCP**, and follow the instructions for your coding assistant. If prompted, sign in with the HackerRank account you registered with and authorize the connection.
2. Open this repository in your assistant. When your solution is ready, ask **“Help me prepare my December Orchestrate submission.”** Your assistant can check the live requirements and help prepare `code.zip`, `output.csv`, and `chat_transcript.zip` using [SUBMISSION.md](SUBMISSION.md).
3. Review the files, then ask **“Upload my prepared files and ask me before final submission.”** Check the file list and any warnings before confirming. After final submission, complete the AI interview before its deadline.

You can also upload directly on the challenge page. See [Step 3 · Submit your work](https://help.hackerrank.com/articles/3728112689-hackerrank-orchestrate?lang=en#step-3-submit-your-work) for both options.
=======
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
>>>>>>> origin/main

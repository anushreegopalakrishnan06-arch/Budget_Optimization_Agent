# Campaign plan agent · HackerRank Orchestrate, December 2026

Reads the scored client requests, reconstructs the evidence that was visible at each
case's `as_of` cutoff, funds the placements that evidence supports, and writes one
allocation record per request to `output.csv`.

## Reproduce the submission

Drop these files into the `code/` folder of the challenge checkout, then from the
repository root:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r code/requirements.txt
.venv/bin/python code/main.py                # writes output.csv and evaluation/run_stats.json
.venv/bin/python code/evaluation/main.py     # writes evaluation/evaluation.md and evaluation/usage_report.md
```

If you would rather run the folder directly, both entry points work from inside it:

```bash
cd code
../.venv/bin/python main.py
../.venv/bin/python evaluation/main.py
```

Either way the agent finds the checkout by walking up until it sees
`dataset/marketing_requests.csv`, so it reads `dataset/` (requests, briefs, media, and the
eight SQLite files) and writes `output.csv` at the repository root.

Useful flags: `--output`, `--requests`, `--dataset-dir`, `--limit`, and
`--llm auto|off`. The graded run is `.venv/bin/python code/main.py` with no flags.

## Pipeline

| Module | Responsibility |
| --- | --- |
| `database.py` | Read-only SQLite layer (`mode=ro`, `PRAGMA query_only`), batched cutoff queries, brief index, process-level ad cache |
| `analytics.py` | Evidence assembly, funnel arithmetic, confirmed/pending/unavailable status, secondary rates, cap and limit maths |
| `decision_engine.py` | Eligibility gating, ranking by objective, shared scope caps, per-ad caps, greedy waterfall, reservation and single-block modes |
| `creative_analyzer.py` | Creative triggers, copy and video-segment recommendations, measured asset attachment |
| `media.py` | Actual image and video file measurement: dimensions, orientation, brightness, saturation, edge density, duration, frame rate, bitrate |
| `comparisons.py` | Completed A/B analysis per arm, unsettled-arm handling, proposed tests with cost, budget room, and decision rule |
| `agent.py` | Per-case orchestration, rationale, evidence references, trace record |
| `schemas.py` | Pydantic models for the five JSON columns and the plan row, including the budget identity |
| `writer.py` | Header handling, compact JSON, contract validation, ties schema to output |
| `evaluator.py` | Independent schema, evidence, reasoning, and decision checks |
| `ai.py` | Model reasoning layer: brief reading, creative vision, evidence explanation, creative edit; all replies validated against the case record |
| `llm.py` | Multi-provider adapter (Gemini via `google-genai`, OpenAI, Anthropic) with metering, retries, and fallback |
| `paths.py` | Checkout discovery from either archive layout |
| `main.py` | Entry point: requests → plans → CSV → traces → run statistics |
| `evaluation/main.py` | Runs the evaluator, replays the 37 worked samples, proves AI cannot move a number, writes both reports |

## What the agent does, per case

1. **Loads the requests.** `Database` opens every SQLite file read-only and indexes the
   markdown briefs by the campaign ID they publish.
2. **Builds cutoff-limited evidence** (`analytics.build_evidence`). Scopes come from
   `case_scopes`; deliveries from `delivery_report` where `delivery_date <= as_of`; the
   latest `outcome_reports` row per delivery where `reported_on <= as_of`; the same for
   `secondary_reports`; the latest `ad_limits` row where both `effective_on` and
   `reported_on` are at or before the cutoff. A later report can never improve today's
   plan.
3. **Funds placements** (`decision_engine.build_plan`). Only the client's own ads
   (`ad_source = 'campaign'`, matching `campaign_id`) in eligible scopes can be funded.
   A placement must be unblocked, have a settled primary count, clear any confirmed-outcome
   floor in the question, and satisfy the confirmed secondary value against the client's
   operator and limit (`<=` and `>=` both supported). Pending never passes.
4. **Respects the caps.** Spend is a greedy waterfall over
   `min(remaining budget, scope cap, per-ad cap)`. A scope cap is shared by every ad in
   that scope; a per-ad cap applies per (scope, ad). Money that no placement can absorb is
   reported as `unallocated_budget_usd`, never silently dropped.
5. **Describes what it saw** (`agent.plan_case`). `decision_metrics_json` carries one
   object per visible (ad, scope) placement, including peer ads that are reported but
   never funded. Pending primary results stay `null` with `"status": "pending"`;
   a measured zero stays numeric `0`.
6. **Inspects the creative** (`media.py`, `creative_analyzer.py`). The shipped file is
   measured from its bytes: pixel dimensions and orientation, mean brightness, saturation,
   and edge density for stills; duration, coded size, frame rate, and bitrate for videos.
   The measurements travel as a structured `asset` field next to the recommendation, so a
   reader can separate what was measured from what was written. No subject, product, or
   brand claim is made about an image the agent cannot see.
7. **Writes the row** (`writer.write_output`) with the exact header from
   `dataset/output.csv`, compact single-line JSON, UTF-8, and LF endings, then validates
   structure, schema, and budget arithmetic before the run is reported as complete.

## Comparisons

`comparisons.py` recomputes each arm of a completed A/B from that arm's own deliveries:
spend, confirmed outcomes, cost per outcome, and the secondary metric against the client's
limit. An arm whose outcome report has not settled by the cutoff is described as unsettled
rather than given a number, and the finding names the cheaper settled arm and whether its
secondary metric clears the limit, because a cheaper arm that misses the limit is not
bookable. Proposed tests are emitted only when the request asks for one, and always state
the arms, the varied element, what is held fixed, and the decision rule. Cost fields follow
the worked samples: `estimated_cost_usd` is both arms plus any one-time fee,
`available_for_test_usd` is the budget left after the booking, and `fits_budget` says
whether the test fits.

## Output schema and validation

`schemas.py` states the contract in `dataset/output_json.md` as Pydantic models:

- every `_json` cell is an array; `allocations_json`, `decision_metrics_json`,
  `creative_recommendations_json`, `comparisons_json`, `evidence_refs_json` each have a
  typed element model;
- metric `status` is one of `confirmed`, `pending`, `unavailable`, `partial_window`,
  `projected`; a `pending` or `unavailable` metric cannot carry an actionable value, and
  `meets_limit` must be `null` unless the value is confirmed;
- an analyzed comparison needs an ID and a finding; a proposed test needs at least two
  arms, the varied and held-fixed lists, and a decision rule;
- allocations are non-negative and finite, and `sum(allocations) + unallocated = budget_usd`.

Extra keys are allowed because the published worked samples use them (`reason`,
`source_id`), but every required key is checked. A schema break fails the run instead of
being written.

## Evaluation

`python3 code/evaluation/main.py` re-reads the dataset and scores every row of
`output.csv` on the three questions from the brief, plus the schema:

- **Evidence** – every cited report, approval, segment, and scope exists and was published
  on or before that case's `as_of`; a cited media file must exist and its measured
  dimensions or duration must match what the row claims.
- **Reasoning** – decision metrics are recomputed from the latest visible snapshots:
  primary and secondary status, values, `qualifying_outcomes`, and `meets_limit` must
  match. Comparisons and creative entries must carry their required fields.
- **Decision** – funded placements must be client ads in eligible scopes, settled, inside
  the secondary limit, unblocked, and within both caps, and
  `sum(allocations) + unallocated = budget_usd`.

It also replays the 37 worked samples in `dataset/sample_*` and compares allocations,
unallocated amounts, and 270 metric objects against the published plans.

Reported run: **500/500 cases pass**, sample parity **37/37 allocation sets** and
**270/270 metric objects**.

## Model use, cost, and reproducibility

The agent works with or without a model:

- **Deterministic path** (`--llm off`) reproduces the CSV byte for byte. This is the
  baseline referenced by the tests.
- **AI path** uses Google Gemini by default, through Google's official `google-genai` SDK,
  and keeps OpenAI and Anthropic as fallbacks. All three are configured only by
  environment variables; no credential is stored in the repository.

```bash
.venv/bin/python -m pip install -r code/requirements.txt

# 1. put the credential in .env (gitignored) or export it - never commit it
cat > .env <<'EOF'
GEMINI_API_KEY=...                       # AI Studio / Google Cloud API key
GEMINI_MODEL=gemini-3.5-flash-lite
GEMINI_FALLBACK_MODELS=gemini-3.8-flash,gemini-3.1-flash-lite
LLM_RPM=12                               # conservative request pacing
EOF

.venv/bin/python code/main.py --check-llm          # resolve configured models
.venv/bin/python code/main.py --check-llm --probe  # one text and one supplied-image request
.venv/bin/python code/tests/selfcheck.py           # offline checks; no provider calls
.venv/bin/python code/main.py --llm off --limit 5 --output /tmp/baseline.csv --trace /tmp/baseline/evaluation/traces/trace.jsonl
.venv/bin/python code/main.py --limit 5 --ai-workers 1 --output /tmp/ai.csv --trace /tmp/ai/evaluation/traces/trace.jsonl
.venv/bin/python code/tests/verify_output.py /tmp/baseline.csv --limit 5 --trace /tmp/baseline/evaluation/traces/trace.jsonl
.venv/bin/python code/tests/verify_output.py /tmp/ai.csv --limit 5 --trace /tmp/ai/evaluation/traces/trace.jsonl
.venv/bin/python code/tests/compare_outputs.py /tmp/baseline.csv /tmp/ai.csv
.venv/bin/python code/main.py                      # full run only after staged checks
.venv/bin/python code/evaluation/main.py           # evaluation.md + usage_report.md
```

`LLMClient.from_env()` reads the real environment first and then `./.env` and
`code/.env`, so `.venv/bin/python code/main.py` works without exporting anything. The shell always
wins over the file. A missing credential is not an error: the run prints exactly which
variables and files were checked and produces the deterministic plan instead.

**A model name is not trusted because a variable says so.** `LLMClient.check_models()`
resolves every configured Gemini model against the live catalogue before any scoring call
(`models.get`), drops the ones that do not exist or do not advertise `generateContent`, and
promotes the next one. `--check-llm --probe` verifies both a text-only request and a request
carrying an actual supplied still; a catalogue entry alone is not treated as proof that
image input works. Missing SDKs and unusable models are reported explicitly without
printing credentials. This is not theoretical: Gemini's own `ListModels` advertises
`gemini-flash-latest` while `generateContent` returns 404 for it on the SDK's API version.
A run with `GEMINI_MODEL=gemini-flash-latest` prints the rejection and continues on the
fallback model instead of silently producing 500 deterministic rows.

| Variable | Meaning |
| --- | --- |
| `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) | Gemini credential; enables the primary provider |
| `GEMINI_MODEL` | Gemini model (default `gemini-3.5-flash-lite`) |
| `GEMINI_FALLBACK_MODELS` | Comma separated fallback models for the same key (default `gemini-3.8-flash`) |
| `GEMINI_PRICE_INPUT` / `GEMINI_PRICE_OUTPUT` | Optional USD per 1M tokens so the report can price the model |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | Optional providers, used as fallbacks; support is preserved |
| `LLM_PROVIDER` | `gemini`, `openai`, or `anthropic` — pin the primary provider |
| `LLM_MODEL` | Model name for OpenAI/Anthropic (`OPENAI_BASE_URL` for compatible endpoints) |
| `LLM_TIMEOUT` / `LLM_RETRIES` / `LLM_RETRY_BASE` | Timeout in seconds (60), attempts per backend (3), backoff base (1.5) |
| `LLM_VISION` | `auto` (default) attaches a downscaled still when a creative image exists; `0` disables |
| `LLM_MAX_IMAGE_PX` | Longest edge for the attached still (default 768) |
| `LLM_RPM` | Client-side request pacing per minute (Gemini default 12; free tier allows 15 per model) |
| `LLM_MAX_FAILURES` | Consecutive failures before the circuit breaker stops the AI phase (default 25) |
| `LLM_CACHE` / `LLM_CACHE_PATH` | On-disk reply cache, on by default at `code/evaluation/cache/`; set `LLM_CACHE=0` to disable |

### What the model does

`ai.py` runs three tasks per case and applies only what passes validation:

1. **Creative vision** — the shipped still behind the recommended ad is attached to the
   request and the model reports visible text, subjects, setting, audience cues, and
   improvement ideas. Cached by file content, so an image is billed once per run. Only
   stills are sent; videos contribute their measured segment metrics.
2. **Brief reading and plan explanation** — one combined request per case carries the
   brief, the request, the objective, the primary and secondary metric definitions, the
   computed allocations, the decision metrics, the refusal reasons, and the vision
   observations. The model returns a structured reading of the brief plus the `rationale`
   and, when an image was analysed, one concrete vision-grounded creative edit.

A published reply is cached on disk by content hash, so a rerun — or a run resumed after a
quota error — never pays for the same case twice. Cache hits are reported separately from
model calls, because they are not calls.

### What is validated before it reaches the CSV

- Any ID the model cites must already exist in that case's record.
- Any number in model text must already exist in that case's record (dates are excluded).
  A fabricated metric, lift, budget, or result therefore fails and the deterministic text
  stays.
- A creative edit must name something actually observed in the image, or it is dropped.
- `main.py` snapshots `allocations_json`, `unallocated_budget_usd`,
  `decision_metrics_json`, `comparisons_json`, and `evidence_refs_json` before enrichment
  and fails the run if any of them changed.
- `evaluation/main.py` re-plans all 500 cases with no model and requires those columns to be
  identical, which is reported as the AI safety check.
- `image_analyzed: true` is written only after a successful vision call, and the evaluator
  cross-checks that claim against the run trace.

Token use is metered per call from the provider's own usage block. The usage report states
the active provider and model, calls, failures, retries, fallbacks, API error signatures,
input/output tokens, vision requests, images analysed, AI-assisted requests, and cost
(shown as `n/a` when no list price is configured for the model).


## Performance

The full 500-case run takes about a second. `database.py` batches the two hottest reads
(the latest visible outcome and secondary snapshot per delivery) into one query each with a
window function, caches the ad catalog for the process, and keeps every SQLite connection
read-only with an in-memory temp store. That is roughly six queries per case regardless of
how many deliveries or reports the case has.

## Assumptions worth knowing

- The template header is read from `dataset/output.csv` at run time; nothing is hardcoded.
- No case ID, campaign, ad, or amount appears in the source. Every number is derived from
  the supplied record for that case.
- `case_scopes.max_spend_usd` is the remaining additional capacity for the case, not
  cumulative spend, and a `NULL` cap means no scope ceiling beyond the budget.
- A null `eligible` or `max_spend_usd` never blocks the client's own confirmed evidence;
  only an explicit `eligible = 0`, a zero cap, or a blocking approval record does.
- Clicks, installs, and order starts are never treated as qualifying outcomes unless the
  request's success event names them.

<<<<<<< HEAD
# Token usage and cost

Reported for the exact run that generated the submitted `output.csv` (`output.csv`).

## Run

- Cases scored: 500
- Funded cases: 498
- Committed media: $62,815.00 of $70,136.00
- Wall-clock: 255.57s
- Python: 3.14.4
- SQLite queries: 3,031 (6.06 per case)
- Output: `output.csv`
- Trace: `code/evaluation/traces/agent_traces.jsonl`

## Active provider and model

- Active provider: **gemini**
- Model: **gemini-3.1-flash-lite**
- Credential source: GEMINI_API_KEY (value never printed)
- Model verified against the provider catalogue: yes
- Provider order tried per request: gemini/gemini-3.1-flash-lite -> gemini/gemini-3.8-flash
- Model calls (successful JSON replies): 76
- Failed calls (all attempts and fallbacks exhausted): 0
- HTTP attempts made: 85 (retries: 9)
- Cross-provider / fallback-model recoveries: 0
- Replies served from the on-disk cache (not billed this run): 447
- Those cached replies were produced by earlier runs of this same code during collection (the configured chain was gemini/gemini-3.1-flash-lite -> gemini/gemini-3.8-flash). They are reused verbatim; per-reply attribution to one specific call is not claimed, and the token figures below cover only the calls this run made.
- API errors by signature: `gemini/gemini-3.1-flash-lite:429` x9

## Token usage

| Provider | Model | Calls | Input tokens | Output tokens | Image calls | Est. cost (USD) |
| --- | --- | --- | --- | --- | --- | --- |
| gemini | gemini-3.1-flash-lite | 76 | 138302 | 21909 | 3 | n/a (no list price configured) |

- Total tokens: 160211 (138302 input / 21909 output)
- Average tokens per request: 320.4 over 500 requests
- Estimated total cost: n/a
- Estimated cost per request: n/a

## AI coverage

- AI-assisted requests: 459 of 500 (91.8%)
- Requests that fell back to deterministic text: 41
- Requests where the model reply was rejected by validation: 46
- Requests skipped because the provider became unavailable: 0
- Quota-exhausted model switches: 0
- Provider circuit breaker: not tripped
- Vision requests that carried an image: 3
- Images successfully analysed by the vision model: 3
- Structured brief readings accepted: 454
- Vision-grounded creative edits applied: 41
- Creative files measured locally (pixels/container metadata, **not** a model call): 102
- Tasks attempted: creative_vision=23, plan_explanation=500

## What the model does, and what stays deterministic

The model is used for interpretation, not arithmetic. One combined request per case carries the brief, the computed plan, and any vision observations:

1. **Brief and objective reading** - the campaign brief, the request question, the objective, and the secondary metric are sent to the model, which returns a structured reading (goal, qualifying outcome, guardrails). `ai.py` rejects any reading whose numbers or IDs are not already in the record, and the deterministic parser remains the authority on caps, floors, and limits.
2. **Creative vision** - the shipped still behind the recommended ad is sent to the vision model, which reports visible messaging, subjects, setting, and audience cues. Stills are cached by file content, so each image is billed once per run. An image is only described as analysed when the call returned; the row records `image_analyzed: true` only in that case.
3. **Evidence explanation** - the model writes `rationale` from the computed metrics and the recorded rejection reasons. Every number in its text must already exist in that case's record, and a sentence about a refused placement must reuse that placement's recorded reason, or the deterministic narrative is kept.
4. **Creative improvement** - the model proposes an edit grounded in the observed creative detail plus measured performance; the proposal is discarded unless it passes the same number, ID, and image-grounding checks.

Allocations, `unallocated_budget_usd`, decision metrics, comparisons, and evidence references are produced only by the deterministic policy and are never taken from model output. `evaluation/main.py` re-plans every case without a model and asserts those columns are identical, so this file cannot hide an AI-introduced number.

## Reproduce this report

```bash
# deterministic baseline (no credentials needed)
python3 code/main.py --llm off

# Gemini run
export GEMINI_API_KEY=...        # never commit this
export GEMINI_MODEL=gemini-3.5-flash-lite
python3 code/main.py
python3 code/evaluation/main.py
```
=======
# Model usage report

Run that generated the submitted `output.csv`: see `evaluation/run_manifest.json`.

## Provider

- Provider: local `opencode run --format json` CLI.
- Model: `opencode/big-pickle` (text-only; it cannot open images or video frames).
- Agent profile: `plan`, archived sessions so scripted calls stay out of the session list.
- Prompt: `prompts/campaign_creative.md`, one call per campaign, strict JSON response.
- Cache: `llm_responses/<content-hash>.json`; a rerun without `--refresh-llm` replays the recorded responses.

## Calls

| Campaign | OK | Duration (ms) | Input tokens | Output tokens | Reasoning tokens | Cache read | Cost (USD) | Error |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| campaign_01 | yes | 30789 | 9040 | 904 | 1558 | 768 | 0.0000 |  |
| campaign_02 | yes | 25032 | 8490 | 685 | 1250 | 768 | 0.0000 |  |
| campaign_03 | yes | 55231 | 10203 | 1298 | 3880 | 768 | 0.0000 |  |
| campaign_04 | yes | 24956 | 9523 | 761 | 1606 | 768 | 0.0000 |  |
| campaign_05 | yes | 29949 | 8983 | 958 | 2011 | 768 | 0.0000 |  |
| campaign_06 | yes | 70818 | 9570 | 1236 | 5303 | 768 | 0.0000 |  |
| campaign_07 | yes | 36142 | 9073 | 818 | 2787 | 768 | 0.0000 |  |
| campaign_08 | yes | 41845 | 2536 | 1043 | 3200 | 7040 | 0.0000 |  |
| campaign_09 | yes | 43522 | 9604 | 997 | 3635 | 768 | 0.0000 |  |
| campaign_10 | yes | 35666 | 8356 | 575 | 2810 | 768 | 0.0000 |  |
| campaign_11 | yes | 38822 | 8795 | 838 | 2575 | 768 | 0.0000 |  |
| campaign_12 | yes | 28230 | 8417 | 724 | 1615 | 768 | 0.0000 |  |
| campaign_13 | yes | 36151 | 1914 | 730 | 2734 | 7040 | 0.0000 |  |
| campaign_14 | yes | 28419 | 8393 | 712 | 1349 | 768 | 0.0000 |  |
| campaign_15 | yes | 34588 | 2380 | 819 | 2241 | 7040 | 0.0000 |  |
| campaign_16 | yes | 21953 | 9303 | 884 | 810 | 768 | 0.0000 |  |
| campaign_17 | yes | 22585 | 2115 | 663 | 1042 | 7040 | 0.0000 |  |
| campaign_18 | yes | 36657 | 9550 | 1178 | 2843 | 768 | 0.0000 |  |
| campaign_19 | yes | 46732 | 10318 | 1276 | 2376 | 768 | 0.0000 |  |
| campaign_20 | yes | 31915 | 8757 | 808 | 2364 | 768 | 0.0000 |  |
| campaign_21 | yes | 26375 | 8236 | 637 | 1853 | 768 | 0.0000 |  |
| campaign_22 | yes | 35860 | 8966 | 838 | 2183 | 768 | 0.0000 |  |
| campaign_23 | yes | 49353 | 10259 | 1366 | 3171 | 768 | 0.0000 |  |
| campaign_24 | yes | 54376 | 9564 | 1141 | 4210 | 768 | 0.0000 |  |
| campaign_25 | yes | 53310 | 9574 | 1084 | 3648 | 768 | 0.0000 |  |
| campaign_26 | yes | 30730 | 8465 | 729 | 2015 | 768 | 0.0000 |  |
| campaign_27 | yes | 47705 | 9670 | 1203 | 2842 | 768 | 0.0000 |  |
| campaign_28 | yes | 28435 | 2043 | 602 | 1495 | 7040 | 0.0000 |  |
| campaign_29 | yes | 51762 | 3446 | 1226 | 3860 | 7040 | 0.0000 |  |
| campaign_30 | yes | 87932 | 9618 | 1110 | 6381 | 768 | 0.0000 |  |

## Per-model breakdown

| Provider | Model | Calls | Input tokens | Output tokens | Total tokens | Reasoning tokens | Cache read | Cost (USD) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| local CLI | opencode/big-pickle | 30 | 235161 | 27843 | 263004 | 79647 | 60672 | 0.0000 |

## Totals

| Metric | Value |
| --- | ---: |
| Requests in the scored run | 500 |
| Fresh model calls | 30 |
| Successful calls | 30 |
| Failed calls (deterministic fallback) | 0 |
| Cache hits replayed, not billed | 90 |
| Input tokens | 235161 |
| Output tokens | 27843 |
| Reasoning tokens (reported separately, already reflected in output) | 79647 |
| Cache-read tokens | 60672 |
| Total tokens (input + output) | 263004 |
| Average tokens per request (input + output) | 526.0 |
| Average input tokens per request | 470.3 |
| Average output tokens per request | 55.7 |
| Total cost (USD) | 0.0000 |
| Estimated cost per request (USD) | 0.0000 |
| Wall time in model calls (s) | 1185.8 |

One successful call covers a whole campaign, so the 500 scored requests share the campaign calls shown above; the per-call table lists every fresh attempt, including retries. A later cache-only replay reproduces the same CSV without sending prompts, so those hits are counted separately and carry no tokens. Token totals are the provider-reported `step_finish.tokens` values; reasoning tokens are reported separately by the provider and are not added again to the billed total.

The provider bills the configured model at zero cost in this environment, so the estimated total is $0. If the same token volume were billed at a typical hosted-model rate, cost per request would scale with the input + output totals above.

## Evaluator

`evaluate.js` is deterministic: 0 model calls, 0 tokens, $0. It re-reads the source SQLite tables and validates every CSV record independently of the planner.

## Reproducibility and nondeterminism

- A run reads one response per campaign from `llm_responses/`. If a response is missing, malformed, names an unknown ad or comparison, or contains a number that is not in the evidence payload, the writer uses its deterministic sentence instead. The CSV therefore always has a complete row.
- `--refresh-llm` calls the model again. Sampling can change prose, so the recorded responses are the reproducible artifact; the allocation, metrics, evidence refs and comparison analysis are computed from the tables and do not depend on the model.
- No fine-tuning, embeddings, or external inference endpoints are used.

>>>>>>> origin/main

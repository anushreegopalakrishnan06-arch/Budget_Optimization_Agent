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

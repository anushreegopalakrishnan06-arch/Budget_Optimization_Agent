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


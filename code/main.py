#!/usr/bin/env python3
"""Campaign-plan agent entry point.

Reads the scored requests and the supplied evidence, produces one plan per
request with the deterministic policy, optionally enriches the narrative and
creative fields with a model (Google Gemini by default), validates that no
protected number moved, writes ``output.csv`` with the published header, and
stages a trace per case for the evaluation report.

Usage:
    python3 code/main.py
    python3 code/main.py --llm off --limit 5 --output /tmp/output.csv
    GEMINI_API_KEY=... python3 code/main.py --ai-workers 6
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from agent import plan_case  # noqa: E402
from ai import AIAnalyst, CaseContext  # noqa: E402
from identity import PROTECTED_COLUMNS, differences, snapshot  # noqa: E402
from llm import (  # noqa: E402
    DEFAULT_MODELS,
    GEMINI_DEFAULT_FALLBACKS,
    KEY_ENV,
    LLMClient,
    LOADED_DOTENV,
    ReplyCache,
    encode_image,
    key_source,
    load_dotenv,
    missing_dependency_error,
    no_provider_message,
)
from paths import find_repo_root  # noqa: E402
from database import Database  # noqa: E402
from writer import read_template_columns, validate_output, write_output  # noqa: E402

REPO_ROOT = find_repo_root(Path(__file__).resolve().parent)
DEFAULT_DATASET = REPO_ROOT / "dataset"
DEFAULT_REQUESTS = DEFAULT_DATASET / "marketing_requests.csv"
DEFAULT_TEMPLATE = DEFAULT_DATASET / "output.csv"
DEFAULT_OUTPUT = REPO_ROOT / "output.csv"
DEFAULT_TRACE = Path(__file__).resolve().parent / "evaluation" / "traces" / "agent_traces.jsonl"

ID_RE = re.compile(r"\b(?:ad|scope|delivery|outcome-report|secondary-report|ad-limit)_\d+\b")



def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset-dir", type=Path, default=DEFAULT_DATASET)
    parser.add_argument("--requests", type=Path, default=DEFAULT_REQUESTS)
    parser.add_argument("--template", type=Path, default=DEFAULT_TEMPLATE)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--trace", type=Path, default=DEFAULT_TRACE)
    parser.add_argument("--llm", choices=("auto", "off"), default="auto")
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument(
        "--ai-workers",
        type=int,
        default=4,
        help="Parallel model requests (deterministic planning always runs serially).",
    )
    parser.add_argument(
        "--ai-start",
        type=int,
        default=0,
        help=(
            "Skip enrichment for the first N cases. Cases before this offset keep "
            "the deterministic text, so a second worker can cover a later slice "
            "without re-paying for the first one."
        ),
    )
    parser.add_argument(
        "--ai-max-cases",
        type=int,
        default=None,
        help="Enrich at most this many cases with the model; the rest keep deterministic text.",
    )
    parser.add_argument(
        "--ai-cache-only",
        action="store_true",
        help=(
            "Reuse only the replies already recorded in the on-disk cache; "
            "cases with no cached reply keep the deterministic text. No request "
            "is made, so this is a free, repeatable replay of a paid run."
        ),
    )
    parser.add_argument(
        "--check-llm",
        action="store_true",
        help="Report credential, dependency, and model availability, then exit.",
    )
    parser.add_argument(
        "--probe",
        action="store_true",
        help="With --check-llm, also send one small text request to prove the key works.",
    )
    parsed = parser.parse_args(argv)
    if parsed.ai_cache_only:
        # Must be set before the client is built: a cache-only run never calls.
        os.environ["LLM_CACHE_ONLY"] = "1"
    return parsed


def check_llm(args: argparse.Namespace) -> int:
    """Diagnose the model configuration without scoring a single case.

    Prints variable *names* and model names only - never a key.  Exit code 0
    means a provider is configured and its model is usable; 1 means the run
    would fall back to deterministic text.
    """

    loaded = load_dotenv()
    print("Environment")
    print(f"  .env files loaded: {', '.join(loaded) if loaded else 'none'}")
    for provider, names in KEY_ENV.items():
        source = key_source(provider)
        state = f"set via {source}" if source else "not set"
        print(f"  {provider}: {state}")
    print(f"  GEMINI_MODEL: {os.environ.get('GEMINI_MODEL') or DEFAULT_MODELS['gemini']}")
    print(
        "  GEMINI_FALLBACK_MODELS: "
        + (os.environ.get("GEMINI_FALLBACK_MODELS") or ", ".join(GEMINI_DEFAULT_FALLBACKS))
    )

    dependency = missing_dependency_error()
    print(f"  google-genai: {'missing - ' + dependency if dependency else 'installed'}")

    client = LLMClient.from_env(args.llm)
    if client is None:
        print("\nResult: no provider configured; the run would be deterministic only.")
        print(no_provider_message())
        return 1

    report = client.check_models()
    print("\nModels")
    for label in report["checked"]:
        detail = report["invalid"].get(label)
        print(f"  {label}: {'OK' if detail is None else 'UNAVAILABLE - ' + detail['reason'][:120]}")
    if not report["valid"]:
        print("\nResult: no usable model. Nothing was called and no case would be enriched.")
        return 1

    print(f"\nResult: provider selected as {report['primary']}.")
    if args.probe:
        client.cache = ReplyCache(enabled=False)
        reply = client.complete_json(
            "diagnostic_probe",
            'Reply with JSON only: {"ok": true, "echo": string}.',
            "Confirm the text endpoint works.",
            max_tokens=100,
        )
        if reply is None:
            print(f"  probe: FAILED - {client.last_error}")
            return 1
        print("  text probe: OK - received a JSON object")

        supported_images = {".jpg", ".jpeg", ".png", ".webp"}
        image = next(
            (
                path
                for path in sorted((DEFAULT_DATASET / "media").rglob("*"))
                if path.is_file() and path.suffix.lower() in supported_images
            ),
            None,
        )
        if image is None:
            print("  image probe: FAILED - no supported still image exists in dataset/media")
            return 1
        image_bytes, _ = encode_image(image)
        if image_bytes is None:
            print("  image probe: FAILED - the supplied still could not be encoded")
            return 1
        image_attempts_before = client.usage.image_attempts
        vision = client.complete_json(
            "diagnostic_vision",
            'You are looking at an advertisement. Reply with JSON only: '
            '{"visible_text": [string], "subjects": [string], "setting": string}.',
            "Describe only what is visible in the supplied image.",
            image_path=image,
            max_tokens=300,
        )
        if vision is None:
            print(f"  image probe: FAILED - {client.last_error}")
            return 1
        if client.usage.image_attempts == image_attempts_before:
            print(
                "  image probe: FAILED - no image was sent; check LLM_VISION and provider support"
            )
            return 1
        if not any(
            isinstance(vision.get(name), (str, list)) and vision.get(name)
            for name in ("visible_text", "subjects", "setting")
        ):
            print("  image probe: FAILED - response contained no visual observations")
            return 1
        print(f"  image probe: OK - {image.relative_to(REPO_ROOT)} analyzed")
        usage = client.usage
        cost = usage.cost()
        cost_text = "n/a (no configured model price)" if cost is None else f"${cost:.6f}"
        print(
            f"  probe usage: calls={usage.calls}, failed_calls={usage.failures}, "
            f"attempts={usage.attempts}, retries={usage.retries}, "
            f"fallbacks={usage.fallbacks}, image_attempts={usage.image_attempts}, "
            f"images_processed={usage.images_analyzed}, input_tokens={usage.input_tokens}, "
            f"output_tokens={usage.output_tokens}, estimated_cost={cost_text}"
        )
        for model, counts in sorted(usage.by_model.items()):
            print(
                f"    {model}: calls={counts['calls']}, "
                f"input_tokens={counts['input_tokens']}, "
                f"output_tokens={counts['output_tokens']}, "
                f"images_processed={counts['images_analyzed']}"
            )
        if usage.errors:
            print(
                "  provider errors: "
                + ", ".join(f"{signature} x{count}" for signature, count in sorted(usage.errors.items()))
            )
    return 0


def _display_path(path: Path) -> str:
    """Prefer a repository-relative path so the report is portable."""

    try:
        return str(Path(path).resolve().relative_to(REPO_ROOT))
    except ValueError:
        return str(path)


def _protected_snapshot(row: dict[str, Any]) -> dict[str, str]:
    """The protected columns in comparable form, captured before enrichment."""

    return snapshot(row)


def _enrich(
    contexts: list[CaseContext],
    analyst: AIAnalyst,
    workers: int,
) -> list[dict[str, Any]]:
    """Run the model tasks in parallel and return one metadata block per case."""

    results: list[dict[str, Any]] = [
        {"provider": analyst.client.provider, "model": analyst.client.model, "tasks": []}
        for _ in contexts
    ]
    if workers <= 1:
        for index, context in enumerate(contexts):
            results[index] = analyst.enrich(context)
        return results

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {
            pool.submit(analyst.enrich, context): index
            for index, context in enumerate(contexts)
        }
        done = 0
        for future, index in futures.items():
            try:
                results[index] = future.result()
            except Exception as exc:  # pragma: no cover - defensive
                results[index] = {
                    "provider": analyst.client.provider,
                    "model": analyst.client.model,
                    "tasks": [],
                    "error": f"{type(exc).__name__}: {exc}",
                }
            done += 1
            if done % 25 == 0 or done == len(contexts):
                print(
                    f"  ai progress: {done}/{len(contexts)} cases, "
                    f"{analyst.client.usage.calls} calls, "
                    f"{analyst.client.usage.retries} retries",
                    file=sys.stderr,
                    flush=True,
                )
    return results


def _validate_protected(
    rows: list[dict[str, Any]], snapshots: list[dict[str, Any]]
) -> None:
    """Fail the run if a model changed an allocation, metric, or reference."""

    for row, before in zip(rows, snapshots):
        after = _protected_snapshot(row)
        changed = [field for field in PROTECTED_COLUMNS if before[field] != after[field]]
        if changed:
            raise RuntimeError(
                f"{row['case_id']}: model enrichment modified protected fields {changed}"
            )


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    started = time.time()
    if args.check_llm:
        return check_llm(args)
    columns = read_template_columns(args.template)
    requests = Database.load_requests(args.requests)
    client = LLMClient.from_env(args.llm)
    if client is None and args.llm == "auto":
        print(no_provider_message(), file=sys.stderr)
    elif client is not None and client.cache_only:
        # Replay: no generation request is made.  A catalogue lookup still runs,
        # because it costs no generation quota and lets the report state whether
        # the model that wrote the reused replies is real and still available.
        print(
            "Cache-only replay: recorded replies are reused, every other case keeps "
            "the deterministic text. No generation request will be made.",
            file=sys.stderr,
        )
        try:
            report = client.check_models()
            client.model_report = report
            for label, detail in report["invalid"].items():
                print(
                    f"Model {label} rejected by the provider: {detail['reason']}",
                    file=sys.stderr,
                )
            if report["valid"]:
                print(
                    f"Model verified: {report['primary']} can generate content "
                    "(catalogue lookup only; nothing was generated by this run).",
                    file=sys.stderr,
                )
        except Exception as exc:  # a replay must never fail on a catalogue lookup
            print(
                f"Model catalogue check skipped: {type(exc).__name__}",
                file=sys.stderr,
            )
    elif client is not None:
        report = client.check_models()
        client.model_report = report
        for label, detail in report["invalid"].items():
            print(
                f"Model {label} rejected by the provider: {detail['reason']}",
                file=sys.stderr,
            )
        if not report["valid"]:
            reasons = "; ".join(
                f"{label}: {detail['reason']}"
                for label, detail in report["invalid"].items()
            )
            raise SystemExit(
                "No configured model can generate content. "
                f"Configured: {', '.join(report['checked']) or 'none'}. "
                f"Details: {reasons or 'no usable provider'}"
            )
        print(
            f"Provider ready: {report['primary']} "
            f"(key from {key_source(client.provider) or 'environment'})",
            file=sys.stderr,
        )

    rows: list[dict[str, Any]] = []
    traces: list[dict[str, Any]] = []
    contexts: list[CaseContext] = []
    with Database(args.dataset_dir) as store:
        for request in requests:
            if args.limit is not None and len(rows) >= args.limit:
                break
            result = plan_case(store, request)
            row, trace = result["row"], result["trace"]
            rows.append(row)
            traces.append(trace)
            contexts.append(
                CaseContext(
                    evidence=result["evidence"],
                    plan=result["plan"],
                    row=row,
                    trace=trace,
                    creative=row["creative_recommendations_json"],
                )
            )
        query_count = store.query_count

    snapshots: list[dict[str, Any]] = []
    ai_meta: list[dict[str, Any]] = []
    enrich_seconds = 0.0
    if client is not None and contexts:
        analyst = AIAnalyst(client, args.dataset_dir)
        start = max(0, int(args.ai_start or 0))
        targets = contexts[start:]
        if args.ai_max_cases is not None:
            targets = targets[: max(0, args.ai_max_cases)]
        end = start + len(targets)
        snapshots = [_protected_snapshot(row) for row in rows]
        enrich_started = time.time()
        if targets:
            enriched = _enrich(targets, analyst, max(1, args.ai_workers))
        else:
            enriched = []
        enrich_seconds = round(time.time() - enrich_started, 2)
        skipped = {
            "provider": client.provider,
            "model": client.model,
            "tasks": [],
        }
        ai_meta = (
            [{**skipped, "skipped": "ai_start"} for _ in contexts[:start]]
            + enriched
            + [{**skipped, "skipped": "ai_max_cases"} for _ in contexts[end:]]
        )
        _validate_protected(rows, snapshots)
        for trace, meta in zip(traces, ai_meta):
            trace["ai"] = meta

    written = write_output(args.output, rows, columns)
    checks = validate_output(args.output, requests[: args.limit], columns)

    usage = client.usage if client is not None else None
    stats = {
        "requests": written,
        "funded_cases": sum(1 for row in rows if row["allocations_json"]),
        "allocated_usd": round(
            sum(float(a["allocation_usd"]) for row in rows for a in row["allocations_json"]), 2
        ),
        "budget_usd": round(
            sum(float(r.get("budget_usd") or 0) for r in requests[:written]), 2
        ),
        "elapsed_seconds": round(time.time() - started, 2),
        "ai_seconds": enrich_seconds,
        "provider": None if client is None else client.provider,
        "model": None if client is None else client.model,
        "provider_chain": None
        if client is None
        else " -> ".join(backend.label() for backend in client.backends),
        "calls": 0 if usage is None else usage.calls,
        "failed_calls": 0 if usage is None else usage.failures,
        "attempts": 0 if usage is None else usage.attempts,
        "retries": 0 if usage is None else usage.retries,
        "fallbacks": 0 if usage is None else usage.fallbacks,
        "api_errors": {} if usage is None else dict(usage.errors),
        "tasks": {} if usage is None else dict(usage.tasks),
        "cache_hits": 0 if usage is None else usage.cache_hits,
        "cache_entries": 0 if client is None else len(client.cache),
        "key_source": key_source("gemini") if client is not None else None,
        "model_verified": bool(client is not None and client.model_verified),
        "model_check": {} if client is None else client.model_report,
        "dotenv_files": list(LOADED_DOTENV),
        "input_tokens": 0 if usage is None else usage.input_tokens,
        "output_tokens": 0 if usage is None else usage.output_tokens,
        "by_model": {} if usage is None else {k: dict(v) for k, v in usage.by_model.items()},
        "estimated_cost_usd": None if usage is None else usage.cost(),
        "unpriced_models": [] if usage is None else usage.unpriced_models(),
        "ai_cases": sum(
            1
            for meta in ai_meta
            if meta.get("applied", {}).get("rationale") or meta.get("image_analyzed")
        ),
        "rationale_refined": sum(
            1 for meta in ai_meta if meta.get("applied", {}).get("rationale")
        ),
        "ai_rejected": sum(1 for meta in ai_meta if meta.get("validation") == "reply_rejected"),
        "ai_skipped": sum(1 for meta in ai_meta if meta.get("skipped")),
        "cache_only_misses": 0 if usage is None else usage.cache_only_misses,
        "cache_only": bool(client is not None and getattr(client, "cache_only", False)),
        "deterministic_fallbacks": sum(
            1
            for meta in ai_meta
            if not meta.get("applied", {}).get("rationale")
        ),
        "provider_tripped": None if client is None else client.tripped_reason,
        "quota_exhausted_switches": 0 if usage is None else usage.quota_exhausted,
        "brief_readings": sum(1 for meta in ai_meta if meta.get("brief_reading")),
        "creative_changes_applied": sum(
            1 for meta in ai_meta if meta.get("applied", {}).get("creative_change")
        ),
        "vision_requests": 0 if usage is None else usage.image_attempts,
        "images_analyzed": 0 if usage is None else usage.images_analyzed,
        "images_eligible": sum(1 for meta in ai_meta if meta.get("image_analyzed")),
        "trace": _display_path(args.trace),
        "output": _display_path(args.output),
        "python": platform.python_version(),
        "queries": query_count,
        "queries_per_case": round(query_count / max(len(rows), 1), 2),
        "creative_assets_measured": sum(
            1 for row in rows for entry in row["creative_recommendations_json"] if entry.get("asset")
        ),
        "creative_recommendations": sum(
            1 for row in rows if row["creative_recommendations_json"]
        ),
        "requests_file": _display_path(args.requests),
        "dataset_dir": _display_path(args.dataset_dir),
    }
    stats_path = Path(args.trace).parent.parent / "run_stats.json"
    stats_path.parent.mkdir(parents=True, exist_ok=True)
    stats_path.write_text(json.dumps(stats, indent=2) + "\n", encoding="utf-8")

    args.trace.parent.mkdir(parents=True, exist_ok=True)
    with args.trace.open("w", encoding="utf-8") as handle:
        for trace in traces:
            handle.write(json.dumps(trace, ensure_ascii=False, separators=(",", ":"), allow_nan=False))
            handle.write("\n")

    funded = sum(1 for row in rows if row["allocations_json"])
    allocated = round(
        sum(float(a["allocation_usd"]) for row in rows for a in row["allocations_json"]), 2
    )
    budgets = round(sum(float(r["budget_usd"] or 0) for r in requests[: len(rows)]), 2)
    elapsed = time.time() - started

    print(f"Wrote {written} rows to {args.output} ({checks['columns']} columns).")
    print(f"Allocations: {funded}/{written} cases funded; ${allocated:,.2f} of ${budgets:,.2f} committed.")
    print(f"Trace: {args.trace}")
    if client is not None and usage is not None:
        models_used = ", ".join(sorted(usage.models_used)) or "none"
        cost = usage.cost()
        cost_text = "n/a (no configured model price)" if cost is None else f"${cost:.6f}"
        print(
            f"Selected model: {client.provider}/{client.model}; "
            f"successful model(s): {models_used}; calls={usage.calls}; "
            f"failed_calls={usage.failures}; attempts={usage.attempts}; "
            f"retries={usage.retries}; fallbacks={usage.fallbacks}; "
            f"vision_requests={usage.image_attempts}; images_processed={usage.images_analyzed}; "
            f"input_tokens={usage.input_tokens}; output_tokens={usage.output_tokens}; "
            f"estimated_cost={cost_text}"
        )
        if usage.errors:
            print(
                "Provider errors: "
                + ", ".join(f"{signature} x{count}" for signature, count in sorted(usage.errors.items()))
            )
        print(
            f"AI: {stats['rationale_refined']} rationales refined, "
            f"{stats['images_analyzed']} images analysed, {stats['ai_rejected']} replies rejected; "
            f"AI phase {enrich_seconds:.2f}s"
        )
    else:
        print("Model: none configured; deterministic path used.")
    print(f"Elapsed: {elapsed:.2f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

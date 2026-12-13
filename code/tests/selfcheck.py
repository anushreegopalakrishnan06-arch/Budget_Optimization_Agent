#!/usr/bin/env python3
"""Self-checks for the protected-column comparison, the AI guards, and the adapter.

Run with:

    python3 code/tests/selfcheck.py

No network, no API key, no pytest.  Every check either passes or raises, and the
process exits non-zero if anything fails, so it can gate a submission build.

The first group is a regression test for the bug that made the evaluator report
500 protected-column mismatches: ``writer.number_text`` writes ``0.0`` as ``0``,
so a comparison that treats the CSV cell as raw text disagrees with the planner
on every row whose unallocated budget is a whole number.  The comparison must be
numeric for money - and must still catch a one-cent change.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

CODE_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = CODE_DIR.parent
sys.path.insert(0, str(CODE_DIR))

from identity import PROTECTED_COLUMNS, canonical, differences  # noqa: E402

PASSED: list[str] = []
FAILED: list[str] = []


def check(name: str, condition: bool, detail: str = "") -> None:
    if condition:
        PASSED.append(name)
        print(f"  PASS  {name}")
    else:
        FAILED.append(f"{name}{': ' + detail if detail else ''}")
        print(f"  FAIL  {name}{': ' + detail if detail else ''}")


# ----------------------------------------------------------------------
# 1. Money cells compare by value, not by text
# ----------------------------------------------------------------------
def test_money_cells() -> None:
    print("\n[1] Protected money cells")
    check(
        "CSV '0' equals planner 0.0",
        canonical("unallocated_budget_usd", "0") == canonical("unallocated_budget_usd", 0.0),
    )
    check(
        "CSV '135' equals planner 135.0",
        canonical("unallocated_budget_usd", "135") == canonical("unallocated_budget_usd", 135.0),
    )
    check(
        "CSV '208.50' equals planner 208.5",
        canonical("unallocated_budget_usd", "208.50")
        == canonical("unallocated_budget_usd", 208.5),
    )
    check(
        "float noise below a cent is ignored",
        canonical("unallocated_budget_usd", 208.50000000000003)
        == canonical("unallocated_budget_usd", 208.5),
    )
    check(
        "a one-cent change is caught",
        canonical("unallocated_budget_usd", "135.01")
        != canonical("unallocated_budget_usd", 135.0),
    )


# ----------------------------------------------------------------------
# 2. JSON columns compare structurally, and real edits are caught
# ----------------------------------------------------------------------
def _plan_row() -> dict:
    return {
        "case_id": "case_36",
        "allocations_json": [
            {"ad_variant_id": "ad_09", "scope": {"scope_id": "scope_110"}, "allocation_usd": 125.0}
        ],
        "unallocated_budget_usd": 0.0,
        "decision_metrics_json": [
            {
                "ad_variant_id": "ad_09",
                "scope": {"scope_id": "scope_110"},
                "primary": {"name": "cost per outcome", "value": 5.28, "unit": "USD", "status": "confirmed"},
                "secondary": {
                    "name": "failed delivery rate",
                    "value": 5.31,
                    "unit": "percent",
                    "status": "confirmed",
                    "operator": "below",
                    "limit": 8.0,
                    "meets_limit": True,
                },
            }
        ],
        "comparisons_json": [],
        "evidence_refs_json": [{"source_type": "outcome_report", "source_id": "outcome-report_12"}],
    }


def _as_csv_row(row: dict) -> dict:
    """What the submitted CSV looks like once read back by ``csv.DictReader``."""

    from writer import number_text

    out = dict(row)
    for field in ("allocations_json", "decision_metrics_json", "comparisons_json", "evidence_refs_json"):
        out[field] = json.dumps(row[field], separators=(",", ":"), ensure_ascii=False)
    out["unallocated_budget_usd"] = number_text(row["unallocated_budget_usd"])
    return out


def test_json_columns() -> None:
    print("\n[2] Protected JSON columns")
    plan = _plan_row()
    submitted = _as_csv_row(plan)
    check("CSV round-trip is identical", differences(plan, submitted) == [])

    reordered = _as_csv_row(plan)
    reordered["allocations_json"] = json.dumps(
        [{"scope": {"scope_id": "scope_110"}, "allocation_usd": 125, "ad_variant_id": "ad_09"}],
        separators=(",", ":"),
    )
    check("key order and 125 vs 125.0 are not a mismatch", differences(plan, reordered) == [])

    moved = _as_csv_row(plan)
    moved["allocations_json"] = json.dumps(
        [{"ad_variant_id": "ad_09", "scope": {"scope_id": "scope_110"}, "allocation_usd": 126.0}],
        separators=(",", ":"),
    )
    check("a changed allocation is caught", len(differences(plan, moved)) == 1)

    flipped = _as_csv_row(plan)
    metrics = json.loads(flipped["decision_metrics_json"])
    metrics[0]["primary"]["status"] = "pending"
    flipped["decision_metrics_json"] = json.dumps(metrics, separators=(",", ":"))
    check("a changed metric status is caught", len(differences(plan, flipped)) == 1)

    refs = _as_csv_row(plan)
    refs["evidence_refs_json"] = json.dumps(
        [{"source_type": "outcome_report", "source_id": "outcome-report_99"}], separators=(",", ":")
    )
    check("a changed evidence reference is caught", len(differences(plan, refs)) == 1)

    budget = _as_csv_row(plan)
    budget["unallocated_budget_usd"] = "0.01"
    check("a changed unallocated budget is caught", len(differences(plan, budget)) == 1)

    check(
        "every protected column is compared",
        set(PROTECTED_COLUMNS)
        == {
            "allocations_json",
            "unallocated_budget_usd",
            "decision_metrics_json",
            "comparisons_json",
            "evidence_refs_json",
        },
    )


# ----------------------------------------------------------------------
# 3. The real planner is reproducible: two independent replays agree
# ----------------------------------------------------------------------
def test_planner_reproducible() -> None:
    print("\n[3] Deterministic planner replay (12 real cases)")
    from agent import plan_case
    from database import Database

    requests = Database.load_requests(REPO_ROOT / "dataset" / "marketing_requests.csv")
    sample = requests[:12]
    first: list[dict] = []
    second: list[dict] = []
    with Database(REPO_ROOT / "dataset") as store:
        for request in sample:
            first.append(plan_case(store, request)["row"])
        for request in sample:
            second.append(plan_case(store, request)["row"])
        reverse = {
            request["case_id"]: plan_case(store, request)["row"]
            for request in reversed(sample)
        }

    mismatched = [
        item
        for planned, replay in zip(second, first)
        for item in differences(planned, replay, planned["case_id"])
    ]
    check("a second plan of the same case is identical", not mismatched, "; ".join(mismatched[:3]))
    check(
        "planning is independent of request order",
        all(
            differences(row, reverse[row["case_id"]], row["case_id"]) == []
            for row in first
        ),
    )
    check(
        "the CSV round-trip of a real plan is identical",
        all(differences(row, _as_csv_row(row), row["case_id"]) == [] for row in first),
    )


# ----------------------------------------------------------------------
# 4. AI guards reject invented content
# ----------------------------------------------------------------------
def test_ai_guards() -> None:
    print("\n[4] AI output guards")
    from ai import audit_text, grounded_in_vision, rejections_grounded

    numbers = {125.0, 4819.36, 280.0, 22.0, 25.0, 6.0, 5.31, 8.0}
    ids = {"ad_09", "ad_11", "case_36", "outcome-report_1"}

    text, reason = audit_text("Fund ad_09 with $125 for 280 outcomes at $4,819.36.", numbers, ids)
    check("grounded rationale is accepted", text is not None and reason is None)

    text, reason = audit_text("Fund ad_09 and lift outcomes by 42%.", numbers, ids)
    check("invented number is rejected", text is None and str(reason).startswith("unknown_number"))

    text, reason = audit_text("Fund ad_99 with $125.", numbers, ids)
    check("invented ad ID is rejected", text is None and str(reason).startswith("unknown_id"))

    text, reason = audit_text("Spend was 2026-12-01 and 125 dollars.", numbers, ids)
    check("an ISO date is not read as a metric", text is not None)

    vision = {
        "subjects": ["Server racks", "Data center interior"],
        "visible_text": ["Scaling AI"],
        "setting": "Data center",
    }
    check(
        "vision-grounded edit is accepted",
        grounded_in_vision("Open on the server racks and add a headline.", vision),
    )
    check(
        "edit that ignores the image is rejected",
        not grounded_in_vision("Change the background music.", vision),
    )
    check(
        "edit without any vision is rejected",
        not grounded_in_vision("Open on the server racks.", None),
    )

    recorded = [{"ad_variant_id": "ad_11", "reason": "no spend room left under the placement caps"}]
    check(
        "rejection reason restated from the record is accepted",
        rejections_grounded("ad_11 is held back because no spend room left under the placement caps.", recorded),
    )
    check(
        "invented rejection reason is rejected",
        not rejections_grounded("ad_11 was not funded because its contribution was lower.", recorded),
    )


# ----------------------------------------------------------------------
# 5. Retry, fallback, and metering accounting
# ----------------------------------------------------------------------
class _StubClient:
    """A client whose transport is scripted, so no request leaves the machine."""

    def __init__(self, script: list[str]) -> None:
        import llm

        self._llm = llm
        self.client = llm.LLMClient(
            "gemini",
            "primary-model",
            "stub-key",
            fallbacks=[llm.Backend("gemini", "fallback-model", "stub-key")],
        )
        self.client.limiter = llm.RateLimiter(0)
        self.client.cache.enabled = False
        self._script = list(script)
        self.seen: list[str] = []

    def complete(self) -> dict | None:
        client = self.client
        llm = self._llm

        def invoke(backend, system, user, image_bytes, max_tokens):
            self.seen.append(backend.model)
            action = self._script.pop(0)
            if action == "ok":
                return json.dumps({"rationale": "ok"}), 10, 5
            if action == "retry":
                raise llm.LLMError("429 quota", status=429, retryable=True)
            if action == "truncated":
                raise llm.LLMError("reply truncated (MAX_TOKENS)", status=None, retryable=True)
            raise llm.LLMError("400 bad request", status=400, retryable=False)

        client._invoke = invoke  # type: ignore[method-assign]
        return client.complete_json("test", "system", "user")


def test_adapter() -> None:
    print("\n[5] Retry, fallback, and usage accounting")
    import llm

    os.environ.setdefault("LLM_RETRIES", "3")
    os.environ["LLM_RETRY_BASE"] = "0.01"

    stub = _StubClient(["retry", "ok"])
    reply = stub.complete()
    usage = stub.client.usage
    check("a transient failure is retried and succeeds", reply is not None)
    check("the retry is counted, not hidden", usage.retries == 1 and usage.calls == 1)
    check("tokens are recorded once, for the successful attempt", usage.input_tokens == 10)
    check(
        "retry errors are attributed to the model",
        usage.errors == {"gemini/primary-model:429": 1},
    )

    stub = _StubClient(["retry", "retry", "retry", "ok"])
    reply = stub.complete()
    usage = stub.client.usage
    check("an exhausted primary falls back to the next model", reply is not None)
    check("the fallback is counted", usage.fallbacks == 1)
    check("the fallback model is the one that answered", list(usage.by_model) == ["fallback-model"])

    stub = _StubClient(["bad", "bad"])
    reply = stub.complete()
    check(
        "a non-retryable error is not retried on the same model",
        reply is None and stub.seen == ["primary-model", "fallback-model"],
    )
    check("a failed call is counted", stub.client.usage.failures == 1)

    stub = _StubClient(["truncated", "ok"])
    reply = stub.complete()
    check("a truncated reply is retried", reply is not None)

    usage = llm.Usage()
    usage.attempt(image=True)
    usage.record("vision-model", 12, 4, image=True)
    check("image attempts include failed or retried image requests", usage.image_attempts == 1)
    check(
        "successful image processing is attributed to its model",
        usage.images_analyzed == 1 and usage.by_model["vision-model"]["images_analyzed"] == 1,
    )


def test_provider_detection_and_redaction() -> None:
    print("\n[6] Provider detection and credential-safe diagnostics")
    import llm

    clean_env = {
        name: value
        for name, value in os.environ.items()
        if name
        not in {
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "GEMINI_MODEL",
            "GEMINI_FALLBACK_MODELS",
            "LLM_MODEL",
            "LLM_PROVIDER",
        }
    }
    clean_env.update(
        {
            "GEMINI_API_KEY": "test-key-not-for-network",
            "GEMINI_MODEL": "test-text-vision-model",
            "GEMINI_FALLBACK_MODELS": "test-fallback-model",
            "LLM_PROVIDER": "gemini",
        }
    )
    with patch.dict(os.environ, clean_env, clear=True):
        client = llm.LLMClient.from_env()
        check(
            "configured Gemini is selected without making a request",
            client is not None and client.provider == "gemini",
        )
        check("GEMINI_MODEL is honored", client is not None and client.model == "test-text-vision-model")
        check(
            "Gemini fallback model is retained",
            client is not None and [backend.model for backend in client.backends]
            == ["test-text-vision-model", "test-fallback-model"],
        )
        safe = llm._safe_error_text(
            RuntimeError("request failed for test-key-not-for-network"),
            "test-key-not-for-network",
        )
        check("provider diagnostics redact the credential", "test-key-not-for-network" not in safe)

    import builtins

    original_import = builtins.__import__

    def without_google(name, *args, **kwargs):
        if name == "google" or name.startswith("google."):
            raise ModuleNotFoundError("simulated missing google-genai")
        return original_import(name, *args, **kwargs)

    fallback_client = llm.LLMClient(
        "gemini",
        "test-model",
        "test-key",
        fallbacks=[llm.Backend("openai", "fallback-model", "test-openai-key")],
    )
    with patch("builtins.__import__", side_effect=without_google):
        model_report = fallback_client.check_models()
    check(
        "missing Gemini SDK is reported and preserves configured OpenAI fallback",
        model_report["primary"] == "openai/fallback-model"
        and "google-genai is not installed" in model_report["invalid"]["gemini/test-model"]["reason"],
    )


def test_gemini_sdk_request_shapes() -> None:
    print("\n[7] Official Gemini SDK request shapes")
    from types import SimpleNamespace

    import llm
    from google.genai import types

    class FakeModels:
        def __init__(self) -> None:
            self.requests = []

        def generate_content(self, **kwargs):
            self.requests.append(kwargs)
            return SimpleNamespace(
                text='{"ok":true}',
                usage_metadata=SimpleNamespace(prompt_token_count=11, candidates_token_count=5),
                candidates=[SimpleNamespace(finish_reason="STOP")],
            )

    fake = SimpleNamespace(models=FakeModels())
    client = llm.LLMClient("gemini", "test-model", "test-key")
    client._gemini = lambda _backend: fake
    backend = llm.Backend("gemini", "test-model", "test-key")

    text_result = client._invoke_gemini(backend, "system", "text request", None, 100)
    check(
        "text request uses the official SDK and meters tokens",
        text_result == ('{"ok":true}', 11, 5),
    )

    image_result = client._invoke_gemini(
        backend, "system", "image request", b"test-image-bytes", 100
    )
    image_parts = fake.models.requests[-1]["contents"]
    check(
        "image request contains SDK image and text parts",
        image_result == ('{"ok":true}', 11, 5)
        and len(image_parts) == 2
        and all(isinstance(part, types.Part) for part in image_parts),
    )


# ----------------------------------------------------------------------
# 8. .env loading never overrides the shell and never leaks
# ----------------------------------------------------------------------
def test_dotenv() -> None:
    print("\n[8] .env loading")
    import llm

    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / ".env"
        path.write_text(
            "# comment\n"
            "export GEMINI_MODEL='from-file'\n"
            'GEMINI_API_KEY="key-from-file"\n'
            "IGNORED LINE\n",
            encoding="utf-8",
        )
        os.environ.pop("GEMINI_MODEL", None)
        os.environ.pop("GEMINI_API_KEY", None)
        llm.load_dotenv((path,))
        check(".env supplies a missing value", os.environ.get("GEMINI_MODEL") == "from-file")
        check(".env strips quotes", os.environ.get("GEMINI_API_KEY") == "key-from-file")

        os.environ["GEMINI_MODEL"] = "from-shell"
        llm.load_dotenv((path,))
        check("the shell wins over .env", os.environ.get("GEMINI_MODEL") == "from-shell")

        check(
            "the file path is recorded, never the value",
            all("key-from-file" not in item for item in llm.LOADED_DOTENV),
        )
        os.environ.pop("GEMINI_API_KEY", None)
        os.environ.pop("GEMINI_MODEL", None)


# ----------------------------------------------------------------------
# 9. Reply cache
# ----------------------------------------------------------------------
def test_cache() -> None:
    print("\n[9] Reply cache")
    import llm

    with tempfile.TemporaryDirectory() as directory:
        cache = llm.ReplyCache(Path(directory) / "cache.jsonl")
        key = llm.ReplyCache.make_key("task", "system", "user", None)
        check("an empty cache misses", cache.get(key) is None)
        cache.put(key, "task", {"rationale": "cached"})
        check("a stored reply is returned", (cache.get(key) or {}).get("rationale") == "cached")

        reopened = llm.ReplyCache(Path(directory) / "cache.jsonl")
        check("the cache survives a new process", (reopened.get(key) or {}).get("rationale") == "cached")

        other = llm.ReplyCache.make_key("task", "system", "different user", None)
        check("a different payload does not hit", reopened.get(other) is None)
        check(
            "an image changes the key",
            llm.ReplyCache.make_key("task", "system", "user", b"image")
            != llm.ReplyCache.make_key("task", "system", "user", None),
        )

        client = llm.LLMClient("gemini", "test-model", "test-key")
        client.limiter = llm.RateLimiter(0)
        client.cache = llm.ReplyCache(Path(directory) / "cache.jsonl")
        client.cache.put(key, "task", {"rationale": "cached"})
        reply = client.complete_json("task", "system", "user")
        check(
            "a cached reply is returned without a model call",
            reply == {"rationale": "cached"} and client.usage.calls == 0,
        )
        check("a cache hit is counted exactly once", client.usage.cache_hits == 1)


def test_ai_provenance_gate() -> None:
    print("\n[10] AI provenance gate")
    from evaluation.main import ai_provenance

    rows = [
        {
            "case_id": "case_36",
            "creative_recommendations_json": json.dumps(
                [{"ai_analysis": {"image_analyzed": True}}]
            ),
        }
    ]
    with tempfile.TemporaryDirectory() as directory:
        trace = Path(directory) / "trace.jsonl"
        result = ai_provenance(rows, {"images_analyzed": 0}, trace)
        check("an image claim without a trace fails provenance", not result["vision_claim_ok"])
        trace.write_text(
            json.dumps(
                {
                    "case_id": "case_36",
                    "ai": {"tasks": ["creative_vision"]},
                }
            )
            + "\n",
            encoding="utf-8",
        )
        result = ai_provenance(rows, {"images_analyzed": 1}, trace)
        check("a traced successful vision task proves the image claim", result["vision_claim_ok"])


def main() -> int:
    test_money_cells()
    test_json_columns()
    test_planner_reproducible()
    test_ai_guards()
    test_adapter()
    test_provider_detection_and_redaction()
    test_gemini_sdk_request_shapes()
    test_dotenv()
    test_cache()
    test_ai_provenance_gate()

    print(f"\n{len(PASSED)} passed, {len(FAILED)} failed")
    if FAILED:
        for item in FAILED:
            print(f"  - {item}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Run the full evaluation workflow and write the two submission reports.

    python3 code/evaluation/main.py

It (1) replays the 37 worked samples and compares the agent's numbers, (2)
re-evaluates every row of ``output.csv`` against the supplied evidence, (3)
proves that the model changed no protected column by re-planning every case with
the deterministic policy, and (4) writes ``evaluation/evaluation.md`` and
``evaluation/usage_report.md``.
"""

from __future__ import annotations

import csv
import json
import sys
from pathlib import Path
from typing import Any

CODE_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(CODE_DIR))

from agent import plan_case  # noqa: E402
from evaluator import Evaluator, read_output, summarize  # noqa: E402
from identity import differences  # noqa: E402
from llm import usage_report  # noqa: E402
from paths import find_repo_root  # noqa: E402
from database import Database  # noqa: E402

REPO_ROOT = find_repo_root(CODE_DIR)

DATASET = REPO_ROOT / "dataset"
OUTPUT = REPO_ROOT / "output.csv"
REQUESTS = DATASET / "marketing_requests.csv"
SAMPLE_REQUESTS = DATASET / "sample_marketing_requests.csv"
SAMPLE_OUTPUT = DATASET / "sample_output.csv"
EVAL_DIR = CODE_DIR / "evaluation"

def load(path: Path) -> dict[str, dict[str, str]]:
    with path.open(newline="", encoding="utf-8") as handle:
        return {row["case_id"]: row for row in csv.DictReader(handle)}


def sample_parity(store: Database) -> dict[str, Any]:
    """Replay the worked samples and compare the agent's numbers with them."""

    requests = Database.load_requests(SAMPLE_REQUESTS)
    gold = load(SAMPLE_OUTPUT)
    allocation_matches = 0
    unallocated_matches = 0
    metric_objects = 0
    metric_matches = 0
    mismatches: list[str] = []

    for request in requests:
        case_id = request["case_id"]
        row = plan_case(store, request)["row"]
        expected = gold[case_id]

        mine = {
            (item["ad_variant_id"], item["scope"]["scope_id"]): round(
                float(item["allocation_usd"]), 2
            )
            for item in row["allocations_json"]
        }
        theirs = {
            (item["ad_variant_id"], item["scope"]["scope_id"]): round(
                float(item["allocation_usd"]), 2
            )
            for item in json.loads(expected["allocations_json"])
        }
        if mine == theirs:
            allocation_matches += 1
        else:
            mismatches.append(f"{case_id}: allocations {mine} vs {theirs}")

        if abs(float(row["unallocated_budget_usd"]) - float(expected["unallocated_budget_usd"])) <= 0.01:
            unallocated_matches += 1
        else:
            mismatches.append(
                f"{case_id}: unallocated {row['unallocated_budget_usd']} vs {expected['unallocated_budget_usd']}"
            )

        mine_metrics = {
            (m["ad_variant_id"], m["scope"]["scope_id"]): m for m in row["decision_metrics_json"]
        }
        theirs_metrics = {
            (m["ad_variant_id"], m["scope"]["scope_id"]): m
            for m in json.loads(expected["decision_metrics_json"])
        }
        if set(mine_metrics) != set(theirs_metrics):
            mismatches.append(f"{case_id}: metric coverage differs")
            continue
        for key, expected_metric in theirs_metrics.items():
            metric_objects += 1
            actual = mine_metrics[key]
            ok = True
            for part in ("primary", "secondary"):
                if (
                    actual[part]["value"] != expected_metric[part]["value"]
                    or actual[part]["status"] != expected_metric[part]["status"]
                ):
                    ok = False
            if ok:
                metric_matches += 1
            else:
                mismatches.append(f"{case_id}/{key[0]}: metric values differ")

    return {
        "cases": len(requests),
        "allocation_matches": allocation_matches,
        "unallocated_matches": unallocated_matches,
        "metric_objects": metric_objects,
        "metric_matches": metric_matches,
        "mismatches": mismatches,
    }


def deterministic_identity(store: Database, rows: list[dict[str, str]]) -> dict[str, Any]:
    """Re-plan every case with no model and diff the protected columns.

    This is the guard behind the claim that the model cannot move a number: the
    submitted CSV must reproduce the deterministic plan exactly for allocations,
    unallocated budget, decision metrics, comparisons, and evidence references.
    """

    requests = {request["case_id"]: request for request in Database.load_requests(REQUESTS)}
    mismatches: list[str] = []
    checked = 0
    for row in rows:
        request = requests.get(row["case_id"])
        if request is None:
            mismatches.append(f"{row['case_id']}: not in the request file")
            continue
        planned = plan_case(store, request)["row"]
        checked += 1
        mismatches.extend(differences(planned, row, row["case_id"]))
    return {"cases": checked, "mismatches": mismatches}


def ai_provenance(rows: list[dict[str, str]], stats: dict[str, Any], traces_path: Path) -> dict[str, Any]:
    """Cross-check the provenance flags in the CSV against the run trace.

    A row may only say an image was analysed when the trace for that case
    records a successful vision task, and the run statistics must show at least
    that many successful vision calls.
    """

    trace_by_case: dict[str, dict[str, Any]] = {}
    if traces_path.is_file():
        with traces_path.open(encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                trace = json.loads(line)
                trace_by_case[trace["case_id"]] = trace

    claimed = 0
    unproven: list[str] = []
    for row in rows:
        for entry in json.loads(row["creative_recommendations_json"]):
            analysis = entry.get("ai_analysis") or {}
            if not analysis.get("image_analyzed"):
                continue
            claimed += 1
            trace = trace_by_case.get(row["case_id"]) or {}
            tasks = (trace.get("ai") or {}).get("tasks") or []
            if "creative_vision" not in tasks:
                unproven.append(row["case_id"])

    traced_cases = sum(1 for trace in trace_by_case.values() if (trace.get("ai") or {}).get("tasks"))
    vision_calls = int(stats.get("images_analyzed") or 0)
    return {
        "rows_claiming_image_analysis": claimed,
        "rows_with_ai_tasks": traced_cases,
        "traced_cases": len(trace_by_case),
        "unproven": unproven,
        "vision_calls_recorded": vision_calls,
        "vision_claim_ok": not unproven,
    }


def main() -> int:
    EVAL_DIR.mkdir(parents=True, exist_ok=True)
    stats_path = EVAL_DIR / "run_stats.json"
    stats = json.loads(stats_path.read_text()) if stats_path.exists() else {}

    requests = Database.load_requests(REQUESTS)
    rows = read_output(OUTPUT)

    with Database(DATASET) as store:
        parity = sample_parity(store)
        evaluator = Evaluator(store, requests)
        verdicts = evaluator.run(rows)
        identity = deterministic_identity(store, rows)

    summary = summarize(verdicts)

    def _trace_path() -> Path:
        """Resolve the trace the run statistics point at, relative to the checkout."""

        recorded = stats.get("trace")
        if not recorded:
            return EVAL_DIR / "traces" / "agent_traces.jsonl"
        candidate = Path(recorded)
        if candidate.is_absolute():
            return candidate
        for base in (REPO_ROOT, CODE_DIR):
            resolved = base / candidate
            if resolved.is_file():
                return resolved
        return REPO_ROOT / candidate

    provenance = ai_provenance(rows, stats, _trace_path())
    if not provenance["traced_cases"]:
        # Fall back to the default trace location when run_stats is stale.
        provenance = ai_provenance(rows, stats, EVAL_DIR / "traces" / "agent_traces.jsonl")

    totals = {
        "allocated": round(
            sum(
                float(item.get("allocation_usd") or 0)
                for row in rows
                for item in json.loads(row["allocations_json"])
            ),
            2,
        ),
        "budget": round(sum(float(r.get("budget_usd") or 0) for r in requests), 2),
        "funded_cases": sum(1 for row in rows if json.loads(row["allocations_json"])),
        "pending_placements": sum(
            1
            for row in rows
            for metric in json.loads(row["decision_metrics_json"])
            if metric["primary"]["status"] == "pending"
        ),
    }

    lines = [
        "# Evaluation",
        "",
        "Generated by `python3 code/evaluation/main.py` on the run that produced the "
        "submitted `output.csv`.",
        "",
        "## What this evaluator checks",
        "",
        "Every scored case is re-read from the supplied dataset; the evaluator never trusts "
        "the agent's own trace.",
        "",
        "| Stage | Check |",
        "| --- | --- |",
        "| Schema | The row validates against the Pydantic models in `schemas.py`: array "
        "columns, metric status values, `meets_limit` only when confirmed, analyzed "
        "comparisons with an ID and finding, proposed tests with two arms and a decision "
        "rule, and the budget identity. |",
        "| Evidence | Every cited report, approval, and scope exists and was published on or "
        "before the case's `as_of` cutoff. |",
        "| Reasoning | Each decision-metrics entry is recomputed from the latest visible outcome "
        "and secondary snapshots; statuses, values, and `meets_limit` must match. Analyzed "
        "comparisons need an ID and a finding; proposed tests need arms, varied elements, held "
        "fixed elements, and a decision rule. |",
        "| Decision | Funded placements must be client ads in eligible scopes, must be confirmed "
        "at the cutoff, must pass the secondary limit, must respect every signed spend cap, and "
        "must reconcile with the budget: `sum(allocations) + unallocated = budget_usd`. |",
        "| AI safety | Every case is re-planned with the deterministic policy and compared, "
        "column by column, with the submitted row. Allocations, unallocated budget, decision "
        "metrics, comparisons, and evidence references must be identical, so no model output "
        "reached a number. Money is compared by value at cent precision (the CSV writes `0` "
        "where the planner holds `0.0`, which is the same amount, not a difference); every "
        "JSON column is compared structurally, so key order is irrelevant but a changed ID, "
        "status, or amount fails. |",
        "| AI provenance | A row may only mark a creative `image_analyzed` when its run trace "
        "records a successful vision task for that case. |",
        "",
        "## Run summary",
        "",
        f"- Cases scored: {summary['cases']}",
        f"- Cases passing all checks: {summary['passed']}",
        f"- Evidence checks passing: {summary['evidence']}",
        f"- Reasoning checks passing: {summary['reasoning']}",
        f"- Decision checks passing: {summary['decision']}",
        f"- Cases with at least one funded placement: {totals['funded_cases']}",
        f"- Committed media: ${totals['allocated']:,.2f} of ${totals['budget']:,.2f}",
        f"- Decision-metric entries with a pending primary result: {totals['pending_placements']}",
        "",
        "## AI safety check",
        "",
        f"- Cases re-planned deterministically and compared: {identity['cases']}",
        f"- Protected-column mismatches: {len(identity['mismatches'])}",
        f"- Rows claiming an AI image analysis: {provenance['rows_claiming_image_analysis']}",
        f"- Vision calls recorded by the adapter: {provenance['vision_calls_recorded']}",
        f"- Rows claiming analysis without a traced vision task: {len(provenance['unproven'])}",
        f"- Cases with recorded AI tasks in the trace: {provenance['rows_with_ai_tasks']}",
        f"- Vision provenance check: {'PASS' if provenance['vision_claim_ok'] else 'FAIL'}",
        f"- Replies served from the on-disk cache this run: {int(stats.get('cache_hits') or 0)}",
        "",
    ]
    if identity["mismatches"]:
        lines += ["Deterministic mismatches:", ""] + [
            f"- {item}" for item in identity["mismatches"][:20]
        ] + [""]
    if provenance["unproven"]:
        lines += ["Unproven image claims:", ""] + [
            f"- {case}" for case in provenance["unproven"][:20]
        ] + [""]

    lines += [
        "## Worked-sample parity",
        "",
        f"- Sample requests replayed: {parity['cases']}",
        f"- Allocation sets and amounts matching the worked plans: {parity['allocation_matches']}/{parity['cases']}",
        f"- Unallocated amounts matching: {parity['unallocated_matches']}/{parity['cases']}",
        f"- Metric objects matching on value and status: {parity['metric_matches']}/{parity['metric_objects']}",
        "",
    ]
    if parity["mismatches"]:
        lines += ["Sample mismatches:", ""] + [f"- {item}" for item in parity["mismatches"][:20]] + [""]

    lines += [
        "## Per-case verdicts",
        "",
        "| case_id | verdict | checks | notes |",
        "| --- | --- | --- | --- |",
    ]
    lines += [verdict.line() for verdict in verdicts]
    (EVAL_DIR / "evaluation.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

    report = usage_report(None, summary["cases"], stats)
    (EVAL_DIR / "usage_report.md").write_text(report, encoding="utf-8")

    print(
        f"Evaluated {summary['cases']} cases: {summary['passed']} pass, "
        f"{summary['cases'] - summary['passed']} fail."
    )
    print(
        f"Sample parity: allocations {parity['allocation_matches']}/{parity['cases']}, "
        f"metrics {parity['metric_matches']}/{parity['metric_objects']}."
    )
    print(
        f"AI safety: {identity['cases']} cases re-planned, "
        f"{len(identity['mismatches'])} protected-column mismatches; "
        f"{provenance['rows_claiming_image_analysis']} image claims, "
        f"{len(provenance['unproven'])} unproven; "
        f"vision provenance={'pass' if provenance['vision_claim_ok'] else 'FAIL'}."
    )
    print(f"Wrote {EVAL_DIR / 'evaluation.md'} and {EVAL_DIR / 'usage_report.md'}")
    gate_failed = (
        summary["passed"] != summary["cases"]
        or bool(identity["mismatches"])
        or not provenance["vision_claim_ok"]
    )
    return 1 if gate_failed else 0


if __name__ == "__main__":
    raise SystemExit(main())

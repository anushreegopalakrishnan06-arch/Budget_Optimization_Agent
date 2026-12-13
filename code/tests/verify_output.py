#!/usr/bin/env python3
"""Verify a produced ``output.csv`` without trusting the run that wrote it.

    python3 code/tests/verify_output.py                       # output.csv, all requests
    python3 code/tests/verify_output.py /tmp/opencode/ai20b.csv --limit 20

Checks, in order:

1. the header is exactly the published eight columns;
2. every row has a case ID from the request file, with no duplicates and none
   missing (unless ``--limit`` asks for a prefix);
3. every JSON cell parses, and validates against ``schemas.py``;
4. ``sum(allocations) + unallocated = budget`` for every case, to the cent;
5. every allocation stays inside its signed spend cap;
6. the five protected columns are identical to a fresh deterministic re-plan;
7. any ``image_analyzed`` claim is backed by a vision task in the trace.
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
from pathlib import Path

CODE_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = CODE_DIR.parent
sys.path.insert(0, str(CODE_DIR))

from agent import plan_case  # noqa: E402
from database import Database  # noqa: E402
from identity import differences  # noqa: E402
from schemas import validate_json_columns  # noqa: E402
from writer import DEFAULT_COLUMNS  # noqa: E402


def request_budget(row: dict, request_by_id: dict) -> float:
    request = request_by_id.get(row.get("case_id") or "")
    return float((request or {}).get("budget_usd") or 0)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", nargs="?", default=str(REPO_ROOT / "output.csv"))
    parser.add_argument("--requests", default=str(REPO_ROOT / "dataset" / "marketing_requests.csv"))
    parser.add_argument("--dataset-dir", default=str(REPO_ROOT / "dataset"))
    parser.add_argument("--trace", default=str(CODE_DIR / "evaluation" / "traces" / "agent_traces.jsonl"))
    parser.add_argument("--limit", type=int, default=None)
    args = parser.parse_args(argv)

    failures: list[str] = []
    requests = Database.load_requests(Path(args.requests))
    request_by_id = {request["case_id"]: request for request in requests}

    with Path(args.output).open(newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle)
        header = list(reader.fieldnames or [])
        rows = list(reader)

    print(f"file            : {args.output}")
    print(f"rows            : {len(rows)}")
    if header != list(DEFAULT_COLUMNS):
        failures.append(f"header is {header}, expected {list(DEFAULT_COLUMNS)}")
    print(f"header          : {'ok' if not failures else 'WRONG'}")

    expected_ids = [request["case_id"] for request in requests]
    if args.limit is not None:
        expected_ids = expected_ids[: args.limit]
    seen = [row["case_id"] for row in rows]
    duplicates = {case for case in seen if seen.count(case) > 1}
    missing = [case for case in expected_ids if case not in set(seen)]
    unexpected = [case for case in seen if case not in request_by_id]
    if duplicates:
        failures.append(f"duplicate case IDs: {sorted(duplicates)[:5]}")
    if missing:
        failures.append(f"missing case IDs: {missing[:5]} (+{max(0, len(missing) - 5)} more)")
    if unexpected:
        failures.append(f"case IDs not in the request file: {unexpected[:5]}")
    print(f"case ID coverage: {len(seen)} rows, {len(missing)} missing, {len(duplicates)} duplicate")

    json_errors = 0
    schema_errors = 0
    budget_errors = 0
    cap_errors = 0
    identity_errors: list[str] = []
    allocated_total = 0.0
    budget_total = 0.0

    traces: dict[str, dict] = {}
    trace_path = Path(args.trace)
    if trace_path.is_file():
        with trace_path.open(encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if line:
                    record = json.loads(line)
                    traces[record["case_id"]] = record

    with Database(Path(args.dataset_dir)) as store:
        for row in rows:
            case_id = row["case_id"]
            try:
                parsed = {column: json.loads(row[column]) for column in (
                    "allocations_json",
                    "decision_metrics_json",
                    "creative_recommendations_json",
                    "comparisons_json",
                    "evidence_refs_json",
                )}
            except json.JSONDecodeError as exc:
                json_errors += 1
                failures.append(f"{case_id}: JSON does not parse ({exc})")
                continue
            try:
                merged = {**row, **parsed}
                validate_json_columns(merged, request_budget(row, request_by_id))
            except Exception as exc:
                schema_errors += 1
                failures.append(f"{case_id}: schema ({str(exc).splitlines()[0][:160]})")

            request = request_by_id.get(case_id)
            if request is None:
                continue
            budget = float(request.get("budget_usd") or 0)
            allocated = round(sum(float(item["allocation_usd"]) for item in parsed["allocations_json"]), 2)
            unallocated = round(float(row["unallocated_budget_usd"] or 0), 2)
            allocated_total += allocated
            budget_total += budget
            if abs(allocated + unallocated - budget) > 0.01:
                budget_errors += 1
                failures.append(
                    f"{case_id}: {allocated} + {unallocated} != {budget}"
                )

            result = plan_case(store, request)
            planned = result["row"]
            caps = {
                placement.ad_id: placement.ad_cap
                for placement in result["evidence"].placements.values()
            }
            for item in parsed["allocations_json"]:
                cap = caps.get(item["ad_variant_id"])
                if cap is not None and float(item["allocation_usd"]) > cap + 0.011:
                    cap_errors += 1
                    failures.append(
                        f"{case_id}: {item['ad_variant_id']} allocates "
                        f"{item['allocation_usd']} over its {cap} cap"
                    )
            for finding in differences(planned, row, case_id):
                identity_errors.append(finding)

    print(f"JSON + schema   : {len(rows) - json_errors - schema_errors}/{len(rows)} valid")
    print(f"budget identity : {len(rows) - budget_errors}/{len(rows)} reconcile")
    print(f"spend caps      : {len(rows) - cap_errors}/{len(rows)} respected")
    print(f"committed       : ${allocated_total:,.2f} of ${budget_total:,.2f}")
    print(f"protected cols  : {len(rows)} re-planned, {len(identity_errors)} mismatch(es)")

    image_claims = 0
    unproven = 0
    ai_cases = 0
    for row in rows:
        for entry in json.loads(row["creative_recommendations_json"]):
            if (entry.get("ai_analysis") or {}).get("image_analyzed"):
                image_claims += 1
                tasks = (traces.get(row["case_id"], {}).get("ai") or {}).get("tasks") or []
                if "creative_vision" not in tasks:
                    unproven += 1
        ai = (traces.get(row["case_id"], {}).get("ai") or {})
        if (ai.get("applied") or {}).get("rationale"):
            ai_cases += 1
    print(f"AI-assisted     : {ai_cases}/{len(rows)} rows carry a model-written rationale")
    print(f"image claims    : {image_claims} claimed, {unproven} without a traced vision call")

    if identity_errors:
        failures.extend(identity_errors[:10])
    if unproven:
        failures.append(f"{unproven} image claim(s) without a traced vision call")

    print()
    if failures:
        print(f"FAILED: {len(failures)} problem(s)")
        for item in failures[:20]:
            print(f"  - {item}")
        return 1
    print("PASSED: every check succeeded")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

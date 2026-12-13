#!/usr/bin/env python3
"""Compare deterministic and AI outputs without permitting protected changes.

    python3 code/tests/compare_outputs.py /tmp/baseline.csv /tmp/ai.csv
"""

from __future__ import annotations

import argparse
import csv
import sys
from pathlib import Path

CODE_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(CODE_DIR))

from identity import differences  # noqa: E402


def read_rows(path: Path) -> dict[str, dict[str, str]]:
    with path.open(newline="", encoding="utf-8") as handle:
        rows = list(csv.DictReader(handle))
    result: dict[str, dict[str, str]] = {}
    for row in rows:
        case_id = row.get("case_id", "")
        if not case_id:
            raise ValueError(f"{path}: row is missing case_id")
        if case_id in result:
            raise ValueError(f"{path}: duplicate case_id {case_id}")
        result[case_id] = row
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("ai_output", type=Path)
    args = parser.parse_args(argv)

    baseline = read_rows(args.baseline)
    ai_output = read_rows(args.ai_output)
    if baseline.keys() != ai_output.keys():
        missing = sorted(baseline.keys() - ai_output.keys())
        extra = sorted(ai_output.keys() - baseline.keys())
        print(f"FAILED: case coverage differs; missing={missing[:5]}, extra={extra[:5]}")
        return 1

    mismatches = [
        item
        for case_id, row in baseline.items()
        for item in differences(row, ai_output[case_id], case_id)
    ]
    if mismatches:
        print(f"FAILED: {len(mismatches)} protected-column mismatch(es)")
        for item in mismatches[:20]:
            print(f"  - {item}")
        return 1

    print(
        f"PASSED: {len(baseline)} cases; allocations, unallocated budget, decision metrics, "
        "comparisons, and evidence references are identical."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

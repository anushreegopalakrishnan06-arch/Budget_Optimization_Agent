"""CSV writing and contract validation for the campaign plan."""

from __future__ import annotations

import csv
import json
from pathlib import Path
from typing import Any, Iterable, Sequence

from schemas import validate_json_columns

JSON_COLUMNS = (
    "allocations_json",
    "decision_metrics_json",
    "creative_recommendations_json",
    "comparisons_json",
    "evidence_refs_json",
)

DEFAULT_COLUMNS = (
    "case_id",
    "allocations_json",
    "unallocated_budget_usd",
    "decision_metrics_json",
    "creative_recommendations_json",
    "comparisons_json",
    "evidence_refs_json",
    "rationale",
)


def read_template_columns(template_path: str | Path) -> list[str]:
    """Read the exact output header from ``dataset/output.csv``."""

    with Path(template_path).open(newline="", encoding="utf-8") as handle:
        reader = csv.reader(handle)
        try:
            columns = next(reader)
        except StopIteration as exc:
            raise ValueError(f"empty output template: {template_path}") from exc
    if not columns:
        raise ValueError(f"empty output header: {template_path}")
    return columns


def compact_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def number_text(value: Any) -> str:
    """Render a numeric cell without a redundant trailing ``.0``."""

    if value is None or value == "":
        return ""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return str(value)
    if abs(number - round(number)) < 1e-9:
        return str(int(round(number)))
    return f"{number:.2f}".rstrip("0").rstrip(".")


def _cell(value: Any, column: str) -> str:
    if column in JSON_COLUMNS:
        return value if isinstance(value, str) else compact_json(value)
    if column == "unallocated_budget_usd":
        return number_text(value)
    if value is None:
        return ""
    return str(value)


def write_output(
    output_path: str | Path,
    rows: Iterable[dict[str, Any]],
    columns: Sequence[str],
) -> int:
    rows = list(rows)
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(
            handle,
            fieldnames=list(columns),
            extrasaction="ignore",
            lineterminator="\n",
        )
        writer.writeheader()
        for row in rows:
            missing = [column for column in columns if column not in row]
            if missing:
                raise ValueError(f"row {row.get('case_id', '?')} missing columns: {missing}")
            writer.writerow({column: _cell(row[column], column) for column in columns})
    return len(rows)


def validate_output(
    output_path: str | Path,
    requests: Sequence[dict[str, str]],
    columns: Sequence[str],
) -> dict[str, Any]:
    """Validate structure and arithmetic against the published output contract."""

    expected: dict[str, float] = {
        request["case_id"]: float(request.get("budget_usd") or 0) for request in requests
    }
    if len(set(expected)) != len(requests):
        raise ValueError("the request file contains duplicate case_id values")

    with Path(output_path).open(newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle)
        header = reader.fieldnames
        if header != list(columns):
            raise ValueError(f"unexpected header: {header!r}; expected {list(columns)!r}")
        rows = list(reader)

    if len(rows) != len(expected):
        raise ValueError(f"expected {len(expected)} data rows, found {len(rows)}")

    seen: set[str] = set()
    for line_number, row in enumerate(rows, start=2):
        case_id = row.get("case_id", "")
        if case_id not in expected:
            raise ValueError(f"row {line_number} has an unexpected case_id: {case_id!r}")
        if case_id in seen:
            raise ValueError(f"duplicate case_id: {case_id}")
        seen.add(case_id)

        parsed: dict[str, Any] = {}
        for column in JSON_COLUMNS:
            cell = row.get(column, "")
            if cell == "":
                raise ValueError(f"row {line_number} ({case_id}) has an empty {column}")
            try:
                value = json.loads(cell)
            except json.JSONDecodeError as exc:
                raise ValueError(
                    f"row {line_number} ({case_id}) has invalid JSON in {column}: {exc}"
                ) from exc
            if not isinstance(value, list):
                raise ValueError(f"row {line_number} ({case_id}) {column} must be a JSON array")
            parsed[column] = value

        try:
            validate_json_columns({**row, **parsed}, expected[case_id])
        except Exception as exc:
            raise ValueError(
                f"row {line_number} ({case_id}) violates the output schema: "
                f"{str(exc).splitlines()[0]}"
            ) from exc

        allocated = round(
            sum(float(item.get("allocation_usd") or 0) for item in parsed["allocations_json"]),
            2,
        )
        unallocated = float(row["unallocated_budget_usd"])
        if allocated + unallocated > expected[case_id] + 0.01:
            raise ValueError(
                f"row {line_number} ({case_id}) allocates {allocated + unallocated} "
                f"against a budget of {expected[case_id]}"
            )

    missing = set(expected) - seen
    if missing:
        raise ValueError(f"missing case_id values: {sorted(missing)[:5]}")

    return {"rows": len(rows), "columns": len(columns)}

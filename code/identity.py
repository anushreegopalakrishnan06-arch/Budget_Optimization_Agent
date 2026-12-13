"""Protected-column identity: proof that the model never moved a number.

The deterministic policy owns five columns.  This module is the single
implementation of "are these two rows the same plan?", used by

* ``main.py``      - to snapshot the columns before enrichment and fail the run
                     if the model changed one, and
* ``evaluation/main.py`` - to re-plan every case with no model and compare the
                     result with the submitted CSV.

It lives in its own module because the comparison is subtle.  A CSV cell is
text: ``writer.number_text`` renders ``0.0`` as ``0``, so comparing the raw
strings reports a mismatch on every row whose unallocated budget is a whole
number.  Numbers are therefore compared by value at cent precision, while IDs,
names, statuses and ordering stay exactly equal.
"""

from __future__ import annotations

import json
from typing import Any, Mapping

#: Columns only the deterministic policy may write.
PROTECTED_COLUMNS = (
    "allocations_json",
    "unallocated_budget_usd",
    "decision_metrics_json",
    "comparisons_json",
    "evidence_refs_json",
)

#: Protected columns that hold one number rather than a JSON document.
NUMERIC_PROTECTED = frozenset({"unallocated_budget_usd"})

#: Money is compared to the cent; anything finer is float noise, not a decision.
CENT = 2


def _normalise_numbers(value: Any) -> Any:
    """Recursively render every number at a fixed precision."""

    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, (int, float)):
        return f"{round(float(value), CENT):.2f}"
    if isinstance(value, str):
        return value
    if isinstance(value, Mapping):
        return {str(key): _normalise_numbers(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_normalise_numbers(item) for item in value]
    return str(value)


def canonical(field: str, value: Any) -> str:
    """A stable text form of one protected cell, whether from a row or a CSV."""

    if field in NUMERIC_PROTECTED:
        if isinstance(value, str) and not value.strip():
            return ""
        return f"{round(float(value), CENT):.2f}"
    if isinstance(value, str):
        parsed = json.loads(value)
    else:
        parsed = value
    return json.dumps(_normalise_numbers(parsed), sort_keys=True, separators=(",", ":"))


def snapshot(row: Mapping[str, Any]) -> dict[str, str]:
    """Capture the protected columns so a later comparison can detect a change."""

    return {field: canonical(field, row.get(field)) for field in PROTECTED_COLUMNS}


def differences(
    planned: Mapping[str, Any],
    submitted: Mapping[str, Any],
    case_id: str | None = None,
) -> list[str]:
    """Every protected column that differs between the plan and the submission."""

    label = case_id or str(submitted.get("case_id") or planned.get("case_id") or "row")
    out: list[str] = []
    for field in PROTECTED_COLUMNS:
        if canonical(field, planned.get(field)) != canonical(field, submitted.get(field)):
            out.append(f"{label}: {field} differs from the deterministic plan")
    return out

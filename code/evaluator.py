"""Independent checks for a completed plan file.

The evaluator re-reads the supplied evidence instead of trusting the agent's
own trace.  It scores each case on three questions from the brief:

* Evidence  - were the cited records visible at the case's cutoff?
* Reasoning - do the reported metrics and comparisons recompute from those records?
* Decision  - does the plan respect eligibility, caps, budget, and the secondary limit?

Every check returns a note so ``evaluation.md`` can explain a failure.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

from analytics import as_float, build_evidence, check_limit
from database import Database
from media import inspect_asset
from schemas import validate_json_columns

REPORT_PREFIXES = ("outcome-report_", "secondary-report_")
LIMIT_PREFIX = "ad-limit_"
SEGMENT_PREFIX = "video-segment_"
TEST_PREFIX = "ab-test_"
SCOPE_PREFIX = "scope_"
AD_PREFIX = "ad_"
DELIVERY_PREFIX = "delivery_"


@dataclass
class CaseVerdict:
    case_id: str
    evidence: bool = True
    reasoning: bool = True
    decision: bool = True
    notes: list[str] = field(default_factory=list)
    refs_checked: int = 0
    metrics_checked: int = 0
    allocations_checked: int = 0
    schema_ok: bool = True

    def fail(self, stage: str, note: str) -> None:
        setattr(self, stage, False)
        self.notes.append(note)

    @property
    def passed(self) -> bool:
        return self.evidence and self.reasoning and self.decision

    def line(self) -> str:
        stages = []
        stages.append("evidence=pass" if self.evidence else "evidence=fail")
        stages.append("reasoning=pass" if self.reasoning else "reasoning=fail")
        stages.append("decision=pass" if self.decision else "decision=fail")
        verdict = "PASS" if self.passed else "FAIL"
        if self.notes:
            note = "; ".join(self.notes)
        else:
            note = (
                f"{self.refs_checked} ref{'s' if self.refs_checked != 1 else ''} dated to "
                f"the cutoff, {self.metrics_checked} metric"
                f"{'s' if self.metrics_checked != 1 else ''} recomputed, "
                f"{self.allocations_checked} allocation"
                f"{'s' if self.allocations_checked != 1 else ''} cap-checked"
            )
        return f"| {self.case_id} | {verdict} | {' '.join(stages)} | {note} |"


class Evaluator:
    """Recompute the evidence-facing claims in a generated plan file."""

    def __init__(self, store: Database, requests: Iterable[dict[str, str]]) -> None:
        self.store = store
        self.requests = {request["case_id"]: request for request in requests}
        self._report_dates: dict[str, str | None] = {}
        self._limit_dates: dict[str, str | None] = {}
        self._scope_dates: dict[str, dict[str, Any]] = {}

    # ------------------------------------------------------------------
    # Source-date lookups
    # ------------------------------------------------------------------
    def report_date(self, report_id: str) -> str | None:
        if report_id in self._report_dates:
            return self._report_dates[report_id]
        value: str | None = None
        if report_id.startswith("outcome-report_"):
            row = self.store._connections["outcome_reports"].execute(  # noqa: SLF001
                "SELECT reported_on FROM outcome_reports WHERE report_id = ?", (report_id,)
            ).fetchone()
            value = row["reported_on"] if row else None
        elif report_id.startswith("secondary-report_"):
            row = self.store._connections["secondary_reports"].execute(  # noqa: SLF001
                "SELECT reported_on FROM secondary_reports WHERE report_id = ?", (report_id,)
            ).fetchone()
            value = row["reported_on"] if row else None
        self._report_dates[report_id] = value
        return value

    def limit_row(self, limit_id: str) -> dict[str, Any] | None:
        row = self.store._connections["ad_limits"].execute(  # noqa: SLF001
            "SELECT * FROM ad_limits WHERE limit_id = ?", (limit_id,)
        ).fetchone()
        return dict(row) if row else None

    def scope_row(self, scope_id: str) -> dict[str, Any] | None:
        if scope_id not in self._scope_dates:
            row = self.store._connections["case_scopes"].execute(  # noqa: SLF001
                "SELECT * FROM case_scopes WHERE scope_id = ?", (scope_id,)
            ).fetchone()
            self._scope_dates[scope_id] = dict(row) if row else {}
        return self._scope_dates[scope_id] or None

    def delivery_row(self, delivery_id: str) -> dict[str, Any] | None:
        row = self.store._connections["delivery_report"].execute(  # noqa: SLF001
            "SELECT * FROM delivery_report WHERE delivery_id = ?", (delivery_id,)
        ).fetchone()
        return dict(row) if row else None

    # ------------------------------------------------------------------
    # Checks
    # ------------------------------------------------------------------
    def evaluate_row(self, row: dict[str, str]) -> CaseVerdict:
        case_id = row["case_id"]
        request = self.requests[case_id]
        verdict = CaseVerdict(case_id)
        as_of = request["as_of"]

        allocations = json.loads(row["allocations_json"])
        metrics = json.loads(row["decision_metrics_json"])
        refs = json.loads(row["evidence_refs_json"])
        comparisons = json.loads(row["comparisons_json"])
        creative = json.loads(row["creative_recommendations_json"])
        unallocated = as_float(row.get("unallocated_budget_usd"))
        budget = as_float(request.get("budget_usd")) or 0.0

        # ---- Schema ---------------------------------------------------
        try:
            validate_json_columns(
                {
                    "case_id": case_id,
                    "allocations_json": allocations,
                    "decision_metrics_json": metrics,
                    "creative_recommendations_json": creative,
                    "comparisons_json": comparisons,
                    "evidence_refs_json": refs,
                    "unallocated_budget_usd": unallocated,
                    "rationale": row.get("rationale") or "",
                },
                budget,
            )
        except Exception as exc:  # pydantic.ValidationError or ValueError
            verdict.fail("decision", f"schema: {str(exc).splitlines()[0]}")
            verdict.schema_ok = False

        # ---- Evidence -------------------------------------------------
        if not refs:
            verdict.fail("evidence", "no evidence references")
        verdict.refs_checked = len(refs)
        for ref in refs:
            source = str(ref.get("source_id") or "")
            detail = str(ref.get("detail") or "")
            if not source or not detail:
                verdict.fail("evidence", "empty source_id or detail")
                continue
            if source.startswith(REPORT_PREFIXES):
                published = self.report_date(source)
                if published is None:
                    verdict.fail("evidence", f"{source} does not exist")
                elif published > as_of:
                    verdict.fail("evidence", f"{source} published after {as_of}")
            elif source.startswith(LIMIT_PREFIX):
                limit = self.limit_row(source)
                if limit is None:
                    verdict.fail("evidence", f"{source} does not exist")
                elif limit["reported_on"] > as_of:
                    verdict.fail("evidence", f"{source} reported after {as_of}")
                elif limit["scope_id"] not in {s["scope_id"] for s in self.store.case_scopes(case_id)}:
                    verdict.fail("evidence", f"{source} belongs to another case")
            elif source.startswith(SCOPE_PREFIX):
                scope = self.scope_row(source)
                if scope is None or scope.get("case_id") != case_id:
                    verdict.fail("evidence", f"{source} is not a scope of this case")

        # ---- Reasoning ------------------------------------------------
        evidence = build_evidence(self.store, request)
        expected = {
            (p.ad_id, p.scope_id): p for p in evidence.placements.values()
        }
        reported_keys = {
            (m.get("ad_variant_id"), (m.get("scope") or {}).get("scope_id")) for m in metrics
        }
        if not reported_keys:
            verdict.fail("reasoning", "decision metrics are empty")
        for key, placement in expected.items():
            if key not in reported_keys:
                verdict.fail("reasoning", f"missing metrics for {key[0]} in {key[1]}")

        verdict.metrics_checked = len(metrics)
        for metric in metrics:
            key = (metric.get("ad_variant_id"), (metric.get("scope") or {}).get("scope_id"))
            placement = expected.get(key)
            if placement is None:
                verdict.fail("reasoning", f"metrics cite unknown placement {key}")
                continue
            primary = metric.get("primary") or {}
            secondary = metric.get("secondary") or {}
            expected_status = placement.outcome_status
            if expected_status == "confirmed":
                if request["objective"] == "cost_per_outcome" and not placement.outcome_count:
                    expected_status = "unavailable"
                elif request["objective"] == "net_value" and placement.contributions_missing:
                    expected_status = "unavailable"
            if primary.get("status") != expected_status:
                verdict.fail(
                    "reasoning",
                    f"{key[0]} primary status {primary.get('status')} should be {expected_status}",
                )
            expected_outcomes = (
                placement.outcome_count if placement.outcome_status == "confirmed" else None
            )
            if metric.get("qualifying_outcomes") != expected_outcomes:
                verdict.fail(
                    "reasoning",
                    f"{key[0]} qualifying_outcomes {metric.get('qualifying_outcomes')} "
                    f"should be {expected_outcomes}",
                )
            if secondary.get("status") != placement.secondary_status:
                verdict.fail(
                    "reasoning",
                    f"{key[0]} secondary status {secondary.get('status')} should be {placement.secondary_status}",
                )
            if placement.secondary_value is not None:
                value = as_float(secondary.get("value"))
                if value is None or abs(value - round(placement.secondary_value, 2)) > 0.011:
                    verdict.fail(
                        "reasoning",
                        f"{key[0]} secondary value {secondary.get('value')} should be {round(placement.secondary_value, 2)}",
                    )
                expected_pass = check_limit(
                    placement.secondary_value,
                    request["secondary_operator"],
                    as_float(request.get("secondary_limit_pct")),
                )
                if secondary.get("meets_limit") != expected_pass:
                    verdict.fail("reasoning", f"{key[0]} meets_limit does not match the data")

        # ---- Decision -------------------------------------------------
        total = round(sum(float(a.get("allocation_usd") or 0) for a in allocations), 2)
        if unallocated is None:
            verdict.fail("decision", "unallocated_budget_usd is not numeric")
        elif abs(total + unallocated - budget) > 0.011:
            verdict.fail(
                "decision",
                f"allocations {total} + unallocated {unallocated} do not equal budget {budget}",
            )

        scope_used: dict[str, float] = {}
        verdict.allocations_checked = len(allocations)
        for allocation in allocations:
            ad_id = allocation.get("ad_variant_id")
            scope_id = (allocation.get("scope") or {}).get("scope_id")
            amount = as_float(allocation.get("allocation_usd"))
            if amount is None or amount <= 0:
                verdict.fail("decision", f"invalid allocation amount for {ad_id}")
                continue
            placement = expected.get((ad_id, scope_id))
            if placement is None:
                verdict.fail("decision", f"funds {ad_id} in {scope_id} with no visible delivery")
                continue
            if not placement.is_client_ad or placement.ad.get("campaign_id") != request["campaign_id"]:
                verdict.fail("decision", f"funds a non-client ad {ad_id}")
            if placement.scope.get("eligible") != 1:
                verdict.fail("decision", f"scope {scope_id} is not eligible")
            if placement.outcome_status != "confirmed":
                verdict.fail("decision", f"{ad_id} primary result is {placement.outcome_status}")
            if not placement.passes_limit(
                request["secondary_operator"], as_float(request.get("secondary_limit_pct"))
            ):
                verdict.fail("decision", f"{ad_id} does not clear the secondary limit")
            if placement.blocked:
                verdict.fail("decision", f"{ad_id} is blocked by its approval record")
            if placement.ad_cap is not None and amount > placement.ad_cap + 0.011:
                verdict.fail("decision", f"{ad_id} exceeds its signed cap")
            scope_used[scope_id] = scope_used.get(scope_id, 0.0) + amount

        for scope_id, used in scope_used.items():
            scope = next((p.scope for p in expected.values() if p.scope_id == scope_id), None)
            cap = as_float((scope or {}).get("max_spend_usd"))
            if cap is not None and used > cap + 0.011:
                verdict.fail("decision", f"{scope_id} allocates {used} over its {cap} cap")

        for entry in comparisons:
            if entry.get("status") == "analyzed":
                if not entry.get("comparison_id") or not entry.get("finding"):
                    verdict.fail("reasoning", "analyzed comparison lacks an id or finding")
            elif entry.get("status") == "proposed":
                if not entry.get("arms") or not entry.get("varied") or not entry.get("held_fixed"):
                    verdict.fail("reasoning", "proposed test lacks arms, varied, or held_fixed")
                if not entry.get("decision_rule"):
                    verdict.fail("reasoning", "proposed test lacks a decision rule")

        for entry in creative:
            if not entry.get("element") or not entry.get("proposed_change"):
                verdict.fail("reasoning", "creative recommendation lacks an element or change")
            source = entry.get("source_id")
            if source and source.startswith(SEGMENT_PREFIX):
                row_ = self.store._connections["video_segment_metrics"].execute(  # noqa: SLF001
                    "SELECT reported_on FROM video_segment_metrics WHERE segment_report_id = ?",
                    (source,),
                ).fetchone()
                if row_ is None:
                    verdict.fail("evidence", f"{source} does not exist")
                elif row_["reported_on"] > as_of:
                    verdict.fail("evidence", f"{source} reported after the cutoff")
            asset = entry.get("asset")
            if asset:
                observation = inspect_asset(self.store.dataset_dir, asset.get("media_path"))
                if observation is None:
                    verdict.fail("evidence", f"{asset.get('media_path')} is not in the dataset")
                else:
                    measured = observation.as_dict()
                    for field in ("width_px", "height_px", "duration_seconds"):
                        claimed = asset.get(field)
                        actual = measured.get(field)
                        if claimed is None or actual is None:
                            continue
                        if abs(float(claimed) - float(actual)) > 0.051:
                            verdict.fail(
                                "evidence",
                                f"{asset.get('media_path')} {field} {claimed} != measured {actual}",
                            )

        return verdict

    # ------------------------------------------------------------------
    def run(self, rows: Iterable[dict[str, str]]) -> list[CaseVerdict]:
        return [self.evaluate_row(row) for row in rows]


def read_output(path: str | Path) -> list[dict[str, str]]:
    import csv

    with Path(path).open(newline="", encoding="utf-8") as handle:
        return list(csv.DictReader(handle))


def summarize(verdicts: list[CaseVerdict]) -> dict[str, Any]:
    stages = {"evidence": 0, "reasoning": 0, "decision": 0}
    for verdict in verdicts:
        stages["evidence"] += int(verdict.evidence)
        stages["reasoning"] += int(verdict.reasoning)
        stages["decision"] += int(verdict.decision)
    return {
        "cases": len(verdicts),
        "passed": sum(1 for v in verdicts if v.passed),
        "evidence": stages["evidence"],
        "reasoning": stages["reasoning"],
        "decision": stages["decision"],
    }

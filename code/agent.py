"""Per-request plan generation: evidence -> decision -> printable record."""

from __future__ import annotations

import json
import re
from typing import Any

from analytics import (
    CaseEvidence,
    build_evidence,
    Placement,
    aggregate_outcomes,
    aggregate_secondary,
    as_float,
    build_funnel,
    contribution_from_question,
    contribution_from_reason,
    round2,
)
from comparisons import build_comparisons
from creative_analyzer import build_creative_recommendations
from database import Database
from decision_engine import Plan, build_plan

REFERENCE_DELIVERY_RE = re.compile(r"delivery_\d+")


def _money(value: float | None) -> str:
    if value is None:
        return "n/a"
    if abs(value - round(value)) < 1e-9:
        return f"${int(round(value)):,}"
    return f"${value:,.2f}"


def _short(value: str | None, limit: int = 150) -> str:
    text = (value or "").strip().replace("\n", " ")
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _objective_phrase(request: dict[str, str]) -> str:
    objective = request["objective"]
    event = request["success_event"].replace("_", " ")
    if objective == "cost_per_outcome":
        return f"the lowest cost per {event}"
    if objective == "net_value":
        return f"the highest net contribution from {event}"
    return f"the largest number of {event}"


def _limit_text(value: Any) -> str:
    number = as_float(value)
    if number is None:
        return "n/a"
    return str(int(number)) if abs(number - round(number)) < 1e-9 else f"{number:g}"


def _placement_reason(evidence: CaseEvidence, placement: Placement) -> str:
    objective = evidence.request["objective"]
    if objective == "cost_per_outcome":
        return f"{_money(placement.cost_per_outcome)} per confirmed outcome"
    if objective == "net_value":
        net = placement.net_value(evidence.incentive)
        per_dollar = placement.net_value_per_dollar(evidence.incentive)
        if net is None or per_dollar is None:
            return "contribution not published"
        return (
            f"${net:,.2f} net contribution on {_money(placement.spend)} of spend "
            f"({placement.outcome_count} outcomes, ${per_dollar:,.2f} per dollar)"
        )
    return (
        f"{placement.outcome_count} confirmed outcomes at "
        f"{_money(placement.cost_per_outcome)} each"
    )


def _plural(count: int, word: str) -> str:
    return f"{count} {word}" + ("" if count == 1 else "s")


def _rationale(evidence: CaseEvidence, plan: Plan) -> str:
    request = evidence.request
    budget = as_float(request.get("budget_usd")) or 0.0
    limit = _limit_text(request.get("secondary_limit_pct"))
    secondary = request["secondary_metric"].replace("_", " ")
    parts: list[str] = []

    if budget <= 0:
        return (
            "No new media budget is attached to this request, so nothing is booked. "
            "The answer rests on the visible reports, the completed comparisons, and the "
            "creative evidence."
        )

    if plan.funded:
        funded = "; ".join(
            f"{placement.ad_id} in {placement.scope.get('region') or placement.scope_id} "
            f"at {_money(next(a['allocation_usd'] for a in plan.allocations if a['ad_variant_id'] == placement.ad_id and a['scope']['scope_id'] == placement.scope_id))} "
            f"({_placement_reason(evidence, placement)})"
            for placement in plan.funded
        )
        parts.append(f"Fund {funded}.")
    else:
        parts.append(
            "Hold the money: no listed placement clears every gate visible at the cutoff."
        )

    parts.append(
        f"The choice targets {_objective_phrase(request)} while keeping {secondary} "
        f"{request['secondary_operator']} {limit}%."
    )

    if re.search(r"benchmark|reference extract", request["question"], re.I):
        visible = {delivery["delivery_id"] for delivery in evidence.deliveries}
        peer = [
            delivery_id
            for delivery_id in REFERENCE_DELIVERY_RE.findall(request["question"])
            if delivery_id not in visible
        ]
        if peer:
            parts.append(
                f"The named extract {peer[0]} comes from another advertiser's delivery, so "
                "it can only benchmark this plan; it cannot set the client's price or be "
                "funded here."
            )

    if plan.unallocated <= 0:
        parts.append("The full budget is committed inside the signed caps.")
        return " ".join(parts)

    pending = [r for r in plan.rejected if "pending" in r["reason"]]
    failing = [r for r in plan.rejected if "secondary" in r["reason"]]
    blocked = [r for r in plan.rejected if "approval" in r["reason"]]
    low = [r for r in plan.rejected if "confirmed outcomes" in r["reason"]]
    reasons: list[str] = []

    if plan.mode == "reservation":
        note = plan.notes[0].rstrip(".") if plan.notes else None
        if note:
            note = note[0].lower() + note[1:]
            reasons.append(note)
    elif plan.mode == "single" and plan.funded:
        caps = [
            _money(placement.ad_cap)
            for placement in plan.funded
            if placement.ad_cap is not None
        ]
        reasons.append(
            "the request allows only one block, and the signed cap on "
            f"{plan.funded[0].ad_id} is {caps[0] if caps else 'the full budget'}"
        )
    else:
        if failing:
            reasons.append(
                f"{_plural(len(failing), 'placement')} fail the {secondary} limit or have "
                "no usable secondary reading"
            )
        if pending:
            reasons.append(
                f"{_plural(len(pending), 'result')} settle after {evidence.as_of}, so they "
                "cannot change today's booking"
            )
        if low:
            reasons.append(
                f"{_plural(len(low), 'placement')} fall short of the confirmed-outcome "
                "floor in the request"
            )
        if blocked:
            reasons.append(
                f"{_plural(len(blocked), 'placement')} are blocked by an approval record"
            )
        if not reasons:
            reasons.append("the remaining eligible placement caps are fully committed")

    parts.append(
        f"{_money(plan.unallocated)} of the {_money(budget)} budget stays unallocated "
        f"because {'; '.join(reasons)}."
    )
    return " ".join(parts)


def _evidence_refs(
    evidence: CaseEvidence, plan: Plan, creative: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    request = evidence.request
    refs: list[dict[str, Any]] = [
        {
            "source_id": request["case_id"],
            "detail": (
                f"Request budget {_money(as_float(request.get('budget_usd')))}; objective "
                f"{request['objective']}; {request['secondary_metric']} "
                f"{request['secondary_operator']} {request['secondary_limit_pct']}%; "
                f"evidence cutoff {request['as_of']}."
            ),
        }
    ]
    if evidence.brief is not None:
        refs.append(
            {
                "source_id": evidence.brief["path"],
                "detail": "Client brief for the campaign goal, qualifying outcome, and budget.",
            }
        )

    client_ads = {
        placement.ad_id
        for placement in evidence.placements.values()
        if placement.ad.get("campaign_id") == request["campaign_id"]
    }
    peer_ads = {
        placement.ad_id
        for placement in evidence.placements.values()
        if placement.ad.get("campaign_id") != request["campaign_id"]
    }

    for scope in evidence.eligible_scopes():
        refs.append(
            {
                "source_id": scope["scope_id"],
                "detail": (
                    f"Eligible {scope.get('region') or scope.get('country')} placement; "
                    f"spend cap {_money(as_float(scope.get('max_spend_usd')))}."
                ),
            }
        )

    funded_keys = {(p.ad_id, p.scope_id) for p in plan.funded}
    for placement in evidence.placements_sorted():
        if placement.ad_id in peer_ads and placement.ad.get("ad_source") != "campaign":
            continue
        if placement.ad_id not in client_ads:
            continue
        for outcome in placement.outcomes:
            if outcome.report_id is None:
                continue
            detail = (
                f"{placement.ad_id} in {placement.scope.get('region') or placement.scope_id}: "
                + (
                    f"{outcome.count} confirmed {request['success_event'].replace('_', ' ')}"
                    if outcome.count is not None
                    else f"outcome report {outcome.status}"
                )
                + (f", published {outcome.reported_on}" if outcome.reported_on else "")
            )
            refs.append({"source_id": outcome.report_id, "detail": detail})
        for secondary in placement.secondaries:
            if secondary.report_id is None:
                continue
            if secondary.status == "confirmed" and secondary.denominator:
                detail = (
                    f"{placement.ad_id} in {placement.scope.get('region') or placement.scope_id}: "
                    f"{secondary.numerator} of {secondary.denominator} "
                    f"{request['secondary_metric'].replace('_', ' ')}"
                )
            else:
                detail = (
                    f"{placement.ad_id} in {placement.scope.get('region') or placement.scope_id}: "
                    f"{request['secondary_metric'].replace('_', ' ')} is {secondary.status}"
                )
            refs.append({"source_id": secondary.report_id, "detail": detail})
        if placement.limit is not None and placement.ad_id in client_ads:
            refs.append(
                {
                    "source_id": placement.limit["limit_id"],
                    "detail": (
                        f"Approval for {placement.ad_id} in "
                        f"{placement.scope.get('region') or placement.scope_id}: "
                        + _short(placement.limit.get("reason"), 140)
                    ),
                }
            )
        if (placement.ad_id, placement.scope_id) in funded_keys:
            for delivery in placement.deliveries:
                refs.append(
                    {
                        "source_id": delivery["delivery_id"],
                        "detail": (
                            f"{placement.ad_id} ran in "
                            f"{placement.scope.get('region') or placement.scope_id} on "
                            f"{delivery['delivery_date']}: {_money(as_float(delivery['spend_usd']))} "
                            f"spent, {delivery['impressions']:,} impressions, "
                            f"{delivery['clicks']:,} clicks."
                        ),
                    }
                )

    for entry in creative:
        source = entry.get("source_id")
        if source:
            refs.append(
                {
                    "source_id": source,
                    "detail": f"Creative evidence behind the {entry.get('element')} recommendation.",
                }
            )
    for comparison in build_comparisons(evidence, plan, creative):
        if comparison["status"] == "analyzed":
            refs.append(
                {
                    "source_id": comparison["comparison_id"],
                    "detail": "Completed comparison used to interpret the creative result.",
                }
            )

    for delivery_id in REFERENCE_DELIVERY_RE.findall(request["question"]):
        if delivery_id in {d["delivery_id"] for d in evidence.deliveries}:
            continue
        refs.append(
            {
                "source_id": delivery_id,
                "detail": (
                    "Peer benchmark named by the request; not funded because it is another "
                    "client's delivery."
                ),
            }
        )

    seen: set[str] = set()
    unique: list[dict[str, Any]] = []
    for ref in refs:
        if ref["source_id"] in seen:
            continue
        seen.add(ref["source_id"])
        unique.append(ref)
    return unique


def plan_case(store: Database, request: dict[str, str]) -> dict[str, Any]:
    """Return the output row plus an auditable trace for one request."""

    evidence = build_evidence(store, request)
    plan = build_plan(evidence)
    creative = build_creative_recommendations(evidence, plan)
    comparisons = build_comparisons(evidence, plan, creative)
    metrics = [
        placement.metric_entry(request, request["objective"], evidence.incentive)
        for placement in evidence.placements_sorted()
    ]
    refs = _evidence_refs(evidence, plan, creative)

    row = {
        "case_id": request["case_id"],
        "allocations_json": plan.allocations,
        "unallocated_budget_usd": round2(plan.unallocated),
        "decision_metrics_json": metrics,
        "creative_recommendations_json": creative,
        "comparisons_json": comparisons,
        "evidence_refs_json": refs,
        "rationale": _rationale(evidence, plan),
    }

    trace = {
        "case_id": request["case_id"],
        "campaign_id": request["campaign_id"],
        "as_of": request["as_of"],
        "objective": request["objective"],
        "budget_usd": as_float(request.get("budget_usd")),
        "scopes_considered": [s["scope_id"] for s in evidence.eligible_scopes()],
        "placements_considered": [
            {
                "ad_variant_id": p.ad_id,
                "scope_id": p.scope_id,
                "ad_source": p.ad.get("ad_source"),
                "spend_usd": p.spend,
                "qualifying_outcomes": p.outcome_count,
                "primary_status": p.outcome_status,
                "secondary_value": round2(p.secondary_value),
                "secondary_status": p.secondary_status,
                "scope_cap_usd": s if (s := as_float(p.scope.get("max_spend_usd"))) is not None else None,
                "ad_cap_usd": p.ad_cap,
                "blocked": p.blocked,
            }
            for p in evidence.placements_sorted()
        ],
        "plan_mode": plan.mode,
        "allocations": plan.allocations,
        "allocated_total_usd": plan.allocated_total,
        "unallocated_budget_usd": round2(plan.unallocated),
        "funded": [
            {"ad_variant_id": p.ad_id, "scope_id": p.scope_id} for p in plan.funded
        ],
        "rejected": plan.rejected,
        "notes": plan.notes,
        "reports_used": sorted(
            {
                ref["source_id"]
                for ref in refs
                if str(ref["source_id"]).startswith(("outcome-report_", "secondary-report_"))
            }
        ),
        "comparisons": [c.get("comparison_id") for c in comparisons if c.get("comparison_id")],
        "creative_assets": [entry["asset"] for entry in creative if entry.get("asset")],
    }
    return {"row": row, "trace": trace, "plan": plan, "evidence": evidence}


def dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)

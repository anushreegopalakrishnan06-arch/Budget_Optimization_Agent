"""Completed comparisons and proposed tests.

A completed comparison is reported when the supplied A/B records are visible at
the cutoff, with each arm recomputed from its own deliveries.  A proposed test
is reported when the request actually asks for one, and it always states what
changes, what stays fixed, and the result that would change the plan.
"""

from __future__ import annotations

import re
from typing import Any

from analytics import CaseEvidence, as_float, check_limit, round2
from decision_engine import Plan, per_arm_cost

TEST_HINTS = (
    "propose",
    "draft",
    "how would you test",
    "how you would evaluate",
    "would you test",
    "test the second variant",
    "future test",
    "a/b design",
    "recommend a comparison",
    "recommend an opening",
    "propose a single",
    "experiment",
    "testing",
    "follow-up",
)
CHANGED_FROM_RE = re.compile(r"changed\s+from\s+([^.]+?)\s+to\s+([^.]+)\.", re.I)
CHANGED_IN_RE = re.compile(r"changed\s+in\s+([^.]+)\.", re.I)
DIFFERS_RE = re.compile(r"differs?\s+(?:in|by)\s+([^.]+)\.", re.I)
DIFFERENT_RE = re.compile(r"different\s+([^.]+)\.", re.I)
IDENTITY_RE = re.compile(r"^This is the [^.]+\.\s*", re.I)
SHARED_RE = re.compile(
    r"(?:both arms shared|arms shared|held(?:\s+fixed)?(?: at| to)?[:\s]|"
    r"design controls and observed settings:|same)\s*([^.]+)\.",
    re.I,
)
DRAFT_QUESTION_RE = re.compile(r"draft creative question is [‘'\"](.+?)[’'\"]", re.I | re.S)
RECIPIENTS_RE = re.compile(r"book (\d+) distinct eligible recipients", re.I)
ELEMENT_RE = re.compile(
    r"caption|button|attachment|video|headline|image|copy|first sentence|second sentence|"
    r"call[ -]to[ -]action|cta|offer|media|product image|creative",
    re.I,
)


def _clean_tokens(parts: list[str]) -> list[str]:
    out: list[str] = []
    for part in parts:
        text = part.strip()
        text = re.sub(r"^(?:and|same|original|total arm|both)\s+", "", text, flags=re.I)
        text = text.strip(" ,.;")
        if text and text.lower() not in {t.lower() for t in out}:
            out.append(text)
    return out


def _varied_from_rows(rows: list[dict[str, Any]]) -> list[str]:
    """Describe what changed between the arms of one comparison."""

    texts = [row.get("changed_element") or "" for row in rows]
    for text in texts:
        match = CHANGED_FROM_RE.search(text)
        if match:
            return [f"{match.group(1).strip()} versus {match.group(2).strip()}"]
        match = CHANGED_IN_RE.search(text)
        if match:
            parts = re.split(r",\s*and\s+|,\s*|\s+and\s+", match.group(1))
            cleaned = _clean_tokens(parts)
            if cleaned:
                return cleaned

    # Fall back to the plain text difference between control and treatment.
    control = next((t for t in texts if re.search(r"\bcontrol\b", t, re.I)), "")
    treatment = next((t for t in texts if re.search(r"\btreatment\b", t, re.I)), "")
    if control and treatment:
        body = IDENTITY_RE.sub("", treatment)
        control_body = IDENTITY_RE.sub("", control)
        changed = [
            sentence.strip()
            for sentence in re.split(r"(?<=\.)\s+", body)
            if sentence.strip() and sentence.strip() not in control_body
        ]
        for sentence in changed:
            quote = re.search(r"[“\"]([^“”\"]{4,90})[”\"]", sentence)
            label = ELEMENT_RE.search(sentence)
            if quote and label:
                return [f"{label.group(0).lower()}: “{quote.group(1).strip()}”"]
            if label:
                return [f"{label.group(0).lower()} treatment"]
    for text in texts:
        match = DIFFERS_RE.search(text)
        if match:
            return _clean_tokens(re.split(r",\s*and\s+|,\s*", match.group(1)))
        match = DIFFERENT_RE.search(text)
        if match:
            parts = re.split(r",\s*and\s+|\s+and\s+|,\s*", match.group(1))
            cleaned = _clean_tokens(parts)
            if cleaned:
                return cleaned
    return ["creative treatment"]


def _held_fixed_from_rows(rows: list[dict[str, Any]]) -> list[str]:
    for row in rows:
        match = SHARED_RE.search(row.get("held_fixed") or "")
        if match:
            parts = re.split(r",\s*and\s+|,\s*", match.group(1))
            cleaned = _clean_tokens(parts)
            if cleaned:
                return cleaned
    return ["eligible audience", "placement", "offer", "call to action", "spend"]


def _arm_evidence(evidence: CaseEvidence, delivery_ids: list[str]) -> dict[str, Any]:
    """Recompute one comparison arm from its deliveries."""

    wanted = set(delivery_ids)
    deliveries = [d for d in evidence.deliveries if d["delivery_id"] in wanted]
    spend = round2(sum(float(d["spend_usd"] or 0) for d in deliveries)) or 0.0
    outcomes = 0
    outcomes_confirmed = bool(deliveries)
    numerator = denominator = 0
    secondary_confirmed = bool(deliveries)
    settles_on: str | None = None

    outcomes_map = evidence.outcome_reports
    secondary_map = evidence.secondary_reports
    for delivery in deliveries:
        report = outcomes_map.get(delivery["delivery_id"])
        if report is None or report.get("count") is None:
            outcomes_confirmed = False
            if report and report.get("settles_on"):
                settles_on = report["settles_on"]
        else:
            outcomes += int(report["count"])
        secondary = secondary_map.get(delivery["delivery_id"])
        if (
            secondary is None
            or secondary.get("numerator") is None
            or not secondary.get("denominator")
        ):
            secondary_confirmed = False
        else:
            numerator += int(secondary["numerator"])
            denominator += int(secondary["denominator"])

    rate = 100.0 * numerator / denominator if denominator else None
    limit = as_float(evidence.request.get("secondary_limit_pct"))
    operator = evidence.request["secondary_operator"]
    meets = check_limit(rate, operator, limit) if secondary_confirmed and rate is not None else None
    return {
        "spend": spend,
        "outcomes": outcomes if outcomes_confirmed else None,
        "cost_per_outcome": round2(spend / outcomes) if outcomes_confirmed and outcomes else None,
        "rate": round2(rate) if secondary_confirmed and rate is not None else None,
        "meets_limit": meets,
        "settles_on": settles_on,
        "deliveries": [d["delivery_id"] for d in deliveries],
    }


def _plural(text: str, count: int | None) -> str:
    if count == 1 or text.endswith("s"):
        return text
    return f"{text}s"


def _analyzed(evidence: CaseEvidence) -> list[dict[str, Any]]:
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in evidence.ab_tests:
        grouped.setdefault(row["comparison_id"], []).append(row)

    limit = as_float(evidence.request.get("secondary_limit_pct"))
    operator = evidence.request["secondary_operator"]
    event = evidence.request["success_event"].replace("_", " ")
    metric = evidence.request["secondary_metric"].replace("_", " ")

    entries: list[dict[str, Any]] = []
    for comparison_id, rows in sorted(grouped.items()):
        arms: dict[str, list[str]] = {}
        for row in rows:
            arms.setdefault(row["arm_id"], []).append(row["delivery_id"])
        if len(arms) < 2:
            continue

        results = {arm: _arm_evidence(evidence, ids) for arm, ids in arms.items()}
        parts: list[str] = []
        settled: list[tuple[str, float]] = []
        for arm in sorted(results):
            result = results[arm]
            if result["outcomes"] is None:
                settled_text = (
                    f"{arm} has not settled by the cutoff"
                    + (f" (expected {result['settles_on']})" if result["settles_on"] else "")
                    + ", so its cost per outcome is not readable yet"
                )
                if result["rate"] is not None:
                    settled_text += f" and its {metric} reads {result['rate']:g}%"
                parts.append(settled_text)
                continue
            text = (
                f"{arm} spent ${result['spend']:,.2f} for {result['outcomes']} "
                f"{_plural(event, result['outcomes'])} "
            )
            if result["cost_per_outcome"] is not None:
                text += f"at ${result['cost_per_outcome']:,.2f} each"
                settled.append((arm, result["cost_per_outcome"]))
            if result["rate"] is not None and limit is not None:
                verdict = "inside" if result["meets_limit"] else "outside"
                text += (
                    f", with {result['rate']:g}% {metric}, {verdict} the {operator}{limit:g}% limit"
                )
            parts.append(text)

        finding = "; ".join(parts) + "."
        if len(settled) >= 2:
            winner = min(settled, key=lambda item: item[1])
            winner_result = results[winner[0]]
            finding += (
                f" {winner[0]} is the cheaper settled arm at ${winner[1]:,.2f} per {event}"
            )
            if winner_result["meets_limit"] is False:
                finding += (
                    f", but its {metric} of {winner_result['rate']:g}% misses the "
                    f"{limit:g}% limit, so the cheaper arm is not bookable as tested."
                )
            elif winner_result["meets_limit"] is True:
                finding += (
                    f" and its {metric} of {winner_result['rate']:g}% stays inside the "
                    f"{limit:g}% limit, so it is bookable as tested."
                )
            else:
                finding += "."
        entries.append(
            {
                "status": "analyzed",
                "comparison_id": comparison_id,
                "arms": sorted(arms),
                "varied": _varied_from_rows(rows),
                "held_fixed": _held_fixed_from_rows(rows),
                "finding": finding,
            }
        )
    return entries


def _proposed(
    evidence: CaseEvidence, plan: Plan, creative: list[dict[str, Any]] | None = None
) -> list[dict[str, Any]]:
    question = evidence.request["question"]
    lowered = question.lower()
    if not any(hint in lowered for hint in TEST_HINTS):
        return []

    base = plan.funded[0] if plan.funded else None
    if base is None:
        candidates = [p for p in evidence.placements.values() if p.is_client_ad]
        candidates.sort(key=lambda p: (p.cost_per_outcome is None, p.cost_per_outcome or 0.0))
        base = candidates[0] if candidates else None
    if base is None:
        return []

    draft = DRAFT_QUESTION_RE.search(question)
    element = base.ad_id
    scope = base.scope
    audience = f"{scope.get('region') or scope.get('country')} {scope.get('audience')}".strip()
    held_fixed = [
        f"{audience} audience",
        f"{scope.get('platform')} {scope.get('channel')} placement".replace("None ", ""),
        "offer",
        "call to action",
        "spend per arm",
    ]

    creative_element = None
    if creative:
        for entry in creative:
            if entry.get("ad_variant_id") == element:
                creative_element = entry
                break
        creative_element = creative_element or creative[0]

    if draft is not None:
        asked = draft.group(1).strip().rstrip(".")
        varied = [f"the creative element behind: {asked}"]
        arms = [
            f"A: {element} with the current creative",
            f"B: {element} answering: {asked}",
        ]
    elif creative_element is not None:
        label = str(creative_element.get("element") or "creative element")
        varied = [label]
        arms = [
            f"A: {element} as shipped",
            f"B: {element} with the {label} changed",
        ]
    else:
        varied = ["the creative element named in the request"]
        arms = [
            f"A: {element} as shipped",
            f"B: {element} with that element changed",
        ]

    entry: dict[str, Any] = {
        "status": "proposed",
        "comparison_id": None,
        "arms": arms,
        "varied": varied,
        "held_fixed": held_fixed,
        "decision_rule": (
            f"Switch to B if it lowers cost per {evidence.request['success_event'].replace('_', ' ')} "
            f"and the {evidence.request['secondary_metric'].replace('_', ' ')} stays "
            f"{evidence.request['secondary_operator']} {evidence.request['secondary_limit_pct']}% "
            "once both arms settle; otherwise keep A."
        ),
    }

    per_arm, fee = per_arm_cost(question)
    if per_arm is not None:
        estimated = round(2 * per_arm + fee, 2)
        available = round(max(0.0, plan.unallocated), 2)
        entry["estimated_cost_usd"] = estimated
        entry["available_for_test_usd"] = available
        entry["fits_budget"] = available >= estimated
        recipients = RECIPIENTS_RE.search(question)
        if recipients:
            entry["sample_size_per_arm"] = int(recipients.group(1))
    return [entry]


def build_comparisons(
    evidence: CaseEvidence, plan: Plan, creative: list[dict[str, Any]] | None = None
) -> list[dict[str, Any]]:
    return _analyzed(evidence) + _proposed(evidence, plan, creative)

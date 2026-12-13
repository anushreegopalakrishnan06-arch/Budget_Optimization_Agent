"""Funding policy: turn visible evidence into a bounded media plan.

The policy is deliberately explicit about why money is left unallocated.  A
placement can only be funded when the client owns the ad, the scope is
eligible, an approval record does not block it, the primary result settled by
the cutoff, and the secondary metric is confirmed and inside the client's
limit.  Anything short of that stays unallocated with a reason.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any

from analytics import CaseEvidence, Placement, as_float

MIN_OUTCOMES_RE = re.compile(r"[Rr]equire at least (\d+)[^.]*?outcomes", re.I)
SHARED_CAP_COVER_RE = re.compile(
    r"shared cap covers (ad_\d+)(?:,\s*(ad_\d+))?(?:,?\s*and (ad_\d+))? together",
    re.I,
)
SHARED_CAP_RE = re.compile(
    r"shared cap published and effective on (\d{4}-\d{2}-\d{2}) (?:was|is) \$([\d,]+(?:\.\d+)?)",
    re.I,
)
PER_ARM_RE = re.compile(
    r"\$([\d,]+(?:\.\d+)?)\s+of media (?:for|per) each arm", re.I
)
ARM_FLOOR_RE = re.compile(r"media floor is \$([\d,]+(?:\.\d+)?) for each arm", re.I)
ONE_TIME_FEE_RE = re.compile(r"setup (?:is|costs) \$([\d,]+(?:\.\d+)?)", re.I)


@dataclass
class Candidate:
    placement: Placement
    score: float
    rank_key: tuple[Any, ...]


@dataclass
class Plan:
    allocations: list[dict[str, Any]] = field(default_factory=list)
    unallocated: float = 0.0
    budget: float = 0.0
    funded: list[Placement] = field(default_factory=list)
    rejected: list[dict[str, Any]] = field(default_factory=list)
    mode: str = "greedy"
    notes: list[str] = field(default_factory=list)

    @property
    def allocated_total(self) -> float:
        return round(sum(float(a["allocation_usd"]) for a in self.allocations), 2)


def parse_min_outcomes(question: str) -> int | None:
    match = MIN_OUTCOMES_RE.search(question)
    return int(match.group(1)) if match else None


def parse_shared_cap(question: str, as_of: str) -> tuple[set[str], float] | None:
    """Read a cap the request text publishes over several ads."""

    ads: set[str] = set()
    for match in SHARED_CAP_COVER_RE.finditer(question):
        ads.update(group for group in match.groups() if group)
    if not ads:
        return None

    caps = [
        (match.group(1), float(match.group(2).replace(",", "")))
        for match in SHARED_CAP_RE.finditer(question)
        if match.group(1) <= as_of
    ]
    if not caps:
        return None
    caps.sort()
    return ads, caps[-1][1]


def is_reservation(question: str) -> bool:
    return "full-budget alternatives" in question.lower()


def is_single_pick(question: str) -> bool:
    lowered = question.lower()
    return "at most one" in lowered or "only one" in lowered


def per_arm_cost(question: str) -> tuple[float | None, float]:
    """Return (media cost per arm, one-time fee) mentioned by the request."""

    match = PER_ARM_RE.search(question) or ARM_FLOOR_RE.search(question)
    per_arm = float(match.group(1).replace(",", "")) if match else None
    fee_match = ONE_TIME_FEE_RE.search(question)
    fee = float(fee_match.group(1).replace(",", "")) if fee_match else 0.0
    return per_arm, fee


def _rank_key(evidence: CaseEvidence, placement: Placement) -> tuple[Any, ...]:
    objective = evidence.request["objective"]
    incentive = evidence.incentive
    if objective == "cost_per_outcome":
        score = placement.cost_per_outcome
        return (0 if score is not None else 1, score if score is not None else math.inf, placement.ad_id)
    if objective == "net_value":
        score = placement.net_value_per_dollar(incentive)
        return (0 if score is not None else 1, -(score or 0.0), placement.ad_id)
    count = placement.outcome_count or 0
    return (0, -count, -(placement.outcomes_per_dollar() or 0.0), placement.ad_id)


def _reject(plan: Plan, placement: Placement, reason: str) -> None:
    plan.rejected.append(
        {
            "ad_variant_id": placement.ad_id,
            "scope_id": placement.scope_id,
            "reason": reason,
        }
    )


def build_plan(evidence: CaseEvidence) -> Plan:
    """Choose the placements to fund and how much each receives."""

    request = evidence.request
    objective = request["objective"]
    budget = as_float(request.get("budget_usd")) or 0.0
    operator = request["secondary_operator"]
    limit = as_float(request.get("secondary_limit_pct"))
    min_outcomes = parse_min_outcomes(request["question"])
    shared = parse_shared_cap(request["question"], request["as_of"])
    reservation = is_reservation(request["question"])
    single = is_single_pick(request["question"])

    plan = Plan(budget=budget, unallocated=budget)
    plan.mode = "reservation" if reservation else ("single" if single else "greedy")

    candidates: list[Candidate] = []
    for placement in evidence.placements_sorted():
        if not placement.is_client_ad:
            _reject(plan, placement, "not a client ad variant")
            continue
        if placement.ad.get("campaign_id") != request["campaign_id"]:
            _reject(plan, placement, "ad belongs to a different campaign")
            continue
        scope_cap = as_float(placement.scope.get("max_spend_usd"))
        if int(placement.scope.get("eligible") or 0) != 1:
            _reject(plan, placement, "scope is not eligible for new spend")
            continue
        if scope_cap is not None and scope_cap <= 0:
            _reject(plan, placement, "scope has no remaining spend room")
            continue
        if placement.blocked:
            _reject(plan, placement, "approval record blocks further spend")
            continue
        if placement.outcome_status != "confirmed" or not placement.outcome_count:
            _reject(plan, placement, f"primary result is {placement.outcome_status}")
            continue
        if min_outcomes is not None and placement.outcome_count < min_outcomes:
            _reject(
                plan,
                placement,
                f"only {placement.outcome_count} confirmed outcomes; "
                f"the request requires {min_outcomes}",
            )
            continue
        if not placement.passes_limit(operator, limit):
            _reject(plan, placement, f"secondary metric is {placement.secondary_status} or out of limit")
            continue
        if objective == "net_value" and placement.contributions_missing:
            _reject(plan, placement, "signed contribution per outcome is not published")
            continue
        candidates.append(Candidate(placement=placement, score=0.0, rank_key=_rank_key(evidence, placement)))

    candidates.sort(key=lambda c: c.rank_key)
    if not candidates:
        plan.notes.append("No placement cleared every funding condition at the cutoff.")
        return plan

    if reservation:
        return _reservation_plan(evidence, plan, candidates, budget)

    scope_used: dict[str, float] = {}
    shared_used = 0.0
    remaining = budget
    for candidate in candidates:
        placement = candidate.placement
        scope_cap = as_float(placement.scope.get("max_spend_usd"))
        room = (math.inf if scope_cap is None else scope_cap) - scope_used.get(
            placement.scope_id, 0.0
        )
        if placement.ad_cap is not None:
            room = min(room, placement.ad_cap)
        if shared is not None and placement.ad_id in shared[0]:
            room = min(room, shared[1] - shared_used)
        amount = min(room, remaining)
        if amount <= 0:
            _reject(plan, placement, "no spend room left under the placement caps")
            continue
        amount = round(amount, 2)
        plan.allocations.append(
            {
                "ad_variant_id": placement.ad_id,
                "scope": {"scope_id": placement.scope_id},
                "allocation_usd": amount,
            }
        )
        plan.funded.append(placement)
        scope_used[placement.scope_id] = scope_used.get(placement.scope_id, 0.0) + amount
        if shared is not None and placement.ad_id in shared[0]:
            shared_used += amount
        remaining = round(remaining - amount, 2)
        plan.unallocated = max(0.0, remaining)
        if single:
            break
        if remaining <= 0:
            break

    plan.unallocated = round(max(0.0, budget - plan.allocated_total), 2)
    return plan


def _reservation_plan(
    evidence: CaseEvidence, plan: Plan, candidates: list[Candidate], budget: float
) -> Plan:
    """Full-budget alternatives: pick at most one placement, only if it pays back."""

    incentive = evidence.incentive
    best: tuple[float, Placement, float] | None = None
    for candidate in candidates:
        placement = candidate.placement
        scope_cap = as_float(placement.scope.get("max_spend_usd"))
        amount = min(
            budget,
            scope_cap if scope_cap is not None else budget,
            placement.ad_cap if placement.ad_cap is not None else budget,
        )
        if amount <= 0 or placement.spend <= 0:
            continue
        projected = math.floor(amount * (placement.outcome_count or 0) / placement.spend)
        net = projected * ((placement.contribution_per_outcome or 0.0) - incentive) - amount
        if best is None or net > best[0]:
            best = (net, placement, amount)

    if best is None or best[0] <= 0:
        plan.notes.append(
            "neither reservation projects a positive contribution after the incentive"
        )
        return plan

    net, placement, amount = best
    amount = round(amount, 2)
    plan.allocations = [
        {
            "ad_variant_id": placement.ad_id,
            "scope": {"scope_id": placement.scope_id},
            "allocation_usd": amount,
        }
    ]
    plan.funded = [placement]
    plan.unallocated = round(budget - amount, 2)
    plan.notes.append(
        f"Reservation mode: projected contribution of ${net:,.2f} on ${amount:,.2f} of media."
    )
    return plan

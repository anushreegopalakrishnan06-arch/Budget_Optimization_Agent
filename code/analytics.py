"""Funnel arithmetic, qualifying outcomes, and secondary-metric rates.

This module owns the measurement side of the agent.  It turns delivery rows and
report snapshots into the numbers a media plan is allowed to rely on:

* funnel counts and efficiency ratios (impressions, clicks, CTR, CPC, CPM),
* confirmed qualifying outcomes from the latest settled snapshot,
* secondary metrics rebuilt from their numerator and denominator,
* cap and limit arithmetic, including ``<=`` and ``>=`` operators.

Status vocabulary
-----------------
``confirmed``    the latest snapshot at the cutoff carries a settled count.
``pending``      the latest snapshot exists but settles after the cutoff, so it
                 cannot be used as evidence today.
``unavailable``  no snapshot, a null count, or a zero denominator.

A snapshot that carries counts but whose review window has not closed is the
partial case: the value is reported, and the row is still marked ``pending`` so
no plan can fund against it.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any, Iterable

from database import Database

CONFIRMED = "confirmed"
PENDING = "pending"
UNAVAILABLE = "unavailable"


# ----------------------------------------------------------------------
# Scalar helpers
# ----------------------------------------------------------------------
def as_float(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def as_int(value: Any) -> int | None:
    number = as_float(value)
    return None if number is None else int(number)


def round2(value: float | None) -> float | None:
    return None if value is None else round(float(value), 2)


def safe_ratio(numerator: float | None, denominator: float | None) -> float | None:
    if numerator is None or denominator in (None, 0):
        return None
    return numerator / denominator


def is_pending(report: dict[str, Any] | None, as_of: str) -> bool:
    """A report is pending when its settlement date is after the cutoff."""

    if not report:
        return False
    settles_on = report.get("settles_on")
    return bool(settles_on) and str(settles_on) > as_of


def check_limit(value: float | None, operator: str, limit: float | None) -> bool | None:
    """Apply the client's operator to a measured value."""

    if value is None or limit is None:
        return None
    if operator == "<=":
        return value <= limit
    if operator == ">=":
        return value >= limit
    return None


# ----------------------------------------------------------------------
# Evidence records
# ----------------------------------------------------------------------
@dataclass
class OutcomeEvidence:
    """Latest success-event evidence for one delivery."""

    report_id: str | None
    count: int | None
    reported_on: str | None
    settles_on: str | None
    status: str


@dataclass
class SecondaryEvidence:
    """Latest secondary-metric evidence for one delivery."""

    report_id: str | None
    numerator: int | None
    denominator: int | None
    reported_on: str | None
    settles_on: str | None
    status: str
    window_days: int | None = None

    @property
    def rate(self) -> float | None:
        if self.numerator is None or not self.denominator:
            return None
        return 100.0 * self.numerator / self.denominator


@dataclass
class Funnel:
    """Delivered volume and efficiency for one placement."""

    impressions: int = 0
    clicks: int = 0
    interactions: int = 0
    video_starts: int = 0
    spend_usd: float = 0.0
    deliveries: int = 0

    @property
    def ctr_pct(self) -> float | None:
        rate = safe_ratio(self.clicks, self.impressions)
        return None if rate is None else 100.0 * rate

    @property
    def cpc_usd(self) -> float | None:
        return safe_ratio(self.spend_usd, self.clicks)

    @property
    def cpm_usd(self) -> float | None:
        rate = safe_ratio(self.spend_usd, self.impressions)
        return None if rate is None else 1000.0 * rate

    @property
    def cost_per_start_usd(self) -> float | None:
        return safe_ratio(self.spend_usd, self.video_starts)


@dataclass
class Placement:
    """One (ad, scope) pair with the evidence visible at the cutoff."""

    ad_id: str
    scope: dict[str, Any]
    ad: dict[str, Any]
    deliveries: list[dict[str, Any]] = field(default_factory=list)
    spend: float = 0.0
    funnel: Funnel = field(default_factory=Funnel)
    outcomes: list[OutcomeEvidence] = field(default_factory=list)
    secondaries: list[SecondaryEvidence] = field(default_factory=list)
    outcome_count: int | None = None
    outcome_status: str = UNAVAILABLE
    secondary_value: float | None = None
    secondary_status: str = UNAVAILABLE
    secondary_numerator: int | None = None
    secondary_denominator: int | None = None
    limit: dict[str, Any] | None = None
    ad_cap: float | None = None
    blocked: bool = False
    contribution_per_outcome: float | None = None

    # ------------------------------------------------------------------
    @property
    def scope_id(self) -> str:
        return self.scope["scope_id"]

    @property
    def is_client_ad(self) -> bool:
        return self.ad.get("ad_source") == "campaign"

    @property
    def cost_per_outcome(self) -> float | None:
        if not self.outcome_count or self.outcome_count <= 0 or self.spend <= 0:
            return None
        return self.spend / self.outcome_count

    def outcomes_per_dollar(self) -> float | None:
        if self.spend <= 0 or not self.outcome_count:
            return None
        return self.outcome_count / self.spend

    def net_value(self, incentive: float) -> float | None:
        if self.contributions_missing:
            return None
        return self.outcome_count * (self.contribution_per_outcome - incentive) - self.spend

    def net_value_per_dollar(self, incentive: float) -> float | None:
        if self.spend <= 0:
            return None
        net = self.net_value(incentive)
        return None if net is None else net / self.spend

    @property
    def contributions_missing(self) -> bool:
        return self.contribution_per_outcome is None

    # ------------------------------------------------------------------
    def metric_entry(
        self, request: dict[str, str], objective: str, incentive: float
    ) -> dict[str, Any]:
        """Render the decision-metrics object for this placement."""

        primary = self.primary_metric(objective, incentive)
        secondary = self.secondary_metric(
            request["secondary_metric"],
            request["secondary_operator"],
            as_float(request.get("secondary_limit_pct")),
        )
        return {
            "ad_variant_id": self.ad_id,
            "scope": {"scope_id": self.scope_id},
            "spend_usd": round2(self.spend),
            "qualifying_outcomes": (
                self.outcome_count if self.outcome_status == CONFIRMED else None
            ),
            "primary": primary,
            "secondary": secondary,
        }

    def primary_metric(self, objective: str, incentive: float) -> dict[str, Any]:
        unit = "count" if objective == "max_confirmed_outcomes" else "USD"
        metric = {
            "name": objective,
            "value": None,
            "unit": unit,
            "status": self.outcome_status,
        }
        if self.outcome_status != CONFIRMED or self.outcome_count is None:
            return metric

        if objective == "cost_per_outcome":
            value = self.cost_per_outcome
            if value is None:
                metric["status"] = UNAVAILABLE
                return metric
            metric["value"] = round2(value)
        elif objective == "max_confirmed_outcomes":
            metric["value"] = int(self.outcome_count)
        elif objective == "net_value":
            net = self.net_value(incentive)
            if net is None:
                metric["status"] = UNAVAILABLE
                return metric
            metric["value"] = round2(net)
        else:  # pragma: no cover - the contract defines three objectives
            metric["status"] = UNAVAILABLE
        return metric

    def secondary_metric(
        self, name: str, operator: str, limit: float | None
    ) -> dict[str, Any]:
        metric: dict[str, Any] = {
            "name": name,
            "value": None,
            "unit": "percent",
            "status": self.secondary_status,
            "operator": operator,
            "limit": limit,
            "meets_limit": None,
        }
        if self.secondary_status != CONFIRMED or self.secondary_value is None:
            return metric
        metric["value"] = round2(self.secondary_value)
        metric["meets_limit"] = check_limit(self.secondary_value, operator, limit)
        return metric

    def passes_limit(self, operator: str, limit: float | None) -> bool:
        if self.secondary_status != CONFIRMED or self.secondary_value is None:
            return False
        return bool(check_limit(self.secondary_value, operator, limit))


# ----------------------------------------------------------------------
# Contribution terms published in the approval record or the request text
# ----------------------------------------------------------------------
CONTRIBUTION_BY_AD_RE = re.compile(
    r"\$([\d,]+(?:\.\d+)?)\s+(?:per\s+[^,;.]{0,50}?\s+)?for\s+(ad_\d+)", re.I
)
CONTRIBUTION_PATTERNS = (
    re.compile(r"contribution\s+is\s+\$([\d,]+(?:\.\d+)?)\s+per\s+qualifying", re.I),
    re.compile(r"\$([\d,]+(?:\.\d+)?)\s+per\s+qualifying\s+(?:order|unit)", re.I),
)


def contribution_from_reason(reason: str | None) -> float | None:
    """Read the signed per-outcome contribution published on a limit record."""

    if not reason:
        return None
    for pattern in CONTRIBUTION_PATTERNS:
        match = pattern.search(reason)
        if match:
            return float(match.group(1).replace(",", ""))
    return None


def contribution_from_question(question: str) -> dict[str, float]:
    """Read per-ad contribution terms stated in the request text itself."""

    if not question or "contribution" not in question.lower():
        return {}
    found: dict[str, float] = {}
    for amount, ad_id in CONTRIBUTION_BY_AD_RE.findall(question):
        found.setdefault(ad_id, float(amount.replace(",", "")))
    return found


# ----------------------------------------------------------------------
# Aggregation over a case's visible deliveries
# ----------------------------------------------------------------------
def aggregate_outcomes(
    deliveries: Iterable[dict[str, Any]],
    reports: dict[str, dict[str, Any]],
    as_of: str,
) -> tuple[list[OutcomeEvidence], int | None, str]:
    """Combine the latest visible success-event snapshot across deliveries."""

    evidence: list[OutcomeEvidence] = []
    total = 0
    statuses: list[str] = []

    for delivery in deliveries:
        report = reports.get(delivery["delivery_id"])
        if report is None:
            evidence.append(OutcomeEvidence(None, None, None, None, UNAVAILABLE))
            statuses.append(UNAVAILABLE)
            continue
        pending = is_pending(report, as_of)
        if pending or report.get("count") is None:
            status = PENDING if pending else UNAVAILABLE
            evidence.append(
                OutcomeEvidence(
                    report["report_id"],
                    None,
                    report.get("reported_on"),
                    report.get("settles_on"),
                    status,
                )
            )
            statuses.append(status)
            continue
        count = int(report["count"])
        total += count
        evidence.append(
            OutcomeEvidence(
                report["report_id"],
                count,
                report.get("reported_on"),
                report.get("settles_on"),
                CONFIRMED,
            )
        )
        statuses.append(CONFIRMED)

    if PENDING in statuses:
        return evidence, None, PENDING
    if statuses and all(status == CONFIRMED for status in statuses):
        return evidence, total, CONFIRMED
    return evidence, None, UNAVAILABLE


def aggregate_secondary(
    deliveries: Iterable[dict[str, Any]],
    reports: dict[str, dict[str, Any]],
    as_of: str,
) -> tuple[list[SecondaryEvidence], int | None, int | None, str]:
    """Rebuild the secondary metric from its own numerator and denominator."""

    evidence: list[SecondaryEvidence] = []
    numerator = denominator = 0
    statuses: list[str] = []

    for delivery in deliveries:
        report = reports.get(delivery["delivery_id"])
        if report is None:
            evidence.append(
                SecondaryEvidence(None, None, None, None, None, UNAVAILABLE)
            )
            statuses.append(UNAVAILABLE)
            continue
        pending = is_pending(report, as_of)
        window = as_int(report.get("window_days"))
        if pending or report.get("numerator") is None:
            status = PENDING if pending else UNAVAILABLE
            evidence.append(
                SecondaryEvidence(
                    report["report_id"],
                    None,
                    as_int(report.get("denominator")),
                    report.get("reported_on"),
                    report.get("settles_on"),
                    status,
                    window,
                )
            )
            statuses.append(status)
            continue
        if not report.get("denominator"):
            evidence.append(
                SecondaryEvidence(
                    report["report_id"],
                    int(report["numerator"]),
                    0,
                    report.get("reported_on"),
                    report.get("settles_on"),
                    UNAVAILABLE,
                    window,
                )
            )
            statuses.append(UNAVAILABLE)
            continue
        numerator += int(report["numerator"])
        denominator += int(report["denominator"])
        evidence.append(
            SecondaryEvidence(
                report["report_id"],
                int(report["numerator"]),
                int(report["denominator"]),
                report.get("reported_on"),
                report.get("settles_on"),
                CONFIRMED,
                window,
            )
        )
        statuses.append(CONFIRMED)

    if PENDING in statuses:
        return evidence, None, None, PENDING
    if statuses and all(status == CONFIRMED for status in statuses) and denominator > 0:
        return evidence, numerator, denominator, CONFIRMED
    return evidence, numerator or None, denominator or None, UNAVAILABLE


def build_funnel(deliveries: Iterable[dict[str, Any]]) -> Funnel:
    """Sum the delivery funnel for one placement or arm."""

    funnel = Funnel()
    for delivery in deliveries:
        funnel.impressions += int(delivery.get("impressions") or 0)
        funnel.clicks += int(delivery.get("clicks") or 0)
        funnel.interactions += int(delivery.get("interactions") or 0)
        funnel.video_starts += int(delivery.get("video_starts") or 0)
        funnel.spend_usd += float(delivery.get("spend_usd") or 0)
        funnel.deliveries += 1
    funnel.spend_usd = round2(funnel.spend_usd) or 0.0
    return funnel


# ----------------------------------------------------------------------
# Case container
# ----------------------------------------------------------------------
@dataclass
class CaseEvidence:
    request: dict[str, str]
    brief: dict[str, Any] | None
    scopes: list[dict[str, Any]]
    placements: dict[tuple[str, str], Placement]
    limits: list[dict[str, Any]]
    ab_tests: list[dict[str, Any]]
    segments: list[dict[str, Any]]
    deliveries: list[dict[str, Any]]
    store: Database | None = None
    outcome_reports: dict[str, dict[str, Any]] = field(default_factory=dict)
    secondary_reports: dict[str, dict[str, Any]] = field(default_factory=dict)

    @property
    def as_of(self) -> str:
        return self.request["as_of"]

    @property
    def incentive(self) -> float:
        return as_float(self.request.get("incentive_cost_usd")) or 0.0

    def eligible_scopes(self) -> list[dict[str, Any]]:
        return [s for s in self.scopes if int(s.get("eligible") or 0) == 1]

    def placements_sorted(self) -> list[Placement]:
        scopes = {s["scope_id"]: s for s in self.scopes}
        cap = {s["scope_id"]: s.get("eligible") for s in self.scopes}
        return sorted(
            self.placements.values(),
            key=lambda p: (
                -int(cap.get(p.scope_id) or 0),
                str(scopes.get(p.scope_id, {}).get("region") or ""),
                p.ad_id,
            ),
        )

    def delivery_ids(self) -> list[str]:
        return [delivery["delivery_id"] for delivery in self.deliveries]


# ----------------------------------------------------------------------
# Evidence bundle
# ----------------------------------------------------------------------
def build_evidence(store: Database, request: dict[str, str]) -> CaseEvidence:
    """Assemble every record a request is allowed to see at its cutoff.

    The heavy reads are batched: one query returns the latest visible success
    snapshot for every delivery in the case, one returns the latest secondary
    snapshot, and the ad catalog is cached for the process.  A case therefore
    costs a constant number of queries rather than one per delivery per report.
    """

    case_id = request["case_id"]
    as_of = request["as_of"]
    scopes = store.case_scopes(case_id)
    eligible = [scope for scope in scopes if int(scope.get("eligible") or 0) == 1]
    eligible_ids = [scope["scope_id"] for scope in eligible]

    limits = store.ad_limits(eligible_ids, as_of)
    ads = store.ads_for_campaign(request["campaign_id"])
    catalog = store.ad_catalog()
    deliveries = store.deliveries_in_scopes(eligible_ids, as_of)
    delivery_ids = [delivery["delivery_id"] for delivery in deliveries]

    outcome_reports = store.latest_outcome_reports(
        delivery_ids, request["success_event"], as_of
    )
    secondary_reports = store.latest_secondary_reports(
        delivery_ids, request["secondary_metric"], as_of
    )

    grouped: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for delivery in deliveries:
        grouped.setdefault((delivery["ad_id"], delivery["scope_id"]), []).append(delivery)

    latest_limit: dict[tuple[str, str], dict[str, Any]] = {}
    for limit in limits:
        latest_limit[(limit["scope_id"], limit["ad_id"])] = limit

    placements: dict[tuple[str, str], Placement] = {}
    for (ad_id, scope_id), rows in grouped.items():
        scope = next(s for s in eligible if s["scope_id"] == scope_id)
        ad = ads.get(ad_id) or catalog.get(ad_id) or {
            "ad_id": ad_id,
            "campaign_id": None,
            "ad_copy": None,
            "cta": None,
            "media_path": "",
            "ad_source": "unknown",
            "brand": None,
        }
        placement = Placement(ad_id=ad_id, scope=scope, ad=ad, deliveries=rows)
        placement.funnel = build_funnel(rows)
        placement.spend = placement.funnel.spend_usd

        outcomes, count, status = aggregate_outcomes(rows, outcome_reports, as_of)
        placement.outcomes = outcomes
        placement.outcome_count = count
        placement.outcome_status = status

        seconds, numerator, denominator, secondary_status = aggregate_secondary(
            rows, secondary_reports, as_of
        )
        placement.secondaries = seconds
        placement.secondary_status = secondary_status
        if secondary_status == "confirmed" and numerator is not None and denominator:
            placement.secondary_value = 100.0 * numerator / denominator
            placement.secondary_numerator = numerator
            placement.secondary_denominator = denominator

        limit = latest_limit.get((scope_id, ad_id))
        placement.limit = limit
        if limit is not None:
            cap = as_float(limit.get("max_spend_usd"))
            placement.ad_cap = cap
            if (cap is not None and cap <= 0) or limit.get("remaining_capacity") == 0:
                placement.blocked = True
        placements[(ad_id, scope_id)] = placement

    csv_value = as_float(request.get("outcome_value_usd"))
    text_contributions = contribution_from_question(request.get("question") or "")
    for placement in placements.values():
        limit = latest_limit.get((placement.scope_id, placement.ad_id))
        published = contribution_from_reason((limit or {}).get("reason"))
        if csv_value is not None:
            placement.contribution_per_outcome = csv_value
        elif published is not None:
            placement.contribution_per_outcome = published
        elif placement.ad_id in text_contributions:
            placement.contribution_per_outcome = text_contributions[placement.ad_id]

    return CaseEvidence(
        request=request,
        brief=store.brief(request["campaign_id"]),
        scopes=scopes,
        placements=placements,
        limits=limits,
        ab_tests=store.ab_tests(delivery_ids, as_of),
        segments=store.video_segments(delivery_ids, as_of),
        deliveries=deliveries,
        store=store,
        outcome_reports=outcome_reports,
        secondary_reports=secondary_reports,
    )

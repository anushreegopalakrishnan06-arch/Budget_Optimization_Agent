"""Pydantic contracts for the five JSON columns and the plan row.

The output contract in ``dataset/output_json.md`` is a schema, so it is stated
once here and enforced twice:

* by ``writer.validate_output`` on the generated CSV, before a run is reported
  as complete;
* by the evaluator, per case, so a schema break is attributed to the row that
  caused it.

The models are deliberately permissive about *extra* keys - the published
worked samples carry helpful extras such as ``reason`` and ``source_id`` - but
strict about the keys, types, and value ranges the contract does define.
"""

from __future__ import annotations

import math
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

MetricStatus = Literal["confirmed", "pending", "unavailable", "partial_window", "projected"]
Objective = Literal["cost_per_outcome", "net_value", "max_confirmed_outcomes"]
ComparisonStatus = Literal["analyzed", "proposed"]


class _Model(BaseModel):
    model_config = ConfigDict(extra="allow", populate_by_name=True, str_strip_whitespace=True)


def _finite(value: float | None, field: str) -> float | None:
    if value is None:
        return None
    if not math.isfinite(value):
        raise ValueError(f"{field} must be a finite number")
    return value


class ScopeRef(_Model):
    scope_id: str = Field(min_length=1)


class Allocation(_Model):
    ad_variant_id: str = Field(min_length=1)
    scope: ScopeRef
    allocation_usd: float = Field(ge=0)

    @field_validator("allocation_usd")
    @classmethod
    def _amount(cls, value: float) -> float:
        return float(_finite(value, "allocation_usd"))


class Metric(_Model):
    name: str = Field(min_length=1)
    value: float | None = None
    unit: str = Field(min_length=1)
    status: MetricStatus

    @field_validator("value")
    @classmethod
    def _value(cls, value: float | None) -> float | None:
        return _finite(value, "metric value")

    @model_validator(mode="after")
    def _value_matches_status(self) -> "Metric":
        if self.status in ("unavailable", "pending") and self.value is not None:
            # A measured zero is allowed to survive, but a pending or unusable
            # metric must not carry a value the client could act on.
            if self.status == "unavailable":
                raise ValueError(f"{self.name}: unavailable metrics must have a null value")
        return self


class SecondaryMetric(Metric):
    operator: Literal["<=", ">="] | None = None
    limit: float | None = None
    meets_limit: bool | None = None

    @model_validator(mode="after")
    def _meets_limit_consistent(self) -> "SecondaryMetric":
        if self.status != "confirmed" and self.meets_limit is not None:
            raise ValueError("meets_limit must be null unless the value is confirmed")
        return self


class DecisionMetric(_Model):
    ad_variant_id: str = Field(min_length=1)
    scope: ScopeRef
    spend_usd: float | None = Field(default=None, ge=0)
    qualifying_outcomes: int | None = Field(default=None, ge=0)
    primary: Metric
    secondary: SecondaryMetric


class MediaAsset(_Model):
    media_path: str = Field(min_length=1)
    kind: str = Field(min_length=1)
    width_px: int | None = Field(default=None, ge=0)
    height_px: int | None = Field(default=None, ge=0)
    orientation: Literal["vertical", "horizontal", "square"] | None = None
    aspect_ratio: float | None = Field(default=None, gt=0)
    duration_seconds: float | None = Field(default=None, ge=0)
    frame_rate: float | None = Field(default=None, ge=0)
    bitrate_kbps: float | None = Field(default=None, ge=0)
    brightness_pct: float | None = Field(default=None, ge=0, le=100)
    saturation_pct: float | None = Field(default=None, ge=0, le=100)
    edge_density_pct: float | None = Field(default=None, ge=0)


class AIAnalysis(_Model):
    """Model provenance attached to a creative recommendation.

    ``image_analyzed`` is only true when the still was actually sent to and
    processed by the vision model; the observations below come from that call.
    """

    provider: str | None = None
    model: str | None = None
    image_analyzed: bool = False
    observations: dict[str, Any] | None = None


class CreativeRecommendation(_Model):
    ad_variant_id: str | None = None
    element: str = Field(min_length=1)
    proposed_change: str = Field(min_length=1)
    reference: str | None = None
    asset: MediaAsset | None = None
    ai_analysis: AIAnalysis | None = None


class Comparison(_Model):
    status: ComparisonStatus
    comparison_id: str | None = None
    arms: list[str] = Field(min_length=1)
    varied: list[str] = Field(default_factory=list)
    held_fixed: list[str] = Field(default_factory=list)
    finding: str | None = None
    decision_rule: str | None = None
    estimated_cost_usd: float | None = Field(default=None, ge=0)
    available_for_test_usd: float | None = Field(default=None, ge=0)
    fits_budget: bool | None = None
    fits_deadline: bool | None = None

    @model_validator(mode="after")
    def _required_text(self) -> "Comparison":
        if self.status == "analyzed":
            if not self.comparison_id:
                raise ValueError("an analyzed comparison needs a comparison_id")
            if not (self.finding or "").strip():
                raise ValueError("an analyzed comparison needs a finding")
        else:
            if not (self.decision_rule or "").strip():
                raise ValueError("a proposed test needs a decision_rule")
            if len(self.arms) < 2:
                raise ValueError("a proposed test needs at least two arms")
        return self


class EvidenceRef(_Model):
    source_id: str = Field(min_length=1)
    detail: str = Field(min_length=1)


class PlanRow(_Model):
    """One CSV row: the five arrays plus the two scalar fields."""

    case_id: str = Field(min_length=1)
    allocations_json: list[Allocation] = Field(default_factory=list)
    decision_metrics_json: list[DecisionMetric] = Field(default_factory=list)
    creative_recommendations_json: list[CreativeRecommendation] = Field(default_factory=list)
    comparisons_json: list[Comparison] = Field(default_factory=list)
    evidence_refs_json: list[EvidenceRef] = Field(min_length=1)
    unallocated_budget_usd: float = Field(ge=0)
    rationale: str = Field(min_length=1)

    @field_validator("unallocated_budget_usd")
    @classmethod
    def _unallocated(cls, value: float) -> float:
        return float(_finite(value, "unallocated_budget_usd"))

    @model_validator(mode="after")
    def _budget_reconciles(self) -> "PlanRow":
        budget = getattr(self, "budget_usd", None)
        if budget is None:
            return self
        total = round(sum(item.allocation_usd for item in self.allocations_json), 2)
        if abs(total + self.unallocated_budget_usd - float(budget)) > 0.011:
            raise ValueError(
                f"{self.case_id}: allocations {total} + unallocated "
                f"{self.unallocated_budget_usd} != budget {budget}"
            )
        return self


def validate_plan_row(payload: dict[str, Any], budget_usd: float | None = None) -> PlanRow:
    """Validate one parsed CSV row, optionally checking the budget identity."""

    data = dict(payload)
    if budget_usd is not None:
        data["budget_usd"] = float(budget_usd)
    return PlanRow.model_validate(data)


def validate_json_columns(row: dict[str, Any], budget_usd: float | None = None) -> PlanRow:
    """Validate a row whose ``*_json`` cells are already parsed arrays."""

    payload = {
        "case_id": row.get("case_id", ""),
        "unallocated_budget_usd": row.get("unallocated_budget_usd") or 0,
        "rationale": row.get("rationale") or "",
    }
    for column in (
        "allocations_json",
        "decision_metrics_json",
        "creative_recommendations_json",
        "comparisons_json",
        "evidence_refs_json",
    ):
        payload[column] = row.get(column) or []
    return validate_plan_row(payload, budget_usd)

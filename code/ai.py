"""AI reasoning layer: interpretation, vision, and evidence-based explanation.

The deterministic policy still decides every number.  This module uses a model
(Google Gemini by default) for the parts that are genuinely judgement:

* reading the campaign brief and the client's primary/secondary metrics,
* looking at the shipped creative still,
* explaining, in the client's own terms, why the plan is what it is,
* proposing a creative edit grounded in what the image actually shows.

Every reply is checked before it can reach a row.  A reply is discarded when it

* cites an ad, scope, delivery, report, comparison, or limit ID that is not in
  the case record,
* contains a number that is not already in the case record (so a model cannot
  invent a metric, a percentage lift, a budget, or a result),
* is too long to be a rationale,
* or, for a creative edit, does not mention anything that was actually observed
  in the image.

A discarded reply means the deterministic text stays.  ``ai.py`` never touches
``allocations_json``, ``unallocated_budget_usd``, ``decision_metrics_json``,
``comparisons_json``, or ``evidence_refs_json``.
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from analytics import CaseEvidence, Placement, as_float
from decision_engine import Plan
from llm import LLMClient

#: IDs the agent can legitimately cite.  Anything else is a fabricated source.
ID_RE = re.compile(
    r"\b(?:ad|scope|delivery|outcome-report|secondary-report|ad-limit|ab-test|"
    r"video-segment)_\d+\b"
)
ISO_DATE_RE = re.compile(r"\b\d{4}-\d{2}-\d{2}\b")
NUMBER_RE = re.compile(r"(?<![\w.])(\d[\d,]*(?:\.\d+)?)")

MAX_RATIONALE_CHARS = 1600
MAX_CHANGE_CHARS = 700
MAX_READING_CHARS = 900

VISION_SYSTEM = (
    "You are a creative analyst looking at one advertisement still. Describe only what "
    "is visible. Return JSON only, with this shape:\n"
    '{"visible_text": [str], "subjects": [str], "setting": str, "cta_text": str, '
    '"audience_cues": [str], "visual_elements": [str], "audience_alignment": str, '
    '"improvement_ideas": [str]}\n'
    "Rules: transcribe text as it appears. Never guess a metric, a result, a price, or a "
    "performance claim. If something is not readable or not visible, omit it. Keep each "
    "string under 160 characters."
)

PLAN_SYSTEM = (
    "You are a media planner. You read the client brief, then explain a plan that has "
    "already been computed. You receive one JSON record: the request, the client's brief, "
    "the deterministic allocations, the decision metrics, the placements that were refused, "
    "and - when an image was analysed - the vision observations. Return JSON only:\n"
    '{"brief_reading": {"brief_goal": str, "qualifying_outcome": str, '
    '"objective_read": str, "secondary_read": str, "guardrails": [str]}, '
    '"rationale": str, "creative_change": str|null, "creative_reason": str|null}\n'
    "Rules:\n"
    "1. Never invent an ad ID, scope ID, report ID, date, metric, amount, or result. "
    "Use only numbers and IDs that appear in the record you were given.\n"
    "2. Never change a number and never claim a result that is not in the record.\n"
    "3. `brief_reading` restates, in your own words, the campaign goal, the qualifying "
    "outcome, how the primary objective is measured, how the secondary metric is bounded, "
    "and the guardrails that make a placement ineligible. Keep each string under 160 "
    "characters.\n"
    "4. `rationale` is 2-4 sentences: what is funded and at what amount, why the rest is "
    "held back, and how the primary objective and the secondary limit were satisfied.\n"
    "5. When `vision` is present, `creative_change` must be a concrete, testable edit to "
    "the element named in `creative_recommendation[0].element`, and it must quote or name "
    "something the vision record actually contains (visible text, subject, setting, or "
    "call to action). Write the replacement wording itself when the element is copy. Keep "
    "the offer and the existing call to action unchanged. When `vision` is absent, return "
    "null.\n"
    "6. `creative_reason` is one sentence tying that edit to the observed detail and to a "
    "number already in the record, or null.\n"
    "7. No markdown, no lists, no headings."
)


# ----------------------------------------------------------------------
# Guards
# ----------------------------------------------------------------------
def _normalise_number(text: str) -> float | None:
    try:
        return float(text.replace(",", ""))
    except ValueError:
        return None


def _collect_numbers(value: Any, out: set[float]) -> None:
    """Collect every number reachable in a record, including inside strings."""

    if isinstance(value, bool) or value is None:
        return
    if isinstance(value, (int, float)):
        out.add(float(value))
        return
    if isinstance(value, str):
        cleaned = ISO_DATE_RE.sub(" ", value)
        for token in NUMBER_RE.findall(cleaned):
            number = _normalise_number(token)
            if number is not None:
                out.add(number)
        return
    if isinstance(value, dict):
        for item in value.values():
            _collect_numbers(item, out)
        return
    if isinstance(value, (list, tuple)):
        for item in value:
            _collect_numbers(item, out)


def _number_allowed(number: float, allowed: set[float]) -> bool:
    if number in allowed:
        return True
    if abs(number - round(number)) < 1e-9:
        number = float(round(number))
    for candidate in allowed:
        if abs(candidate - number) <= 0.011:
            return True
        if abs(round(candidate, 2) - round(number, 2)) <= 0.011:
            return True
    return False


def audit_text(
    text: str,
    allowed_numbers: set[float],
    allowed_ids: set[str],
    limit: int = MAX_RATIONALE_CHARS,
) -> tuple[str | None, str | None]:
    """Return ``(cleaned_text, rejection_reason)``; exactly one is ``None``."""

    if not isinstance(text, str):
        return None, "not_text"
    cleaned = " ".join(text.split())
    if not cleaned:
        return None, "empty"
    if len(cleaned) > limit:
        return None, "too_long"
    for token in ID_RE.findall(cleaned):
        if token not in allowed_ids:
            return None, f"unknown_id:{token}"
    without_dates = ISO_DATE_RE.sub(" ", cleaned)
    for token in NUMBER_RE.findall(without_dates):
        number = _normalise_number(token)
        if number is None or not _number_allowed(number, allowed_numbers):
            return None, f"unknown_number:{token}"
    return cleaned, None


def check_text(
    text: str,
    allowed_numbers: set[float],
    allowed_ids: set[str],
    limit: int = MAX_RATIONALE_CHARS,
) -> str | None:
    """Return the cleaned text, or ``None`` when it is not safe to publish."""

    cleaned, _ = audit_text(text, allowed_numbers, allowed_ids, limit)
    return cleaned


def _content_tokens(text: str) -> set[str]:
    return {
        word.lower()
        for word in re.findall(r"[A-Za-z][A-Za-z'-]{3,}", text or "")
    }


def rejections_grounded(text: str, rejected: list[dict[str, Any]]) -> bool:
    """A sentence about a refused placement must reuse that placement's reason.

    The deterministic policy records why every candidate was refused.  This
    check stops a model from inventing a different cause (or a made-up
    comparison) for a placement it did not fund: if a refused ad is named in a
    sentence, that sentence has to share wording with the recorded reason.
    """

    reasons: dict[str, set[str]] = {}
    for item in rejected or []:
        ad_id = str(item.get("ad_variant_id") or "")
        reason = str(item.get("reason") or "")
        if ad_id and reason:
            reasons.setdefault(ad_id, set()).update(_content_tokens(reason))
    if not reasons:
        return True
    for sentence in re.split(r"(?<=[.!?])\s+", text):
        for ad_id, tokens in reasons.items():
            if not re.search(rf"\b{re.escape(ad_id)}\b", sentence):
                continue
            if not (_content_tokens(sentence) & tokens):
                return False
    return True


def grounded_in_vision(text: str, vision: dict[str, Any] | None) -> bool:
    """True when a creative edit references something the model actually saw."""

    if not vision:
        return False
    observed: list[str] = []
    for key in ("visible_text", "subjects", "setting", "cta_text", "visual_elements", "audience_cues"):
        value = vision.get(key)
        if isinstance(value, str):
            observed.append(value)
        elif isinstance(value, list):
            observed.extend(item for item in value if isinstance(item, str))
    observed_tokens: set[str] = set()
    for item in observed:
        observed_tokens |= _content_tokens(item)
    if not observed_tokens:
        return False
    return bool(_content_tokens(text) & observed_tokens)


# ----------------------------------------------------------------------
# Records
# ----------------------------------------------------------------------
@dataclass
class CaseContext:
    """Everything a model needs about one case, and nothing it could misuse."""

    evidence: CaseEvidence
    plan: Plan
    row: dict[str, Any]
    trace: dict[str, Any]
    creative: list[dict[str, Any]] = field(default_factory=list)

    @property
    def case_id(self) -> str:
        return self.evidence.request["case_id"]


def _brief_excerpt(evidence: CaseEvidence, limit: int = 1400) -> str:
    brief = evidence.brief or {}
    text = (brief.get("text") or "").strip()
    if len(text) <= limit:
        return text
    return text[: limit - 1].rstrip() + "…"


def _placement_facts(placement: Placement, evidence: CaseEvidence) -> dict[str, Any]:
    request = evidence.request
    return {
        "ad_variant_id": placement.ad_id,
        "scope_id": placement.scope_id,
        "region": placement.scope.get("region") or placement.scope.get("country"),
        "ad_copy": (placement.ad.get("ad_copy") or "")[:400],
        "cta": placement.ad.get("cta"),
        "spend_usd": round(placement.spend, 2),
        "impressions": placement.funnel.impressions,
        "clicks": placement.funnel.clicks,
        "ctr_pct": None
        if placement.funnel.ctr_pct is None
        else round(placement.funnel.ctr_pct, 2),
        "primary_status": placement.outcome_status,
        "qualifying_outcomes": placement.outcome_count,
        "cost_per_outcome_usd": None
        if placement.cost_per_outcome is None
        else round(placement.cost_per_outcome, 2),
        "secondary_value_pct": None
        if placement.secondary_value is None
        else round(placement.secondary_value, 2),
        "secondary_status": placement.secondary_status,
        "secondary_limit_pct": as_float(request.get("secondary_limit_pct")),
        "secondary_operator": request["secondary_operator"],
        "blocked": placement.blocked,
        "media_path": placement.ad.get("media_path"),
    }


def _base_record(context: CaseContext) -> dict[str, Any]:
    evidence = context.evidence
    request = evidence.request
    funded = {p.ad_id for p in context.plan.funded}
    return {
        "request": {
            "case_id": request["case_id"],
            "campaign_id": request["campaign_id"],
            "question": request["question"],
            "as_of": request["as_of"],
            "decision_deadline": request.get("decision_deadline"),
            "objective": request["objective"],
            "success_event": request["success_event"],
            "budget_usd": as_float(request.get("budget_usd")),
            "incentive_cost_usd": as_float(request.get("incentive_cost_usd")),
            "secondary_metric": request["secondary_metric"],
            "secondary_operator": request["secondary_operator"],
            "secondary_limit_pct": as_float(request.get("secondary_limit_pct")),
        },
        "brief": {
            "path": (evidence.brief or {}).get("path"),
            "text": _brief_excerpt(evidence),
        },
        "allocations": context.row.get("allocations_json") or [],
        "unallocated_budget_usd": context.row.get("unallocated_budget_usd"),
        "metrics": [
            {
                "ad_variant_id": item["ad_variant_id"],
                "scope_id": item["scope"]["scope_id"],
                "primary": item["primary"],
                "secondary": item["secondary"],
                "qualifying_outcomes": item.get("qualifying_outcomes"),
                "spend_usd": item.get("spend_usd"),
            }
            for item in (context.row.get("decision_metrics_json") or [])[:8]
        ],
        "placements": [
            {**_placement_facts(p, evidence), "funded": p.ad_id in funded}
            for p in evidence.placements_sorted()
            if p.is_client_ad and p.ad.get("campaign_id") == request["campaign_id"]
        ][:8],
        "rejected": (context.trace.get("rejected") or [])[:8],
        "creative_recommendation": [
            {
                "ad_variant_id": entry.get("ad_variant_id"),
                "element": entry.get("element"),
                "reference": entry.get("reference"),
                "proposed_change": entry.get("proposed_change"),
                "reason": entry.get("reason"),
                "asset": entry.get("asset"),
            }
            for entry in context.creative
        ],
        "rationale_draft": context.row.get("rationale"),
    }


# ----------------------------------------------------------------------
# Analyst
# ----------------------------------------------------------------------
class AIAnalyst:
    """Runs the model tasks for a case and returns validated results."""

    def __init__(self, client: LLMClient, dataset_dir: str | Path) -> None:
        self.client = client
        self.dataset_dir = Path(dataset_dir)
        self._lock = threading.Lock()
        self._vision_cache: dict[str, dict[str, Any] | None] = {}

    # -- cache helpers --------------------------------------------------
    def _cached_vision(self, media_path: str) -> dict[str, Any] | None:
        key = media_path
        with self._lock:
            if key in self._vision_cache:
                return self._vision_cache[key]
        return None

    def _store_vision(self, media_path: str, value: dict[str, Any] | None) -> None:
        with self._lock:
            self._vision_cache[media_path] = value

    # ------------------------------------------------------------------
    def _image_path(self, media_path: str | None) -> Path | None:
        if not media_path:
            return None
        candidate = (self.dataset_dir / media_path).resolve()
        try:
            candidate.relative_to(self.dataset_dir.resolve())
        except ValueError:  # pragma: no cover - defensive
            return None
        if not candidate.is_file():
            return None
        if candidate.suffix.lower() not in {".jpg", ".jpeg", ".png", ".webp"}:
            return None
        return candidate

    def _image_key(self, path: Path) -> str:
        digest = hashlib.sha1()
        digest.update(path.name.encode("utf-8"))
        try:
            digest.update(path.read_bytes())
        except OSError:  # pragma: no cover - already checked
            return path.name
        return digest.hexdigest()

    # ------------------------------------------------------------------
    def _validate_brief_reading(
        self, parsed: Any, allowed_numbers: set[float], allowed_ids: set[str]
    ) -> dict[str, Any] | None:
        """Keep the model's brief reading only if it invents nothing."""

        if not isinstance(parsed, dict):
            return None
        out: dict[str, Any] = {}
        for name in (
            "brief_goal",
            "qualifying_outcome",
            "objective_read",
            "secondary_read",
        ):
            value = parsed.get(name)
            if isinstance(value, str) and value.strip():
                checked = check_text(value.strip(), allowed_numbers, allowed_ids, MAX_READING_CHARS)
                if checked is None:
                    return None
                out[name] = checked
        guardrails = parsed.get("guardrails")
        kept: list[str] = []
        if isinstance(guardrails, list):
            for item in guardrails:
                if not isinstance(item, str) or not item.strip():
                    continue
                checked = check_text(item.strip(), allowed_numbers, allowed_ids, 200)
                if checked is None:
                    return None
                kept.append(checked)
        if kept:
            out["guardrails"] = kept[:6]
        return out or None

    # ------------------------------------------------------------------
    def analyse_creative(self, media_path: str | None, ad_copy: str, question: str) -> dict[str, Any] | None:
        """Send one still to the vision model, cached by file content."""

        path = self._image_path(media_path)
        if path is None:
            return None
        cached = self._cached_vision(media_path or "")
        if cached is not None:
            return cached

        key = self._image_key(path)
        payload = {
            "creative_context": {
                "ad_copy": ad_copy[:500],
                "client_question": question[:400],
            }
        }
        parsed = self.client.complete_json(
            "creative_vision",
            VISION_SYSTEM,
            json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
            image_path=path,
            max_tokens=900,
            cache_key=f"vision:{key}",
        )
        if not parsed:
            self._store_vision(media_path or "", None)
            return None

        allowed_numbers: set[float] = set()
        _collect_numbers(payload, allowed_numbers)
        vision: dict[str, Any] = {}
        for name in ("setting", "cta_text", "audience_alignment"):
            value = parsed.get(name)
            if isinstance(value, str) and value.strip():
                checked = check_text(value.strip(), allowed_numbers, set(), MAX_READING_CHARS)
                if checked is None:
                    continue
                vision[name] = checked
        for name in ("visible_text", "subjects", "audience_cues", "visual_elements", "improvement_ideas"):
            values = parsed.get(name)
            if not isinstance(values, list):
                continue
            kept: list[str] = []
            for item in values:
                if not isinstance(item, str) or not item.strip():
                    continue
                checked = check_text(item.strip(), allowed_numbers, set(), 240)
                if checked is None:
                    continue
                kept.append(checked)
            if kept:
                vision[name] = kept[:6]
        if not (vision.get("subjects") or vision.get("visible_text") or vision.get("setting")):
            self._store_vision(media_path or "", None)
            return None
        self._store_vision(media_path or "", vision)
        return vision

    # ------------------------------------------------------------------
    def explain(self, context: CaseContext, vision: dict[str, Any] | None) -> tuple[dict[str, Any] | None, str | None]:
        """Ask for the brief reading, the narrative, and a vision-grounded edit.

        One request per case: the model sees the brief, the computed plan, and
        the vision observations together.  Returns ``(accepted_fields,
        rejection_reason)``.
        """

        record = _base_record(context)
        if vision:
            record["vision"] = vision
        allowed_numbers: set[float] = set()
        _collect_numbers(record, allowed_numbers)

        parsed = self.client.complete_json(
            "plan_explanation",
            PLAN_SYSTEM,
            json.dumps(record, ensure_ascii=False, separators=(",", ":")),
            max_tokens=1400,
            case_id=context.case_id,
        )
        if not parsed:
            return None, "no_reply"

        allowed_ids = set(context.trace.get("reports_used") or [])
        allowed_ids.add(context.case_id)
        for item in context.trace.get("placements_considered") or []:
            allowed_ids.add(str(item.get("ad_variant_id")))
            allowed_ids.add(str(item.get("scope_id")))
        for entry in context.creative:
            if entry.get("source_id"):
                allowed_ids.add(str(entry["source_id"]))
        allowed_ids.update(
            str(ref.get("source_id")) for ref in (context.row.get("evidence_refs_json") or [])
        )

        rationale, reason_rejected = audit_text(
            parsed.get("rationale", ""), allowed_numbers, allowed_ids
        )
        if rationale is None:
            return None, reason_rejected
        if not rejections_grounded(rationale, context.trace.get("rejected") or []):
            return None, "ungrounded_rejection_reason"
        result: dict[str, Any] = {"rationale": rationale}

        brief_reading = self._validate_brief_reading(
            parsed.get("brief_reading"), allowed_numbers, allowed_ids
        )
        if brief_reading:
            result["brief_reading"] = brief_reading

        change = parsed.get("creative_change")
        reason = parsed.get("creative_reason")
        if vision and isinstance(change, str) and change.strip():
            checked_change, change_rejected = audit_text(
                change.strip(), allowed_numbers, allowed_ids, MAX_CHANGE_CHARS
            )
            if checked_change and grounded_in_vision(checked_change, vision):
                result["creative_change"] = checked_change
                if isinstance(reason, str) and reason.strip():
                    checked_reason = check_text(
                        reason.strip(), allowed_numbers, allowed_ids, MAX_CHANGE_CHARS
                    )
                    if checked_reason:
                        result["creative_reason"] = checked_reason
            elif checked_change is None:
                result["creative_change_rejected"] = change_rejected
            else:
                result["creative_change_rejected"] = "not_grounded_in_image"
        return result, None

    # ------------------------------------------------------------------
    def enrich(self, context: CaseContext) -> dict[str, Any]:
        """Run the model tasks for one case and apply only validated results.

        Returns a metadata block for the case trace.  The protected columns of
        ``context.row`` are never modified: only ``rationale`` and narrative
        fields inside ``creative_recommendations_json`` can change.
        """

        meta: dict[str, Any] = {
            "provider": self.client.provider,
            "model": self.client.model,
            "tasks": [],
            "image_analyzed": False,
            "vision_assets": [],
            "applied": {"rationale": False, "creative_change": False},
        }
        if self.client.tripped_reason is not None:
            # The provider is out of quota: stop paying latency for a wall.
            meta["skipped"] = "provider_unavailable"
            return meta

        vision: dict[str, Any] | None = None
        if context.creative:
            entry = context.creative[0]
            asset = entry.get("asset") or {}
            if asset.get("kind") == "image":
                ad_id = entry.get("ad_variant_id")
                ad_copy = ""
                for placement in context.evidence.placements.values():
                    if placement.ad_id == ad_id:
                        ad_copy = placement.ad.get("ad_copy") or ""
                        break
                vision = self.analyse_creative(
                    asset.get("media_path"),
                    ad_copy=ad_copy,
                    question=context.evidence.request["question"],
                )
                if vision:
                    meta["tasks"].append("creative_vision")
                    meta["image_analyzed"] = True
                    meta["vision_assets"].append(asset.get("media_path"))

        explanation, rejected = self.explain(context, vision)
        if explanation is None:
            meta["validation"] = "reply_rejected"
            meta["validation_detail"] = rejected
            return meta

        meta["tasks"].append("plan_explanation")
        context.row["rationale"] = explanation["rationale"]
        meta["applied"]["rationale"] = True
        if explanation.get("brief_reading"):
            meta["brief_reading"] = explanation["brief_reading"]
        if explanation.get("creative_change_rejected"):
            meta["creative_change_rejected"] = explanation["creative_change_rejected"]

        if context.creative:
            entry = context.creative[0]
            asset = entry.get("asset") or {}
            ai_block: dict[str, Any] = {
                "provider": self.client.provider,
                "model": self.client.model,
                "image_analyzed": bool(vision) and asset.get("kind") == "image",
            }
            if vision:
                ai_block["observations"] = vision
            if explanation.get("creative_change") and asset.get("kind") == "image":
                entry["proposed_change"] = explanation["creative_change"]
                meta["applied"]["creative_change"] = True
                if explanation.get("creative_reason"):
                    entry["reason"] = explanation["creative_reason"]
            elif explanation.get("creative_reason") and not vision:
                entry["reason"] = explanation["creative_reason"]
            entry["ai_analysis"] = ai_block
            context.row["creative_recommendations_json"][0] = entry
        meta["validation"] = "accepted"
        return meta

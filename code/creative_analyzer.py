"""Creative recommendations grounded in the creative record and segment data.

A recommendation is only emitted when the request actually asks for creative
work: to propose, draft, recommend, sketch, test, edit, isolate, or borrow a
named creative element.  Every sentence is built from a record the client can
check - the shipped copy, the call to action, the media path, the brief, or a
measured video segment - so no visual claim is invented and no new offer is
promised on the client's behalf.
"""

from __future__ import annotations

import re
from typing import Any

from analytics import CaseEvidence, Placement
from decision_engine import Plan
from media import inspect_asset

#: A named creative element the request can point at.
ELEMENT = (
    r"(opening(?:[ -]shot)?|shot|sentence|headline|copy|message|wording|framing|"
    r"angle|creative(?: element| slot| variant)?|video|"
    r"call[ -]to[ -]action|cta|still photo|stills? version|visual)"
)
#: A verb that asks for new or changed creative work.
PROPOSE_RE = re.compile(
    r"\b(propose|draft|recommend|sketch|design|write|make|create)\b[^.]{0,90}\b"
    + ELEMENT
    + r"\b",
    re.I,
)
EDIT_RE = re.compile(
    r"\b(test|edit|change|rework|replace|swap|isolate|borrow|retest)\b[^.]{0,70}\b"
    + ELEMENT
    + r"\b",
    re.I,
)
KEEP_RE = re.compile(
    r"(what exactly should we keep|keep visible|keep the (?:current|shipped|existing|approved))",
    re.I,
)
VIDEO_RE = re.compile(
    r"\b(video|opening|segment|playback|timestamp|frame|closing shot)\b", re.I
)

DRAFT_QUESTION_RE = re.compile(r"draft creative question is [‘'\"](.+?)[’'\"]", re.I | re.S)
QUOTED_RE = re.compile(r"[“\"']([^“”\"']{3,90})[”\"']")
SECOND_SENTENCE_RE = re.compile(r"second sentence", re.I)
SENTENCE_RE = re.compile(r"\bsentences?\b", re.I)
TOPIC_RE = re.compile(
    r"sentence\s+(?:about|on|that\s+(?:tells|asks|explains|names|states))\s+"
    r"([a-z0-9][a-z0-9 \-’']{2,70})",
    re.I,
)
MESSAGE_RE = re.compile(
    r"\b(delivery[ -]line|delivery[ -]message|delivery[ -]copy|shipping[ -]line|"
    r"delivery[ -]angle|wording)\b",
    re.I,
)
MESSAGE_TOPIC_RE = re.compile(r"([a-z][a-z-]{3,20})[- ]message\b", re.I)
TELLS_RE = re.compile(
    r"tells\s+[a-z][a-z \-’']{0,30}?\s+(when|how|what|why|where)\s+([^.,;]+)", re.I
)
FRAMING_RE = re.compile(r"\b(framing|still|stills|cup count|single-cup|two-cup)\b", re.I)
OPENING_RE = re.compile(r"\b(opening|shot|video|segment|timestamp)\b", re.I)
KEEP_SAME_RE = re.compile(r"keep\s+[^.]{0,40}\bthe same\b", re.I)

STOPWORDS = {
    "the", "a", "an", "and", "or", "of", "to", "for", "in", "on", "with", "that",
    "this", "is", "are", "be", "it", "its", "we", "you", "our", "your", "should",
    "would", "can", "will", "about", "at", "by", "from", "as", "if", "then",
}

#: Topic words that describe a verification-style check, with the wording the
#: brief uses for the same idea.
VERIFICATION_WORDS = {"verif", "check", "validat", "confirm", "prove", "proof"}


def _tokens(text: str) -> list[str]:
    return [
        word.lower()
        for word in re.findall(r"[A-Za-z0-9’'-]+", text)
        if word.lower() not in STOPWORDS and len(word) > 2
    ]


def _sentences(text: str) -> list[str]:
    return [part.strip() for part in re.split(r"(?<=[.!?])\s+", text) if part.strip()]


def _lines(placement: Placement) -> list[str]:
    copy = (placement.ad or {}).get("ad_copy") or ""
    return [line.strip() for line in copy.split("\n") if line.strip()]


def _quoted(question: str) -> str | None:
    match = QUOTED_RE.search(question)
    return match.group(1).strip() if match else None


def _ordinal(index: int) -> str:
    return {0: "opening", 1: "second", 2: "third"}.get(index, f"{index + 1}th")


# ----------------------------------------------------------------------
# Video segments
# ----------------------------------------------------------------------
def _stamp(ms: int) -> str:
    total = ms / 1000.0
    minutes, seconds = divmod(total, 60)
    if abs(seconds - round(seconds)) < 1e-9:
        return f"{int(minutes):02d}:{int(round(seconds)):02d}"
    return f"{int(minutes):02d}:{seconds:04.1f}"


def _window(start_ms: int, end_ms: int) -> str:
    return f"{_stamp(start_ms)}–{_stamp(end_ms)}"


def _segment_rate(segment: dict[str, Any]) -> float | None:
    starts = segment.get("playbacks_at_start") or 0
    clicks = segment.get("cta_clicks")
    if starts <= 0 or clicks is None:
        return None
    return 100.0 * clicks / starts


def _segments_for(evidence: CaseEvidence) -> dict[str, list[dict[str, Any]]]:
    grouped: dict[str, list[dict[str, Any]]] = {}
    for segment in evidence.segments:
        grouped.setdefault(segment["delivery_id"], []).append(segment)
    return grouped


def _placement_segments(
    evidence: CaseEvidence, placement: Placement
) -> list[dict[str, Any]]:
    grouped = _segments_for(evidence)
    segments: list[dict[str, Any]] = []
    for delivery in placement.deliveries:
        segments.extend(grouped.get(delivery["delivery_id"], []))
    return sorted(segments, key=lambda s: s["segment_start_ms"])


def _best_segment(segments: list[dict[str, Any]]) -> dict[str, Any] | None:
    ranked = [s for s in segments if s.get("cta_clicks") is not None]
    if not ranked:
        return None
    first_start = min(s["segment_start_ms"] for s in ranked)
    later = [s for s in ranked if s["segment_start_ms"] > first_start] or ranked
    return max(later, key=lambda s: (_segment_rate(s) or 0.0, -s["segment_start_ms"]))


def _video_recommendation(
    evidence: CaseEvidence, placement: Placement, question: str
) -> dict[str, Any] | None:
    segments = _placement_segments(evidence, placement)
    best = _best_segment(segments)
    if best is None:
        return None

    rate = _segment_rate(best) or 0.0
    window = _window(best["segment_start_ms"], best["segment_end_ms"])
    opening = segments[0] if segments else None
    opening_window = (
        _window(opening["segment_start_ms"], opening["segment_end_ms"]) if opening else None
    )
    opening_rate = _segment_rate(opening) if opening else None

    detail = ""
    if (
        opening_rate is not None
        and opening_window
        and opening["segment_report_id"] != best["segment_report_id"]
    ):
        detail = (
            f" The current opening ({opening_window}) drew {opening_rate:.2f} CTA clicks per "
            "100 playbacks, so the opening is the element worth changing."
        )

    return {
        "ad_variant_id": placement.ad_id,
        "element": "opening shot" if OPENING_RE.search(question) else "video opening",
        "reference": window,
        "proposed_change": (
            f"Open on the {window} segment, which drew {best['cta_clicks']} CTA clicks from "
            f"{best['playbacks_at_start']} playbacks ({rate:.2f} per 100). Keep the rest of "
            f"the cut, the offer, and the current call to action unchanged so the test "
            f"isolates the opening.{detail}"
        ),
        "source_id": best["segment_report_id"],
        "reason": (
            "The segment is measured in the client's own playback report at the cutoff, so "
            "the edit can be tested without inventing a new claim."
        ),
    }


# ----------------------------------------------------------------------
# Copy and visual elements
# ----------------------------------------------------------------------
def _brief_target(evidence: CaseEvidence) -> str | None:
    """Read the brief's description of the check that qualifies an outcome."""

    brief = evidence.brief or {}
    text = brief.get("text") or ""
    match = re.search(r"verified against ([^.\n]{6,90})", text, re.I)
    if match:
        return match.group(1).strip()
    match = re.search(r"qualifying outcome\*{0,2}[:\-]?\s*\*{0,2}([^.\n]{10,140})", text, re.I)
    if match:
        return match.group(1).strip().lstrip("*").strip()
    return None


def _topic(question: str) -> str | None:
    match = TOPIC_RE.search(question)
    if match is None:
        match = MESSAGE_TOPIC_RE.search(question)
    if match is None:
        return None
    topic = match.group(1)
    topic = re.split(r"\b(?:and|with|for|so|then|that)\b", topic, maxsplit=1)[0]
    topic = topic.strip(" ,.;:")
    return topic or None


def _choose_sentence(question: str, sentences: list[str]) -> int:
    """Pick the sentence the request is talking about."""

    if len(sentences) == 1:
        return 0
    if SECOND_SENTENCE_RE.search(question):
        return 1
    topic = _topic(question)
    if topic:
        topic_tokens = set(_tokens(topic))
        scores = []
        for index, sentence in enumerate(sentences):
            overlap = len(topic_tokens & set(_tokens(sentence)))
            scores.append((overlap, index))
        best = max(scores, key=lambda item: (item[0], item[1]))
        return best[1]
    return 0


def _element_label(
    question: str, sentences: list[str], index: int, topic: str | None
) -> str:
    if TELLS_RE.search(question):
        return "primary copy"
    if SENTENCE_RE.search(question) or (topic and any(
        word in topic.lower() for word in VERIFICATION_WORDS
    )):
        if not SENTENCE_RE.search(question) and len(sentences) > 1:
            return f"{_ordinal(index)} sentence of the copy"
        if SENTENCE_RE.search(question):
            return f"{_ordinal(index)} sentence of the copy"
        return "primary copy"
    if MESSAGE_RE.search(question):
        return "delivery copy"
    if FRAMING_RE.search(question):
        return "visual framing"
    if OPENING_RE.search(question):
        return "opening shot"
    return "primary copy"


def _copy_recommendation(
    evidence: CaseEvidence, placement: Placement, question: str
) -> dict[str, Any] | None:
    lines = _lines(placement)
    copy = (placement.ad or {}).get("ad_copy") or ""
    sentences = _sentences(" ".join(lines)) or ([lines[0]] if lines else [])
    if not sentences:
        return None

    cta = (placement.ad or {}).get("cta")
    cta_phrase = f"“{cta}” call to action" if cta else "existing call to action"
    draft = DRAFT_QUESTION_RE.search(question)
    if draft is not None:
        asked = draft.group(1).strip().rstrip(".")
        return {
            "ad_variant_id": placement.ad_id,
            "element": "copy / offer presentation",
            "reference": sentences[0],
            "proposed_change": (
                f"Draft the variant around the open question: {asked}. Hold the offer and the "
                f"{cta_phrase} constant so the answer is attributable to that element."
            ),
            "reason": (
                "The question is still open in the shipped creative, so the test should "
                "change only that element."
            ),
            "source_id": placement.ad_id,
        }

    topic = _topic(question)
    index = _choose_sentence(question, sentences)
    current = sentences[index]
    element = _element_label(question, sentences, index, topic)
    keep = f"the offer and the {cta_phrase}"
    quoted = _quoted(question)

    if topic and any(word in topic.lower() for word in VERIFICATION_WORDS):
        target = _brief_target(evidence) or "the expected output"
        proposed = (
            f"Replace the {_ordinal(index)} sentence (“{current}”) with one that names the "
            f"check: compare the generated output with {target} in the practice "
            f"organization. Keep {keep} unchanged."
        )
    elif KEEP_SAME_RE.search(question) and not (topic or quoted):
        proposed = (
            f"Leave the shipped {element} as it is (“{current}”) and change nothing else; "
            f"{keep} already carry the approved offer."
        )
    elif element == "visual framing" or (topic and FRAMING_RE.search(topic)):
        axis = quoted or topic or "the framing the request names"
        proposed = (
            f"Shoot one variant still that changes only {axis} and nothing else: keep the "
            f"product, background, and caption of the shipped asset, and keep {keep} "
            "unchanged, so the framing claim can be isolated."
        )
    elif element == "delivery copy":
        anchor = quoted or current
        proposed = (
            f"Test a delivery line the client can actually honour in place of “{anchor}”, "
            f"holding {keep} unchanged."
        )
    elif SENTENCE_RE.search(question):
        tells = TELLS_RE.search(question)
        if tells is not None:
            detail = re.split(r"\s+and\s+|,\s*", tells.group(2).strip())[0]
            job = f"{tells.group(1).lower()} {detail}"
            proposed = (
                f"Lead with one testable sentence that states {job}, keeping {keep} "
                "unchanged so the follow-up result stays comparable."
            )
        else:
            proposed = (
                f"Replace the {_ordinal(index)} sentence (“{current}”) with one that answers "
                f"the request's question, holding {keep} unchanged."
            )
    elif quoted:
        proposed = (
            f"Isolate the “{quoted}” element: run one variant that keeps {keep} unchanged and "
            "changes only that element, so any difference is attributable to it."
        )
    else:
        proposed = (
            f"Keep the shipped {element} (“{current}”) as the control and run the variant "
            f"that changes only what the request raises, holding {keep} unchanged."
        )

    return {
        "ad_variant_id": placement.ad_id,
        "element": element,
        "reference": current,
        "proposed_change": proposed,
        "reason": (
            "The element is named in the request and the rest of the shipped creative is "
            "held fixed, so the next readout can attribute any change to it."
        ),
        "source_id": placement.ad_id,
    }


# ----------------------------------------------------------------------
def wants_creative(question: str) -> bool:
    """True when the request asks for creative work rather than media only."""

    return bool(
        PROPOSE_RE.search(question) or EDIT_RE.search(question) or KEEP_RE.search(question)
    )


def build_creative_recommendations(
    evidence: CaseEvidence, plan: Plan
) -> list[dict[str, Any]]:
    """Recommend what to keep, edit, or make for the placements in play."""

    question = evidence.request["question"]
    if not wants_creative(question):
        return []

    placements = list(plan.funded)
    if not placements:
        client = [
            placement
            for placement in evidence.placements_sorted()
            if placement.is_client_ad
            and placement.ad.get("campaign_id") == evidence.request["campaign_id"]
        ]
        placements = client[:1] or evidence.placements_sorted()[:1]
    if not placements:
        return []

    wants_video = bool(VIDEO_RE.search(question))
    if wants_video:
        for placement in placements:
            entry = _video_recommendation(evidence, placement, question)
            if entry is not None:
                return [_with_asset(evidence, placement, entry)]

    for placement in placements:
        entry = _copy_recommendation(evidence, placement, question)
        if entry is not None:
            return [_with_asset(evidence, placement, entry)]
    return []


def _with_asset(
    evidence: CaseEvidence, placement: Placement, entry: dict[str, Any]
) -> dict[str, Any]:
    """Attach the measured properties of the ad's shipped file, when it exists.

    The observation is geometry and tone read from the bytes.  It is attached as
    a structured field rather than woven into the recommendation text so a
    reader can always tell which claims were written and which were measured.
    """

    store = evidence.store
    if store is None:
        return entry
    media_path = (placement.ad or {}).get("media_path")
    if not media_path:
        return entry
    observation = inspect_asset(store.dataset_dir, media_path)
    if observation is None:
        return entry
    asset = observation.as_dict()
    if asset.get("width_px") is None and asset.get("duration_seconds") is None:
        return entry
    entry = dict(entry)
    entry["asset"] = asset
    return entry

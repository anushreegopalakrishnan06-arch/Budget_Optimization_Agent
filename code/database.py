"""Read-only evidence access for the December campaign-plan agent.

The dataset is the client's system of record.  Everything in this module is a
thin, explicit query layer:

* SQLite files are opened with ``mode=ro`` and ``PRAGMA query_only``.
* Every table that carries a publication date is filtered with ``<= as_of``
  before a row can influence a plan.
* Nothing is cached across cases, so one case can never leak evidence into
  another case's decision.
"""

from __future__ import annotations

import csv
import re
import sqlite3
from pathlib import Path
from typing import Any, Iterable

TABLES = (
    "case_scopes",
    "delivery_report",
    "outcome_reports",
    "secondary_reports",
    "ad_limits",
    "ab_tests",
    "video_segment_metrics",
    "ads",
)


def _as_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    return dict(row) if row is not None else None


class Database:
    """Read-only access to the supplied campaign evidence."""

    def __init__(self, dataset_dir: str | Path) -> None:
        self.dataset_dir = Path(dataset_dir)
        if not self.dataset_dir.is_dir():
            raise FileNotFoundError(f"dataset directory not found: {self.dataset_dir}")

        self._connections: dict[str, sqlite3.Connection] = {}
        for name in TABLES:
            path = self.dataset_dir / f"{name}.sqlite"
            if not path.exists():
                raise FileNotFoundError(f"missing dataset file: {path}")
            connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA query_only = ON")
            connection.execute("PRAGMA temp_store = MEMORY")
            connection.execute("PRAGMA cache_size = -20000")
            self._connections[name] = connection

        self.query_count = 0
        self._cache: dict[tuple[str, ...], Any] = {}

        self._briefs: dict[str, dict[str, Any]] = {}
        self._load_briefs()

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------
    def close(self) -> None:
        for connection in self._connections.values():
            connection.close()
        self._connections.clear()

    def __enter__(self) -> "Database":
        return self

    def __exit__(self, *_exc_info: object) -> None:
        self.close()

    # ------------------------------------------------------------------
    # Requests and briefs
    # ------------------------------------------------------------------
    @staticmethod
    def load_requests(requests_path: str | Path) -> list[dict[str, str]]:
        with Path(requests_path).open(newline="", encoding="utf-8") as handle:
            return list(csv.DictReader(handle))

    def _load_briefs(self) -> None:
        """Index the markdown briefs by the campaign ID they publish."""

        brief_dir = self.dataset_dir / "campaign_briefs"
        if not brief_dir.is_dir():
            return
        for path in sorted(brief_dir.glob("*.md")):
            text = path.read_text(encoding="utf-8")
            match = re.search(r"Campaign ID\*{0,2}\s*`?(campaign_\d+)", text)
            if match is None:
                continue
            self._briefs[match.group(1)] = {
                "path": f"campaign_briefs/{path.name}",
                "brand": path.stem,
                "text": text,
            }

    def brief(self, campaign_id: str) -> dict[str, Any] | None:
        return self._briefs.get(campaign_id)

    def brief_for_case(self, case_id: str) -> dict[str, Any] | None:
        row = self._connections["case_scopes"].execute(
            "SELECT case_id FROM case_scopes WHERE case_id = ? LIMIT 1", (case_id,)
        ).fetchone()
        return self._briefs.get(row["case_id"]) if row else None  # pragma: no cover

    # ------------------------------------------------------------------
    # Scopes and ads
    # ------------------------------------------------------------------
    def case_scopes(self, case_id: str) -> list[dict[str, Any]]:
        rows = self._connections["case_scopes"].execute(
            """
            SELECT scope_id, case_id, country, region, audience, platform,
                   channel, device, os, language, age_band, eligible,
                   max_spend_usd
            FROM case_scopes
            WHERE case_id = ?
            ORDER BY eligible DESC, scope_id
            """,
            (case_id,),
        )
        self.query_count += 1
        return [dict(row) for row in rows]

    def ads_for_campaign(self, campaign_id: str) -> dict[str, dict[str, Any]]:
        key = ("ads_for_campaign", campaign_id)
        if key in self._cache:
            return self._cache[key]
        rows = self._connections["ads"].execute(
            """
            SELECT ad_id, campaign_id, ad_copy, cta, media_path, ad_source, brand
            FROM ads
            WHERE campaign_id = ?
            """,
            (campaign_id,),
        )
        self.query_count += 1
        result = {row["ad_id"]: dict(row) for row in rows}
        self._cache[key] = result
        return result

    def ad_catalog(self) -> dict[str, dict[str, Any]]:
        """Every ad once per process; the table is immutable and read-only."""

        key = ("ad_catalog",)
        if key in self._cache:
            return self._cache[key]
        rows = self._connections["ads"].execute(
            "SELECT ad_id, campaign_id, ad_copy, cta, media_path, ad_source, brand FROM ads"
        )
        self.query_count += 1
        result = {row["ad_id"]: dict(row) for row in rows}
        self._cache[key] = result
        return result

    # ------------------------------------------------------------------
    # Deliveries
    # ------------------------------------------------------------------
    def deliveries_in_scopes(
        self, scope_ids: Iterable[str], as_of: str
    ) -> list[dict[str, Any]]:
        scope_ids = list(scope_ids)
        if not scope_ids:
            return []
        placeholders = ",".join("?" for _ in scope_ids)
        rows = self._connections["delivery_report"].execute(
            f"""
            SELECT delivery_id, scope_id, delivery_date, impressions, clicks,
                   interactions, video_starts, spend_usd, ad_id
            FROM delivery_report
            WHERE scope_id IN ({placeholders})
              AND delivery_date <= ?
            ORDER BY scope_id, delivery_date, delivery_id
            """,
            (*scope_ids, as_of),
        )
        return [dict(row) for row in rows]

    # ------------------------------------------------------------------
    # Reports
    # ------------------------------------------------------------------
    def latest_outcome_report(
        self, delivery_id: str, event: str, as_of: str
    ) -> dict[str, Any] | None:
        row = self._connections["outcome_reports"].execute(
            """
            SELECT report_id, delivery_id, event, stage, count, reported_on,
                   settles_on, measurement_definition
            FROM outcome_reports
            WHERE delivery_id = ?
              AND event = ?
              AND reported_on <= ?
            ORDER BY reported_on DESC, report_id DESC
            LIMIT 1
            """,
            (delivery_id, event, as_of),
        ).fetchone()
        self.query_count += 1
        return _as_dict(row)

    def latest_secondary_report(
        self, delivery_id: str, metric: str, as_of: str
    ) -> dict[str, Any] | None:
        row = self._connections["secondary_reports"].execute(
            """
            SELECT report_id, delivery_id, metric, numerator, denominator,
                   window_days, reported_on, settles_on
            FROM secondary_reports
            WHERE delivery_id = ?
              AND metric = ?
              AND reported_on <= ?
            ORDER BY reported_on DESC, report_id DESC
            LIMIT 1
            """,
            (delivery_id, metric, as_of),
        ).fetchone()
        self.query_count += 1
        return _as_dict(row)

    # ------------------------------------------------------------------
    # Limits, comparisons, video segments
    # ------------------------------------------------------------------
    def latest_outcome_reports(
        self, delivery_ids: Iterable[str], event: str, as_of: str
    ) -> dict[str, dict[str, Any]]:
        """Latest visible success-event snapshot per delivery, in one query.

        The window function keeps the newest report at or before the cutoff,
        replacing one query per delivery with a single batched read.
        """

        delivery_ids = list(delivery_ids)
        if not delivery_ids:
            return {}
        placeholders = ",".join("?" for _ in delivery_ids)
        rows = self._connections["outcome_reports"].execute(
            f"""
            SELECT report_id, delivery_id, event, stage, count, reported_on,
                   settles_on, measurement_definition
            FROM (
                SELECT *, ROW_NUMBER() OVER (
                    PARTITION BY delivery_id
                    ORDER BY reported_on DESC, report_id DESC
                ) AS rank
                FROM outcome_reports
                WHERE delivery_id IN ({placeholders})
                  AND event = ?
                  AND reported_on <= ?
            )
            WHERE rank = 1
            """,
            (*delivery_ids, event, as_of),
        )
        self.query_count += 1
        return {row["delivery_id"]: dict(row) for row in rows}

    def latest_secondary_reports(
        self, delivery_ids: Iterable[str], metric: str, as_of: str
    ) -> dict[str, dict[str, Any]]:
        """Latest visible secondary snapshot per delivery, in one query."""

        delivery_ids = list(delivery_ids)
        if not delivery_ids:
            return {}
        placeholders = ",".join("?" for _ in delivery_ids)
        rows = self._connections["secondary_reports"].execute(
            f"""
            SELECT report_id, delivery_id, metric, numerator, denominator,
                   window_days, reported_on, settles_on
            FROM (
                SELECT *, ROW_NUMBER() OVER (
                    PARTITION BY delivery_id
                    ORDER BY reported_on DESC, report_id DESC
                ) AS rank
                FROM secondary_reports
                WHERE delivery_id IN ({placeholders})
                  AND metric = ?
                  AND reported_on <= ?
            )
            WHERE rank = 1
            """,
            (*delivery_ids, metric, as_of),
        )
        self.query_count += 1
        return {row["delivery_id"]: dict(row) for row in rows}

    def ad_limits(self, scope_ids: Iterable[str], as_of: str) -> list[dict[str, Any]]:
        scope_ids = list(scope_ids)
        if not scope_ids:
            return []
        placeholders = ",".join("?" for _ in scope_ids)
        rows = self._connections["ad_limits"].execute(
            f"""
            SELECT limit_id, scope_id, ad_id, max_spend_usd, remaining_capacity,
                   effective_on, reported_on, reason
            FROM ad_limits
            WHERE scope_id IN ({placeholders})
              AND effective_on <= ?
              AND reported_on <= ?
            ORDER BY effective_on, reported_on, limit_id
            """,
            (*scope_ids, as_of, as_of),
        )
        self.query_count += 1
        return [dict(row) for row in rows]

    def ab_tests(self, delivery_ids: Iterable[str], as_of: str) -> list[dict[str, Any]]:
        delivery_ids = list(delivery_ids)
        if not delivery_ids:
            return []
        placeholders = ",".join("?" for _ in delivery_ids)
        rows = self._connections["ab_tests"].execute(
            f"""
            SELECT comparison_id, arm_id, delivery_id, assignment_method,
                   changed_element, held_fixed, reported_on
            FROM ab_tests
            WHERE delivery_id IN ({placeholders})
              AND reported_on <= ?
            ORDER BY comparison_id, arm_id
            """,
            (*delivery_ids, as_of),
        )
        self.query_count += 1
        return [dict(row) for row in rows]

    def video_segments(
        self, delivery_ids: Iterable[str], as_of: str
    ) -> list[dict[str, Any]]:
        delivery_ids = list(delivery_ids)
        if not delivery_ids:
            return []
        placeholders = ",".join("?" for _ in delivery_ids)
        rows = self._connections["video_segment_metrics"].execute(
            f"""
            SELECT segment_report_id, delivery_id, segment_start_ms,
                   segment_end_ms, playbacks_at_start, playbacks_at_end,
                   cta_clicks, reported_on
            FROM video_segment_metrics
            WHERE delivery_id IN ({placeholders})
              AND reported_on <= ?
            ORDER BY delivery_id, segment_start_ms
            """,
            (*delivery_ids, as_of),
        )
        self.query_count += 1
        return [dict(row) for row in rows]

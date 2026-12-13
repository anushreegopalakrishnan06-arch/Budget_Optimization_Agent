"""Locate the checkout and its kickoff inputs regardless of archive layout.

The agent can be run from the repository root (``python3 code/main.py``) or from
the folder that holds the solution files (``python3 main.py``).  Both resolve to
the same dataset by walking up until ``dataset/marketing_requests.csv`` is found.
"""

from __future__ import annotations

from pathlib import Path

REQUESTS_NAME = Path("dataset") / "marketing_requests.csv"


def find_repo_root(start: str | Path) -> Path:
    """Return the nearest ancestor of ``start`` that holds the kickoff inputs."""

    current = Path(start).resolve()
    for candidate in (current, *current.parents):
        if (candidate / REQUESTS_NAME).is_file():
            return candidate
    # Fall back to the parent of the solution directory so relative paths stay stable.
    return current.parent

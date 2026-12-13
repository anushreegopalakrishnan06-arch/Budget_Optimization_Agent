"""Model adapter: Google Gemini (primary), OpenAI and Anthropic (preserved).

The deterministic policy in ``decision_engine.py``, ``analytics.py``,
``comparisons.py`` and ``creative_analyzer.py`` owns every number.  This module
only talks to a model: it assembles the request, meters the call, retries on a
transient failure, falls back to the next configured provider, and returns the
parsed JSON reply.  Anything a model writes is validated by ``ai.py`` before it
can reach the output row.

Provider selection
------------------
``LLMClient.from_env()`` builds an ordered list of backends:

1. Gemini - when ``GEMINI_API_KEY`` (or ``GOOGLE_API_KEY``) is set
   (``GEMINI_MODEL``, default ``gemini-3.5-flash-lite``; optional
   ``GEMINI_FALLBACK_MODELS``, comma separated).
2. OpenAI - when ``OPENAI_API_KEY`` is set (``LLM_MODEL``/``OPENAI_BASE_URL``).
3. Anthropic - when ``ANTHROPIC_API_KEY`` is set (``LLM_MODEL``).

``LLM_PROVIDER=gemini|openai|anthropic`` pins the primary provider while keeping
the others as fallbacks.  ``--llm off`` disables the adapter completely, which
is how the deterministic baseline is reproduced.

Tuning knobs
------------
- ``LLM_TIMEOUT``     per-request timeout in seconds (default 60)
- ``LLM_RETRIES``     attempts per backend before falling back (default 3)
- ``LLM_RETRY_BASE``  base backoff in seconds (default 1.5)
- ``LLM_VISION=0``    disable attaching creative stills
- ``LLM_MAX_IMAGE_PX`` longest edge for an attached still (default 768)
- ``GEMINI_PRICE_INPUT`` / ``GEMINI_PRICE_OUTPUT``
  optional USD per million tokens so the usage report can price a model whose
  list price is not baked into ``PRICING``.

No credential is read from a file or hardcoded: the key always comes from the
environment.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import random
import re
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

PROMPT_PATH = Path(__file__).resolve().parent / "prompts" / "system_prompt.md"

#: Published list prices in USD per million tokens (input, output).  A model that
#: is not listed reports its token counts and marks the cost as unavailable
#: instead of pretending it is free.  Override with ``GEMINI_PRICE_INPUT`` and
#: ``GEMINI_PRICE_OUTPUT`` (or ``LLM_PRICE_INPUT``/``LLM_PRICE_OUTPUT``).
PRICING: dict[str, tuple[float, float]] = {
    "gpt-4o-mini": (0.15, 0.60),
    "gpt-4.1-mini": (0.40, 1.60),
    "gpt-4.1": (2.00, 8.00),
    "claude-3-5-haiku-latest": (0.80, 4.00),
    "claude-sonnet-4-20250514": (3.00, 15.00),
}

DEFAULT_MODELS = {
    "gemini": "gemini-3.5-flash-lite",
    "openai": "gpt-4o-mini",
    "anthropic": "claude-3-5-haiku-latest",
}

KEY_ENV = {
    "gemini": ("GEMINI_API_KEY", "GOOGLE_API_KEY"),
    "openai": ("OPENAI_API_KEY",),
    "anthropic": ("ANTHROPIC_API_KEY",),
}

GEMINI_DEFAULT_FALLBACKS = ("gemini-3.8-flash",)

CODE_DIR = Path(__file__).resolve().parent
REPO_ROOT = CODE_DIR.parent

#: Where a credential may be picked up from, in order.  The real environment
#: always wins; a ``.env`` file is only a convenience so that
#: ``python3 code/main.py`` works without exporting anything first.
DOTENV_CANDIDATES = (REPO_ROOT / ".env", CODE_DIR / ".env")

#: Longest edge, in pixels, used when an image is sent to a vision model.
MAX_IMAGE_EDGE = int(os.environ.get("LLM_MAX_IMAGE_PX", "768"))

#: Errors that are worth another attempt.  429 and 5xx are the transient cases
#: the providers publish; anything else is a request problem and is not retried.
RETRYABLE_STATUS = {408, 409, 425, 429, 500, 502, 503, 504}


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


# ----------------------------------------------------------------------
# Environment loading
# ----------------------------------------------------------------------
#: Files a credential was read from, and the names of the variables present.
#: Values are never stored here, so nothing secret can reach a report or trace.
LOADED_DOTENV: list[str] = []

#: Replies are cached on disk so a rerun never pays for the same request twice.
#: This matters on a free tier: one exhausted daily quota would otherwise force
#: every earlier case to be re-billed.  The cache holds model replies only - no
#: prompt, no credential, and no dataset rows.
CACHE_PATH = Path(
    os.environ.get("LLM_CACHE_PATH") or CODE_DIR / "evaluation" / "cache" / "llm_responses.jsonl"
)


def load_dotenv(candidates: tuple[Path, ...] = DOTENV_CANDIDATES) -> list[str]:
    """Load ``KEY=VALUE`` pairs from a ``.env`` file without overriding the shell.

    A value already exported in the environment always wins, so a CI runner or a
    ``GEMINI_API_KEY=... python3 code/main.py`` invocation is authoritative. The
    file is parsed by hand: no dependency, no interpolation, and nothing is ever
    printed or logged.
    """

    loaded: list[str] = []
    for path in candidates:
        try:
            if not path.is_file():
                continue
            text = path.read_text(encoding="utf-8")
        except OSError:
            continue
        found = False
        for raw_line in text.splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.lower().startswith("export "):
                line = line[7:].lstrip()
            if "=" not in line:
                continue
            name, _, value = line.partition("=")
            name = name.strip()
            value = value.strip().strip("'\"")
            if not name or not name.replace("_", "").isalnum():
                continue
            if name in os.environ and os.environ[name]:
                continue  # the real environment wins
            os.environ[name] = value
            found = True
        if found:
            loaded.append(str(path))
    if loaded:
        LOADED_DOTENV[:] = loaded
    return loaded


def key_source(provider: str) -> str | None:
    """Name of the variable that supplied this provider's key (never the value)."""

    for name in KEY_ENV.get(provider, ()):
        if os.environ.get(name):
            return name
    return None


def missing_dependency_error() -> str | None:
    """A human-readable reason when the Gemini SDK is absent, else ``None``."""

    try:
        from google import genai  # noqa: F401
    except Exception as exc:  # pragma: no cover - depends on the install
        return (
            "google-genai is not installed, so the Gemini provider cannot be used. "
            "Install it with: python3 -m pip install -r code/requirements.txt "
            f"(import error: {type(exc).__name__})"
        )
    return None


def no_provider_message() -> str:
    """Explain exactly which variables were checked when nothing is configured."""

    checked = ", ".join(name for names in KEY_ENV.values() for name in names)
    places = ", ".join(str(path) for path in DOTENV_CANDIDATES)
    return (
        "No model provider is configured, so this run uses the deterministic path only. "
        f"Checked these environment variables: {checked}. Checked these .env files: {places}. "
        "Set GEMINI_API_KEY (or put it in .env) to enable Gemini."
    )


# ----------------------------------------------------------------------
# Persistent reply cache
# ----------------------------------------------------------------------
class ReplyCache:
    """Append-only JSONL store of validated structured replies.

    Keyed by task plus a hash of the system prompt, the user payload, and any
    image bytes, so the same case is only ever billed once - across reruns,
    across processes, and after a quota error ends a run early.
    """

    def __init__(self, path: Path | None = None, enabled: bool | None = None) -> None:
        if enabled is None:
            enabled = os.environ.get("LLM_CACHE", "1").strip().lower() not in {
                "0",
                "false",
                "off",
                "no",
            }
        self.enabled = bool(enabled)
        self.path = Path(path or CACHE_PATH)
        self._entries: dict[str, dict[str, Any]] = {}
        self._lock = threading.Lock()
        if self.enabled:
            self._load()

    def _load(self) -> None:
        try:
            with self.path.open(encoding="utf-8") as handle:
                for line in handle:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        entry = json.loads(line)
                    except json.JSONDecodeError:
                        continue  # a torn last line is ignored, never fatal
                    key = entry.get("key")
                    if isinstance(key, str) and isinstance(entry.get("reply"), dict):
                        self._entries[key] = entry["reply"]
        except OSError:
            return

    @staticmethod
    def make_key(task: str, system: str, user: str, image_bytes: bytes | None) -> str:
        digest = hashlib.sha256()
        digest.update(task.encode("utf-8"))
        digest.update(b"\x00")
        digest.update(system.encode("utf-8"))
        digest.update(b"\x00")
        digest.update(user.encode("utf-8"))
        if image_bytes is not None:
            digest.update(b"\x00")
            digest.update(hashlib.sha256(image_bytes).digest())
        return digest.hexdigest()

    def get(self, key: str) -> dict[str, Any] | None:
        with self._lock:
            return self._entries.get(key)

    def put(self, key: str, task: str, reply: dict[str, Any]) -> None:
        if not self.enabled:
            return
        with self._lock:
            if key in self._entries:
                return
            self._entries[key] = reply
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                marker = self.path.with_suffix(".tmp")
                with self.path.open("a", encoding="utf-8") as handle:
                    handle.write(json.dumps({"key": key, "task": task, "reply": reply}, ensure_ascii=False))
                    handle.write("\n")
                del marker
            except OSError:  # pragma: no cover - a read-only checkout still runs
                return

    def __len__(self) -> int:
        return len(self._entries)


def timeout_seconds() -> float:
    return _env_float("LLM_TIMEOUT", 60.0)


def max_attempts() -> int:
    return max(1, int(_env_float("LLM_RETRIES", 3)))


def retry_base() -> float:
    return max(0.1, _env_float("LLM_RETRY_BASE", 1.5))


def requests_per_minute(provider: str) -> float:
    """Client-side pacing so a free-tier key does not spend the run on 429s.

    ``LLM_RPM`` sets the ceiling explicitly; Gemini defaults to 12 requests per
    minute, just under the free-tier limit of 15.  ``LLM_RPM=0`` disables pacing.
    """

    raw = os.environ.get("LLM_RPM")
    if raw is not None:
        try:
            return max(0.0, float(raw))
        except ValueError:
            return 0.0
    return 12.0 if provider == "gemini" else 0.0


RETRY_DELAY_RE = re.compile(r"retry in (\d+(?:\.\d+)?)\s*s|retryDelay['\"]?\s*:\s*['\"]?(\d+(?:\.\d+)?)s")


def retry_delay(message: str) -> float | None:
    """Read the provider's suggested wait from a 429 body, when it states one."""

    match = RETRY_DELAY_RE.search(message or "")
    if match is None:
        return None
    value = match.group(1) or match.group(2)
    try:
        return min(70.0, float(value))
    except (TypeError, ValueError):
        return None


DAILY_QUOTA_RE = re.compile(r"per\s*day|perday|daily\s+limit|requests?\s+per\s+day", re.IGNORECASE)
MINUTE_QUOTA_RE = re.compile(r"per\s*minute|perminute|rpm", re.IGNORECASE)


def is_daily_quota(message: str) -> bool:
    """A per-day quota will not clear inside this run, however long we wait.

    Gemini's 429 body names the exhausted metric in prose: the per-minute limit
    says "per minute limit exceeded", the daily one says "per day".  Only the
    second is worth giving up on; the first clears in a few seconds.
    """

    text = message or ""
    if MINUTE_QUOTA_RE.search(text) and not re.search(r"per\s*day|perday", text, re.IGNORECASE):
        return False
    return bool(DAILY_QUOTA_RE.search(text))


def max_consecutive_failures() -> int:
    """Stop spending wall-clock time once the provider is clearly unavailable."""

    return max(1, int(_env_float("LLM_MAX_FAILURES", 25)))


class RateLimiter:
    """Spaces requests so concurrent workers cannot exceed a per-minute budget."""

    def __init__(self, per_minute: float) -> None:
        self.interval = 60.0 / per_minute if per_minute > 0 else 0.0
        self._next = 0.0
        self._lock = threading.Lock()

    def acquire(self) -> None:
        if self.interval <= 0:
            return
        with self._lock:
            now = time.monotonic()
            wait = max(0.0, self._next - now)
            self._next = max(now, self._next) + self.interval
        if wait > 0:
            time.sleep(wait)


def vision_enabled(provider: str) -> bool:
    """Whether this run may send creative images alongside the text record."""

    setting = os.environ.get("LLM_VISION", "auto").strip().lower()
    if setting in {"0", "false", "off", "no"}:
        return False
    return provider in {"gemini", "openai", "anthropic"}


def encode_image(path: str | Path) -> tuple[bytes | None, str]:
    """Downscale an image and return ``(jpeg_bytes, mime_type)``.

    Only stills are sent.  A video frame would need a decoder, and inventing a
    frame the client did not publish is worse than leaving it out, so video ads
    contribute their measured header facts and segment metrics instead.
    """

    try:
        from PIL import Image
    except Exception:  # pragma: no cover - Pillow is optional
        return None, "image/jpeg"
    candidate = Path(path)
    if not candidate.is_file():
        return None, "image/jpeg"
    try:
        with Image.open(candidate) as handle:
            image = handle.convert("RGB")
            image.thumbnail((MAX_IMAGE_EDGE, MAX_IMAGE_EDGE))
            buffer = io.BytesIO()
            image.save(buffer, format="JPEG", quality=80, optimize=True)
    except Exception:  # pragma: no cover - a corrupt upload is simply skipped
        return None, "image/jpeg"
    return buffer.getvalue(), "image/jpeg"


def encode_image_b64(path: str | Path) -> str | None:
    data, _ = encode_image(path)
    return None if data is None else base64.b64encode(data).decode("ascii")


FALLBACK_PROMPT = (
    "You are a media-planning analyst. Use only the record you receive: never invent an "
    "ad ID, scope ID, report ID, number, result, or claim. "
    'Reply with JSON {"rationale": string, "creative_reason": string|null} only.'
)


def system_prompt() -> str:
    """Load the versioned prompt, falling back to the inline copy."""

    try:
        text = PROMPT_PATH.read_text(encoding="utf-8").strip()
    except OSError:
        return FALLBACK_PROMPT
    return text or FALLBACK_PROMPT


# ----------------------------------------------------------------------
# Usage metering
# ----------------------------------------------------------------------
@dataclass
class Usage:
    """Everything the usage report needs about this run's model traffic."""

    calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    by_model: dict[str, dict[str, int]] = field(default_factory=dict)
    failures: int = 0
    skipped: int = 0
    image_attempts: int = 0
    image_calls: int = 0
    images_analyzed: int = 0
    attempts: int = 0
    fallbacks: int = 0
    cache_hits: int = 0
    quota_exhausted: int = 0
    cache_only_misses: int = 0
    tripped_at: int | None = None
    errors: dict[str, int] = field(default_factory=dict)
    tasks: dict[str, int] = field(default_factory=dict)
    assisted_cases: set[str] = field(default_factory=set)
    models_used: set[str] = field(default_factory=set)

    # ------------------------------------------------------------------
    def record(
        self,
        model: str,
        input_tokens: int,
        output_tokens: int,
        task: str | None = None,
        case_id: str | None = None,
        image: bool = False,
        fallback_model: str | None = None,
    ) -> None:
        self.calls += 1
        self.input_tokens += int(input_tokens or 0)
        self.output_tokens += int(output_tokens or 0)
        bucket = self.by_model.setdefault(
            model,
            {
                "calls": 0,
                "input_tokens": 0,
                "output_tokens": 0,
                "image_calls": 0,
                "images_analyzed": 0,
            },
        )
        bucket["calls"] += 1
        bucket["input_tokens"] += int(input_tokens or 0)
        bucket["output_tokens"] += int(output_tokens or 0)
        self.models_used.add(model)
        if task:
            self.tasks[task] = self.tasks.get(task, 0) + 1
        if case_id:
            self.assisted_cases.add(case_id)
        if image:
            self.image_calls += 1
            self.images_analyzed += 1
            bucket["image_calls"] += 1
            bucket["images_analyzed"] += 1
        if fallback_model is not None:
            self.fallbacks += 1

    def attempt(self, image: bool = False) -> None:
        """Count one HTTP attempt, including an attached image if present."""

        self.attempts += 1
        if image:
            self.image_attempts += 1

    @property
    def retries(self) -> int:
        """Attempts beyond the first for each request (successful or not).

        Derived rather than counted inline: a request makes N attempts, of which
        one either succeeds or ends as one failure, so ``N - calls - failures``
        is exactly the number of times a request had to be repeated - including
        the case where the first attempt failed and the second succeeded.
        """

        return max(0, self.attempts - self.calls - self.failures)

    def error(self, signature: str) -> None:
        """Record the signature of a failed attempt (the attempt is counted by ``attempt``)."""

        self.errors[signature] = self.errors.get(signature, 0) + 1

    def record_cache_hit(
        self, task: str | None = None, case_id: str | None = None, image: bool = False
    ) -> None:
        """A reply that came from the on-disk cache: no tokens, no call."""

        self.cache_hits += 1
        if task:
            self.tasks[task] = self.tasks.get(task, 0) + 1
        if case_id:
            self.assisted_cases.add(case_id)

    def price(self, model: str) -> tuple[float, float] | None:
        """List price per million tokens, or ``None`` when it is not published."""

        if model in PRICING:
            return PRICING[model]
        override = (
            _env_float("GEMINI_PRICE_INPUT", -1.0),
            _env_float("GEMINI_PRICE_OUTPUT", -1.0),
        )
        if override[0] >= 0 and override[1] >= 0:
            return override
        return None

    def cost(self) -> float | None:
        total = 0.0
        known = False
        for model, bucket in self.by_model.items():
            price = self.price(model)
            if price is None:
                continue
            known = True
            total += bucket["input_tokens"] / 1_000_000 * price[0]
            total += bucket["output_tokens"] / 1_000_000 * price[1]
        return round(total, 6) if known else None

    def unpriced_models(self) -> list[str]:
        return sorted(model for model in self.by_model if self.price(model) is None)


# ----------------------------------------------------------------------
# Backends
# ----------------------------------------------------------------------
@dataclass
class Backend:
    """One provider + model pair that can answer a request."""

    provider: str
    model: str
    api_key: str
    base_url: str | None = None

    def label(self) -> str:
        return f"{self.provider}/{self.model}"


class LLMError(Exception):
    """A provider call failed in a way the caller may retry or fall back from."""

    def __init__(self, message: str, status: int | None = None, retryable: bool = True) -> None:
        super().__init__(message)
        self.status = status
        self.retryable = retryable


class ModelUnavailable(LLMError):
    """The configured model does not exist or cannot generate content."""

    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message, status=status, retryable=False)


def _is_retryable_status(status: int | None) -> bool:
    return status is None or status in RETRYABLE_STATUS or (status is not None and status >= 500)


def _safe_error_text(error: BaseException, api_key: str | None = None) -> str:
    """Keep provider diagnostics useful without allowing credentials into logs."""

    message = str(error)
    if api_key:
        message = message.replace(api_key, "[REDACTED]")
    message = re.sub(r"(?i)\bBearer\s+\S+", "Bearer [REDACTED]", message)
    message = re.sub(
        r"(?i)(x-goog-api-key|api[_-]?key)(\s*[:=]\s*)\S+",
        r"\1\2[REDACTED]",
        message,
    )
    return message[:300]


class LLMClient:
    """Ordered multi-backend chat client with metering, retries, and fallback."""

    def __init__(
        self,
        provider: str,
        model: str,
        api_key: str,
        base_url: str | None = None,
        fallbacks: list[Backend] | None = None,
    ) -> None:
        self.provider = provider
        self.model = model
        self.api_key = api_key
        self.base_url = base_url
        self.backends: list[Backend] = [Backend(provider, model, api_key, base_url)]
        for backend in fallbacks or []:
            self.backends.append(backend)
        self.usage = Usage()
        self._gemini_client: Any | None = None
        self._cache: dict[str, dict[str, Any]] = {}
        self._client_lock = threading.Lock()
        self.limiter = RateLimiter(requests_per_minute(provider))
        self.last_error: str | None = None
        self.model_verified = False
        self.model_report: dict[str, Any] = {}
        self.cache = ReplyCache()
        self._fail_streak = 0
        self.tripped_reason: str | None = None
        # Replay mode: serve only replies already paid for and recorded on disk.
        self.cache_only = os.environ.get("LLM_CACHE_ONLY", "").strip().lower() in {"1", "true", "yes", "on"}

    # ------------------------------------------------------------------
    @property
    def available(self) -> bool:
        return bool(self.api_key)

    @property
    def active(self) -> str:
        return f"{self.provider}/{self.model}"

    # ------------------------------------------------------------------
    def check_models(self) -> dict[str, Any]:
        """Ask the provider which of the configured models actually exist.

        A name in an environment variable is a wish, not a fact: an alias can be
        listed by ``ListModels`` for one API version and return 404 for
        ``generateContent`` on another (``gemini-flash-latest`` did exactly
        that).  Every Gemini backend is therefore resolved against the live
        catalogue before any scoring call is spent on it.  Models that fail are
        removed from the chain; the first remaining backend becomes primary.

        Returns a report that is safe to print: model names, never credentials.
        """

        report: dict[str, Any] = {
            "checked": [],
            "valid": [],
            "invalid": {},
            "primary": None,
            "model_api": None,
        }
        if not self.available:
            return report

        survivors: list[Backend] = []
        for backend in self.backends:
            if backend.provider != "gemini":
                survivors.append(backend)
                report["checked"].append(backend.label())
                report["valid"].append(backend.label())
                continue
            report["checked"].append(backend.label())
            try:
                from google import genai
                from google.genai import types
            except Exception as exc:  # pragma: no cover - install problem
                dependency = missing_dependency_error()
                report["invalid"][backend.label()] = {
                    "status": None,
                    "reason": dependency or f"google-genai import failed ({type(exc).__name__})",
                }
                continue
            try:
                with self._client_lock:
                    if self._gemini_client is None:
                        self._gemini_client = genai.Client(
                            api_key=backend.api_key,
                            http_options=types.HttpOptions(
                                timeout=int(timeout_seconds() * 1000),
                                retry_options=types.HttpRetryOptions(attempts=1),
                            ),
                        )
                info = self._gemini_client.models.get(model=backend.model)
            except Exception as exc:
                status = getattr(exc, "status_code", None) or getattr(exc, "code", None)
                report["invalid"][backend.label()] = {
                    "status": status,
                    "reason": _safe_error_text(exc, backend.api_key),
                }
                continue
            actions = list(getattr(info, "supported_actions", None) or [])
            if actions and "generateContent" not in actions:
                report["invalid"][backend.label()] = {
                    "status": None,
                    "reason": f"model advertises only {', '.join(actions)}",
                }
                continue
            report["valid"].append(backend.label())
            survivors.append(backend)

        self.backends = survivors
        if survivors:
            primary = survivors[0]
            self.provider, self.model, self.api_key = primary.provider, primary.model, primary.api_key
            report["primary"] = primary.label()
            self.model_verified = primary.provider == "gemini"
        else:
            self.model_verified = False
        return report

    # ------------------------------------------------------------------
    @classmethod
    def from_env(cls, mode: str = "auto") -> "LLMClient | None":
        if mode == "off":
            return None

        load_dotenv()
        keys: dict[str, str] = {}
        for provider, names in KEY_ENV.items():
            for name in names:
                value = os.environ.get(name)
                if value:
                    keys[provider] = value
                    break
        if not keys:
            return None

        preferred = os.environ.get("LLM_PROVIDER", "").strip().lower()
        order = ["gemini", "openai", "anthropic"]
        if preferred in order:
            order.remove(preferred)
            order.insert(0, preferred)

        backends: list[Backend] = []
        for provider in order:
            if provider not in keys:
                continue
            model = os.environ.get("LLM_MODEL", "") or DEFAULT_MODELS[provider]
            if provider == "gemini":
                model = os.environ.get("GEMINI_MODEL", "") or DEFAULT_MODELS["gemini"]
            base_url = os.environ.get("OPENAI_BASE_URL") if provider == "openai" else None
            backends.append(Backend(provider, model, keys[provider], base_url))
            if provider == "gemini":
                extra = os.environ.get("GEMINI_FALLBACK_MODELS")
                for name in (extra.split(",") if extra else GEMINI_DEFAULT_FALLBACKS):
                    name = name.strip()
                    if name and name != model:
                        backends.append(Backend("gemini", name, keys["gemini"]))

        primary = backends[0]
        return cls(primary.provider, primary.model, primary.api_key, primary.base_url, backends[1:])

    # ------------------------------------------------------------------
    # Dispatch with retries and fallback
    # ------------------------------------------------------------------
    def _call(
        self,
        task: str,
        system: str,
        user: str,
        image_path: str | Path | None,
        max_tokens: int,
        case_id: str | None,
        cache_key: str | None,
    ) -> dict[str, Any] | None:
        # A cache-only replay serves recorded replies even when the provider is
        # unreachable or out of quota: nothing is being requested.
        if not self.cache_only:
            if not self.available:
                self.usage.skipped += 1
                return None
            if self.tripped_reason is not None:
                self.usage.skipped += 1
                return None
        if cache_key and cache_key in self._cache:
            return self._cache[cache_key]

        image_bytes: bytes | None = None
        if image_path is not None:
            image_bytes, _ = encode_image(image_path)

        # A reply already paid for is never paid for twice.
        disk_key = ReplyCache.make_key(task, system, user, image_bytes)
        cached = self.cache.get(disk_key)
        if cached is not None:
            self.usage.record_cache_hit(task, case_id, image=image_bytes is not None)
            if cache_key:
                self._cache[cache_key] = cached
            return cached

        if self.cache_only:
            # The cache had no reply for this payload, so the deterministic text
            # stands.  No request is made and no call is claimed.
            self.usage.cache_only_misses += 1
            self.usage.skipped += 1
            return None

        if not self.backends:
            self.usage.failures += 1
            self.last_error = (
                "no usable model backend: every configured model failed verification"
            )
            return None

        errors: list[str] = []
        for backend in self.backends:
            image_for_backend = (
                image_bytes if image_bytes is not None and vision_enabled(backend.provider) else None
            )
            for attempt in range(max_attempts()):
                try:
                    self.limiter.acquire()
                    self.usage.attempt(image=image_for_backend is not None)
                    text, in_tokens, out_tokens = self._invoke(
                        backend, system, user, image_for_backend, max_tokens
                    )
                except LLMError as exc:
                    signature = f"{backend.label()}:{exc.status or 'error'}"
                    self.usage.error(signature)
                    errors.append(
                        f"{backend.label()}: {_safe_error_text(exc, backend.api_key)}"
                    )
                    # An exhausted daily quota will not recover in this run:
                    # move to the next model instead of sleeping on it.
                    if is_daily_quota(str(exc)):
                        self.usage.quota_exhausted += 1
                        break
                    if not exc.retryable or attempt + 1 >= max_attempts():
                        break
                    delay = retry_delay(str(exc))
                    if delay is None:
                        delay = min(20.0, retry_base() * (2**attempt)) * (
                            0.75 + random.random() / 2
                        )
                    time.sleep(delay)
                    continue
                except Exception as exc:  # pragma: no cover - defensive
                    signature = f"{backend.label()}:{type(exc).__name__}"
                    self.usage.error(signature)
                    errors.append(
                        f"{backend.label()}: {type(exc).__name__}: "
                        f"{_safe_error_text(exc, backend.api_key)}"
                    )
                    if attempt + 1 >= max_attempts():
                        break
                    time.sleep(min(20.0, retry_base() * (2**attempt)) * (0.75 + random.random() / 2))
                    continue

                parsed = _parse_json(text)
                if parsed is None:
                    self.usage.error(f"{backend.label()}:invalid_json")
                    errors.append(f"{backend.label()}: reply was not a JSON object")
                    if attempt + 1 >= max_attempts():
                        break
                    continue

                self.usage.record(
                    backend.model,
                    in_tokens,
                    out_tokens,
                    task=task,
                    case_id=case_id,
                    image=image_for_backend is not None,
                    fallback_model=backend.label() if backend is not self.backends[0] else None,
                )
                self._fail_streak = 0
                self.cache.put(disk_key, task, parsed)
                if cache_key:
                    self._cache[cache_key] = parsed
                return parsed

        self.usage.failures += 1
        self._fail_streak += 1
        if errors:
            self.last_error = errors[-1]
        if self._fail_streak >= max_consecutive_failures() and self.tripped_reason is None:
            self.tripped_reason = (
                f"{self._fail_streak} consecutive requests failed; "
                f"last error: {(self.last_error or '')[:200]}"
            )
            self.usage.tripped_at = self.usage.failures
        return None

    # ------------------------------------------------------------------
    def _invoke(
        self,
        backend: Backend,
        system: str,
        user: str,
        image_bytes: bytes | None,
        max_tokens: int,
    ) -> tuple[str, int, int]:
        """One provider attempt.  Returns ``(text, input_tokens, output_tokens)``."""

        if backend.provider == "gemini":
            return self._invoke_gemini(backend, system, user, image_bytes, max_tokens)
        if backend.provider == "openai":
            return self._invoke_openai(backend, system, user, image_bytes, max_tokens)
        return self._invoke_anthropic(backend, system, user, image_bytes, max_tokens)

    # -- Gemini ---------------------------------------------------------
    def _gemini(self, backend: Backend) -> Any:  # pragma: no cover - needs network
        from google import genai
        from google.genai import types

        with self._client_lock:
            if self._gemini_client is None:
                self._gemini_client = genai.Client(
                    api_key=backend.api_key,
                    http_options=types.HttpOptions(
                        timeout=int(timeout_seconds() * 1000),
                        # Retries are handled here so the report can count them.
                        retry_options=types.HttpRetryOptions(attempts=1),
                    ),
                )
            return self._gemini_client

    def _invoke_gemini(
        self, backend: Backend, system: str, user: str, image_bytes: bytes | None, max_tokens: int
    ) -> tuple[str, int, int]:  # pragma: no cover - needs network
        try:
            from google.genai import errors as genai_errors
            from google.genai import types
        except Exception as exc:
            raise LLMError(f"google-genai is not installed: {exc}", retryable=False) from exc

        client = self._gemini(backend)
        parts: list[Any] = []
        if image_bytes is not None:
            parts.append(types.Part.from_bytes(data=image_bytes, mime_type="image/jpeg"))
        parts.append(types.Part.from_text(text=user))
        try:
            response = client.models.generate_content(
                model=backend.model,
                contents=parts,
                config=types.GenerateContentConfig(
                    system_instruction=system,
                    temperature=0.2,
                    max_output_tokens=max_tokens,
                    response_mime_type="application/json",
                ),
            )
        except genai_errors.APIError as exc:
            status = getattr(exc, "status_code", None) or getattr(exc, "code", None)
            raise LLMError(str(exc)[:300], status=status, retryable=_is_retryable_status(status)) from exc
        except Exception as exc:
            raise LLMError(f"{type(exc).__name__}: {exc}", retryable=True) from exc

        text = getattr(response, "text", None) or ""
        meta = getattr(response, "usage_metadata", None)
        in_tokens = int(getattr(meta, "prompt_token_count", 0) or 0)
        out_tokens = int(getattr(meta, "candidates_token_count", 0) or 0)
        # A reply cut off by the token ceiling is not usable JSON: retry it.
        candidates = getattr(response, "candidates", None) or []
        finish = str(getattr(candidates[0], "finish_reason", "") or "") if candidates else ""
        if finish and "STOP" not in finish.upper() and "MAX_TOKENS" in finish.upper():
            raise LLMError(f"reply truncated ({finish})", status=None, retryable=True)
        return text, in_tokens, out_tokens

    # -- OpenAI-compatible ---------------------------------------------
    def _post(self, url: str, payload: dict[str, Any], headers: dict[str, str]) -> dict[str, Any]:
        data = json.dumps(payload).encode("utf-8")
        request = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=timeout_seconds()) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            body = ""
            try:
                body = exc.read().decode("utf-8", "replace")[:300]
            except Exception:
                pass
            raise LLMError(
                f"HTTP {exc.code}: {body}",
                status=exc.code,
                retryable=_is_retryable_status(exc.code),
            ) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise LLMError(f"{type(exc).__name__}: {exc}", status=None, retryable=True) from exc

    def _invoke_openai(
        self, backend: Backend, system: str, user: str, image_bytes: bytes | None, max_tokens: int
    ) -> tuple[str, int, int]:
        content: Any = user
        if image_bytes is not None:
            encoded = base64.b64encode(image_bytes).decode("ascii")
            content = [
                {"type": "text", "text": user},
                {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{encoded}"}},
            ]
        body = self._post(
            f"{backend.base_url or 'https://api.openai.com/v1'}/chat/completions",
            {
                "model": backend.model,
                "messages": [
                    {"role": "system", "content": system},
                    {"role": "user", "content": content},
                ],
                "temperature": 0.2,
                "response_format": {"type": "json_object"},
                "max_tokens": max_tokens,
            },
            {"Authorization": f"Bearer {backend.api_key}", "Content-Type": "application/json"},
        )
        text = body["choices"][0]["message"]["content"]
        usage = body.get("usage") or {}
        return text, int(usage.get("prompt_tokens", 0)), int(usage.get("completion_tokens", 0))

    # -- Anthropic ------------------------------------------------------
    def _invoke_anthropic(
        self, backend: Backend, system: str, user: str, image_bytes: bytes | None, max_tokens: int
    ) -> tuple[str, int, int]:
        blocks: Any = user
        if image_bytes is not None:
            blocks = [
                {
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": "image/jpeg",
                        "data": base64.b64encode(image_bytes).decode("ascii"),
                    },
                },
                {"type": "text", "text": user},
            ]
        body = self._post(
            "https://api.anthropic.com/v1/messages",
            {
                "model": backend.model,
                "system": system,
                "max_tokens": max_tokens,
                "messages": [{"role": "user", "content": blocks}],
            },
            {
                "x-api-key": backend.api_key,
                "anthropic-version": "2023-06-01",
                "Content-Type": "application/json",
            },
        )
        text = "".join(block.get("text", "") for block in body.get("content", []))
        usage = body.get("usage") or {}
        return text, int(usage.get("input_tokens", 0)), int(usage.get("output_tokens", 0))

    # ------------------------------------------------------------------
    # Public helpers
    # ------------------------------------------------------------------
    def complete_json(
        self,
        task: str,
        system: str,
        user: str,
        image_path: str | Path | None = None,
        max_tokens: int = 700,
        case_id: str | None = None,
        cache_key: str | None = None,
    ) -> dict[str, Any] | None:
        """Ask for a JSON object.  Returns ``None`` when every backend failed."""

        return self._call(task, system, user, image_path, max_tokens, case_id, cache_key)

    def complete(
        self,
        record: dict[str, Any],
        image_path: str | Path | None = None,
        case_id: str | None = None,
    ) -> dict[str, Any] | None:
        """Narrative rewrite kept for compatibility with earlier runs."""

        user = json.dumps(record, ensure_ascii=False, separators=(",", ":"))
        parsed = self.complete_json(
            "narrative",
            system_prompt(),
            user,
            image_path=image_path,
            max_tokens=400,
            case_id=case_id,
        )
        if parsed is None:
            return None
        rationale = parsed.get("rationale")
        reason = parsed.get("creative_reason")
        if not isinstance(rationale, str) or not rationale.strip():
            self.usage.failures += 1
            return None
        if reason is not None and not isinstance(reason, str):
            self.usage.failures += 1
            return None
        return {"rationale": rationale.strip(), "creative_reason": reason}


def _parse_json(text: str) -> dict[str, Any] | None:
    """Parse a JSON object, tolerating a fenced block around it."""

    text = (text or "").strip()
    if not text:
        return None
    if text.startswith("```"):
        text = text.strip("`")
        if text.lower().startswith("json"):
            text = text[4:]
        text = text.strip()
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start < 0 or end <= start:
            return None
        try:
            value = json.loads(text[start : end + 1])
        except json.JSONDecodeError:
            return None
    return value if isinstance(value, dict) else None


# ----------------------------------------------------------------------
# Usage report
# ----------------------------------------------------------------------
def _fmt_money(value: float | None) -> str:
    return "n/a" if value is None else f"${value:,.4f}"


def usage_report(
    client: "LLMClient | None",
    requests: int,
    stats: dict[str, Any] | None = None,
) -> str:
    """Render ``evaluation/usage_report.md`` from the recorded run statistics.

    ``stats`` (``evaluation/run_stats.json``) is authoritative: it is written by
    the run that produced the submitted CSV, so the report describes that run
    even when it is regenerated later.
    """

    stats = dict(stats or {})
    provider = stats.get("provider") or (client.provider if client is not None else None)
    model = stats.get("model") or (client.model if client is not None else None)
    calls = int(stats.get("calls") or 0)
    failures = int(stats.get("failed_calls") or 0)
    input_tokens = int(stats.get("input_tokens") or 0)
    output_tokens = int(stats.get("output_tokens") or 0)
    retries = int(stats.get("retries") or 0)
    fallbacks = int(stats.get("fallbacks") or 0)
    vision_requests = int(stats.get("vision_requests") or 0)
    images_analyzed = int(stats.get("images_analyzed") or 0)
    ai_cases = int(stats.get("ai_cases") or 0)
    errors: dict[str, int] = dict(stats.get("api_errors") or {})
    models: dict[str, Any] = dict(stats.get("by_model") or {})
    cost = stats.get("estimated_cost_usd")
    total_tokens = input_tokens + output_tokens
    creative_measured = stats.get("creative_assets_measured", "n/a")

    lines = [
        "# Token usage and cost",
        "",
        "Reported for the exact run that generated the submitted `output.csv` "
        f"(`{stats.get('output', 'output.csv')}`).",
        "",
        "## Run",
        "",
        f"- Cases scored: {requests}",
        f"- Funded cases: {stats.get('funded_cases', 'n/a')}",
        "- Committed media: "
        + (
            f"${stats['allocated_usd']:,.2f} of ${stats['budget_usd']:,.2f}"
            if "allocated_usd" in stats and "budget_usd" in stats
            else "n/a"
        ),
        "- Wall-clock: "
        + (f"{stats['elapsed_seconds']:.2f}s" if "elapsed_seconds" in stats else "n/a"),
        f"- Python: {stats.get('python', 'n/a')}",
        "- SQLite queries: "
        + (
            f"{stats['queries']:,} ({stats['queries_per_case']:.2f} per case)"
            if "queries" in stats
            else "n/a"
        ),
        f"- Output: `{stats.get('output', 'output.csv')}`",
        f"- Trace: `{stats.get('trace', 'evaluation/traces/agent_traces.jsonl')}`",
        "",
        "## Active provider and model",
        "",
        f"- Active provider: **{provider or 'none'}**",
        f"- Model: **{model or 'n/a'}**",
        f"- Credential source: {stats.get('key_source') or 'none'} (value never printed)",
        f"- Model verified against the provider catalogue: "
        + ("yes" if stats.get("model_verified") else "no"),
        f"- Provider order tried per request: {stats.get('provider_chain') or (provider or 'none')}",
        f"- Model calls (successful JSON replies): {calls}",
        f"- Failed calls (all attempts and fallbacks exhausted): {failures}",
        f"- HTTP attempts made: {int(stats.get('attempts') or 0)} "
        f"(retries: {retries})",
        f"- Cross-provider / fallback-model recoveries: {fallbacks}",
        f"- Replies served from the on-disk cache (not billed this run): "
        f"{int(stats.get('cache_hits') or 0)}",
        *(
            [
                "- Those cached replies were produced by earlier runs of this same code "
                "during collection (the configured chain was "
                f"{stats.get('provider_chain') or model or 'the active model'}). They are "
                "reused verbatim; per-reply attribution to one specific call is not "
                "claimed, and the token figures below cover only the calls this run made."
            ]
            if int(stats.get("cache_hits") or 0) and calls
            else []
        ),
        f"- API errors by signature: "
        + (", ".join(f"`{k}` x{v}" for k, v in sorted(errors.items())) if errors else "none"),
        "",
    ]

    cache_hits = int(stats.get("cache_hits") or 0)
    if not calls and not cache_hits:
        lines += [
            "No model was configured for this run, so `--llm auto` resolved to the "
            "deterministic path. Nothing in this report is a model claim.",
            "",
        ]
    elif not calls:
        lines += [
            f"This run made **no new requests**. It is a cache-only replay: the {cache_hits} "
            "recorded replies listed above were paid for by earlier runs of this same code "
            "and reused here without a call. Cases with no recorded reply keep the "
            "deterministic text, so the AI-assisted counts below reflect what was actually "
            "reused.",
            "",
            "### How the reused replies were produced",
            "",
            f"Each reused reply is one recorded generation request to **{model or provider or 'the configured model'}**, "
            "made by an earlier run whose per-request token counts were not written into the "
            "cache entry. A token or cost total for those requests therefore cannot be "
            "reconstructed from this record, and none is claimed here. What *is* recorded, "
            "and what the per-case traces prove, is which cases carry model output and which "
            "of them were additionally grounded in an analysed image. The generating runs "
            "were metered live while they ran; their limits are described under the "
            "limitations section of `README.md`.",
            "",
        ]

    lines += [
        "## Token usage",
        "",
        "| Provider | Model | Calls | Input tokens | Output tokens | Image calls | Est. cost (USD) |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    if models:
        for name, bucket in sorted(models.items()):
            price = None
            if client is not None and hasattr(client, "usage"):
                price = client.usage.price(name)
            if price is None:
                price = PRICING.get(name)
            if price is None:
                cost_text = "n/a (no list price configured)"
            else:
                cost_text = "$%.4f" % (
                    bucket.get("input_tokens", 0) / 1_000_000 * price[0]
                    + bucket.get("output_tokens", 0) / 1_000_000 * price[1]
                )
            lines.append(
                f"| {provider} | {name} | {bucket.get('calls', 0)} | "
                f"{bucket.get('input_tokens', 0)} | {bucket.get('output_tokens', 0)} | "
                f"{bucket.get('images_analyzed', bucket.get('image_calls', 0))} | {cost_text} |"
            )
    elif cache_hits:
        lines.append(
            f"| {provider or 'none'} | {model or 'recorded reply'} | 0 (cache-only replay) | "
            f"0 | 0 | 0 | reused: {cache_hits} replies, no billing this run |"
        )
    else:
        lines.append("| none | deterministic policy + templates | 0 | 0 | 0 | 0 | 0.00 |")

    lines += [
        "",
        f"- Total tokens: {total_tokens} ({input_tokens} input / {output_tokens} output)",
        f"- Average tokens per request: {total_tokens / requests:.1f} over {requests} requests",
        f"- Estimated total cost: {_fmt_money(cost)}",
        "- Estimated cost per request: "
        + ("n/a" if cost is None else f"${cost / requests:.6f}"),
        "",
        "## AI coverage",
        "",
        f"- AI-assisted requests: {ai_cases} of {requests} "
        f"({100.0 * ai_cases / requests:.1f}%)",
        f"- Requests that fell back to deterministic text: {requests - ai_cases}",
        f"- Requests where the model reply was rejected by validation: "
        f"{int(stats.get('ai_rejected') or 0)}",
        f"- Requests skipped because the provider became unavailable: "
        f"{int(stats.get('ai_skipped') or 0)}",
        *(
            [
                "- Cache-only replay misses (no recorded reply existed, so the "
                f"deterministic text was kept): {int(stats.get('cache_only_misses') or 0)}"
            ]
            if stats.get("cache_only")
            else []
        ),
        f"- Quota-exhausted model switches: {int(stats.get('quota_exhausted_switches') or 0)}",
        "- Provider circuit breaker: "
        + (str(stats.get("provider_tripped")) if stats.get("provider_tripped") else "not tripped"),
        f"- Vision requests that carried an image: {vision_requests}",
        f"- Images successfully analysed by the vision model: {images_analyzed}",
        f"- Structured brief readings accepted: {int(stats.get('brief_readings') or 0)}",
        f"- Vision-grounded creative edits applied: {int(stats.get('creative_changes_applied') or 0)}",
        f"- Creative files measured locally (pixels/container metadata, **not** a model call): "
        f"{creative_measured}",
        "- Tasks attempted: "
        + (
            ", ".join(f"{k}={v}" for k, v in sorted(dict(stats.get('tasks') or {}).items()))
            if stats.get("tasks")
            else "none"
        ),
        "",
        "## What the model does, and what stays deterministic",
        "",
        "The model is used for interpretation, not arithmetic. One combined request per "
        "case carries the brief, the computed plan, and any vision observations:",
        "",
        "1. **Brief and objective reading** - the campaign brief, the request question, the "
        "objective, and the secondary metric are sent to the model, which returns a "
        "structured reading (goal, qualifying outcome, guardrails). `ai.py` rejects any "
        "reading whose numbers or IDs are not already in the record, and the deterministic "
        "parser remains the authority on caps, floors, and limits.",
        "2. **Creative vision** - the shipped still behind the recommended ad is sent to the "
        "vision model, which reports visible messaging, subjects, setting, and audience "
        "cues. Stills are cached by file content, so each image is billed once per run. An "
        "image is only described as analysed when the call returned; the row records "
        "`image_analyzed: true` only in that case.",
        "3. **Evidence explanation** - the model writes `rationale` from the computed "
        "metrics and the recorded rejection reasons. Every number in its text must already "
        "exist in that case's record, and a sentence about a refused placement must reuse "
        "that placement's recorded reason, or the deterministic narrative is kept.",
        "4. **Creative improvement** - the model proposes an edit grounded in the observed "
        "creative detail plus measured performance; the proposal is discarded unless it "
        "passes the same number, ID, and image-grounding checks.",
        "",
        "Allocations, `unallocated_budget_usd`, decision metrics, comparisons, and evidence "
        "references are produced only by the deterministic policy and are never taken from "
        "model output. `evaluation/main.py` re-plans every case without a model and asserts "
        "those columns are identical, so this file cannot hide an AI-introduced number.",
        "",
        "## Reproduce this report",
        "",
        "```bash",
        "# deterministic baseline (no credentials needed)",
        "python3 code/main.py --llm off",
        "",
        "# Gemini run",
        "export GEMINI_API_KEY=...        # never commit this",
        "export GEMINI_MODEL=gemini-3.5-flash-lite",
        "python3 code/main.py",
        "python3 code/evaluation/main.py",
        "```",
    ]
    return "\n".join(lines) + "\n"

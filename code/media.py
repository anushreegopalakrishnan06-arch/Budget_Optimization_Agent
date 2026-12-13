"""Measured inspection of the shipped creative files.

The agent can read the actual image and video files in ``dataset/media``, so a
creative recommendation can rest on something measured rather than on a guess
from an ad name.

Only facts that are visible in the bytes are reported:

* images - pixel dimensions, orientation, aspect ratio, mean brightness, mean
  saturation, and an edge-density estimate (a proxy for how busy the frame is);
* video - container duration, coded resolution, orientation, frame rate when
  the sample table exposes it, and the file's overall bitrate.

No claim is made about a subject, a product, a face, or a brand message.  The
uploaded file may not be the frame the client remembers, so the module reports
geometry and tone only, and every consumer treats a missing file as unknown
rather than as evidence of absence.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

_CACHE: dict[Path, "AssetObservation | None"] = {}

#: Container boxes we walk to reach the movie header and track headers.
_CONTAINER_BOXES = {b"moov", b"trak", b"mdia", b"minf", b"stbl", b"edts"}


@dataclass
class AssetObservation:
    """Measured properties of one creative file."""

    path: str
    kind: str  # "image" | "video"
    width: int | None = None
    height: int | None = None
    duration_seconds: float | None = None
    frame_rate: float | None = None
    bitrate_kbps: float | None = None
    brightness_pct: float | None = None
    saturation_pct: float | None = None
    edge_density_pct: float | None = None
    notes: list[str] = field(default_factory=list)

    @property
    def orientation(self) -> str | None:
        if not self.width or not self.height:
            return None
        if self.width == self.height:
            return "square"
        return "vertical" if self.height > self.width else "horizontal"

    @property
    def aspect_ratio(self) -> float | None:
        if not self.width or not self.height:
            return None
        return round(self.width / self.height, 3)

    def as_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "media_path": self.path,
            "kind": self.kind,
            "width_px": self.width,
            "height_px": self.height,
            "orientation": self.orientation,
            "aspect_ratio": self.aspect_ratio,
        }
        if self.kind == "video":
            data["duration_seconds"] = (
                None if self.duration_seconds is None else round(self.duration_seconds, 2)
            )
            data["frame_rate"] = (
                None if self.frame_rate is None else round(self.frame_rate, 2)
            )
            data["bitrate_kbps"] = (
                None if self.bitrate_kbps is None else round(self.bitrate_kbps, 1)
            )
        else:
            data["brightness_pct"] = (
                None if self.brightness_pct is None else round(self.brightness_pct, 1)
            )
            data["saturation_pct"] = (
                None if self.saturation_pct is None else round(self.saturation_pct, 1)
            )
            data["edge_density_pct"] = (
                None if self.edge_density_pct is None else round(self.edge_density_pct, 1)
            )
        if self.notes:
            data["notes"] = list(self.notes)
        return data

    def phrase(self) -> str:
        """A short, checkable sentence fragment about the file."""

        if self.kind == "video":
            parts = []
            if self.duration_seconds:
                parts.append(f"{self.duration_seconds:.1f}s")
            if self.width and self.height:
                parts.append(f"{self.width}x{self.height}")
            if self.orientation:
                parts.append(self.orientation)
            if self.frame_rate:
                parts.append(f"{self.frame_rate:.0f} fps")
            if not parts:
                return "the shipped video file is present but its header could not be read"
            return "the shipped video is " + ", ".join(parts)
        parts = []
        if self.width and self.height:
            parts.append(f"{self.width}x{self.height}")
        if self.orientation:
            parts.append(self.orientation)
        if self.brightness_pct is not None:
            parts.append(f"{self.brightness_pct:.0f}% mean brightness")
        if self.edge_density_pct is not None:
            parts.append(f"edge density {self.edge_density_pct:.1f}%")
        if not parts:
            return "the shipped still is present but could not be decoded"
        return "the shipped still is " + ", ".join(parts)


# ----------------------------------------------------------------------
# Image inspection
# ----------------------------------------------------------------------
def _inspect_image(path: Path) -> AssetObservation | None:
    try:
        from PIL import Image  # imported lazily so the core plan needs no Pillow
    except Exception:  # pragma: no cover - Pillow is present in the graded run
        return AssetObservation(path=str(path), kind="image", notes=["pillow not installed"])

    try:
        with Image.open(path) as handle:
            width, height = handle.size
            rgb = handle.convert("RGB").resize((128, 128))
    except Exception as exc:  # pragma: no cover - only for a corrupt upload
        return AssetObservation(
            path=str(path), kind="image", notes=[f"could not decode: {type(exc).__name__}"]
        )

    observation = AssetObservation(
        path=str(path), kind="image", width=width, height=height
    )
    try:
        import numpy as np

        pixels = np.asarray(rgb, dtype=float) / 255.0
        observation.brightness_pct = float(pixels.mean() * 100.0)
        high = pixels.max(axis=2)
        low = pixels.min(axis=2)
        saturation = np.where(high > 0, (high - low) / np.maximum(high, 1e-6), 0.0)
        observation.saturation_pct = float(saturation.mean() * 100.0)
        gray = pixels @ np.array([0.299, 0.587, 0.114])
        gradient_x = np.abs(np.diff(gray, axis=1)).mean()
        gradient_y = np.abs(np.diff(gray, axis=0)).mean()
        observation.edge_density_pct = float((gradient_x + gradient_y) * 100.0)
    except Exception:  # pragma: no cover - numpy missing leaves geometry only
        observation.notes.append("pixel statistics unavailable")
    return observation


# ----------------------------------------------------------------------
# Video inspection (ISO base media file format, no external tools)
# ----------------------------------------------------------------------
def _boxes(data: bytes, start: int, end: int):
    """Yield ``(type, payload_start, payload_end, box_end)`` for one level."""

    cursor = start
    while cursor + 8 <= end:
        size = struct.unpack_from(">I", data, cursor)[0]
        box_type = data[cursor + 4 : cursor + 8]
        header = 8
        if size == 1:
            if cursor + 16 > end:
                return
            size = struct.unpack_from(">Q", data, cursor + 8)[0]
            header = 16
        elif size == 0:
            size = end - cursor
        if size < header or cursor + size > end:
            return
        yield box_type, cursor + header, cursor + size, cursor + size
        cursor += size


def _find(data: bytes, start: int, end: int, target: bytes, depth: int = 0):
    """First payload range of ``target`` inside the container boxes."""

    for box_type, payload_start, payload_end, box_end in _boxes(data, start, end):
        if box_type == target:
            return payload_start, payload_end
        if box_type in _CONTAINER_BOXES and depth < 6:
            found = _find(data, payload_start, payload_end, target, depth + 1)
            if found:
                return found
    return None


def _inspect_video(path: Path) -> AssetObservation | None:
    data = path.read_bytes()
    observation = AssetObservation(path=str(path), kind="video")

    movie = _find(data, 0, len(data), b"mvhd")
    if movie:
        start = movie[0]
        version = data[start]
        if version == 0:
            timescale, duration = struct.unpack_from(">II", data, start + 12)
        else:
            timescale, duration = struct.unpack_from(">IQ", data, start + 20)
        if timescale:
            observation.duration_seconds = duration / timescale

    track = _find(data, 0, len(data), b"tkhd")
    if track:
        start = track[0]
        version = data[start]
        offset = start + (76 if version == 0 else 88)
        if offset + 8 <= track[1]:
            width_fixed, height_fixed = struct.unpack_from(">II", data, offset)
            observation.width = width_fixed >> 16
            observation.height = height_fixed >> 16

    if observation.duration_seconds:
        observation.bitrate_kbps = (
            path.stat().st_size * 8 / observation.duration_seconds / 1000.0
        )

    # Frame rate: derive from the total sample count and the media duration.
    sample_size = _find(data, 0, len(data), b"stsz")
    media_header = _find(data, 0, len(data), b"mdhd")
    if sample_size and media_header:
        start = sample_size[0]
        count = struct.unpack_from(">I", data, start + 8)[0]
        start = media_header[0]
        version = data[start]
        if version == 0:
            timescale, duration = struct.unpack_from(">II", data, start + 12)
        else:
            timescale, duration = struct.unpack_from(">IQ", data, start + 20)
        if timescale and duration and count:
            observation.frame_rate = count / (duration / timescale)

    if observation.width is None and observation.duration_seconds is None:
        observation.notes.append("no usable movie header")
    return observation


# ----------------------------------------------------------------------
# Public entry point
# ----------------------------------------------------------------------
def inspect_asset(dataset_dir: str | Path, media_path: str | None) -> AssetObservation | None:
    """Inspect one media file, or return ``None`` when it is not supplied."""

    if not media_path:
        return None
    root = Path(dataset_dir)
    candidate = (root / media_path).resolve()
    try:
        candidate.relative_to(root.resolve())
    except ValueError:  # pragma: no cover - defensive path check
        return None
    if not candidate.is_file():
        return None
    if candidate in _CACHE:
        return _CACHE[candidate]

    suffix = candidate.suffix.lower()
    if suffix in {".jpg", ".jpeg", ".png", ".webp"}:
        observation = _inspect_image(candidate)
    elif suffix in {".mp4", ".m4v", ".mov"}:
        observation = _inspect_video(candidate)
    else:
        observation = AssetObservation(
            path=str(candidate), kind="other", notes=["unsupported media type"]
        )
    if observation is not None:
        # Report the path exactly as the ad row publishes it, so a citation can
        # be checked against `ads.media_path` without knowing the checkout path.
        observation.path = str(media_path)
    _CACHE[candidate] = observation
    return observation

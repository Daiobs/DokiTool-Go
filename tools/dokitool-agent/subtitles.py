"""Client-side subtitle discovery, bounded fetching, and VTT/SRT/TTML/SRV3/JSON3 extraction.

Uses Unified-v1 Attachment.track_kind ("manual" | "auto") and Python 3.9+ stdlib only.
"""
from __future__ import annotations

from concurrent.futures import CancelledError, ThreadPoolExecutor, as_completed
from dataclasses import dataclass
import html
import json
import math
import re
import threading
import time
from typing import Any, Sequence
import urllib.parse
import xml.etree.ElementTree as ET

if __package__:
    from .security import (
        HTTPStatusError,
        MAX_SUBTITLE_BYTES,
        SafeHTTPFetcher,
        SecurityError,
        SizeLimitExceededError,
        redact_sensitive,
    )
else:
    from security import (
        HTTPStatusError,
        MAX_SUBTITLE_BYTES,
        SafeHTTPFetcher,
        SecurityError,
        SizeLimitExceededError,
        redact_sensitive,
    )

FORMAT_RANK = {"vtt": 1, "srt": 2, "ttml": 3, "srv3": 4, "json3": 5, "xml": 6}
_MIME_TO_FORMAT = {
    "text/vtt": "vtt", "application/x-subrip": "srt", "text/srt": "srt",
    "application/ttml+xml": "ttml", "application/json": "json3",
    "application/xml": "xml", "text/xml": "xml",
}
_VALID_TRACK_KINDS = frozenset({"all", "manual", "auto"})
_VALID_OUTPUT_FORMATS = frozenset({"text", "timestamped", "vtt", "srt", "raw"})
DEFAULT_ANCHOR_INTERVAL_SEC = 30
MIN_ANCHOR_INTERVAL_SEC = 5
MAX_ANCHOR_INTERVAL_SEC = 600
DEFAULT_MCP_SUBTITLE_MAX_CHARS = 16_000
HARD_MAX_SUBTITLE_CHARS = 200_000
MAX_XML_DEPTH = 32
MAX_CUES = 50_000
MAX_URLS_PER_TRACK = 4
DEFAULT_MAX_TRACKS = 8
HARD_MAX_TRACKS = 16
DEFAULT_SUBTITLE_MAX_WORKERS = 4
HARD_MAX_SUBTITLE_WORKERS = 8
DEFAULT_MAX_TOTAL_SUBTITLE_BYTES = 10 * 1024 * 1024
DEFAULT_SUBTITLE_TOTAL_TIMEOUT_S = 60.0
_VTT_TIME_RE = re.compile(
    r"(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{2}):(\d{2})[.,](\d{1,3})"
)
_INLINE_TAG_RE = re.compile(r"<[^<>]+>")
_CLOCK_RE = re.compile(r"^(?:(\d{1,2}):)?(\d{2}):(\d{2})(?:[.,](\d{1,3}))?$")
_OFFSET_RE = re.compile(r"^(\d+(?:\.\d+)?)(h|m|s|ms)$", re.IGNORECASE)
_XML_UNSAFE_RE = re.compile(r"<!(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)


@dataclass(frozen=True)
class SubtitleTrack:
    id: str
    language: str
    title: str
    track_kind: str
    source_format: str
    mime_type: str
    urls: tuple[str, ...]

    def to_metadata_dict(self, *, include_url: bool = True) -> dict[str, Any]:
        out: dict[str, Any] = {
            "id": self.id, "language": self.language, "title": self.title,
            "track_kind": self.track_kind, "format": self.source_format,
            "mime_type": self.mime_type,
        }
        if include_url:
            out["url"] = self.urls[0] if self.urls else ""
        return out


@dataclass(frozen=True)
class SubtitleCue:
    start_ms: int
    end_ms: int
    text: str


class SubtitleDownloadError(RuntimeError):
    """Structured subtitle fetch/extraction error (subclasses RuntimeError for compatibility)."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "SUBTITLE_FETCH_FAILED",
        category: str = "upstream_error",
        http_status: int | None = None,
        retryable: bool = False,
        expired: bool = False,
        next_steps: Sequence[str] | None = None,
    ) -> None:
        super().__init__(redact_sensitive(message))
        self.code = code
        self.category = category
        self.http_status = http_status
        self.retryable = retryable
        self.expired = expired
        self.next_steps: list[str] = [redact_sensitive(str(s)) for s in (next_steps or ()) if str(s).strip()]


@dataclass(frozen=True)
class ExtractedSubtitle:
    track: SubtitleTrack
    output_format: str
    content: str
    cue_count: int
    bytes_fetched: int
    total_cue_count: int | None = None
    duration_ms: int | None = None
    first_cue_ms: int | None = None
    last_cue_ms: int | None = None
    total_chars: int | None = None
    offset_chars: int = 0
    truncated: bool = False
    next_offset_chars: int | None = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "id": self.track.id, "language": self.track.language, "title": self.track.title,
            "track_kind": self.track.track_kind, "source_format": self.track.source_format,
            "output_format": self.output_format, "cue_count": self.cue_count,
            "bytes_fetched": self.bytes_fetched, "content": self.content,
        }
        if self.total_cue_count is not None:
            out["total_cue_count"] = self.total_cue_count
        if self.duration_ms is not None:
            out["duration_ms"] = self.duration_ms
        if self.first_cue_ms is not None:
            out["first_cue_ms"] = self.first_cue_ms
        if self.last_cue_ms is not None:
            out["last_cue_ms"] = self.last_cue_ms
        total_c = len(self.content) if self.total_chars is None else self.total_chars
        out["total_chars"] = total_c
        out["returned_chars"] = len(self.content)
        if self.offset_chars > 0 or self.truncated:
            out["offset_chars"] = self.offset_chars
            out["truncated"] = self.truncated
            out["next_offset_chars"] = self.next_offset_chars
        return out


def _normalize_lang(lang: str) -> str:
    return (lang or "").strip().replace("_", "-").lower()


def _infer_track_format(meta: dict[str, Any], primary_url: str) -> str:
    for key in ("extension", "container"):
        val = str(meta.get(key) or "").strip().lower().lstrip(".")
        if val in FORMAT_RANK:
            return val
    mime = str(meta.get("mime_type") or "").split(";")[0].strip().lower()
    if mime in _MIME_TO_FORMAT:
        return _MIME_TO_FORMAT[mime]
    parsed = urllib.parse.urlsplit(primary_url)
    fmt = (urllib.parse.parse_qs(parsed.query).get("fmt") or [""])[0].strip().lower()
    if fmt in FORMAT_RANK:
        return fmt
    suffix = parsed.path.rsplit(".", 1)[-1].lower() if "." in parsed.path else ""
    return suffix if suffix in FORMAT_RANK else "vtt"


def discover_subtitle_tracks(data: dict[str, Any]) -> list[SubtitleTrack]:
    """Extract subtitle attachments from unified-v1 data, ordered manual > auto and vtt > srt > ttml > srv3."""
    attachments = data.get("attachments") if isinstance(data.get("attachments"), list) else []
    indexed: list[tuple[int, int, int, SubtitleTrack]] = []
    for pos, att in enumerate(attachments):
        if not isinstance(att, dict) or att.get("role") != "subtitle":
            continue
        res = att.get("resource") if isinstance(att.get("resource"), dict) else {}
        delivery = res.get("delivery") if isinstance(res.get("delivery"), dict) else {}
        if delivery.get("kind") != "file":
            continue
        urls: list[str] = []
        seen: set[str] = set()
        for src in (delivery.get("sources") or []):
            if not isinstance(src, dict) or src.get("access", "direct") == "relay" or src.get("availability") == "unavailable":
                continue
            for raw_url in [src.get("url"), *(src.get("fallback_urls") or [])]:
                if isinstance(raw_url, str) and raw_url and raw_url not in seen:
                    seen.add(raw_url)
                    urls.append(raw_url)
                    if len(urls) >= MAX_URLS_PER_TRACK:
                        break
            if len(urls) >= MAX_URLS_PER_TRACK:
                break
        if not urls:
            continue
        meta = res.get("metadata") if isinstance(res.get("metadata"), dict) else {}
        kind_raw = str(att.get("track_kind") or "").strip().lower()
        track_kind = kind_raw if kind_raw in ("manual", "auto") else "unknown"
        fmt = _infer_track_format(meta, urls[0])
        lang = str(att.get("language") or "").strip()
        track = SubtitleTrack(
            id=str(att.get("id") or f"sub-{pos + 1}"),
            language=lang,
            title=str(att.get("title") or lang or att.get("id") or "subtitle").strip(),
            track_kind=track_kind,
            source_format=fmt,
            mime_type=str(meta.get("mime_type") or ""),
            urls=tuple(urls),
        )
        kind_rank = 0 if track_kind == "manual" else (1 if track_kind == "auto" else 2)
        indexed.append((kind_rank, FORMAT_RANK.get(fmt, 99), pos, track))
    indexed.sort(key=lambda item: (item[0], item[1], item[2]))
    return [item[3] for item in indexed]


def _lang_match_rank(track_lang: str, requested_langs: list[str]) -> tuple[int, int] | None:
    if not requested_langs:
        return (0, 0)
    norm_track = _normalize_lang(track_lang)
    if not norm_track:
        return None
    for idx, req in enumerate(requested_langs):
        if norm_track == req:
            return (idx, 0)
        if norm_track.startswith(req + "-"):
            return (idx, 1)
    return None


def select_subtitle_tracks(
    tracks: Sequence[SubtitleTrack],
    *,
    lang: str | None = None,
    track_kind: str = "all",
    preferred_format: str | None = None,
    select_all: bool = False,
) -> list[SubtitleTrack]:
    """Filter and rank subtitle tracks by track_kind, language (exact > prefix), and format."""
    kind = (track_kind or "all").strip().lower()
    if kind not in _VALID_TRACK_KINDS:
        raise ValueError(f"Unsupported track_kind {track_kind!r}; expected one of all, manual, auto")
    req_langs = [_normalize_lang(part) for part in (lang or "").split(",") if _normalize_lang(part)]
    pref_fmt = (preferred_format or "").strip().lower()

    scored: list[tuple[tuple[int, int, int, int, int], SubtitleTrack]] = []
    for idx, track in enumerate(tracks):
        if kind != "all" and track.track_kind != kind:
            continue
        lang_rank = _lang_match_rank(track.language, req_langs)
        if lang_rank is None:
            continue
        kind_rank = 0 if track.track_kind == "manual" else (1 if track.track_kind == "auto" else 2)
        fmt_pref = 0 if (pref_fmt and track.source_format == pref_fmt) else 1
        key = (lang_rank[0], lang_rank[1], kind_rank, fmt_pref, FORMAT_RANK.get(track.source_format, 99) * 1000 + idx)
        scored.append((key, track))
    scored.sort(key=lambda pair: pair[0])
    ordered = [track for _, track in scored]
    return ordered if (select_all or not ordered) else [ordered[0]]


def _hms_to_ms(hours: str | None, minutes: str, seconds: str, frac: str | None) -> int:
    ms_str = (frac or "0").ljust(3, "0")[:3]
    return ((int(hours or 0) * 3600 + int(minutes) * 60 + int(seconds)) * 1000) + int(ms_str)


def _safe_ms(raw: str | None, *, scale: float = 1.0) -> int | None:
    try:
        val = float((raw or "").strip()) * scale
    except (ValueError, TypeError, OverflowError):
        return None
    if not math.isfinite(val) or val < 0 or val > 86_400_000_000:
        return None
    return int(round(val))


def _parse_xml_time_ms(raw: str | None) -> int:
    text = (raw or "").strip()
    if not text:
        return 0
    m = _CLOCK_RE.match(text)
    if m:
        return _hms_to_ms(m.group(1), m.group(2), m.group(3), m.group(4))
    m = _OFFSET_RE.match(text)
    if m:
        mult = {"h": 3600000.0, "m": 60000.0, "s": 1000.0, "ms": 1.0}[m.group(2).lower()]
        parsed = _safe_ms(m.group(1), scale=mult)
        return 0 if parsed is None else parsed
    parsed = _safe_ms(text, scale=1000.0)
    return 0 if parsed is None else parsed


def _clean_cue_text(raw: str) -> str:
    stripped = _INLINE_TAG_RE.sub("", html.unescape(html.unescape(raw or "")))
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in stripped.splitlines()]
    return "\n".join(line for line in lines if line)


def _parse_vtt_or_srt(raw_text: str) -> list[SubtitleCue]:
    normalized = raw_text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    cues: list[SubtitleCue] = []
    for block in re.split(r"\n{2,}", normalized):
        lines = [line for line in block.split("\n") if line.strip()]
        if not lines or lines[0].strip().upper().startswith(("WEBVTT", "NOTE", "STYLE", "REGION")):
            continue
        time_idx, match = -1, None
        for i, line in enumerate(lines[:2]):
            m = _VTT_TIME_RE.search(line)
            if m:
                time_idx, match = i, m
                break
        if match is None or time_idx < 0:
            continue
        start_ms = _hms_to_ms(match.group(1), match.group(2), match.group(3), match.group(4))
        end_ms = _hms_to_ms(match.group(5), match.group(6), match.group(7), match.group(8))
        text = _clean_cue_text("\n".join(lines[time_idx + 1:]))
        if text:
            cues.append(SubtitleCue(start_ms=start_ms, end_ms=max(end_ms, start_ms), text=text))
    return cues


def _is_xml_cue_element(elem: ET.Element) -> bool:
    tag = elem.tag.rsplit("}", 1)[-1].lower()
    if tag == "p" and ("t" in elem.attrib or "begin" in elem.attrib):
        return True
    if tag == "text" and "start" in elem.attrib:
        return True
    return False


def _extract_xml_element_text(elem: ET.Element, *, base_depth: int = 0) -> str:
    """Iteratively extract text from a cue element while enforcing depth limits and skipping nested cues."""
    parts: list[str] = []
    # Stack entries: (node, depth, child_index)
    stack: list[tuple[ET.Element, int, int]] = [(elem, base_depth, 0)]
    if elem.text:
        parts.append(elem.text)
    while stack:
        node, depth, idx = stack[-1]
        if idx < len(node):
            child = node[idx]
            stack[-1] = (node, depth, idx + 1)
            child_depth = depth + 1
            if child_depth > MAX_XML_DEPTH:
                raise SecurityError(f"XML subtitle nesting exceeds max depth ({MAX_XML_DEPTH})")
            tag = child.tag.rsplit("}", 1)[-1].lower()
            if tag == "br":
                parts.append("\n")
                if child.tail:
                    parts.append(child.tail)
            elif _is_xml_cue_element(child):
                # Do not re-aggregate text of nested cue containers (prevents O(D*N) amplification).
                if child.tail:
                    parts.append(child.tail)
            else:
                if child.text:
                    parts.append(child.text)
                stack.append((child, child_depth, 0))
        else:
            stack.pop()
            if stack and node.tail:
                parts.append(node.tail)
    return "".join(parts)


def _parse_xml_subtitles(raw_text: str) -> list[SubtitleCue]:
    cleaned = raw_text.lstrip("\ufeff").strip()
    if _XML_UNSAFE_RE.search(cleaned):
        raise SecurityError("XML subtitle payload contains forbidden DOCTYPE/ENTITY declaration")
    try:
        root = ET.fromstring(cleaned)
    except ET.ParseError:
        return []
    cues: list[SubtitleCue] = []
    # Iterative depth-first traversal with hard depth cap (prevents RecursionError and O(D*N) cue amplification).
    stack: list[tuple[ET.Element, int]] = [(root, 1)]
    while stack:
        elem, depth = stack.pop()
        if depth > MAX_XML_DEPTH:
            raise SecurityError(f"XML subtitle nesting exceeds max depth ({MAX_XML_DEPTH})")
        tag = elem.tag.rsplit("}", 1)[-1].lower()
        emitted_cue = False
        if tag == "p":
            if "t" in elem.attrib:
                start_opt = _safe_ms(elem.attrib.get("t"), scale=1.0)
                if start_opt is not None:
                    dur_opt = _safe_ms(elem.attrib.get("d", "0"), scale=1.0) or 0
                    start_ms, end_ms = start_opt, start_opt + dur_opt
                    text = _clean_cue_text(_extract_xml_element_text(elem, base_depth=depth))
                    if text:
                        cues.append(SubtitleCue(start_ms=start_ms, end_ms=max(end_ms, start_ms), text=text))
                    emitted_cue = True
            elif "begin" in elem.attrib:
                start_ms = _parse_xml_time_ms(elem.attrib.get("begin"))
                end_ms = (
                    _parse_xml_time_ms(elem.attrib.get("end"))
                    if "end" in elem.attrib
                    else start_ms + _parse_xml_time_ms(elem.attrib.get("dur"))
                )
                text = _clean_cue_text(_extract_xml_element_text(elem, base_depth=depth))
                if text:
                    cues.append(SubtitleCue(start_ms=start_ms, end_ms=max(end_ms, start_ms), text=text))
                emitted_cue = True
        elif tag == "text" and "start" in elem.attrib:
            start_opt = _safe_ms(elem.attrib.get("start"), scale=1000.0)
            if start_opt is not None:
                dur_ms = _safe_ms(elem.attrib.get("dur", "0"), scale=1000.0) or 0
                text = _clean_cue_text(_extract_xml_element_text(elem, base_depth=depth))
                if text:
                    cues.append(SubtitleCue(start_ms=start_opt, end_ms=start_opt + dur_ms, text=text))
                emitted_cue = True
        if len(cues) >= MAX_CUES:
            break
        if not emitted_cue:
            for child in reversed(list(elem)):
                stack.append((child, depth + 1))
    return cues


def _parse_json3_subtitles(raw_text: str) -> list[SubtitleCue]:
    cleaned = raw_text.lstrip("\ufeff").strip()
    try:
        payload = json.loads(cleaned)
    except ValueError:
        return []
    if not isinstance(payload, dict) or not isinstance(payload.get("events"), list):
        return []
    cues: list[SubtitleCue] = []
    for ev in payload["events"]:
        if len(cues) >= MAX_CUES:
            break
        if not isinstance(ev, dict):
            continue
        start_raw = ev.get("tStartMs")
        if start_raw is None:
            continue
        start_ms = _safe_ms(str(start_raw), scale=1.0)
        if start_ms is None:
            continue
        dur_ms = _safe_ms(str(ev.get("dDurationMs", 0)), scale=1.0) or 0
        segs = ev.get("segs")
        if not isinstance(segs, list):
            continue
        parts = [str(seg.get("utf8")) for seg in segs if isinstance(seg, dict) and isinstance(seg.get("utf8"), str)]
        text = _clean_cue_text("".join(parts))
        if text:
            cues.append(SubtitleCue(start_ms=start_ms, end_ms=start_ms + dur_ms, text=text))
    return cues


def _is_recognized_subtitle_document(normalized_raw: str, cues: Sequence[SubtitleCue]) -> bool:
    if cues:
        return True
    head = normalized_raw.lstrip()
    if not head:
        return False
    upper_head = head[:32].upper()
    if upper_head.startswith("WEBVTT"):
        return True
    if upper_head.startswith(("<TT", "<TIMEDTEXT", "<TRANSCRIPT", "<?XML")):
        return True
    if head.startswith("{"):
        try:
            obj = json.loads(head)
            return isinstance(obj, dict) and isinstance(obj.get("events"), list)
        except ValueError:
            return False
    return False


def parse_cues(raw_text: str, source_format: str) -> list[SubtitleCue]:
    fmt = (source_format or "").strip().lower()
    head = raw_text.lstrip("\ufeff").lstrip()
    if fmt == "json3" or (fmt not in ("vtt", "srt", "ttml", "srv3", "xml") and head.startswith("{")):
        return _parse_json3_subtitles(raw_text)
    if fmt in ("ttml", "srv3", "xml") or head.startswith("<"):
        return _parse_xml_subtitles(raw_text)
    return _parse_vtt_or_srt(raw_text)


def _format_ts(ms: int, *, sep: str) -> str:
    hours, rem = divmod(max(0, int(ms)), 3600000)
    minutes, rem = divmod(rem, 60000)
    seconds, millis = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d}{sep}{millis:03d}"


def _format_compact_ts(ms: int) -> str:
    total_sec = max(0, int(ms)) // 1000
    hours, rem = divmod(total_sec, 3600)
    minutes, seconds = divmod(rem, 60)
    if hours > 0:
        return f"[{hours}:{minutes:02d}:{seconds:02d}]"
    return f"[{minutes:02d}:{seconds:02d}]"


def _validate_slice_options(
    *,
    output_format: str,
    start_sec: float | None = None,
    end_sec: float | None = None,
    anchor_interval_sec: int = DEFAULT_ANCHOR_INTERVAL_SEC,
    offset_chars: int = 0,
    max_chars: int | None = None,
) -> tuple[str, int | None, int | None, int, int, int | None]:
    out_fmt = (output_format or "text").strip().lower()
    if out_fmt not in _VALID_OUTPUT_FORMATS:
        raise ValueError(
            f"Unsupported output format {output_format!r}; expected text, timestamped, vtt, srt, or raw"
        )
    start_ms: int | None = None
    end_ms: int | None = None
    if start_sec is not None:
        if isinstance(start_sec, bool) or not isinstance(start_sec, (int, float)) or not math.isfinite(start_sec) or start_sec < 0:
            raise ValueError("start_sec must be a non-negative finite number")
        start_ms = int(round(float(start_sec) * 1000.0))
    if end_sec is not None:
        if isinstance(end_sec, bool) or not isinstance(end_sec, (int, float)) or not math.isfinite(end_sec) or end_sec < 0:
            raise ValueError("end_sec must be a non-negative finite number")
        end_ms = int(round(float(end_sec) * 1000.0))
    if start_ms is not None and end_ms is not None and end_ms <= start_ms:
        raise ValueError("end_sec must be strictly greater than start_sec")
    if out_fmt == "raw" and (start_ms is not None or end_ms is not None):
        raise ValueError("start_sec/end_sec windowing is not supported with format='raw'; use text, timestamped, vtt, or srt")
    if type(anchor_interval_sec) is not int or not (MIN_ANCHOR_INTERVAL_SEC <= anchor_interval_sec <= MAX_ANCHOR_INTERVAL_SEC):
        raise ValueError(
            f"anchor_interval_sec must be an integer between {MIN_ANCHOR_INTERVAL_SEC} and {MAX_ANCHOR_INTERVAL_SEC}"
        )
    if type(offset_chars) is not int or offset_chars < 0:
        raise ValueError("offset_chars must be a non-negative integer")
    if max_chars is not None:
        if type(max_chars) is not int or not (1 <= max_chars <= HARD_MAX_SUBTITLE_CHARS):
            raise ValueError(f"max_chars must be an integer between 1 and {HARD_MAX_SUBTITLE_CHARS}")
    return out_fmt, start_ms, end_ms, anchor_interval_sec, offset_chars, max_chars


def _filter_cues_by_window(
    cues: Sequence[SubtitleCue],
    *,
    start_ms: int | None = None,
    end_ms: int | None = None,
) -> list[SubtitleCue]:
    if start_ms is None and end_ms is None:
        return list(cues)
    matched: list[SubtitleCue] = []
    for cue in cues:
        if start_ms is not None and cue.end_ms < start_ms:
            continue
        if end_ms is not None and cue.start_ms > end_ms:
            continue
        matched.append(cue)
    return matched


def _paginate_text(
    content: str,
    *,
    offset_chars: int = 0,
    max_chars: int | None = None,
) -> tuple[str, int, bool, int | None]:
    total_chars = len(content)
    if offset_chars >= total_chars:
        return "", total_chars, False, None
    remaining = content[offset_chars:]
    if max_chars is None or len(remaining) <= max_chars:
        return remaining, total_chars, False, None
    cut = max_chars
    # Prefer snapping cleanly to a newline boundary in the second half of the window.
    nl = remaining.rfind("\n", max(0, max_chars // 2), max_chars)
    if nl > 0:
        cut = nl + 1
    chunk = remaining[:cut]
    next_offset = offset_chars + len(chunk)
    truncated = next_offset < total_chars
    return chunk, total_chars, truncated, (next_offset if truncated else None)


def _render_cues_to_format(
    normalized_raw: str,
    all_cues: Sequence[SubtitleCue],
    filtered_cues: Sequence[SubtitleCue],
    out_fmt: str,
    *,
    anchor_interval_sec: int = DEFAULT_ANCHOR_INTERVAL_SEC,
) -> str:
    if out_fmt == "raw":
        if not _is_recognized_subtitle_document(normalized_raw, all_cues):
            raise SecurityError("Subtitle payload does not match a recognized subtitle format")
        return normalized_raw
    if out_fmt == "vtt":
        blocks = [
            "WEBVTT",
            *(f"{_format_ts(c.start_ms, sep='.')} --> {_format_ts(c.end_ms, sep='.')}\n{c.text}" for c in filtered_cues),
        ]
        return "\n\n".join(blocks) + "\n"
    if out_fmt == "srt":
        blocks = [
            f"{i}\n{_format_ts(c.start_ms, sep=',')} --> {_format_ts(c.end_ms, sep=',')}\n{c.text}"
            for i, c in enumerate(filtered_cues, 1)
        ]
        return ("\n\n".join(blocks) + "\n") if blocks else ""
    if out_fmt == "timestamped":
        interval_ms = anchor_interval_sec * 1000
        lines: list[str] = []
        last_clean: str | None = None
        last_anchor_ms: int | None = None
        for cue in filtered_cues:
            cue_lines = [line.strip() for line in cue.text.splitlines() if line.strip()]
            for clean in cue_lines:
                if clean == last_clean:
                    continue
                last_clean = clean
                if last_anchor_ms is None or (cue.start_ms - last_anchor_ms) >= interval_ms:
                    lines.append(f"{_format_compact_ts(cue.start_ms)} {clean}")
                    last_anchor_ms = cue.start_ms
                else:
                    lines.append(clean)
        return ("\n".join(lines) + "\n") if lines else ""

    lines = []
    for cue in filtered_cues:
        for line in cue.text.splitlines():
            clean = line.strip()
            if clean and (not lines or lines[-1] != clean):
                lines.append(clean)
    return ("\n".join(lines) + "\n") if lines else ""


def render_subtitles(
    raw_text: str,
    source_format: str,
    output_format: str = "text",
    *,
    max_output_bytes: int = MAX_SUBTITLE_BYTES,
    start_sec: float | None = None,
    end_sec: float | None = None,
    anchor_interval_sec: int = DEFAULT_ANCHOR_INTERVAL_SEC,
) -> tuple[str, int]:
    """Normalize and render subtitle payload into text, timestamped, vtt, srt, or raw."""
    out_fmt, start_ms, end_ms, interval, _, _ = _validate_slice_options(
        output_format=output_format,
        start_sec=start_sec,
        end_sec=end_sec,
        anchor_interval_sec=anchor_interval_sec,
    )
    normalized_raw = raw_text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    all_cues = parse_cues(normalized_raw, source_format)
    filtered_cues = _filter_cues_by_window(all_cues, start_ms=start_ms, end_ms=end_ms)
    rendered = _render_cues_to_format(
        normalized_raw, all_cues, filtered_cues, out_fmt, anchor_interval_sec=interval
    )
    if len(rendered.encode("utf-8")) > max_output_bytes:
        raise SizeLimitExceededError(f"Rendered subtitle output exceeded {max_output_bytes} byte limit")
    return rendered, len(filtered_cues)


class _SubtitleUrlCache:
    """Thread-safe URL byte cache with singleflight deduplication across concurrent track workers."""

    def __init__(self, backing: dict[str, bytes] | None = None) -> None:
        self._lock = threading.Lock()
        self._data: dict[str, bytes] = backing if backing is not None else {}
        self._inflight: dict[str, tuple[threading.Event, list[Any]]] = {}

    def get_or_fetch(
        self,
        url: str,
        *,
        max_bytes: int,
        fetch_fn: Any,
        deadline: float | None = None,
    ) -> tuple[bytes, bool]:
        """Return (body_bytes, from_cache). Enforces max_bytes on cached hits too."""
        is_leader = False
        slot: tuple[threading.Event, list[Any]]
        with self._lock:
            if url in self._data:
                body = self._data[url]
                if len(body) > max_bytes:
                    raise SizeLimitExceededError(f"Cached subtitle exceeded {max_bytes} byte budget")
                return body, True
            existing = self._inflight.get(url)
            if existing is not None:
                slot = existing
            else:
                slot = (threading.Event(), [None, None])  # [body, error]
                self._inflight[url] = slot
                is_leader = True
        if not is_leader:
            wait_s = max(0.0, deadline - time.monotonic()) if deadline is not None else None
            if not slot[0].wait(timeout=wait_s):
                raise TimeoutError("Subtitle extraction exceeded total time budget")
            if slot[1][1] is not None:
                raise slot[1][1]
            body = slot[1][0]
            if len(body) > max_bytes:
                raise SizeLimitExceededError(f"Cached subtitle exceeded {max_bytes} byte budget")
            return body, True
        try:
            body = fetch_fn()
            slot[1][0] = body
            with self._lock:
                self._data[url] = body
                if self._inflight.get(url) is slot:
                    del self._inflight[url]
            slot[0].set()
            return body, False
        except BaseException as exc:
            slot[1][1] = exc
            with self._lock:
                if self._inflight.get(url) is slot:
                    del self._inflight[url]
            slot[0].set()
            raise


class _SharedSubtitleByteBudget:
    """Thread-safe cumulative byte cap across concurrent subtitle track extractions."""

    def __init__(self, max_total_bytes: int) -> None:
        self._lock = threading.Lock()
        self._max_total_bytes = max(0, int(max_total_bytes))
        self._used = 0

    def remaining(self) -> int:
        with self._lock:
            return max(0, self._max_total_bytes - self._used)

    def consume(self, nbytes: int) -> None:
        with self._lock:
            if (self._used + nbytes) > self._max_total_bytes:
                raise SizeLimitExceededError(
                    f"Total subtitle extraction exceeded {self._max_total_bytes} byte cap"
                )
            self._used += nbytes


def fetch_and_extract_track(
    track: SubtitleTrack,
    fetcher: SafeHTTPFetcher,
    *,
    output_format: str = "text",
    max_bytes: int = MAX_SUBTITLE_BYTES,
    url_cache: dict[str, bytes] | _SubtitleUrlCache | None = None,
    deadline: float | None = None,
    start_sec: float | None = None,
    end_sec: float | None = None,
    anchor_interval_sec: int = DEFAULT_ANCHOR_INTERVAL_SEC,
    offset_chars: int = 0,
    max_chars: int | None = None,
    abort_event: threading.Event | None = None,
    shared_budget: _SharedSubtitleByteBudget | None = None,
) -> ExtractedSubtitle:
    """Directly fetch a subtitle track with anti-SSRF, zero-Cookie, 5 MiB hard cap, fast 5xx fallback, and optional slicing."""
    out_fmt, start_ms, end_ms, interval, eff_offset, eff_max_chars = _validate_slice_options(
        output_format=output_format,
        start_sec=start_sec,
        end_sec=end_sec,
        anchor_interval_sec=anchor_interval_sec,
        offset_chars=offset_chars,
        max_chars=max_chars,
    )
    last_err: Exception | None = None
    saw_expired = False
    expired_status: int | None = None
    saw_transient_5xx = False
    saw_rate_limited = False
    last_http_status: int | None = None

    candidate_urls = list(track.urls[:MAX_URLS_PER_TRACK])
    retry_5xx_urls: list[str] = []

    def _try_url(url: str) -> ExtractedSubtitle | None:
        nonlocal last_err, saw_expired, expired_status, saw_transient_5xx, saw_rate_limited, last_http_status
        if abort_event is not None and abort_event.is_set():
            return None
        remaining_timeout: float | None = None
        if deadline is not None:
            remaining_timeout = deadline - time.monotonic()
            if remaining_timeout <= 0:
                raise SubtitleDownloadError(
                    "Subtitle extraction exceeded total time budget",
                    code="SUBTITLE_TIMEOUT",
                    category="timeout",
                    retryable=True,
                )
        eff_max_bytes = max_bytes
        if shared_budget is not None:
            rem_cap = shared_budget.remaining()
            if rem_cap <= 0:
                raise SizeLimitExceededError(
                    f"Total subtitle extraction exceeded {shared_budget._max_total_bytes} byte cap"
                )
            eff_max_bytes = min(eff_max_bytes, rem_cap)
        try:
            def _do_fetch() -> bytes:
                fetch_kwargs: dict[str, Any] = {
                    "max_bytes": eff_max_bytes,
                    "allow_loopback": False,
                    "allow_redirects": True,
                    "media_mode": True,
                    "timeout": remaining_timeout,
                }
                if deadline is not None:
                    fetch_kwargs["deadline"] = deadline
                return fetcher.fetch_bytes(url, **fetch_kwargs).body

            if isinstance(url_cache, _SubtitleUrlCache):
                body, _from_cache = url_cache.get_or_fetch(
                    url, max_bytes=eff_max_bytes, fetch_fn=_do_fetch, deadline=deadline
                )
            elif url_cache is not None and url in url_cache:
                body = url_cache[url]
                if len(body) > eff_max_bytes:
                    raise SizeLimitExceededError(f"Cached subtitle exceeded {eff_max_bytes} byte budget")
            else:
                body = _do_fetch()
                if url_cache is not None:
                    url_cache[url] = body

            if shared_budget is not None:
                shared_budget.consume(len(body))

            decoded = body.decode("utf-8", errors="replace")
            normalized_raw = decoded.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
            all_cues = parse_cues(normalized_raw, track.source_format)
            filtered_cues = _filter_cues_by_window(all_cues, start_ms=start_ms, end_ms=end_ms)
            rendered = _render_cues_to_format(
                normalized_raw, all_cues, filtered_cues, out_fmt, anchor_interval_sec=interval
            )
            if len(rendered.encode("utf-8")) > eff_max_bytes:
                raise SizeLimitExceededError(f"Rendered subtitle output exceeded {eff_max_bytes} byte limit")
            chunk, total_chars, truncated, next_offset = _paginate_text(
                rendered, offset_chars=eff_offset, max_chars=eff_max_chars
            )
            duration_ms = max((c.end_ms for c in all_cues), default=0) if all_cues else None
            first_ms = filtered_cues[0].start_ms if filtered_cues else None
            last_ms = filtered_cues[-1].end_ms if filtered_cues else None
            return ExtractedSubtitle(
                track=track,
                output_format=out_fmt,
                content=chunk,
                cue_count=len(filtered_cues),
                bytes_fetched=len(body),
                total_cue_count=len(all_cues),
                duration_ms=duration_ms,
                first_cue_ms=first_ms,
                last_cue_ms=last_ms,
                total_chars=total_chars,
                offset_chars=eff_offset,
                truncated=truncated,
                next_offset_chars=next_offset,
            )
        except (SecurityError, SizeLimitExceededError, ValueError):
            raise
        except TimeoutError as exc:
            if deadline is not None and time.monotonic() >= deadline:
                raise SubtitleDownloadError(
                    "Subtitle extraction exceeded total time budget",
                    code="SUBTITLE_TIMEOUT",
                    category="timeout",
                    retryable=True,
                ) from exc
            last_err = exc
            return None
        except HTTPStatusError as exc:
            if deadline is not None and time.monotonic() >= deadline:
                raise SubtitleDownloadError(
                    "Subtitle extraction exceeded total time budget",
                    code="SUBTITLE_TIMEOUT",
                    category="timeout",
                    retryable=True,
                ) from exc
            last_err = exc
            last_http_status = exc.status
            if exc.status in (403, 410):
                saw_expired = True
                expired_status = exc.status
            elif exc.status == 429:
                saw_rate_limited = True
            elif 500 <= exc.status < 600:
                saw_transient_5xx = True
                if url not in retry_5xx_urls:
                    retry_5xx_urls.append(url)
            return None
        except OSError as exc:
            if deadline is not None and time.monotonic() >= deadline:
                raise SubtitleDownloadError(
                    "Subtitle extraction exceeded total time budget",
                    code="SUBTITLE_TIMEOUT",
                    category="timeout",
                    retryable=True,
                ) from exc
            last_err = exc
            return None

    # Pass 1: try each candidate URL once (fast failover to healthy mirror on 5xx instead of blocking on immediate retry).
    for url in candidate_urls:
        extracted = _try_url(url)
        if extracted is not None:
            return extracted
        if abort_event is not None and abort_event.is_set():
            break

    # Pass 2: if no fallback URL succeeded, retry transient 5xx URLs at most once while budget allows.
    for url in list(retry_5xx_urls):
        if abort_event is not None and abort_event.is_set():
            break
        if deadline is not None and (deadline - time.monotonic()) <= 0.25:
            break
        extracted = _try_url(url)
        if extracted is not None:
            return extracted

    if saw_expired:
        raise SubtitleDownloadError(
            f"Subtitle track {track.id} link expired (HTTP {expired_status})",
            code="MEDIA_URL_EXPIRED",
            category="upstream_blocked",
            http_status=expired_status,
            retryable=True,
            expired=True,
            next_steps=["Re-parse the source URL to obtain fresh signed subtitle links and retry."],
        )
    if saw_rate_limited or last_http_status == 429 or saw_transient_5xx:
        raise SubtitleDownloadError(
            f"Failed to fetch subtitle track {track.id}: {redact_sensitive(str(last_err))}",
            code="UPSTREAM_TEMPORARY_ERROR",
            category="upstream_error",
            http_status=last_http_status,
            retryable=True,
        )
    raise SubtitleDownloadError(
        f"Failed to fetch subtitle track {track.id}: {redact_sensitive(str(last_err))}",
        code="SUBTITLE_FETCH_FAILED",
        category="upstream_error",
        http_status=last_http_status,
        retryable=False,
    )


def _norm_track_title(title: str) -> str:
    return re.sub(r"\s+", " ", (title or "").strip()).lower()


def _track_lang_known(language: str) -> bool:
    norm = _normalize_lang(language)
    return bool(norm) and norm != "und"


def _tracks_semantically_compatible(orig: SubtitleTrack, cand: SubtitleTrack) -> bool:
    """Require strict manual/auto track_kind and normalized language parity across refresh."""
    if orig.track_kind != cand.track_kind:
        return False
    orig_lang = _normalize_lang(orig.language)
    cand_lang = _normalize_lang(cand.language)
    orig_known = bool(orig_lang) and orig_lang != "und"
    cand_known = bool(cand_lang) and cand_lang != "und"
    if orig_known != cand_known:
        return False
    if orig_known:
        return orig_lang == cand_lang
    return True


def _match_refreshed_subtitle_tracks(
    orig_selected: Sequence[SubtitleTrack],
    fresh_available: Sequence[SubtitleTrack],
) -> list[SubtitleTrack]:
    """Match each pre-refresh selected track to its semantic counterpart without requiring immutable IDs.

    Priority per original track (each fresh track may be claimed at most once):
    1. Same attachment ID + same semantic (normalized language, track_kind) — guards against ID reuse across tracks.
    2. Same semantic (normalized language, track_kind, normalized title) — tolerates ephemeral upstream IDs.
    3. Same semantic (normalized language, track_kind) when language is known — tolerates minor label/ID churn.
    """
    used_indices: set[int] = set()
    matched: list[SubtitleTrack] = []

    def _pick_best(candidates: list[tuple[int, SubtitleTrack]], orig: SubtitleTrack) -> tuple[int, SubtitleTrack]:
        candidates.sort(
            key=lambda pair: (
                0 if pair[1].source_format == orig.source_format else 1,
                FORMAT_RANK.get(pair[1].source_format, 99),
                pair[0],
            )
        )
        return candidates[0]

    for orig in orig_selected:
        compatible = [
            (idx, cand)
            for idx, cand in enumerate(fresh_available)
            if idx not in used_indices and _tracks_semantically_compatible(orig, cand)
        ]
        chosen: tuple[int, SubtitleTrack] | None = None

        # Tier 1: Exact ID with verified semantic compatibility
        if orig.id:
            id_hits = [(idx, c) for idx, c in compatible if c.id == orig.id]
            if id_hits:
                chosen = _pick_best(id_hits, orig)

        # Tier 2: Semantic (language + track_kind + normalized title), resilient to regenerated attachment IDs
        orig_title = _norm_track_title(orig.title)
        if chosen is None and orig_title:
            title_hits = [(idx, c) for idx, c in compatible if _norm_track_title(c.title) == orig_title]
            if title_hits:
                chosen = _pick_best(title_hits, orig)

        # Tier 3: Semantic (language + track_kind) fallback only when language is explicitly known
        if chosen is None and _track_lang_known(orig.language) and compatible:
            chosen = _pick_best(compatible, orig)

        if chosen is None:
            desc = f"{orig.language or orig.id} ({orig.track_kind})"
            raise SubtitleDownloadError(
                f"Matching subtitle track {desc} disappeared or changed identity after refresh",
                code="SUBTITLE_TRACK_MISSING_AFTER_REFRESH",
                category="content_unavailable",
                retryable=False,
            )
        used_indices.add(chosen[0])
        matched.append(chosen[1])

    return matched


def extract_subtitles_from_data(
    data: dict[str, Any],
    fetcher: SafeHTTPFetcher,
    *,
    lang: str | None = None,
    track_kind: str = "all",
    output_format: str = "text",
    select_all: bool = False,
    list_only: bool = False,
    max_bytes: int = MAX_SUBTITLE_BYTES,
    max_tracks: int = DEFAULT_MAX_TRACKS,
    max_total_bytes: int = DEFAULT_MAX_TOTAL_SUBTITLE_BYTES,
    total_timeout: float = DEFAULT_SUBTITLE_TOTAL_TIMEOUT_S,
    start_sec: float | None = None,
    end_sec: float | None = None,
    anchor_interval_sec: int = DEFAULT_ANCHOR_INTERVAL_SEC,
    offset_chars: int = 0,
    max_chars: int | None = None,
    redact_track_urls: bool = False,
    max_workers: int = DEFAULT_SUBTITLE_MAX_WORKERS,
    _preselected_tracks: Sequence[SubtitleTrack] | None = None,
) -> dict[str, Any]:
    """High-level subtitle discovery + optional bounded/windowed client-side extraction."""
    _validate_slice_options(
        output_format=output_format,
        start_sec=start_sec,
        end_sec=end_sec,
        anchor_interval_sec=anchor_interval_sec,
        offset_chars=offset_chars,
        max_chars=max_chars,
    )
    available = discover_subtitle_tracks(data)
    effective_max_tracks = max(1, min(int(max_tracks), HARD_MAX_TRACKS))
    if _preselected_tracks is not None:
        selected = list(_preselected_tracks)[:effective_max_tracks]
        truncated_tracks = len(_preselected_tracks) > effective_max_tracks
    else:
        selected_all = select_subtitle_tracks(available, lang=lang, track_kind=track_kind, select_all=select_all)
        truncated_tracks = len(selected_all) > effective_max_tracks
        selected = selected_all[:effective_max_tracks]
    result: dict[str, Any] = {
        "platform": data.get("platform"),
        "content_id": data.get("content_id"),
        "title": data.get("title"),
        "available_count": len(available),
        "available_tracks": [t.to_metadata_dict(include_url=not redact_track_urls) for t in available],
        "selected_count": len(selected),
    }
    if truncated_tracks:
        result["truncated_tracks"] = True
    if list_only or not selected:
        result["tracks"] = []
        return result

    budget_s = float(total_timeout)
    if budget_s <= 0:
        raise SubtitleDownloadError(
            "Subtitle extraction exceeded total time budget",
            code="SUBTITLE_TIMEOUT",
            category="timeout",
            retryable=True,
        )
    deadline = time.monotonic() + budget_s
    eff_workers = max(1, min(int(max_workers), HARD_MAX_SUBTITLE_WORKERS, len(selected)))
    shared_cache = _SubtitleUrlCache()
    shared_budget = _SharedSubtitleByteBudget(max_total_bytes)

    if eff_workers <= 1:
        extracted: list[dict[str, Any]] = []
        for track in selected:
            rem_bytes = shared_budget.remaining()
            if rem_bytes <= 0:
                raise SizeLimitExceededError(f"Total subtitle extraction exceeded {max_total_bytes} byte cap")
            item = fetch_and_extract_track(
                track,
                fetcher,
                output_format=output_format,
                max_bytes=min(max_bytes, rem_bytes),
                url_cache=shared_cache,
                deadline=deadline,
                start_sec=start_sec,
                end_sec=end_sec,
                anchor_interval_sec=anchor_interval_sec,
                offset_chars=offset_chars,
                max_chars=max_chars,
                shared_budget=shared_budget,
            )
            extracted.append(item.to_dict())
        result["tracks"] = extracted
        return result

    abort_event = threading.Event()
    extracted_by_idx: dict[int, dict[str, Any]] = {}
    first_error: BaseException | None = None
    expired_error: SubtitleDownloadError | None = None

    def _run_track(idx: int, track: SubtitleTrack) -> tuple[int, dict[str, Any]]:
        item = fetch_and_extract_track(
            track,
            fetcher,
            output_format=output_format,
            max_bytes=max_bytes,
            url_cache=shared_cache,
            deadline=deadline,
            start_sec=start_sec,
            end_sec=end_sec,
            anchor_interval_sec=anchor_interval_sec,
            offset_chars=offset_chars,
            max_chars=max_chars,
            abort_event=abort_event,
            shared_budget=shared_budget,
        )
        return idx, item.to_dict()

    with ThreadPoolExecutor(max_workers=eff_workers) as pool:
        futures = [pool.submit(_run_track, idx, track) for idx, track in enumerate(selected)]
        cancelled: set[Any] = set()
        for fut in as_completed(futures):
            if fut in cancelled and fut.cancelled():
                continue
            try:
                idx, item_dict = fut.result()
                extracted_by_idx[idx] = item_dict
            except CancelledError:
                if abort_event.is_set() and fut in cancelled:
                    continue
                raise
            except BaseException as exc:
                if isinstance(exc, SubtitleDownloadError) and exc.expired:
                    if expired_error is None:
                        expired_error = exc
                if first_error is None:
                    first_error = exc
                abort_event.set()
                for pending in futures:
                    if pending not in cancelled and pending.cancel():
                        cancelled.add(pending)

    if expired_error is not None:
        raise expired_error
    if first_error is not None:
        raise first_error
    result["tracks"] = [extracted_by_idx[i] for i in range(len(selected))]
    return result


def extract_subtitles_with_refresh(
    client: Any,
    share_url: str,
    data: dict[str, Any],
    *,
    fetcher: SafeHTTPFetcher | None = None,
    item_resolve_url: str | None = None,
    lang: str | None = None,
    track_kind: str = "all",
    output_format: str = "text",
    select_all: bool = False,
    list_only: bool = False,
    max_bytes: int = MAX_SUBTITLE_BYTES,
    max_tracks: int = DEFAULT_MAX_TRACKS,
    max_total_bytes: int = DEFAULT_MAX_TOTAL_SUBTITLE_BYTES,
    total_timeout: float = DEFAULT_SUBTITLE_TOTAL_TIMEOUT_S,
    start_sec: float | None = None,
    end_sec: float | None = None,
    anchor_interval_sec: int = DEFAULT_ANCHOR_INTERVAL_SEC,
    offset_chars: int = 0,
    max_chars: int | None = None,
    redact_track_urls: bool = False,
    max_workers: int = DEFAULT_SUBTITLE_MAX_WORKERS,
) -> dict[str, Any]:
    """Extract subtitles with at most one identity-verified client.refresh() on HTTP 403/410 expiry."""
    active_fetcher = fetcher if fetcher is not None else client.fetcher
    extract_kwargs: dict[str, Any] = {
        "lang": lang,
        "track_kind": track_kind,
        "output_format": output_format,
        "select_all": select_all,
        "list_only": list_only,
        "max_bytes": max_bytes,
        "max_tracks": max_tracks,
        "max_total_bytes": max_total_bytes,
        "total_timeout": total_timeout,
        "start_sec": start_sec,
        "end_sec": end_sec,
        "anchor_interval_sec": anchor_interval_sec,
        "offset_chars": offset_chars,
        "max_chars": max_chars,
        "redact_track_urls": redact_track_urls,
        "max_workers": max_workers,
    }
    try:
        return extract_subtitles_from_data(data, active_fetcher, **extract_kwargs)
    except SubtitleDownloadError as exc:
        if not exc.expired:
            raise
        refresh_fn = getattr(client, "refresh", None)
        if not callable(refresh_fn):
            raise
        fresh_env = refresh_fn(data, fallback_url=share_url, item_resolve_url=item_resolve_url)
        fresh_data = (
            fresh_env.get("data")
            if isinstance(fresh_env, dict) and isinstance(fresh_env.get("data"), dict)
            else None
        )
        if fresh_data is None:
            raise SubtitleDownloadError(
                "Subtitle refresh returned a malformed response without data object",
                code="INVALID_RESPONSE",
                category="upstream_error",
                retryable=False,
            ) from exc
        orig_platform = str(data.get("platform") or "").strip()
        fresh_platform = str(fresh_data.get("platform") or "").strip()
        if orig_platform and fresh_platform != orig_platform:
            raise SubtitleDownloadError(
                "Subtitle refresh returned a mismatched platform; aborted.",
                code="REFRESH_IDENTITY_MISMATCH",
                category="upstream_error",
                retryable=False,
            ) from exc
        orig_cid = str(data.get("content_id") or "").strip()
        fresh_cid = str(fresh_data.get("content_id") or "").strip()
        if orig_cid and fresh_cid != orig_cid:
            raise SubtitleDownloadError(
                "Subtitle refresh returned missing or mismatched content_id; aborted.",
                code="REFRESH_IDENTITY_MISMATCH",
                category="upstream_error",
                retryable=False,
            ) from exc
        orig_available = discover_subtitle_tracks(data)
        effective_max_tracks = max(1, min(int(max_tracks), HARD_MAX_TRACKS))
        orig_selected = select_subtitle_tracks(
            orig_available, lang=lang, track_kind=track_kind, select_all=select_all
        )[:effective_max_tracks]
        fresh_available = discover_subtitle_tracks(fresh_data)
        try:
            matched_fresh_tracks = _match_refreshed_subtitle_tracks(orig_selected, fresh_available)
        except SubtitleDownloadError as match_exc:
            raise match_exc from exc
        try:
            refreshed_res = extract_subtitles_from_data(
                fresh_data,
                active_fetcher,
                _preselected_tracks=matched_fresh_tracks,
                **extract_kwargs,
            )
        except SubtitleDownloadError as exc2:
            if exc2.expired:
                raise SubtitleDownloadError(
                    "Subtitle CDN links remained expired (HTTP 403/410) after refresh",
                    code="MEDIA_URL_EXPIRED",
                    category="upstream_blocked",
                    http_status=exc2.http_status,
                    retryable=True,
                    expired=True,
                    next_steps=[
                        "Wait briefly and retry; if upstream continues returning 403/410 for subtitle URLs, open the work in Chrome."
                    ],
                ) from exc2
            raise
        if not list_only and not refreshed_res.get("tracks"):
            raise SubtitleDownloadError(
                "Matching subtitle track disappeared after refresh",
                code="SUBTITLE_TRACK_MISSING_AFTER_REFRESH",
                category="content_unavailable",
                retryable=False,
            ) from exc
        refreshed_res["refreshed"] = True
        return refreshed_res
